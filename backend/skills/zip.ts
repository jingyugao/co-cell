import { addAbortSignal } from 'node:stream';
import { fromBufferPromise } from 'yauzl';
import { HttpError } from '../../util/errors.js';
import { maxBytes, maxFiles, type AssetFile } from '../shared-files/github-skill.js';
import { validateSkillPackagePaths, validateSkillPath } from './catalog.js';

export async function readSkillZip(bytes: Uint8Array, signal?: AbortSignal): Promise<AssetFile[]> {
  if (bytes.byteLength > maxBytes) throw new HttpError(413, 'Skill ZIP 最大 16 MiB');
  const files: AssetFile[] = [];
  const roots = new Set<string>();
  let total = 0;
  try {
    // fromBufferPromise uses lazy entry iteration.
    const zip = await fromBufferPromise(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { strictFileNames: true });
    try {
      for await (const entry of zip.eachEntry()) {
        signal?.throwIfAborted();
        const directory = entry.fileName.endsWith('/');
        const path = directory ? entry.fileName.slice(0, -1) : entry.fileName;
        validateSkillPath(path, 422);
        roots.add(path.split('/', 1)[0]);

        const mode = entry.externalFileAttributes >>> 16;
        const kind = mode & 0o170000;
        if (kind && kind !== (directory ? 0o040000 : 0o100000)) {
          throw new HttpError(422, 'Skill ZIP 仅支持常规文件和目录');
        }
        if (directory) continue;
        if (files.length === maxFiles || entry.uncompressedSize > maxBytes - total) {
          throw new HttpError(413, 'Skill 最多 512 个文件、16 MiB');
        }
        const stream = await zip.openReadStreamPromise(entry);
        if (signal) addAbortSignal(signal, stream);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          total += chunk.length;
          if (total > maxBytes) throw new HttpError(413, 'Skill 最多 512 个文件、16 MiB');
          chunks.push(chunk);
        }
        files.push({ path, bytes: Buffer.concat(chunks, entry.uncompressedSize), executable: Boolean(mode & 0o111) });
      }
    } finally {
      zip.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, 'Skill ZIP 无效或不完整');
  }

  const rootReadmes = files.filter(file => /^(?:[^/]+\/)?SKILL\.md$/.test(file.path));
  if (rootReadmes.length > 1) throw new HttpError(422, 'Skill ZIP 包含多个 Skill 根目录');
  const readme = rootReadmes[0]?.path;
  if (readme?.includes('/') && roots.size === 1) {
    const prefix = readme.slice(0, readme.indexOf('/') + 1);
    if (files.every(file => file.path.startsWith(prefix))) {
      for (const file of files) file.path = file.path.slice(prefix.length);
    }
  }
  validateSkillPackagePaths(files.map(file => file.path));
  return files;
}

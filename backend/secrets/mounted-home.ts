import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import { HttpError } from '../../util/errors.js';
import { join } from 'node:path';
import { credentialPath } from './policy.js';

/** One persistent HOME. Application startup never republishes credential files. */
export class MountedToolHomes {
  constructor(private root: string) {}
  private locations() { return { home: join(this.root, 'runtime/debug-homes') }; }
  async init() {
    const runtime = join(this.root, 'runtime');
    await mkdir(runtime, { recursive: true, mode: 0o755 });
    const parent = await lstat(runtime);
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('Unsafe credential directory');
    const home = this.locations().home;
    await mkdir(home, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const info = await lstat(home);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe credential directory');
    await chmod(home, 0o700);
  }
  async hasFile(path: string) {
    let target = this.locations().home;
    try {
      for (const part of credentialPath(path).split('/')) {
        const parent = await lstat(target);
        if (!parent.isDirectory() || parent.isSymbolicLink()) return false;
        target = join(target, part);
      }
      const info = await lstat(target);
      return info.isFile() && !info.isSymbolicLink();
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }
  async read(path: string, maxBytes: number) {
    if (!await this.hasFile(path)) return undefined;
    const file = await open(join(this.locations().home, credentialPath(path)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!file) return undefined;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxBytes) throw new HttpError(503, '原生凭据文件不可用');
      const bytes = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== info.size) throw new HttpError(503, '原生凭据文件正在更新');
      return bytes.subarray(0, length);
    } finally {
      await file.close();
    }
  }
}

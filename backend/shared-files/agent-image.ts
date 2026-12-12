import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { AgentImageRef } from '../../protocol/agent-builder.js';

const sha256 = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const invalid = () => new Error('Agent Image 制品摘要或引擎版本不匹配');

async function blob(registry: string, digest: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw invalid();
  const path = join(registry, 'blobs', digest);
  if (!(await lstat(path)).isFile()) throw invalid();
  return path;
}

/** Only the protected publisher's local registry is trusted. Never follow a URL from a receipt. */
export async function verifyAgentImage(registry: string, mount: string, revision?: string, pinned?: AgentImageRef) {
  const mounted = await readFile(join(mount, 'engine-layer.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (revision !== undefined && !/^[a-f0-9]{64}$/.test(revision)) throw invalid();
  const receipt = revision ? join(registry, 'agent-images', 'sha256:' + revision)
    : join(registry, 'mounts', basename(mount));
  const raw = await readFile(receipt, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!mounted && !pinned && raw === undefined) return; // Legacy combined Harness.
  if (!mounted || !raw) throw invalid();
  const ref: AgentImageRef = JSON.parse(raw);
  if (ref.registry !== 'file:./layers' || ref.repository !== 'agent-images' || !/^sha256:[a-f0-9]{64}$/.test(ref.revision)
      || revision && ref.revision !== 'sha256:' + revision || ref.engineDigest !== sha256(mounted)
      || pinned && (ref.digest !== pinned.digest || ref.engineDigest !== pinned.engineDigest || ref.revision !== pinned.revision))
    throw invalid();
  const original = await readFile(await blob(registry, ref.revision));
  if (sha256(original) !== ref.revision) throw invalid();
  const manifest = await readFile(await blob(registry, ref.digest));
  const platform = await readFile(await blob(registry, ref.engineDigest));
  if (!platform.equals(mounted) || sha256(manifest) !== ref.digest) throw invalid();
  const app = JSON.parse(manifest.toString()), engine = JSON.parse(mounted.toString());
  if (app.schemaVersion !== 1 || app.releaseDigest !== ref.revision || app.engines || engine.schemaVersion !== 1
      || engine.platform !== 'linux-x64' || !Array.isArray(engine.engines)) throw invalid();
  const required = new Map(Object.entries(app.requires.engines));
  for (const entry of engine.engines) {
    if (typeof entry.version !== 'string' || required.get(entry.id) !== entry.version || !required.delete(entry.id)) throw invalid();
  }
  if (required.size || !engine.engines.length) throw invalid();
  // Stream archives only at staged selection, never on profile/list reads.
  for (const digest of [app.payloadDigest, engine.payloadDigest]) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(await blob(registry, digest))) hash.update(chunk);
    if ('sha256:' + hash.digest('hex') !== digest) throw invalid();
  }
  return ref;
}

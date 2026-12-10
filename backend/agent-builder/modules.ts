import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { z } from 'zod';
import { HttpError } from '../../util/errors.js';

const exec = promisify(execFile);
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const moduleType = 'application/vnd.cocell.agent.module.v1';
const maxManifest = 64 * 1024;
const maxLayer = 4 * 1024 ** 2;
const maxLayers = 12 * 1024 ** 2;
const sha256 = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const reference = /^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[a-f0-9]{64}$/;
const moduleImport = z.object({
  alias: z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  source: z.string().max(512).regex(reference),
}).strict();
export type ModuleImport = z.infer<typeof moduleImport>;
export type FrozenModule = ModuleImport & { manifest: string; layer: string };
export type ModuleSources = {
  registries: readonly string[];
  ociLayout?: string;
  read?: (source: string, kind: 'manifest' | 'blob', limit: number, signal: AbortSignal) => Promise<Buffer>;
};
const artifact = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.literal(manifestType),
  artifactType: z.literal(moduleType),
  layers: z.tuple([z.object({ mediaType: z.literal(moduleType + '.tar'), digest: sha256,
    size: z.number().int().positive().max(maxLayer) })]),
});

export function parseModuleImports(contents: string | undefined): ModuleImport[] {
  if (contents === undefined) return [];
  try {
    const imports = z.array(moduleImport).min(1).max(8).parse(parse(contents, { maxAliasCount: 0 }));
    if (imports[0].alias !== 'cocell' || imports.some(entry => entry.alias === 'draft') ||
        new Set(imports.map(entry => entry.alias)).size !== imports.length) throw new Error();
    return imports;
  } catch {
    throw new HttpError(422, 'imports.yaml 需要按顺序列出带唯一 alias 和 OCI digest source 的模块，首项 alias 必须为 cocell');
  }
}

export async function resolveModules(imports: ModuleImport[], options?: ModuleSources): Promise<FrozenModule[]> {
  const frozen: FrozenModule[] = [];
  const signal = AbortSignal.timeout(60_000);
  let size = 0;
  for (const entry of imports) {
    const { source, alias } = entry;
    const registry = source.split('/')[0];
    const plainHttp = options?.registries.includes('http://' + registry);
    if (!options || (!plainHttp && !options.registries.includes(registry))) throw new Error('Module registry is not configured: ' + alias);
    const read = async (kind: 'manifest' | 'blob', ref: string, limit: number) => {
      try {
        if (options.read) return await options.read(ref, kind, limit, signal);
        const target = options.ociLayout ? options.ociLayout + '@' + ref.split('@')[1] : ref;
        const transport = options.ociLayout ? ['--oci-layout'] : plainHttp ? ['--plain-http'] : [];
        const { stdout } = await exec('oras', [kind, 'fetch', '--output', '-', ...transport,
          '--', target], { encoding: 'buffer', maxBuffer: limit, signal, killSignal: 'SIGKILL' });
        return stdout;
      } catch {
        // The client may include scoped registry credentials or redirect URLs in stderr.
        throw new Error('Unable to fetch OCI ' + kind + ' for module ' + alias);
      }
    };
    const raw = await read('manifest', source, maxManifest);
    if (raw.length > maxManifest || digest(raw) !== source.split('@')[1]) throw new Error('Module manifest digest mismatch: ' + alias);
    let json: unknown;
    try { json = JSON.parse(raw.toString('utf8')); }
    catch { throw new Error('Invalid OCI module manifest: ' + alias); }
    const parsed = artifact.safeParse(json);
    if (!parsed.success) throw new Error('Unsupported OCI module artifact: ' + alias);
    const [descriptor] = parsed.data.layers;
    size += descriptor.size;
    if (size > maxLayers) throw new Error('OCI module imports exceed 12 MiB');
    const layer = await read('blob', source.split('@')[0] + '@' + descriptor.digest, descriptor.size);
    if (layer.length !== descriptor.size || digest(layer) !== descriptor.digest) throw new Error('Module layer digest mismatch: ' + alias);
    frozen.push({ ...entry, manifest: raw.toString('base64'), layer: layer.toString('base64') });
  }
  return frozen;
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { freezeDraftFiles } from './drafts.js';
import { parseModuleImports, resolveModules } from './modules.js';

const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const layer = Buffer.from('module fixture');
const manifest = Buffer.from(JSON.stringify({
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  artifactType: 'application/vnd.cocell.agent.module.v1',
  layers: [{ mediaType: 'application/vnd.cocell.agent.module.v1.tar', digest: digest(layer), size: layer.length }],
}));
const platform = 'registry.example/modules/cocell@' + digest(manifest);
const business = 'registry.example/modules/business@' + digest(manifest);
const imports = '- alias: cocell\n  source: ' + platform + '\n- alias: team\n  source: ' + business + '\n';

test('the editable Draft preserves ordered, digest-only imports', () => {
  assert.deepEqual(JSON.parse(freezeDraftFiles({ 'imports.yaml': imports }).toString()), { 'imports.yaml': imports });
  assert.deepEqual(parseModuleImports(imports), [{ alias: 'cocell', source: platform }, { alias: 'team', source: business }]);
  assert.deepEqual(parseModuleImports(undefined), []);
  for (const bad of [
    imports.replace(platform, 'registry.example/modules/cocell:latest'),
    imports.replace('alias: team', 'alias: cocell'),
    imports.replace('alias: team', 'alias: draft'),
    imports.replace('alias: cocell', 'alias: platform'),
    imports.replace('registry.example/modules/cocell', 'registry.example/modules/../cocell'),
  ]) assert.throws(() => parseModuleImports(bad));
});

test('module sources must use the configured registry and match both OCI digests', async () => {
  const read = async (_source: string, kind: 'manifest' | 'blob') => kind === 'manifest' ? manifest : layer;
  const options = { registries: ['registry.example'], read };
  const [frozen] = await resolveModules(parseModuleImports(imports), options);
  assert.equal(frozen.source, platform);
  assert.deepEqual(Buffer.from(frozen.layer, 'base64'), layer);
  await assert.rejects(resolveModules(parseModuleImports(imports), { ...options, registries: [] }), /registry/i);
  assert.equal((await resolveModules(parseModuleImports(imports), { ...options, registries: ['http://registry.example'] })).length, 2);
  await assert.rejects(resolveModules(parseModuleImports(imports), { ...options,
    read: async () => layer }), /manifest.*digest/i);
  await assert.rejects(resolveModules(parseModuleImports(imports), { ...options,
    read: async (source, kind) => kind === 'blob' ? Buffer.alloc(layer.length) : read(source, kind) }), /layer.*digest/i);
});

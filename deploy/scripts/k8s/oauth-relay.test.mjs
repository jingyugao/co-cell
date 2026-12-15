import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments } from 'yaml';

const chart = fileURLToPath(new URL('../../helm/co-cell/', import.meta.url));
const enabled = ['oauthRelay.enabled=true', 'oauthRelay.socketHostPath=/sockets',
  'oauthRelay.larkPackageVersion=' + 'a'.repeat(64), 'oauthRelay.meeglePackageVersion=' + 'b'.repeat(64)];
function render(...overrides) {
  const values = ['cellbox.runtimeNamespace=boxes', 'sharedDirectory.enabled=true',
    'sharedDirectory.nodeName=node', 'sharedDirectory.hostPath=/shared', ...overrides];
  const args = ['template', 'test', chart, '-f', chart + 'values-k3s.example.yaml', '--set', values.join(',')];
  const docs = parseAllDocuments(execFileSync('helm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const deployments = docs.map(d => d.toJS()).filter(d => d?.kind === 'Deployment');
  const spec = name => deployments.find(d => d.metadata.name === name)?.spec;
  return { api: spec('test-co-cell').template.spec, gateway: spec('test-co-cell-cli-gateway') };
}

test('a single CLI Gateway Pod keeps identities, sockets and temporary files separate', () => {
  const off = render();
  assert.equal(off.gateway, undefined);
  assert.equal(off.api.containers.length, 1);
  assert.ok(!/COCELL_OAUTH_|COCELL_CLI_GATEWAY/.test(JSON.stringify(off.api)));

  const id = '4b147a56-3701-46e7-8f91-301a7fe5da1c';
  const { api, gateway } = render(...enabled, 'oauthRelay.projectIds[0]=' + id);
  const pod = gateway.template.spec;
  assert.equal(api.containers.length, 1);
  assert.equal(gateway.replicas, 1);
  assert.equal(gateway.strategy.type, 'Recreate');
  assert.deepEqual(pod.nodeSelector, api.nodeSelector);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  assert.equal(pod.securityContext.runAsUser, 1000);
  assert.equal(pod.containers.length, 2);
  const [main] = api.containers;
  assert.equal(main.env.find(e => e.name === 'COCELL_CLI_GATEWAY_DIR').value, '/run/cocell-cli');
  assert.equal(main.env.find(e => e.name === 'COCELL_OAUTH_PROJECT_IDS').value, id);
  assert.ok(!main.env.some(e => e.name === 'COCELL_OAUTH_ALL_PROJECTS'));
  assert.equal(main.env.find(e => e.name === 'COCELL_OAUTH_LARK_PACKAGE').value, 'a'.repeat(64));
  assert.equal(main.env.find(e => e.name === 'COCELL_OAUTH_MEEGLE_PACKAGE').value, 'b'.repeat(64));

  for (const tool of ['lark-cli', 'meegle']) {
    const runner = pod.containers.find(c => c.name === tool);
    assert.equal(runner.image, main.image);
    assert.equal(runner.command.at(-1), tool);
    assert.equal(runner.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(runner.securityContext.capabilities.drop, ['ALL']);
    assert.ok(!runner.env && !runner.envFrom && !runner.ports);
    const homes = tool === 'meegle' ? ['.meegle'] : ['.lark-cli', '.local/share/lark-cli'];
    assert.deepEqual(runner.volumeMounts.map(v => v.mountPath).sort(),
      ['/tmp', '/run/cocell-oauth', ...homes.map(dir => '/home/debug/' + dir)].sort());
    for (const dir of homes) assert.equal(runner.volumeMounts.find(v => v.mountPath === '/home/debug/' + dir).subPath,
      'runtime/debug-homes/' + dir);
    assert.ok(pod.volumes.find(v => v.name === tool + '-tmp').emptyDir);
    assert.equal(runner.volumeMounts.find(v => v.mountPath === '/tmp').name, tool + '-tmp');
    assert.equal(runner.volumeMounts.find(v => v.mountPath === '/run/cocell-oauth').name, tool + '-socket');
    const client = main.volumeMounts.find(v => v.mountPath === '/run/cocell-cli/' + tool);
    assert.equal(client.readOnly, true);
    assert.equal(client.name, tool + '-socket');
    for (const spec of [api, pod]) assert.deepEqual(spec.volumes.find(v => v.name === client.name).hostPath,
      { path: '/sockets/' + tool, type: 'Directory' });
  }
});

test('Meegle login hostname and Gateway image digest only affect the Gateway', () => {
  const key = 'oauthRelay.meegleAuthHostname=';
  const hostname = 'cli-' + 'a'.repeat(59);
  assert.deepEqual(render(key + hostname), render());
  const before = render(...enabled);
  const digest = 'sha256:' + 'c'.repeat(64);
  const after = render(...enabled, key + hostname, 'oauthRelay.gatewayImageDigest=' + digest);
  assert.equal(before.gateway.template.spec.hostname, undefined);
  assert.equal(after.gateway.template.spec.hostname, hostname);
  assert.ok(after.gateway.template.spec.containers.every(c => c.image.endsWith('@' + digest)));
  assert.deepEqual(after.api, before.api);
  for (const invalid of [hostname + 'x', 'MixedCase', 'a.b', '-bad', 'bad-', 'localhost', 'test-co-cell']) {
    assert.throws(() => render(...enabled, key + invalid), /meegleAuthHostname/);
  }
});

test('the Gateway requires reviewed packages and a private socket directory outside Box mounts', () => {
  assert.throws(() => render(...enabled, 'oauthRelay.larkPackageVersion='), /Set oauthRelay.larkPackageVersion/);
  assert.throws(() => render(...enabled, 'cellbox.runtimeNamespace='), /requires managed Cellbox/);
  assert.throws(() => render(...enabled, 'oauthRelay.allProjects=true', 'oauthRelay.projectIds[0]=4b147a56-3701-46e7-8f91-301a7fe5da1c'),
    /Choose oauthRelay/);
  for (const path of ['', '/', '/shared', '/shared/private', '/tmp/../shared', '/published/sockets', 'relative']) {
    assert.throws(() => render(...enabled, 'sharedDirectory.publisherHostPath=/published', 'oauthRelay.socketHostPath=' + path),
      /socketHostPath/);
  }
});

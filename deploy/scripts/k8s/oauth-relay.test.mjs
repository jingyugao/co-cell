import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const chart = fileURLToPath(new URL('../../helm/co-cell/', import.meta.url));
const versions = ['oauthRelay.larkPackageVersion=' + 'a'.repeat(64), 'oauthRelay.meeglePackageVersion=' + 'b'.repeat(64)];
function render(...overrides) {
  const values = ['cellbox.runtimeNamespace=boxes', 'sharedDirectory.enabled=true',
    'sharedDirectory.nodeName=node', 'sharedDirectory.hostPath=/shared', ...overrides];
  const args = ['template', 'test', chart, '-f', chart + 'values-k3s.example.yaml',
    '--show-only', 'templates/deployment.yaml', '--set', values.join(',')];
  return parse(execFileSync('helm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).spec.template.spec;
}

test('OAuth relay stays off by default and gets only its private mounts when enabled', () => {
  const off = render();
  assert.equal(off.containers.length, 1);
  assert.ok(!JSON.stringify(off).includes('COCELL_OAUTH_'));

  const id = '4b147a56-3701-46e7-8f91-301a7fe5da1c';
  const pod = render('oauthRelay.enabled=true', 'oauthRelay.projectIds[0]=' + id, ...versions);
  const [api, relay] = pod.containers;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.securityContext.runAsUser, 1000);
  assert.equal(relay.image, api.image);
  assert.equal(relay.securityContext.readOnlyRootFilesystem, true);
  assert.deepEqual(relay.securityContext.capabilities.drop, ['ALL']);
  assert.ok(!relay.env && !relay.envFrom && !relay.ports);
  assert.deepEqual(relay.volumeMounts.map(v => v.subPath ?? v.name).sort(), [
    'oauth-socket', 'oauth-tmp', 'runtime/debug-homes/.lark-cli',
    'runtime/debug-homes/.local/share/lark-cli', 'runtime/debug-homes/.meegle',
  ]);
  for (const name of ['oauth-socket', 'oauth-tmp']) assert.ok(pod.volumes.find(v => v.name === name).emptyDir);
  assert.equal(api.volumeMounts.find(v => v.name === 'oauth-socket').readOnly, true);
  assert.equal(api.env.find(e => e.name === 'COCELL_OAUTH_PROJECT_IDS').value, id);
  assert.ok(!api.env.some(e => e.name === 'COCELL_OAUTH_ALL_PROJECTS'));
  assert.equal(api.env.find(e => e.name === 'COCELL_OAUTH_LARK_PACKAGE').value, 'a'.repeat(64));
  assert.equal(api.env.find(e => e.name === 'COCELL_OAUTH_MEEGLE_PACKAGE').value, 'b'.repeat(64));
  assert.throws(() => render('oauthRelay.enabled=true'), /Set oauthRelay.larkPackageVersion/);
  assert.throws(() => render('oauthRelay.enabled=true', 'cellbox.runtimeNamespace='), /requires managed Cellbox/);
  assert.throws(() => render('oauthRelay.enabled=true', 'oauthRelay.allProjects=true', 'oauthRelay.projectIds[0]=' + id),
    /Choose oauthRelay/);
});

test('Meegle uses the exact source hostname only when the OAuth relay is enabled', () => {
  const key = 'oauthRelay.meegleAuthHostname=';
  const enabled = ['oauthRelay.enabled=true', ...versions];
  const hostname = 'cli-' + 'a'.repeat(59);
  assert.deepEqual(render(key + hostname), render());
  const pod = render(...enabled);
  assert.equal(pod.hostname, undefined);
  assert.deepEqual(render(...enabled, key + hostname), { ...pod, hostname });
  for (const invalid of [hostname + 'x', 'MixedCase', 'a.b', '-bad', 'bad-', 'localhost', 'test-co-cell']) {
    assert.throws(() => render(...enabled, key + invalid), /meegleAuthHostname/);
  }
});

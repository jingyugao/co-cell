import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseToolCredential, runToolScript } from '../../backend/tools/credential-script.js';
import { nativeTools, registerNativeTool } from './native-tools.js';

const [fleet, oss] = nativeTools;

test('pilot Load scripts expose native names without displaying configuration', async () => {
  for (const [tool, config, expected] of [
    [fleet, 'current-context: beta\ncontexts:\n- name: alpha\n- name: beta\nusers:\n- name: private', ['alpha', 'beta']],
    [oss, '[default]\r\nregion=private\r\n[profile alpha]\r\n[profile beta]', ['default', 'alpha', 'beta']],
  ] as const) {
    const view = await parseToolCredential(tool.load.source, {
      path: tool.definition.credentialPath, content: Buffer.from(config).toString('base64'),
    });
    assert.deepEqual(view, { encoding: 'parsed', content: '[redacted]', names: expected });
  }
});

test('pilot selectors require an unambiguous leading identity and leave CLI operations to the native tool', async () => {
  for (const [tool, selector, overrides] of [
    [fleet, '--context', ['--kubeconfig=other', '--user', '--as-group', '-sURL', '-AsURL', '--client_key=x']],
    [oss, '--profile', ['--config-file=other', '--endpoint', '--mode=Anonymous', '-iID', '-reURL']],
  ] as const) {
    const decide = (args: string[]) => runToolScript(tool.permission.source, { args });
    const alpha = selector + '=alpha';
    if (selector === '--context') for (const output of ['-ojson', '-ojsonpath={.items}', '-nservices'])
      assert.deepEqual(await decide([alpha, 'get', 'pods', output]), { allow: true, credential: 'alpha' });
    for (const args of [[alpha, 'future-command', '--label', 'two words', ''], [selector, 'alpha', 'exec', 'pod', '--', 'echo', '--help']])
      assert.deepEqual(await decide(args), { allow: true, credential: 'alpha' });
    for (const args of [[], [selector], [selector + '='], ['--', alpha], ['--label', alpha], [alpha, alpha],
      [alpha, selector, 'beta'], ...overrides.map(flag => [alpha, 'list', flag, 'other'])])
      assert.equal(await decide(args), false, JSON.stringify(args));
  }
});

test('short boolean clusters cannot override the selected server or endpoint', async () => {
  for (const [tool, head, flags] of [
    [fleet, ['--context=alpha', 'logs'], ['-fsURL', '-psURL']],
    [oss, ['--profile=alpha', 'cp'], ['-ueURL', '-rucother']],
  ] as const) {
    for (const flag of flags)
      assert.equal(await runToolScript(tool.permission.source, { args: [...head, flag] }), false, flag);
    assert.deepEqual(await runToolScript(tool.permission.source, { args: [...head, '--future-switch=on'] }),
      { allow: true, credential: 'alpha' });
  }
});

test('registration can resume after one script was saved and never overwrites an existing tool', async () => {
  const definitions: unknown[] = [];
  const scripts = [{ ...fleet.load, id: 'saved' }];
  const json = async <T>(path: string, options?: RequestInit) => {
    assert.ok(['/api/tool-definitions', '/api/tool-scripts'].includes(path));
    const items = path.endsWith('scripts') ? scripts : definitions;
    if (!options) return items as T;
    assert.equal(options.method, 'POST');
    assert.ok(typeof options.body === 'string');
    const item = { ...JSON.parse(options.body), id: 'new' };
    items.push(item);
    return item as T;
  };
  const created = await registerNativeTool(json, fleet);
  assert.equal(created.credentialParseScriptId, 'saved');
  assert.equal(created.permissionScriptId, 'new');
  await assert.rejects(registerNativeTool(json, fleet), /already registered/);
  assert.equal(definitions.length, 1);
  assert.equal(scripts.length, 2);
});

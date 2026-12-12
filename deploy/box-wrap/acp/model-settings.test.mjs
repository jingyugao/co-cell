import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startClaudeAcpHost } from './server.mjs';

test('Claude runtime defaults come from settings and session overrides do not write them back', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-models-'));
  const cwd = join(root, 'workspace'), adapter = join(root, 'adapter.mjs'), calls = join(root, 'calls');
  await mkdir(cwd);
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(adapter, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const nativeId = '${randomUUID()}';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/set_config_option' && params.configId === 'model') {
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ model: params.value,
      alias: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL, endpoint: process.env.ANTHROPIC_BASE_URL,
      customOption: process.env.ANTHROPIC_CUSTOM_MODEL_OPTION }) + '\\n');
  }
  if (method === 'session/prompt') {
    const project = join(process.env.CLAUDE_CONFIG_DIR, 'projects', params.cwd?.replace(/[^a-zA-Z0-9]/g, '-') || ${JSON.stringify(cwd.replace(/[^a-zA-Z0-9]/g, '-'))});
    mkdirSync(project, { recursive: true });
    const path = join(project, nativeId + '.jsonl');
    const parentUuid = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').trim().split('\\n').at(-1)).uuid : undefined;
    appendFileSync(path, JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid, cwd: ${JSON.stringify(cwd)}, sessionId: nativeId,
      timestamp: new Date().toISOString(), message: { content: params.prompt[0].text } }) + '\\n');
  }
  const result = method === 'session/new' ? { sessionId: nativeId } : {};
  if (id) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`, { mode: 0o700 });
  for (const local of [true, false]) {
    const home = join(root, local ? 'host' : 'box'), config = join(home, 'claude');
    const settings = join(config, 'settings.json'), nativeState = join(home, 'acp');
    const explicit = { model: 'managed-model', env: { ANTHROPIC_BASE_URL: 'http://model.invalid',
      ANTHROPIC_MODEL: 'managed-model', ANTHROPIC_API_KEY: 'synthetic-managed-key' } };
    const fallback = local ? {} : { installedAgent: true, useRuntimeDefault: true };
    const localToken = local ? 'test-token'.repeat(4) : undefined;
    const previousConfig = process.env.CLAUDE_CONFIG_DIR;
    const previousEndpoint = process.env.ANTHROPIC_BASE_URL;
    const previousCustomOption = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
    await mkdir(config, { recursive: true });
    const raw = JSON.stringify({ model: 'unused-model', env: { ANTHROPIC_MODEL: 'sonnet', ANTHROPIC_DEFAULT_SONNET_MODEL: 'native-sonnet', ANTHROPIC_API_KEY: 'synthetic-native-key' } });
    await writeFile(settings, raw);
    if (local) {
      process.env.CLAUDE_CONFIG_DIR = config;
      process.env.ANTHROPIC_BASE_URL = 'http://host.invalid';
      delete process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
    }
    const host = await startClaudeAcpHost({ directory: nativeState, workspace: cwd, command: adapter, localToken, port: 0,
      agentModel: { endpoint: 'http://box.invalid', model: 'installed-model' } });
    try {
      const headers = { ...(localToken ? { authorization: 'Bearer ' + localToken } : {}), 'content-type': 'application/json' };
      const url = `http://127.0.0.1:${host.port}`;
      const id = randomUUID();
      const configured = await fetch(url + '/model-defaults', { headers });
      assert.equal(configured.status, 200);
      assert.deepEqual(await configured.json(), { model: 'sonnet', supportsPermissionModes: true });
      const use = async options => {
        const res = await fetch(`${url}/sessions/${id}/turns`, { method: 'POST', headers,
          body: JSON.stringify({ id: randomUUID(), cwd, prompt: 'fixture only', ...options }) });
        assert.equal(res.status, 200);
        const { turnId } = await res.json();
        await t.waitFor(async () => {
          const { turns } = await (await fetch(`${url}/sessions/${id}`, { headers })).json();
          assert.equal(turns.find(turn => turn.id === turnId)?.status, 'completed');
        });
      };
      await writeFile(calls, '');
      await use(fallback);
      await use(explicit);
      await use(fallback);
      assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n').map(JSON.parse), [
        { model: 'sonnet', alias: 'native-sonnet', endpoint: local ? 'http://host.invalid' : 'http://box.invalid', ...(!local && { customOption: 'sonnet' }) },
        { model: 'managed-model', endpoint: 'http://model.invalid', customOption: 'managed-model' },
        { model: 'sonnet', alias: 'native-sonnet', endpoint: local ? 'http://host.invalid' : 'http://box.invalid', ...(!local && { customOption: 'sonnet' }) },
      ]);
      assert.equal(await readFile(settings, 'utf8'), raw);
      await rm(settings);
      assert.deepEqual(await (await fetch(url + '/model-defaults', { headers })).json(), { supportsPermissionModes: true });
    } finally {
      await host.close();
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfig;
      if (previousEndpoint === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = previousEndpoint;
      if (previousCustomOption === undefined) delete process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
      else process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = previousCustomOption;
    }
  }
});

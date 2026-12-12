import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Codex, CodexAppServerClient, type Thread } from '../../packages/agentcore/src/index.mjs';
import { DirectModelProvider } from './direct-provider.js';
import packageConfig from '../../package.json' with { type: 'json' };
import type { ModelService } from './service.js';
import type { Session } from '../../protocol/types.js';

// Exercise the pinned App Server's real resume behavior. Only the remote
// model is replaced with a loopback Responses peer using synthetic credentials.
test('native threads keep their provider and require an explicit new thread for channel changes', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'cocell-direct-native-'));
  const requests: Array<{ path: string; key?: string; input: string }> = [];
  const modelRequests: Array<{ path: string; key?: string }> = [];
  const upstream = createServer(async (req, res) => {
    if (req.method === 'GET' && /^\/(?:a|b)\/v1\/models\?/.test(req.url ?? '')) {
      modelRequests.push({ path: req.url!, key: req.headers.authorization });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Model listing is unavailable' }));
      return;
    }
    let input = ''; for await (const chunk of req) input += chunk;
    requests.push({ path: req.url!, key: req.headers.authorization, input });
    const text = req.url?.startsWith('/b/') ? 'channel B answer' : 'channel A answer';
    const item = { id: `msg_${requests.length}`, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', annotations: [], text }] };
    const response = { id: `resp_${requests.length}`, object: 'response', created_at: 1, status: 'completed', model: 'gpt-6-sol',
      output: [item], usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1,
        output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }]) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  let channel = 'a';
  let key = 'key-a';
  const service = { selection: async () => ({ model: 'gpt-6-sol', modelEntryId: channel, channelId: channel,
    endpoint: `${upstreamUrl}/${channel}/v1`, apiKey: key }) } as unknown as ModelService;
  const provider = new DirectModelProvider(service);
  let client: CodexAppServerClient | undefined;
  let codex: Codex | undefined;
  try {
    client = await CodexAppServerClient.spawn({ command: resolve('node_modules/.bin/codex'), args: ['app-server'], cwd: home,
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, NO_PROXY: '127.0.0.1,localhost' } });
    codex = new Codex({ appServerClient: client });
    const common = { workingDirectory: home, sandboxMode: 'read-only' as const, approvalPolicy: 'never' as const, webSearchMode: 'disabled' as const };
    const collect = async (thread: Thread, prompt: string) => {
      const events = [];
      for await (const event of (await thread.runStreamed(prompt)).events) events.push(event);
      assert.equal(events.at(-1)?.type, 'turn.completed', JSON.stringify(events.at(-1)));
      return thread.id!;
    };
    const legacyOptions = { ...common, model: 'gpt-6-sol', modelProvider: 'legacy', providerConfig: {
      'model_providers.legacy': { name: 'legacy', base_url: `${upstreamUrl}/a/v1`, wire_api: 'responses', experimental_bearer_token: 'key-a', supports_websockets: false },
    } };
    const legacy = await collect(codex.startThread(legacyOptions), 'Remember the legacy message.');
    const session = { id: '11111111-1111-4111-8111-111111111111', settings: { model: 'gpt-6-sol' } } as Session;
    const options = () => provider.threadOptions(session, undefined, async (id, credential) => {
      const path = join(home, id);
      await writeFile(path, credential + '\n', { mode: 0o600 });
      return path;
    });
    const conflict = async (threadId: string, actualProvider: string, selected: Awaited<ReturnType<typeof options>>) => {
      const thread = codex!.resumeThread(threadId, { ...common, ...selected });
      const before = requests.length;
      await assert.rejects(collect(thread, 'Blocked message.'), { code: 'CODEX_THREAD_PROVIDER_MISMATCH',
        threadId, expectedProvider: selected.modelProvider!, actualProvider });
      assert.equal(thread.id, threadId);
      assert.equal(requests.length, before);
    };
    const providerA = await options();
    await conflict(legacy, 'legacy', providerA);
    assert.equal(await collect(codex.resumeThread(legacy, legacyOptions), 'Continue the legacy thread.'), legacy);
    const direct = await collect(codex.startThread({ ...common, ...providerA }), 'First message on A.');
    assert.notEqual(direct, legacy);
    assert.equal(await collect(codex.resumeThread(direct, { ...common, ...providerA }), 'Continue on A.'), direct);
    channel = 'b';
    key = 'key-b';
    const providerB = await options();
    await conflict(direct, providerA.modelProvider!, providerB);
    const changed = await collect(codex.startThread({ ...common, ...providerB }), 'First message on B.');
    assert.notEqual(changed, direct);
    key = 'rotated-key-b';
    const rotatedProvider = await options();
    await conflict(changed, providerB.modelProvider!, rotatedProvider);
    const rotated = await collect(codex.startThread({ ...common, ...rotatedProvider }), 'First message after key rotation.');
    assert.notEqual(rotated, changed);
    await codex.close(); await client.close();
    client = await CodexAppServerClient.spawn({ command: resolve('node_modules/.bin/codex'), args: ['app-server'], cwd: home,
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, NO_PROXY: '127.0.0.1,localhost' } });
    codex = new Codex({ appServerClient: client });
    const restored = await collect(codex.resumeThread(rotated, { ...common, ...rotatedProvider }), 'After restart.');
    assert.equal(restored, rotated, 'a restored direct thread must retain its conversation');
    assert.deepEqual(requests.map(request => [request.path, request.key]), [
      ['/a/v1/responses', 'Bearer key-a'], ['/a/v1/responses', 'Bearer key-a'], ['/a/v1/responses', 'Bearer key-a'],
      ['/a/v1/responses', 'Bearer key-a'], ['/b/v1/responses', 'Bearer key-b'],
      ['/b/v1/responses', 'Bearer rotated-key-b'], ['/b/v1/responses', 'Bearer rotated-key-b'],
    ]);
    assert.ok(modelRequests.length > 0);
    for (const request of modelRequests) {
      const url = new URL(request.path, upstreamUrl);
      assert.match(url.pathname, /^\/(?:a|b)\/v1\/models$/);
      assert.equal(url.searchParams.get('client_version'), packageConfig.dependencies['@openai/codex']);
      assert.ok(request.path.startsWith('/a/') ? request.key === 'Bearer key-a'
        : request.key === 'Bearer key-b' || request.key === 'Bearer rotated-key-b');
    }
    assert.match(requests[1].input, /Remember the legacy message/);
    assert.match(requests[3].input, /First message on A/);
    assert.match(requests[6].input, /First message after key rotation/);
    assert.doesNotMatch(requests[6].input, /Remember the legacy message|First message on [AB]/);
  } finally {
    await codex?.close(); await client?.close();
    await new Promise<void>(done => { upstream.closeAllConnections(); upstream.close(() => done()); });
    await rm(home, { recursive: true, force: true });
  }
});

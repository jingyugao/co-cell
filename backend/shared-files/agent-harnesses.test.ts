import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { discoverModelNames } from '../models/service.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { HttpError } from '../../util/errors.js';
import { AgentHarnessCredentials, harnessKinds } from './agent-harnesses.js';

function fixture(t: TestContext, models: string[] = []) {
  const discover = t.mock.fn<typeof discoverModelNames>(async () => models);
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 9).toString('base64')), discover);
  const previous = credentials.configure({
    codex: { endpoint: 'https://models.example/codex/v1', model: 'codex-default', credential: 'fixture-codex-key' },
    'claude-code': { endpoint: 'https://models.example/claude', model: 'claude-default', credential: 'fixture-claude-key', authMode: 'bearer' },
  });
  return { credentials, previous, discover };
}

test('Codex discovers the full OpenAI-compatible model list in sorted order', async t => {
  const models = ['vendor/z:preview', 'text-embedding-3-large', 'A-model',
    ...Array.from({ length: 501 }, (_, index) => `vendor/model-${index}`)];
  const { credentials, previous, discover } = fixture(t, models);
  const result = await credentials.discoverModels('codex', {
    endpoint: 'https://models.example/new/v1/responses/', credential: '  ', authMode: 'api-key',
  }, previous);

  assert.deepEqual(result, [...models].sort());
  assert.deepEqual(discover.mock.calls.map(call => call.arguments), [
    ['https://models.example/new/v1', 'responses', 'fixture-codex-key', undefined],
  ]);
});

test('Claude uses its own saved key and allows overriding its Anthropic auth mode', async t => {
  const { credentials, previous, discover } = fixture(t);
  const endpoint = 'https://models.example/new/v1/messages/';
  await credentials.discoverModels('claude-code', { endpoint }, previous);
  await credentials.discoverModels('claude-code', { endpoint, credential: '', authMode: 'api-key' }, previous);
  await credentials.discoverModels('claude-code', { endpoint }, { harnesses: { codex: previous.harnesses.codex } });

  assert.deepEqual(discover.mock.calls.map(call => call.arguments), [
    ['https://models.example/new', 'anthropic-messages', 'fixture-claude-key', 'bearer'],
    ['https://models.example/new', 'anthropic-messages', 'fixture-claude-key', 'api-key'],
    ['https://models.example/new', 'anthropic-messages', '', undefined],
  ]);
});

test('explicit null bypasses saved credentials for both kinds', async t => {
  const { credentials, previous, discover } = fixture(t);
  await credentials.discoverModels('codex', { endpoint: 'https://models.example/v1', credential: null }, previous);
  await credentials.discoverModels('claude-code', { endpoint: 'https://other.example/v1', credential: null }, previous);

  assert.deepEqual(discover.mock.calls.map(call => call.arguments), [
    ['https://models.example/v1', 'responses', '', undefined],
    ['https://other.example', 'anthropic-messages', '', 'bearer'],
  ]);
});

test('changing origins requires a replacement or explicit clearing of the selected kind’s saved key', async t => {
  const { credentials, previous, discover } = fixture(t);
  const endpoint = 'https://other.example/proxy/v1';
  for (const kind of harnessKinds) {
    for (const credential of [undefined, '', '  ']) {
      await assert.rejects(async () => credentials.discoverModels(kind, { endpoint, credential }, previous),
        (error: unknown) => error instanceof HttpError && error.status === 400 && /Endpoint 来源已变更/.test(error.message));
    }
  }
  assert.equal(discover.mock.callCount(), 0);

  await credentials.discoverModels('codex', { endpoint, credential: 'fixture-replacement' }, previous);
  assert.deepEqual(discover.mock.calls.map(call => call.arguments), [
    ['https://other.example/proxy/v1', 'responses', 'fixture-replacement', undefined],
  ]);
});

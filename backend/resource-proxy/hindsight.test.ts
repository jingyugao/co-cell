import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHindsight, hindsightManagedArgs } from '../../deploy/box-wrap/hindsight-http.mjs';
import type { ToolAuthorization } from '../../protocol/secret-types.js';
import { hindsightRequest } from './hindsight.js';

const args = ['memory', 'recall', 'fixture-bank', 'example query', '--budget', 'low', '--max-tokens', '120'];
const auth: ToolAuthorization = {
  tool: 'hindsight', args, home: '/home/debug', path: '.hindsight/config',
  execution: { executable: 'hindsight', args: [], env: {}, timeoutMs: 30000 },
};
const config = 'api_url = "http://example.invalid:8888"\napi_key = "fixture-key"\n';
const homes = { read: async (path: string) => { assert.equal(path, auth.path); return Buffer.from(config); } };

test('authorized recall uses the configured origin, native defaults and only native display fields', async () => {
  const plain = await hindsightRequest(auth, homes);
  assert.equal(plain.url.href, 'http://example.invalid:8888/v1/default/banks/fixture-bank/memories/recall');
  assert.deepEqual(plain.headers, { authorization: 'Bearer fixture-key' });
  assert.deepEqual(JSON.parse(plain.body), { budget: 'low', query: 'example query', max_tokens: 120, tags_match: 'any',
    trace: false, types: ['world', 'experience', 'observation'] });
  const original = [...args, '--fact-type', 'world,experience', '--prefer-observations'];
  assert.deepEqual(hindsightManagedArgs(original), original);
  const request = await hindsightRequest({ ...auth, args: original }, homes);
  assert.deepEqual(JSON.parse(request.body), { ...JSON.parse(plain.body), types: ['world', 'experience'], prefer_observations: true });
  const visible = request.select({ trace: 'hidden', results: [
    { type: 'world', text: 'Example', document_id: 'doc', context: 'fixture', occurred_start: 'start', occurred_end: 'end',
      tags: ['hidden'], metadata: { secret: 'hidden' } }, { type: 'experience', text: 'Example 2' },
  ] });
  assert.doesNotMatch(JSON.stringify(visible), /hidden/);
  assert.equal(formatHindsight(visible), '\n━━━ Search Results (2) ━━━\n\n  Result #1\n[WORLD]\n  Example\n  context: fixture\n  date: start - end\n  document: doc\n\n  Result #2\n[EXPERIENCE]\n  Example 2\n\n');
  assert.equal(formatHindsight(request.select({ results: [] })), '\n━━━ Search Results (0) ━━━\n\n  No results found.\n');
  assert.throws(() => request.select({ results: [{ text: 'missing type' }] }));
});

test('unrecognized commands and identity overrides never read the managed credential', async () => {
  let reads = 0;
  const unused = { read: async () => { reads++; return undefined; } };
  for (const input of [
    ['document', 'get', 'fixture-bank', 'doc'], [...args, '--output', 'json'], [...args, '--max-tokens', '12'],
    [...args, '--profile', 'other'], [...args, '--tags', 'foo'], [...args, '--fact-type', 'unsupported'],
    ['memory', 'recall', '../other', ...args.slice(3)],
  ]) {
    assert.equal(hindsightManagedArgs(input), undefined);
    await assert.rejects(hindsightRequest({ ...auth, args: input }, unused), /不支持/);
  }
  await assert.rejects(hindsightRequest({ ...auth, path: '.other' }, unused), /配置不可用/);
  await assert.rejects(hindsightRequest({ ...auth, execution: { ...auth.execution, env: { HINDSIGHT_PROFILE: 'other' } } }, unused), /配置不可用/);
  assert.equal(reads, 0);
});

test('malformed native Hindsight configuration cannot change request routing or leak its text', async () => {
  for (const content of [config + config, config.replace('example.invalid', 'user:fixture-key@example.invalid'),
    config.replace('8888', '8888?api_key=fixture-key'), config.replace('fixture-key', 'fixture-key\\ninvalid'), 'api_key = "fixture-key"']) {
    await assert.rejects(hindsightRequest(auth, { read: async () => Buffer.from(content) }), { message: 'Hindsight 原生配置不可用' });
  }
});

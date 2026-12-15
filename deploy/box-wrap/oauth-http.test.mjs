import assert from 'node:assert/strict';
import test from 'node:test';
import { managedOAuthArgs } from './oauth-http.mjs';

const docs = ['docs', '+fetch', '--as', 'user', '--doc', 'Doc123'];
const sheets = ['sheets', '+read', '--as', 'user', '--spreadsheet-token', 'Book123'];
const get = ['workitem', 'get', '--project-key', 'demo-1', '--work-item-id', '9007199254740993'];

test('native reads retain their exact argv for the permission script and CLI, including large IDs', () => {
  for (const args of [
    docs, [...docs, '--format', 'json'],
    ['docs', '+fetch', '--doc', 'https://demo.feishu.cn/wiki/Doc123', '--as=user', '--doc-format', 'markdown', '--json'],
    [...sheets, '--range', 'abc!A1:B10'],
    ['sheets', '+read', '--url', 'https://demo.larksuite.com/sheets/Book123', '--sheet-id', 'abc', '--range', 'C2', '--as', 'user'],
  ]) assert.equal(managedOAuthArgs('lark-cli', args), args);
  for (const args of [get, [...get, '--fields', '["description"]', '--format', 'json'],
    [...get, '--select', 'work_item_attribute.work_item_id,work_item_attribute.owned_project.key']])
    assert.equal(managedOAuthArgs('meegle', args), args);
});

test('the relay only accepts explicit Lark user reads with a single unambiguous resource', () => {
  for (const args of [
    ['docs', '+fetch', '--doc', 'Doc123'], ['docs', '+fetch', '--as', 'bot', '--doc', 'Doc123'],
    [...docs, '--as', 'user'], [...docs, '--as=bot'], [...docs, '--jq', '.'], [...docs, '--output', '/tmp/out'],
    [...docs, '--json', '--format', 'json'], [...docs, '--json=false'], [...docs, '--'], [...docs, 'extra'],
    ...['@file', '../path', 'https://demo.feishu.cn.evil.test/docx/Doc123', 'https://user@demo.feishu.cn/docx/Doc123',
      'https://demo.feishu.cn/docx/../Doc123', 'https://demo.feishu.cn/docx/Doc123?next=x', 'Doc123\n'].map(id => [...docs.slice(0, -1), id]),
    sheets, [...sheets, '--range', 'A1:B2'], [...sheets, '--range', 'abc!A1', '--sheet-id', 'other'],
    [...sheets, '--range', 'abc!A1', '--url', 'https://demo.feishu.cn/sheets/Book123'],
    [...sheets, '--range', 'abc!A1/../path'], ['sheets', '+write', ...sheets.slice(2)],
  ]) assert.equal(managedOAuthArgs('lark-cli', args), undefined);
});

test('Meegle workitem get cannot change login, endpoint, request body or command', () => {
  for (const args of [
    [...get, '--profile', 'another'], [...get, '--endpoint', 'https://example.org'], [...get, '--format', 'csv'],
    [...get, '--fields', '@private'], [...get, '--fields', '[{"name":"description"}]'],
    [...get, '--select', 'name', '--fields', '["description"]'], [...get, '--select', '../file'],
    [...get, '--work-item-id', '2'], [...get.slice(0, -1), '--help'], ['workitem', 'get'],
    ['workitem', 'query', '--project-key', 'demo', '--mql', 'SELECT id'], docs,
  ]) assert.equal(managedOAuthArgs('meegle', args), undefined);
  assert.equal(managedOAuthArgs('meegle-http', get), undefined);
});

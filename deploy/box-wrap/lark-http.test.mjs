import assert from 'node:assert/strict';
import test from 'node:test';
import { larkReadPath, larkReadUsage, meegleReadPath, meegleReadUsage } from './lark-http.mjs';

test('Lark typed flags override JSON, keep IDs lossless and encode paging and query values exactly once', () => {
  for (const [args, path] of [
    [['wiki', 'spaces', 'get_node', '--params', '{"token":"old","obj_type":"docx"}', '--token', 'wiki123'],
      '/wiki/v2/spaces/get_node?token=wiki123&obj_type=docx'],
    [['wiki', 'spaces', 'get', '--space-id', '9007199254740993', '--lang', 'zh-HK'],
      '/wiki/v2/spaces/9007199254740993?lang=zh-HK'],
    [['wiki', 'spaces', 'list', '--params', '{"page_size":50,"page_token":"a+b=&x#"}'],
      '/wiki/v2/spaces?page_size=50&page_token=a%2Bb%3D%26x%23'],
    [['wiki', 'nodes', 'list', '--space-id', '123', '--parent-node-token', 'abc', '--page-size', '10'],
      '/wiki/v2/spaces/123/nodes?parent_node_token=abc&page_size=10'],
    [['drive', 'files', 'list', '--folder-token', 'folder123', '--page-size', '200', '--order-by', 'CreatedTime'],
      '/drive/v1/files?folder_token=folder123&page_size=200&order_by=CreatedTime'],
    [['sheets', 'spreadsheets', 'get', '--spreadsheet-token', 'abc', '--user-id-type', 'open_id'],
      '/sheets/v3/spreadsheets/abc?user_id_type=open_id'],
  ]) assert.equal(larkReadPath(args), '/open-apis' + path);
});

test('Meegle maps only explicit project and type keys to creation metadata, without fetching identity', () => {
  assert.equal(meegleReadPath(['workitem', 'meta-create-fields', '--project-key', 'demo-1', '--work-item-type', 'story', '--format', 'json']),
    '/open_api/demo-1/work_item/story/meta');
  assert.equal(meegleReadPath(['workitem', 'meta-create-fields', '--params', '{"project_key":"demo","work_item_type":"bug"}']),
    '/open_api/demo/work_item/bug/meta');
});

test('invalid or identity-specific requests fail locally without echoing arguments or falling back', () => {
  for (const args of [
    ['docs', '+fetch', '--doc', 'private'], ['wiki', 'spaces', 'get_node'],
    ['wiki', 'spaces', 'list', '--as', 'user'], ['wiki', 'spaces', 'list', '--page-size', '51'],
    ['wiki', 'spaces', 'get', '--space-id', '..'], ['wiki', 'spaces', 'get', '--params', '{"space_id":9007199254740993}'],
    ['drive', 'files', 'list', '--params', '{"access_token":"private"}'], ['drive', 'files', 'list', '--params', '@private'],
    ['sheets', 'spreadsheets', 'get', '--spreadsheet-token', 'https://private/'],
  ]) assert.throws(() => larkReadPath(args), { message: larkReadUsage });
  for (const args of [
    ['workitem', 'get', '--work-item-id', '1'], ['auth', 'status'], ['workitem', 'meta-create-fields', '--project-key', 'demo'],
    ['workitem', 'meta-create-fields', '--project-key', 'demo', '--work-item-type', '%2e%2e'],
    ['workitem', 'meta-create-fields', '--params', '{"project_key":"demo","work_item_type":"bug","user_key":"private"}'],
  ]) assert.throws(() => meegleReadPath(args), { message: meegleReadUsage });
});

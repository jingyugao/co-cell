import { parseArgs } from 'node:util';

// Validate the original argv on both sides of the relay. Never add an identity,
// rewrite a URL, or resolve a value from a file on behalf of the caller.
function readOptions(args, names, lark = false) {
  const options = Object.fromEntries([...names, 'format'].map(name => [name, { type: 'string' }]));
  if (lark) Object.assign(options, { as: { type: 'string' }, json: { type: 'boolean' } });
  const { values, tokens } = parseArgs({ args: args.slice(2), options, tokens: true });
  if (tokens.length !== Object.keys(values).length ||
      (values.format !== undefined && (values.format !== 'json' || values.json)) ||
      (lark && values.as !== 'user')) return;
  return values;
}

function document(args) {
  const v = readOptions(args, ['doc', 'doc-format'], true);
  if (!v?.doc || !['xml', 'markdown', 'im-markdown'].includes(v['doc-format'] ?? 'xml')) return false;
  return /^(?:https:\/\/[a-z0-9-]+\.(?:feishu\.cn|larksuite\.com)\/(?:docx|wiki)\/)?[A-Za-z0-9]+$/.test(v.doc);
}

function sheet(args) {
  const v = readOptions(args, ['spreadsheet-token', 'url', 'range', 'sheet-id'], true);
  if (!v?.range || (v.url === undefined) === (v['spreadsheet-token'] === undefined)) return false;
  if (v.url !== undefined ? !/^https:\/\/[a-z0-9-]+\.(?:feishu\.cn|larksuite\.com)\/sheets\/[A-Za-z0-9]+$/.test(v.url)
    : !/^[A-Za-z0-9]+$/.test(v['spreadsheet-token'])) return false;
  const range = v['sheet-id'] === undefined ? v.range : v['sheet-id'] + '!' + v.range;
  return /^[A-Za-z0-9]+![A-Za-z]{1,3}[1-9]\d{0,6}(?::[A-Za-z]{1,3}[1-9]\d{0,6})?$/.test(range);
}

function workitem(args) {
  const v = readOptions(args, ['project-key', 'work-item-id', 'fields', 'select']);
  if (!v || !/^\w[\w-]*$/.test(v['project-key'] ?? '') || !/^[1-9]\d{0,39}$/.test(v['work-item-id'] ?? '')) return false;
  if (v.fields !== undefined) {
    const fields = JSON.parse(v.fields);
    return v.select === undefined && Array.isArray(fields) && fields.length > 0 &&
      fields.every(field => typeof field === 'string' && /^\w+$/.test(field));
  }
  if (v.select === undefined) return true;
  const select = v.select.split(',');
  return select.includes('work_item_attribute.work_item_id') && select.every(field =>
    /^work_item_attribute\.(?:work_item_id|work_item_name|owned_project\.key|status)$/.test(field));
}

export function managedOAuthArgs(tool, args) {
  try {
    if (tool === 'lark-cli' && args[0] === 'docs' && args[1] === '+fetch' && document(args)) return args;
    if (tool === 'lark-cli' && args[0] === 'sheets' && args[1] === '+read' && sheet(args)) return args;
    if (tool === 'meegle' && args[0] === 'workitem' && args[1] === 'get' && workitem(args)) return args;
  } catch { /* Argument parser errors can include private argument values. */ }
}

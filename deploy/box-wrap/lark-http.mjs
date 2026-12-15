import { parseArgs } from 'node:util';

export const larkReadUsage = `wiki spaces get_node --token TOKEN [--obj-type TYPE]
  wiki spaces get --space-id ID [--lang LANG]
  wiki spaces list [--page-size N] [--page-token TOKEN]
  wiki nodes list --space-id ID [--parent-node-token TOKEN] [--page-size N] [--page-token TOKEN]
  sheets spreadsheets get --spreadsheet-token TOKEN [--user-id-type TYPE]
  drive files list [--folder-token TOKEN] [--page-size N] [--page-token TOKEN]
Configure the API origin without /open-apis. Use --params JSON or typed flags. One page only. Uses the configured service identity, not --as.
docs +fetch is unavailable. For plain text use api GET /open-apis/docx/v1/documents/ID/raw_content.`;

export const meegleReadUsage = `workitem meta-create-fields --project-key KEY --work-item-type TYPE_KEY [--format json]
Configure the API origin without /open_api. Uses configured OpenAPI headers. Native MCP commands, login and token refresh are unavailable.`;

// Only project fixed GET routes. Do not accept identity, local file or output
// options here: the proxy supplies credentials and streams the upstream JSON.
function readParams(args, names, usage) {
  try {
    const options = Object.fromEntries([...names.map(name => name.replaceAll('_', '-')), 'params', 'format']
      .map(name => [name, { type: 'string' }]));
    const { values } = parseArgs({ args, options });
    if (values.format !== undefined && values.format !== 'json') throw new Error();
    const params = JSON.parse(values.params ?? '{}');
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error();
    for (const name of Object.keys(params)) if (!names.includes(name)) throw new Error();
    const result = new URLSearchParams();
    for (const name of names) {
      const value = values[name.replaceAll('_', '-')] ?? params[name];
      if (value === undefined) continue;
      if (name === 'page_size') {
        if (!/^[1-9]\d*$/.test(String(value)) || !['string', 'number'].includes(typeof value)) throw new Error();
      } else if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f]/.test(value)) throw new Error();
      result.set(name, value);
    }
    return result;
  } catch {
    // parseArgs and JSON.parse can include user arguments in their messages.
    throw new Error(usage);
  }
}

function takeId(params, key, usage) {
  const id = params.get(key);
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(usage);
  params.delete(key);
  return id;
}

const page = ['page_size', 'page_token'];
const larkRoutes = new Map([
  ['wiki spaces get_node', ['/wiki/v2/spaces/get_node', ['token', 'obj_type']]],
  ['wiki spaces get', ['/wiki/v2/spaces/:space_id', ['space_id', 'lang']]],
  ['wiki spaces list', ['/wiki/v2/spaces', page]],
  ['wiki nodes list', ['/wiki/v2/spaces/:space_id/nodes', ['space_id', 'parent_node_token', ...page]]],
  ['sheets spreadsheets get', ['/sheets/v3/spreadsheets/:spreadsheet_token', ['spreadsheet_token', 'user_id_type']]],
  ['drive files list', ['/drive/v1/files', ['folder_token', ...page, 'direction', 'option', 'order_by', 'user_id_type']]],
]);

export function larkReadPath(args) {
  const command = args.slice(0, 3);
  if (command.length !== 3 || command.some(word => !/^[a-z_]+$/.test(word))) throw new Error(larkReadUsage);
  const route = larkRoutes.get(command.join(' '));
  if (!route) throw new Error(larkReadUsage);
  const [template, names] = route;
  const params = readParams(args.slice(3), names, larkReadUsage);
  if (names.includes('token') && !params.has('token')) throw new Error(larkReadUsage);
  if (Number(params.get('page_size')) > (args[0] === 'drive' ? 200 : 50)) throw new Error(larkReadUsage);
  const path = template.replace(/:(\w+)/, (_, key) => takeId(params, key, larkReadUsage));
  return '/open-apis' + path + (params.size ? '?' + params : '');
}

// https://project.feishu.cn/b/helpcenter/1p8d7djs/2jhqmwhn
export function meegleReadPath(args) {
  if (args[0] !== 'workitem' || args[1] !== 'meta-create-fields') throw new Error(meegleReadUsage);
  const params = readParams(args.slice(2), ['project_key', 'work_item_type'], meegleReadUsage);
  const project = takeId(params, 'project_key', meegleReadUsage);
  const type = takeId(params, 'work_item_type', meegleReadUsage);
  return `/open_api/${project}/work_item/${type}/meta`;
}

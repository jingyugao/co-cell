import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { parseArgs } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { managedOAuthArgs } from './oauth-http.mjs';
import { formatHindsight, hindsightManagedArgs } from './hindsight-http.mjs';
import { glabReadPath, glabReadUsage, glabOriginHost, managedGlabPath } from './glab-http.mjs';
import { larkReadPath, larkReadUsage, meegleReadPath, meegleReadUsage } from './lark-http.mjs';

export const resourceUsage = `Usage: co-cell api list
       co-cell api get <resource> [/<path>?<query>]
       co-cell api request <resource> METHOD /path [--input FILE|- | --data JSON] [--params JSON]`;
const apiUsage = 'api METHOD /path [--input FILE|- | --data JSON] [--params JSON]';
const glabUsage = 'api PATH [-X METHOD] [--input FILE|-] [-f KEY=VALUE] [-F KEY=VALUE]';

function readAdapter(name) {
  switch (name.replace(/-http$/, '')) {
    case 'glab': return { path: glabReadPath, usage: glabReadUsage, glabApi: true };
    case 'lark-cli': return { path: larkReadPath, usage: larkReadUsage };
    case 'meegle': return { path: meegleReadPath, usage: meegleReadUsage };
  }
}

export function httpToolUsage(name) {
  const adapter = readAdapter(name);
  let usage = adapter?.glabApi ? glabUsage : apiUsage;
  if (adapter) usage += '\n       co-cell ' + name + ' ' + adapter.usage;
  return 'Usage: co-cell ' + name + ' ' + usage +
    '\nHTTP relay returns the raw API response. Native CLI options and authentication commands are unavailable.';
}

function parse(args, options) {
  try { return parseArgs({ args, options, allowPositionals: true }); }
  catch { throw new Error('Unsupported HTTP relay options. See co-cell help <tool>.'); }
}

const string = { type: 'string' };
function json(value) {
  try { return JSON.parse(value); } catch { throw new Error('Expected JSON input'); }
}
function withQuery(path, params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Expected a JSON object for query parameters');
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value && typeof value === 'object') throw new Error('Expected scalar query parameters');
    query.append(key, String(value));
  }
  return query.size ? path + (path.includes('?') ? '&' : '?') + query : path;
}

export async function runResourceCommand(args) {
  const [action, name, ...rest] = args;
  if (!action || ['help', '-h', '--help'].includes(action)) return console.log(resourceUsage);
  if (action === 'list' && args.length === 1) return send('GET', '/proxy');
  if (action === 'get' && rest.length <= 1) return request(name, 'GET', rest[0] ?? '/');
  if (action === 'request') return runApi(name, rest);
  throw new Error(resourceUsage);
}

function runApi(name, args) {
  const { positionals, values } = parse(args, { data: string, params: string, input: string });
  if (positionals.length !== 2 || (values.data !== undefined && values.input !== undefined)) throw new Error(resourceUsage);
  const [method, path] = positionals;
  if (values.data === '-' || values.data?.startsWith('@')) {
    values.input = values.data === '-' ? '-' : values.data.slice(1);
    delete values.data;
  }
  if (values.data !== undefined) json(values.data);
  return request(name, method, values.params === undefined ? path : withQuery(path, json(values.params)), values);
}

export async function runHttpTool(name, args, git) {
  const usage = httpToolUsage(name);
  if (!args.length || ['-h', '--help', 'help'].includes(args[0])) return console.log(usage);
  const adapter = readAdapter(name);
  if (args[0] !== 'api') {
    if (!adapter) throw new Error(usage);
    return request(name, 'GET', adapter.path(args, git));
  }
  if (!adapter?.glabApi) return runApi(name, args.slice(1));
  const { positionals, values } = parse(args.slice(1), { method: { ...string, short: 'X' }, input: string,
    'raw-field': { ...string, short: 'f', multiple: true }, field: { ...string, short: 'F', multiple: true } });
  if (positionals.length !== 1 || /^\/?[a-z][a-z0-9+.-]*:/i.test(positionals[0])) throw new Error(usage);
  let path = positionals[0].replace(/^\/?/, '/');
  const fields = Object.create(null);
  for (const type of ['raw-field', 'field']) {
    for (const field of values[type] ?? []) {
      const match = /^([\w.-]+)=([\s\S]*)$/.exec(field);
      if (!match || Object.hasOwn(fields, match[1])) throw new Error(usage);
      const [, key, value] = match;
      if (type === 'field' && value.startsWith('@')) throw new Error('Use --input to upload a file');
      fields[key] = type === 'field' && /^(?:true|false|null|-?(?:0|[1-9]\d*))$/.test(value) ? json(value) : value;
    }
  }
  const hasFields = Object.keys(fields).length > 0;
  const method = values.method?.toUpperCase() ?? (values.input !== undefined || hasFields ? 'POST' : 'GET');
  const query = method === 'GET' || values.input !== undefined;
  if (hasFields && query) path = withQuery(path, fields);
  return request(name, method, path, { input: values.input, data: hasFields && !query ? JSON.stringify(fields) : undefined });
}

async function request(name, method, path, { input, data } = {}) {
  method = method.toUpperCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name ?? '') ||
      !['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'].includes(method) ||
      !path.startsWith('/') || path.startsWith('//') || /[#\\\u0000-\u0020\u007f]/.test(path)) throw new Error(resourceUsage);
  if (['GET', 'HEAD'].includes(method) && (input !== undefined || data !== undefined))
    throw new Error('GET and HEAD do not accept input. Use --params for query parameters.');
  let body = data === undefined ? undefined : Buffer.from(data);
  if (input !== undefined) {
    const chunks = [];
    let size = 0;
    for await (const chunk of input === '-' ? process.stdin : createReadStream(input)) {
      if ((size += chunk.length) > 16 * 1024 * 1024) throw new Error('Input exceeds 16 MiB');
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks);
  }
  return send(method, '/proxy/' + name + path, body);
}

// Return false only before claiming a command. Authorization, transport and
// formatting failures must never retry through the protected native command.
export async function runManagedTool(name, args, git) {
  const glab = name === 'glab' && managedGlabPath(args);
  const oauth = managedOAuthArgs(name, args);
  if (!oauth && !glab && !(name === 'hindsight' && hindsightManagedArgs(args))) return false;
  const body = Buffer.from(JSON.stringify({ args, originHost: glab ? glabOriginHost(git) : undefined }));
  return send('POST', '/proxy/_cocell/tools/' + name, body, name === 'hindsight' ? formatHindsight : undefined, !!oauth);
}

async function send(method, path, body, format, oauth = false) {
  const origin = await readProxyOrigin();
  const dispatch = origin.protocol === 'https:' ? httpsRequest : httpRequest;
  const signal = AbortSignal.timeout(65_000);
  const headers = { accept: 'application/json', ...(body && { 'content-type': 'application/json', 'content-length': body.length }) };
  const response = await new Promise((resolve, reject) => {
    dispatch(origin, { method, path, agent: false, signal, headers }, resolve).once('error', reject).end(body);
  });
  const status = response.statusCode ?? 0;
  // The broker may decline a rollout before execution. No error permits fallback.
  if (oauth && status === 204 && response.headers['x-cocell-tool'] === 'native') {
    response.resume();
    return false;
  }
  if (status < 200 || status >= 300 || (oauth && status !== 200)) {
    response.destroy();
    throw new Error(`CoCell API resource request failed (HTTP ${status})`);
  }
  if (format || oauth) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      if ((size += chunk.length) > 4 * 1024 * 1024) throw new Error('CoCell tool response exceeds 4 MiB');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const data = json(bytes.toString('utf8'));
    process.stdout.write(oauth ? bytes : format(data));
  } else await pipeline(response, process.stdout, { end: false, signal });
  return true;
}

export async function readProxyOrigin() {
  const value = await readFile('/var/lib/cellbox/shared/runtime/api-proxy-origin', 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('CoCell API resource proxy is not configured');
    throw error;
  });
  const origin = URL.parse(value.trim());
  if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.origin !== value.trim())
    throw new Error('Invalid CoCell API resource proxy origin');
  return origin;
}

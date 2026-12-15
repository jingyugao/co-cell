import { posix } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

// OpenSandbox's foreground command and UTF-8 file subset. Only the Connector
// chooses the target. Neither the model nor a resumed transcript may rebind it.
const string = { type: 'string' };
function tool(name, description, required, optional = {}) {
  return { name, description, inputSchema: { type: 'object', additionalProperties: false,
    properties: { ...Object.fromEntries(required.map(key => [key, string])), ...optional }, required } };
}
const tools = [
  tool('command_run', 'Run a foreground shell command in the remote workspace.', ['command'], { working_directory: string }),
  tool('file_read', 'Read a remote UTF-8 workspace file. Use range_header (bytes=start-end) for large files.', ['path'], { range_header: string }),
  tool('file_write', 'Write a UTF-8 file in the remote workspace.', ['path', 'content']),
];

function workspacePath(cwd, path) {
  const name = posix.relative(cwd, posix.resolve(cwd, path));
  if (name === '..' || name.startsWith('../')) throw new Error('Path outside the remote workspace');
  return name;
}

async function readText(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Read exceeds 1 MiB. Use range_header.');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

export function cellboxTools({ boxId, cellboxUrl, cwd }) {
  if (!/^[a-zA-Z0-9_-]+$/.test(boxId) || !posix.isAbsolute(cwd)) throw new Error('Invalid Cellbox target');
  const base = cellboxUrl.replace(/\/$/, '') + '/v1';
  const box = '/boxes/' + boxId;
  // Cellbox foreground exec starts with a minimal PATH, outside the executor's
  // environment. Read only the bound Box's selector, never a user shell profile.
  const shell = [
    'shared=/var/lib/cellbox/shared',
    'if read -r rev 2>/dev/null < "$shared/harness/boxes/' + boxId + '"; then',
    '  case "$rev" in *[!0-9a-f]*) rev=;; esac',
    '  root="$shared/harness/versions/$rev"',
    '  if [ "${#rev}" = 64 ] && [ -f "$root/exec-only.mjs" ] && [ -x "$root/bin/co-cell" ]; then',
    '    export COCELL_HARNESS_BIN="$root/bin" PATH="$root/commands:$shared/tools/current/bin:$root/bin:/usr/local/bin:$PATH"',
    '  fi',
    'fi',
    'exec /bin/sh -c "$1"',
  ].join('\n');
  // A Box's workspace is immutable. Cache its verified root per MCP process;
  // commands still need a fresh generation for execution.
  let root;
  async function call({ name, arguments: args }) {
    const schema = tools.find(t => t.name === name)?.inputSchema;
    // Older transcripts used the literal "current". Accept it on replay only
    // as an inert alias; no argument participates in selecting the endpoint.
    if (!schema || !args || typeof args !== 'object' || Array.isArray(args)
      || schema.required.some(k => !Object.hasOwn(args, k))
      || Object.entries(args).some(([k, v]) => k === 'sandbox_id' ? v !== 'current'
        : !Object.hasOwn(schema.properties, k) || typeof v !== 'string'))
      throw new Error('Invalid tool arguments.');
    const signal = AbortSignal.timeout(45_000);
    async function request(endpoint, init) {
      const response = await fetch(base + endpoint, { ...init, redirect: 'error', signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Cellbox HTTP ' + response.status);
      }
      return response;
    }
    const path = name === 'command_run' ? args.working_directory ?? '.' : args.path;
    if (!path || path.includes('\0') || path.split('/').includes('..')) throw new Error('Invalid remote path');
    let current;
    if (!root || name === 'command_run') {
      current = await (await request(box)).json();
      if (current.id !== boxId || current.phase !== 'running' || !Number.isSafeInteger(current.generation)
        || !posix.isAbsolute(current.workspace ?? '') || (root && current.workspace !== root))
        throw new Error('Bound Cellbox workspace is unavailable');
      workspacePath(current.workspace, cwd);
      root = current.workspace;
    }
    const absolute = posix.resolve(cwd, path);
    const relative = workspacePath(root, absolute);
    // The context index includes rules and skills in parent directories.
    // Read those by exact path, without granting access to sibling projects.
    const owner = /^(.*)\/(?:AGENTS(?:\.override)?\.md|CLAUDE\.md|\.(?:agents|claude)\/skills\/[a-zA-Z0-9_-]{1,64}\/SKILL\.md)$/.exec(absolute)?.[1];
    if (name !== 'file_read' || owner === undefined || !cwd.startsWith(owner + '/')) workspacePath(cwd, absolute);
    if (name === 'command_run') {
      let op = await (await request(box + '/execs', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ argv: ['/bin/sh', '-c', shell, 'sh', args.command], expectedGeneration: current.generation, cwd: relative || undefined }) })).json();
      const operation = op.id;
      while (!op.result?.execId && ['queued', 'running'].includes(op.status)) {
        op = await (await request('/operations/' + encodeURIComponent(operation) + '?waitMs=1000')).json();
      }
      const id = op.result?.execId;
      if (!id) throw new Error('Unknown Cellbox command outcome. Do not retry automatically.');
      let execution;
      do {
        execution = await (await request('/execs/' + encodeURIComponent(id))).json();
        if (execution.boxId !== boxId || execution.operationId !== operation || execution.id !== id)
          throw new Error('Cellbox execution identity mismatch');
        if (execution.state === 'running') await delay(150, undefined, { signal });
      } while (execution.state === 'running');
      if (execution.state !== 'exited' || !execution.result) throw new Error('Unknown command outcome. Do not retry automatically.');
      const { exitCode, stdout, stderr, truncated } = execution.result;
      const log = (text, is_error) => text ? [{ text, timestamp: Date.now(), is_error }] : [];
      return { id, execution_count: null, result: [], error: null, complete: null, exit_code: exitCode, logs: { stdout: log(stdout, false),
        stderr: log((stderr || '') + (truncated ? '\n[Cellbox output truncated]' : ''), true) } };
    }
    const file = box + '/files?path=' + encodeURIComponent(relative);
    if (name === 'file_write') {
      await request(file, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: args.content });
      return { status: 'written' };
    }
    const headers = args.range_header ? { Range: args.range_header } : {};
    return { path: args.path, content: await readText(await request(file, { headers })) };
  }
  return { tools, call };
}

if (process.env.COCELL_MCP_BOX) {
  const server = cellboxTools(JSON.parse(process.env.COCELL_MCP_BOX));
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  createInterface({ input: process.stdin }).on('line', async line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.id === undefined) return;
    const reply = { jsonrpc: '2.0', id: message.id };
    let result;
    try {
      switch (message.method) {
        case 'initialize':
          result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'cellbox', version: '1' } };
          break;
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools: server.tools }; break;
        case 'tools/call': {
          const structuredContent = await server.call(message.params);
          result = { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
          break;
        }
        default: return send({ ...reply, error: { code: -32601, message: 'Method not supported' } });
      }
    } catch (error) {
      result = { isError: true, content: [{ type: 'text', text: error.message }] };
    }
    send({ ...reply, result });
  });
}

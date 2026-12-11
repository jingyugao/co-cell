import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export class AppServerRpcError extends Error {
  constructor(rpc, method) { super(`${method}: ${rpc.message}`); this.name = 'AppServerRpcError'; this.rpc = rpc; }
}

export class CodexThreadProviderMismatchError extends Error {
  constructor(threadId, expectedProvider, actualProvider) {
    super(`Codex thread ${JSON.stringify(threadId)} has a provider mismatch (expected ${JSON.stringify(expectedProvider)}, actual ${JSON.stringify(actualProvider)}). Select the original provider to continue this thread, or start a new thread.`);
    this.name = 'CodexThreadProviderMismatchError';
    this.code = 'CODEX_THREAD_PROVIDER_MISMATCH';
    this.threadId = threadId;
    this.expectedProvider = expectedProvider;
    this.actualProvider = actualProvider;
  }
}

const safeThreadRequest = (method, params) => {
  const safeParams = {};
  for (const key of ['threadId', 'model', 'modelProvider', 'cwd', 'approvalPolicy', 'sandbox', 'serviceTier']) {
    if (params[key] !== undefined) safeParams[key] = params[key];
  }
  const safeConfig = {};
  for (const key of ['web_search', 'features.fast_mode', 'sandbox_workspace_write.network_access', 'sandbox_workspace_write.writable_roots']) {
    if (params.config?.[key] !== undefined) safeConfig[key] = params.config[key];
  }
  if (Object.keys(safeConfig).length) safeParams.config = safeConfig;
  return { method, params: safeParams };
};

/** Map the modes exposed by CoCell's managed Codex runtime. */
export function managedCodexPermissions(mode) {
  const sandboxMode = mode === 'read-only' || mode === 'workspace-write' ? mode : 'danger-full-access';
  const networkAccessEnabled = sandboxMode === 'danger-full-access';
  // Old sessions inherit the turn sandbox already held by the native thread.
  // An explicit default selection also resets prior, sticky turn overrides.
  let sandboxPolicy;
  if (mode !== undefined) {
    if (sandboxMode === 'read-only') sandboxPolicy = { type: 'readOnly', networkAccess: false };
    else if (sandboxMode === 'workspace-write') sandboxPolicy = { type: 'workspaceWrite', writableRoots: [],
      networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    else sandboxPolicy = { type: 'dangerFullAccess' };
  }
  return { sandboxMode, approvalPolicy: 'never', networkAccessEnabled, ...(sandboxPolicy && { sandboxPolicy }) };
}

/** Use native mode instructions and explicitly reset sticky thread settings. */
export function nativeTurnOptions(options, model = options.model) {
  return {
    ...(options.sandboxPolicy && { sandboxPolicy: options.sandboxPolicy, approvalPolicy: options.approvalPolicy ?? 'never' }),
    ...(model ? { model } : {}),
    ...(options.modelReasoningEffort ? { effort: options.modelReasoningEffort } : {}),
    serviceTier: options.fastMode ? 'fast' : 'default',
    ...(model ? { collaborationMode: {
      mode: options.collaborationMode ?? 'default',
      settings: { model, reasoning_effort: options.modelReasoningEffort ?? null, developer_instructions: null },
    } } : {}),
  };
}

export async function nativeModelList(client) {
  const models = new Map();
  let cursor;
  for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
    const page = await client.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page?.data)) throw new Error('Invalid Codex model list');
    for (const entry of page.data) {
      if (typeof entry?.model !== 'string' || !entry.model.trim() || entry.model.length > 200 || entry.model.includes('\0') || entry.hidden) continue;
      models.set(entry.model, { model: entry.model, isDefault: entry.isDefault === true });
    }
    const next = page.nextCursor;
    if (!next) break;
    if (typeof next !== 'string' || cursor === next) throw new Error('Invalid Codex model cursor');
    cursor = next;
  }
  return [...models.values()];
}

async function sendInputRequest(client, method, params, hook, threadRequest, nativeTurnId) {
  if (hook) await hook({ phase: 'sending', method, params: structuredClone(params), ...(threadRequest ? { threadRequest: structuredClone(threadRequest) } : {}) });
  let response;
  try {
    response = await client.request(method, params);
  } catch (error) {
    if (hook) await hook({ phase: error instanceof AppServerRpcError ? 'failed' : 'unknown', method, params: structuredClone(params),
      ...(threadRequest ? { threadRequest: structuredClone(threadRequest) } : {}), ...(nativeTurnId ? { nativeTurnId } : {}),
      error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  const acceptedTurnId = method === 'turn/start' ? response?.turn?.id : nativeTurnId;
  if (hook) await hook({ phase: 'accepted', method, params: structuredClone(params),
    ...(threadRequest ? { threadRequest: structuredClone(threadRequest) } : {}), ...(acceptedTurnId ? { nativeTurnId: acceptedTurnId } : {}) });
  return { response, nativeTurnId: acceptedTurnId };
}

/** Owns a local stdio child. Run this inside the independent sandbox worker for detached execution. */
export class CodexAppServerClient extends EventEmitter {
  constructor(options = {}) { super(); this.options = options; this.pending = new Map(); this.nextId = 1; this.closed = false; }
  static async spawn(options = {}) {
    const client = new CodexAppServerClient(options);
    try { await client.connect(); return client; } catch (error) { try { await client.close(); } catch (cleanupError) { client.emit("cleanupError", cleanupError); } throw error; }
  }
  async connect() {
    if (this.child || this.socket) throw new Error('Client already started');
    if (this.closed) throw new Error('Client is closed');
    if (this.options.url || this.options.openSocket) return this.connectWebSocket();
    this.child = spawn(this.options.command ?? 'codex', this.options.args ?? ['app-server'], {
      cwd: this.options.cwd, env: this.options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.stderrText = ''; this.child.stderr.on('data', chunk => { this.stderrText += chunk.toString(); this.emit('stderr', chunk.toString()); });
    this.child.on('error', error => this.fail(error));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => {
      this.fail(new Error(`App Server exited (${code ?? signal})`)); this.emit('exit', { code, signal });
    });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      try { this.receive(JSON.parse(line)); } catch (error) { this.emit('protocolError', error); this.fail(error); }
    });
    this.lines.on('close', () => { if (!this.closed) this.fail(new Error(`App Server output closed${this.stderrText ? `: ${this.stderrText.trim().slice(-1000)}` : ''}`)); });
    await this.request('initialize', {
      clientInfo: { name: 'co_cell_app_server_client', version: '0.2.0' },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized');
  }
  async connectWebSocket() {
    const injected = this.options.openSocket;
    const socket = this.socket = injected ? await injected() : new WebSocket(this.options.url, { headers: this.options.headers ?? {} });
    if (this.closed) {
      if (injected) socket.terminate();
      else socket.close();
      throw new Error('Client is closed');
    }
    const on = (type, listener) => injected ? socket.on(type, listener) : socket.addEventListener(type, listener);
    const off = (type, listener) => injected ? socket.off(type, listener) : socket.removeEventListener(type, listener);
    const receive = data => {
      try { this.receive(JSON.parse(String(data))); } catch (error) { this.emit('protocolError', error); this.fail(error); }
    };
    await new Promise((resolve, reject) => {
      const opened = () => { cleanup(); resolve(); };
      const failed = () => { cleanup(); const error = new Error('App Server WebSocket connection failed'); this.fail(error); reject(error); };
      const cleanup = () => { off('open', opened); off('error', failed); off('close', failed); };
      if (socket.readyState === WebSocket.OPEN) { resolve(); return; }
      if (socket.readyState === WebSocket.CLOSED) { failed(); return; }
      on('open', opened); on('error', failed); on('close', failed);
    });
    on('message', injected ? receive : event => receive(event.data));
    on('error', () => this.fail(new Error('App Server WebSocket transport failed')));
    on('close', () => { if (!this.closed) this.fail(new Error('App Server WebSocket closed')); });
    await this.request('initialize', {
      clientInfo: { name: 'co_cell_app_server_client', version: '0.2.0' },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized');
  }
  send(message) {
    if (this.closed || this.failure || (!this.child && !this.socket)) throw this.failure ?? new Error('Client is closed');
    if (this.socket) { this.socket.send(JSON.stringify(message)); return; }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  request(method, params) {
    if (this.closed || this.failure) return Promise.reject(this.failure ?? new Error('Client is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new Error(`${method} timed out; server execution state is unknown`));
      }, this.options.requestTimeoutMs ?? 60_000);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.send({ id, method, ...(params === undefined ? {} : { params }) }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  notify(method, params) { this.send({ method, ...(params === undefined ? {} : { params }) }); }
  respond(id, result) { this.send({ id, result }); }
  respondError(id, error) { this.send({ id, error }); }
  receive(message) {
    if (!message || typeof message !== 'object') throw new Error('Invalid App Server message');
    if (message.method) {
      if (message.id !== undefined) {
        if (this.listenerCount('request')) this.emit('request', message);
        else this.respondError(message.id, { code: -32601, message: `Unhandled server request: ${message.method}` });
      } else this.emit('notification', message);
    } else if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer); this.pending.delete(message.id);
      if (message.error) pending.reject(new AppServerRpcError(message.error, pending.method));
      else pending.resolve(message.result);
    } else throw new Error('Invalid App Server envelope');
  }
  /** Subscribe immediately, before issuing the request that produces notifications. No history is implied. */
  events() {
    const queue = []; let wake; let ended = this.closed || Boolean(this.failure); let failure = this.failure;
    const notify = value => { queue.push(value); wake?.(); };
    const stop = error => { ended = true; failure = error; wake?.(); };
    this.on('notification', notify); this.on('closed', stop);
    const cleanup = () => { this.off('notification', notify); this.off('closed', stop); };
    return {
      [Symbol.asyncIterator]() { return this; },
      drain() { return queue.splice(0); },
      next: async () => {
        while (!queue.length && !ended) await new Promise(resolve => { wake = resolve; });
        if (queue.length) return { done: false, value: queue.shift() };
        cleanup(); if (failure) throw failure;
        return { done: true, value: undefined };
      },
      return: async () => { ended = true; queue.length = 0; cleanup(); wake?.(); return { done: true, value: undefined }; },
    };
  }
  threadStart(params) { return this.request('thread/start', params); }
  threadResume(params) { return this.request('thread/resume', params); }
  async turnStart(params, onInputRequest, threadRequest) {
    const { response } = await sendInputRequest(this, 'turn/start', params, onInputRequest, threadRequest);
    return response;
  }
  async steerTurn(threadId, expectedTurnId, text, onInputRequest, threadRequest) {
    try {
      const params = { threadId, expectedTurnId, input: [{ type: 'text', text, text_elements: [] }] };
      await sendInputRequest(this, 'turn/steer', params, onInputRequest, threadRequest, expectedTurnId);
      return true;
    } catch (error) {
      if (error instanceof AppServerRpcError && /no active turn/i.test(error.rpc.message)) return false;
      throw error;
    }
  }
  turnInterrupt(params) { return this.request('turn/interrupt', params); }
  fail(error) {
    if (this.failure || this.closed) return;
    this.failure = error;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear(); this.emit('closed', error);
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.closeTransport();
    return this.closing;
  }
  async closeTransport() {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Client closed')); }
    this.pending.clear(); this.emit('closed'); this.lines?.close();
    if (this.socket) {
      const socket = this.socket;
      if (socket.readyState === WebSocket.CLOSED) return;
      if (this.options.openSocket) {
        socket.terminate();
        return;
      }
      // A failed upgrade has no WebSocket peer to acknowledge a close frame.
      // Node's native client can remain CONNECTING after its error event.
      if (socket.readyState === WebSocket.CONNECTING) { socket.close(); return; }
      await new Promise((resolve, reject) => {
        const done = () => { clearTimeout(timer); socket.removeEventListener('close', done); resolve(); };
        const timer = setTimeout(() => {
          socket.removeEventListener('close', done);
          reject(new Error('App Server WebSocket did not close within 5 seconds'));
        }, 5000);
        socket.addEventListener('close', done, { once: true });
        try { socket.close(); }
        catch (error) { clearTimeout(timer); socket.removeEventListener('close', done); reject(error); }
      });
      return;
    }
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 2000);
      const fallback = setTimeout(resolve, 3000);
      child.once('exit', () => { clearTimeout(timer); clearTimeout(fallback); resolve(); });
      child.stdin.end(); child.kill('SIGTERM');
    });
  }
}

const emptyUsage = () => ({ input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
const status = value => value === 'inProgress' ? 'in_progress' : value === 'completed' ? 'completed' : 'failed';
/** Normalizes presentation events; native context remains owned by Codex. */
export class AppServerEventAdapter {
  constructor() { this.items = new Map(); this.usage = emptyUsage(); }
  seed(items) { this.items = new Map(items.map(item => [item.id, structuredClone(item)])); }
  convert(item) {
    if (item.type === 'contextCompaction') return { id: item.id, type: 'context_compaction', status: 'completed' };
    const previous = this.items.get(item.id);
    switch (item.type) {
      case 'agentMessage': return { id: item.id, type: 'agent_message', text: item.text ?? previous?.text ?? '', ...(item.delivery ? { delivery: item.delivery } : {}), ...(item.questions ? { questions: item.questions } : {}) };
      case 'plan': return { id: item.id, type: 'plan', text: item.text ?? previous?.text ?? '' };
      case 'reasoning': return { id: item.id, type: 'reasoning', text: (item.summary?.length ? item.summary : item.content)?.join('\n') || previous?.text || '' };
      case 'commandExecution': return { id: item.id, type: 'command_execution', command: item.command, aggregated_output: item.aggregatedOutput ?? previous?.aggregated_output ?? '', ...(item.exitCode != null ? { exit_code: item.exitCode } : {}), status: status(item.status) };
      case 'fileChange': return { id: item.id, type: 'file_change', changes: item.changes.map(change => ({ path: change.path, kind: typeof change.kind === 'string' ? change.kind : change.kind.type })), status: item.status === 'failed' || item.status === 'declined' ? 'failed' : 'completed' };
      case 'mcpToolCall': return { id: item.id, type: 'mcp_tool_call', server: item.server, tool: item.tool, arguments: item.arguments, status: status(item.status), ...(item.result ? { result: { content: item.result.content ?? [], structured_content: item.result.structuredContent } } : {}), ...(item.error ? { error: item.error } : {}) };
      case 'webSearch': return { id: item.id, type: 'web_search', query: item.action?.query ?? item.query ?? '' };
      default: return undefined;
    }
  }
  accept({ method, params: p = {} }) {
    if (method === 'turn/started') return [{ type: 'turn.started', turn_id: p.turn.id }];
    if (method === 'thread/tokenUsage/updated') {
      const usage = p.tokenUsage?.last ?? {};
      this.usage = { ...emptyUsage(), input_tokens: usage.inputTokens ?? 0, cached_input_tokens: usage.cachedInputTokens ?? 0, cache_write_input_tokens: usage.cacheWriteInputTokens ?? 0, output_tokens: usage.outputTokens ?? 0, reasoning_output_tokens: usage.reasoningOutputTokens ?? 0 };
      return [];
    }
    if (method === 'turn/completed') {
      if (p.turn.status !== 'completed') return [{ type: 'turn.failed',
        ...( ['interrupted', 'cancelled', 'canceled', 'aborted'].includes(p.turn.status) ? { cancelled: true } : {}),
        error: { message: p.turn.error?.message ?? `Turn ${p.turn.status}` } }];
      return [{ type: 'turn.completed', usage: this.usage }];
    }
    if (method === 'error') return [{ type: 'error', message: p.error?.message ?? 'App Server error' }];
    if (method === 'turn/plan/updated') return [{ type: 'item.updated', item: { id: `${p.turnId}:plan`, type: 'todo_list', items: (p.plan ?? []).map(step => ({ text: step.step, completed: step.status === 'completed' })) } }];
    if (method === 'item/started' || method === 'item/completed') {
      if (p.item.type === 'contextCompaction') return [{ type: method === 'item/started' ? 'item.started' : 'item.completed', item: { id: p.item.id, type: 'context_compaction', status: method === 'item/started' ? 'in_progress' : 'completed' } }];
      const item = this.convert(p.item);
      if (!item) return [];
      this.items.set(item.id, item);
      return [{ type: method === 'item/started' ? 'item.started' : 'item.completed', item: structuredClone(item) }];
    }
    const item = this.items.get(p.itemId);
    if (!item) return [];
    if (method === 'item/agentMessage/delta' || method === 'item/plan/delta' || method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') item.text += p.delta;
    else if (method === 'item/reasoning/summaryPartAdded') { if (item.text) item.text += '\n'; }
    else if (method === 'item/commandExecution/outputDelta') item.aggregated_output += p.delta;
    else return [];
    return [{ type: 'item.updated', item: structuredClone(item) }];
  }
}

function toml(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)} = ${toml(v)}`).join(', ')} }`;
  throw new Error('Unsupported Codex configuration value');
}
function overrides(config, prefix = '') {
  return Object.entries(config ?? {}).flatMap(([key, value]) => {
    const safeKey = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? key : JSON.stringify(key);
    const path = prefix ? `${prefix}.${safeKey}` : safeKey;
    return value && typeof value === 'object' && !Array.isArray(value) ? overrides(value, path) : [`${path}=${toml(value)}`];
  });
}

/** Share identical provider/configuration arguments with maintenance probes. */
export function appServerArgs(config, configOverrides = []) {
  return ['app-server', ...[...overrides(config), ...configOverrides].flatMap(value => ['-c', value])];
}

/** Small execution facade over App Server, independent of @openai/codex-sdk. */
export class Codex {
  constructor(options = {}) { this.options = options; this.clients = new Set(); this.streams = new Set(); this.closed = false; }
  startThread(options = {}) { return new Thread(this, options); }
  resumeThread(id, options = {}) { return new Thread(this, options, id); }
  async close() {
    this.closed = true;
    await Promise.all([...this.streams].map(stream => stream.return()));
    await Promise.all([...this.clients].map(client => client.close()));
  }
}
export class Thread {
  constructor(codex, options, id = null) { this.codex = codex; this.options = options; this.id = id; this.running = false; }
  async steer(text, onInputRequest = this.options.onInputRequest) {
    if (!this.activeClient || !this.activeTurnId) return false;
    return this.activeClient.steerTurn(this.id, this.activeTurnId, text, onInputRequest,
      this.lastThreadRequest);
  }
  async runStreamed(input, options = {}) { return { events: this.execute(input, options) }; }
  async *execute(input, { signal, outputSchema, onInputRequest = this.options.onInputRequest } = {}) {
    if (this.running) throw new Error('A turn is already running on this thread');
    this.running = true;
    let client, stream, turnId;
    const abort = () => { if (turnId) void client.turnInterrupt({ threadId: this.id, turnId }).catch(() => {}); };
    try {
      signal?.throwIfAborted();
      if (this.codex.closed) throw new Error('Codex observer is closed');
      const config = this.codex.options;
      const args = appServerArgs(config.config, config.configOverrides);
      client = config.appServerClient ?? await CodexAppServerClient.spawn(config.appServerUrl ? { url: config.appServerUrl, headers: config.appServerHeaders } : { command: config.codexPathOverride, args, cwd: this.options.workingDirectory,
        env: { ...(config.env ?? process.env), ...(config.apiKey ? { CODEX_API_KEY: config.apiKey } : {}), ...(config.baseUrl ? { OPENAI_BASE_URL: config.baseUrl } : {}) } });
      if (!config.appServerClient) this.codex.clients.add(client);
      signal?.throwIfAborted();
      stream = client.events();
      this.codex.streams.add(stream);
      const opts = this.options;
      const threadConfig = {
        ...(opts.providerConfig ?? {}),
        'features.fast_mode': true,
        ...(opts.webSearchMode ? { web_search: opts.webSearchMode } : {}),
        ...(opts.networkAccessEnabled !== undefined ? { 'sandbox_workspace_write.network_access': opts.networkAccessEnabled } : {}),
        ...(opts.additionalDirectories?.length ? { 'sandbox_workspace_write.writable_roots': opts.additionalDirectories } : {}),
      };
      const params = { ...(opts.model ? { model: opts.model } : {}), ...(opts.modelProvider ? { modelProvider: opts.modelProvider } : {}), cwd: opts.workingDirectory,
        approvalPolicy: opts.approvalPolicy ?? 'never', sandbox: opts.sandboxMode ?? 'workspace-write',
        serviceTier: opts.fastMode ? 'fast' : 'default', config: threadConfig };
      const threadId = this.id;
      const method = threadId ? 'thread/resume' : 'thread/start';
      const threadParams = threadId ? { ...params, threadId } : params;
      const threadRequest = safeThreadRequest(method, threadParams);
      const response = await client.request(method, threadParams);
      if (threadId && opts.modelProvider && response.modelProvider && response.modelProvider !== opts.modelProvider)
        throw new CodexThreadProviderMismatchError(threadId, opts.modelProvider, response.modelProvider);
      if (threadId && response.thread.id !== threadId)
        throw new Error(`Codex resumed an unexpected thread (requested ${threadId}, returned ${response.thread.id})`);
      this.id = response.thread.id;
      this.lastThreadRequest = threadRequest;
      yield { type: 'thread.started', thread_id: this.id };
      signal?.throwIfAborted();
      if (this.codex.closed) throw new Error('Codex observer is closed');
      const userInput = typeof input === 'string' ? [{ type: 'text', text: input }] : input;
      const turnParams = { threadId: this.id, input: userInput.map(part => part.type === 'local_image' ? { type: 'localImage', path: part.path } : { type: 'text', text: part.text, text_elements: [] }),
        ...nativeTurnOptions(opts, opts.model || response.model), ...(outputSchema ? { outputSchema } : {}) };
      const result = await client.turnStart(turnParams, onInputRequest, threadRequest);
      turnId = result.turn.id;
      this.activeClient = client; this.activeTurnId = turnId;
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      const adapter = new AppServerEventAdapter();
      for await (const event of stream) {
        const p = event.params;
        if (p?.threadId && p.threadId !== this.id) continue;
        if (p?.turnId && p.turnId !== turnId) continue;
        if (p?.turn?.id && p.turn.id !== turnId) continue;
        for (const mapped of adapter.accept(event)) {
          yield mapped;
          if (mapped.type === 'turn.completed' || mapped.type === 'turn.failed') return;
        }
      }
      throw new Error('App Server stream ended before turn completion');
    } finally {
      this.activeClient = undefined; this.activeTurnId = undefined;
      signal?.removeEventListener('abort', abort);
      await stream?.return();
      if (stream) this.codex.streams.delete(stream);
      if (!this.codex.options.appServerClient) await client?.close();
      if (client) this.codex.clients.delete(client);
      this.running = false;
    }
  }
}

import { randomUUID } from 'node:crypto';
import { STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { clientFrame, connectorClose, connectorExecution, connectorV1 as v1, heartbeatFrame, readsClaudeBackground, readsHostWorkspace, type HostExecutionOperation,
  type HostRuntimeSummary, type WorkspaceScope } from '../../protocol/runtime-connector.js';
import { boxConnector as boxWire, parseTunnelFrame, validClaudeRequest, type BoxRoute,
  type ClaudeTunnelRequest, type ClaudeTunnelResult } from '../../protocol/cellbox-connector.mjs';
import { ConnectorError, HostRuntimeStore } from './store.js';
import { BoxTransport, boxOffline, type NativeSocket } from './box-transport.js';
import { abortable } from '../../util/abortable.js';

export function runtimeBearer(header?: string) {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header ?? '')?.[1] ?? '';
}
type PendingRequest = { resolve(value: unknown): void; reject(error: Error): void; disconnected(): void };
type Connection = { runtimeId: string; generation: number; ws: WebSocket; models: boolean; backgroundTasks: boolean; permissionModes: boolean;
  engines?: HostRuntimeSummary['engines']; pending: Map<string, PendingRequest>; historyReads: Map<string, Promise<unknown>>;
  box?: BoxTransport };
type Audit = (event: string, metadata: { runtimeId?: string; generation?: number; projectId?: string; code?: string; requestId?: string; action?: string }) => void;
export interface GatewayPeer {
  dispatch(projectId: string, operation: HostExecutionOperation, signal?: AbortSignal): Promise<unknown>;
  disconnectRevoked(id: string, throughGeneration?: number): Promise<void>;
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
  openBoxCodex(route: BoxRoute, protocols: string[], signal?: AbortSignal): Promise<NativeSocket>;
  requestBoxClaude(route: BoxRoute, request: ClaudeTunnelRequest, signal?: AbortSignal): Promise<ClaudeTunnelResult>;
}
const offline = () => new ConnectorError(503, 'RUNTIME_OFFLINE', 'Host Connector 离线，请重连后刷新');
const interrupted = (write: boolean) => write
  ? new ConnectorError(502, 'RESULT_UNKNOWN', 'Host 接收结果未知，请刷新会话并核对原生状态')
  : new ConnectorError(504, 'HOST_READ_INTERRUPTED', 'Host 读取中断，请重试');

export class HostGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: connectorExecution.maxBytes, perMessageDeflate: false });
  private readonly boxWss?: WebSocketServer;
  private readonly current = new Map<string, Connection>();
  private readonly connections = new Set<Promise<void>>();
  private readonly origin: URL;
  private closing = false;

  constructor(readonly store: HostRuntimeStore, publicUrl: string, readonly audit: Audit = () => {}, private readonly peer?: GatewayPeer,
    readonly boxesEnabled = true) {
    if (boxesEnabled) this.boxWss = new WebSocketServer({ noServer: true, maxPayload: boxWire.maxFrameBytes, perMessageDeflate: false });
    this.origin = new URL(publicUrl);
    this.wss.on('headers', headers => headers.push(v1.workspaceProjectIdHeader + ': 1', v1.executionHeader + ': 1'));
  }

  async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const reject = (status: number) => socket.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    const onError = () => socket.destroy();
    socket.on('error', onError);
    if (request.url !== v1.connect || request.headers.host?.toLowerCase() !== this.origin.host
      || (request.headers.origin !== undefined && request.headers.origin !== this.origin.origin)) { reject(403); return; }
    const box = request.headers['sec-websocket-protocol'] === boxWire.subprotocol;
    const server = box ? this.boxWss : this.wss;
    if (!server) { reject(403); return; }
    if (!box && request.headers['sec-websocket-protocol'] !== v1.subprotocol) { reject(426); return; }
    if (this.peer) {
      if (this.closing) { reject(503); return; }
      try { await this.peer.upgrade(request, socket, head); }
      catch { if (!socket.destroyed) reject(503); }
      return;
    }
    const token = runtimeBearer(request.headers.authorization);
    const deadline = setTimeout(() => socket.destroy(), 10_000);
    try {
      await this.store.authenticate(token, box);
      if (this.closing) { reject(503); return; }
      if (socket.destroyed) return;
      server.handleUpgrade(request, socket, head, ws => {
        socket.off('error', onError);
        const execution = request.headers[v1.executionHeader] === '1';
        const models = execution && request.headers[v1.modelsHeader] === '1';
        const backgroundTasks = execution && request.headers[v1.backgroundTasksHeader] === '1';
        const permissionModes = execution && request.headers[v1.permissionModesHeader] === '1';
        const connection = this.accept(ws, token, box, { execution, models, backgroundTasks, permissionModes })
          .catch(() => { ws.terminate(); this.audit('runtime.connection_failed', {}); });
        this.connections.add(connection);
        void connection.finally(() => this.connections.delete(connection));
      });
    } catch (error) { if (!socket.destroyed) reject(error instanceof ConnectorError ? error.status : 503); }
    finally { clearTimeout(deadline); }
  }

  private async accept(ws: WebSocket, token: string, box: boolean,
    { execution, ...capabilities }: Pick<Connection, 'models' | 'backgroundTasks' | 'permissionModes'> & { execution: boolean }) {
    let binding: Connection | undefined;
    let pending = false;
    const deadline = setTimeout(() => ws.close(connectorClose.HEARTBEAT_TIMEOUT, 'HEARTBEAT_TIMEOUT'), v1.timeoutMs);
    const closed = new Promise<void>(resolve => ws.once('close', () => { clearTimeout(deadline); resolve(); }));
    ws.on('error', () => ws.terminate());
    ws.on('message', (raw: RawData, binary: boolean) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (binary || !binding || !box && !execution && raw.toString().length > 24 * 1024) { ws.close(1008, 'INVALID_FRAME'); return; }
      let input;
      try {
        const value = JSON.parse(raw.toString());
        if (binding.box && value?.type !== 'heartbeat') {
          const frame = parseTunnelFrame(value, 'fromBox');
          if (!frame || frame.generation !== binding.generation) { ws.close(1008, 'INVALID_FRAME'); return; }
          if (this.current.get(binding.runtimeId) === binding) binding.box.receive(frame);
          return;
        }
        input = box ? heartbeatFrame.parse(value) : clientFrame.parse(value);
      }
      catch { ws.close(1008, 'INVALID_FRAME'); return; }
      const { runtimeId, generation } = binding;
      if (input.generation !== generation) { ws.close(connectorClose.STALE_GENERATION, 'STALE_GENERATION'); return; }
      if (input.type === 'executionResult' && execution) {
        if (this.current.get(runtimeId) !== binding) return;
        const request = binding.pending.get(input.id);
        if (input.ok) request?.resolve(input.result);
        else request?.reject(new ConnectorError(input.status, input.code, input.message));
        return;
      }
      if (input.type !== 'heartbeat' || pending || (box ? input.workspace || input.engines : input.engines && !execution)) {
        ws.close(1008, 'INVALID_FRAME'); return;
      }
      const connection = binding;
      pending = true;
      void this.store.heartbeat(runtimeId, generation, input.workspace, input.engines).then(rejected => {
        if (ws.readyState !== WebSocket.OPEN) return;
        connection.engines = input.engines;
        deadline.refresh();
        ws.send(JSON.stringify({ type: 'heartbeatAck', generation,
          ...(rejected && { rejectedWorkspace: { code: 'WORKSPACE_UNREGISTERED', ...rejected } }) }));
      }).catch(error => {
        const code = error instanceof ConnectorError ? error.code : 'UNAVAILABLE';
        this.audit('runtime.heartbeat_rejected', { runtimeId, generation, code });
        const closeCodes: Readonly<Record<string, number>> = connectorClose;
        ws.close(closeCodes[code] ?? 1011, code);
      }).finally(() => { pending = false; });
    });
    try {
      const identity = await this.store.connect(token, box);
      binding = { ...identity, ws, ...capabilities, pending: new Map(), historyReads: new Map(),
        ...(box && { box: new BoxTransport(ws, identity.generation) }) };
      if (ws.readyState === WebSocket.OPEN) {
        const previous = this.current.get(identity.runtimeId);
        if (previous && previous.generation >= identity.generation) ws.close(connectorClose.STALE_GENERATION, 'STALE_GENERATION');
        else {
          if (previous) this.fence(previous, connectorClose.STALE_GENERATION, 'STALE_GENERATION');
          this.current.set(identity.runtimeId, binding);
          ws.send(JSON.stringify({ type: 'connected', ...identity, ...(box
            ? { protocolVersion: boxWire.version, capabilities: boxWire.capabilities } : { protocolVersion: 1 }) }));
          this.audit('runtime.connected', identity);
        }
      }
    } catch (error) {
      ws.close(error instanceof ConnectorError ? connectorClose.UNAUTHORIZED : 1011, error instanceof ConnectorError ? error.code : 'UNAVAILABLE');
    }
    await closed;
    if (!binding) return;
    binding.box?.close();
    for (const request of binding.pending.values()) request.disconnected();
    const { runtimeId, generation } = binding;
    if (this.current.get(runtimeId) === binding) this.current.delete(runtimeId);
    try { await this.store.disconnect(runtimeId, generation); this.audit('runtime.disconnected', { runtimeId, generation }); }
    catch { this.audit('runtime.disconnect_failed', { runtimeId, generation }); }
  }

  private async boxTransport(route: BoxRoute, signal?: AbortSignal) {
    const { runtimeId, generation } = await this.store.boxScope(route);
    signal?.throwIfAborted();
    const connection = this.current.get(runtimeId);
    if (this.closing || !connection?.box?.open || connection.generation !== generation) throw boxOffline();
    return connection.box;
  }

  async openBoxCodex(route: BoxRoute, protocols: string[], signal?: AbortSignal) {
    if (this.peer) return this.peer.openBoxCodex(route, protocols, signal);
    return (await this.boxTransport(route, signal)).openCodex(protocols);
  }

  async requestBoxClaude(route: BoxRoute, request: ClaudeTunnelRequest, signal?: AbortSignal) {
    if (!validClaudeRequest(request)) throw new ConnectorError(400, 'INVALID_REQUEST', 'Invalid Claude transport request');
    if (this.peer) return this.peer.requestBoxClaude(route, request, signal);
    return (await this.boxTransport(route, signal)).requestClaude(request, signal);
  }

  async dispatch(projectId: string, operation: HostExecutionOperation, signal?: AbortSignal): Promise<unknown> {
    if (this.peer) return this.peer.dispatch(projectId, operation, signal);
    const write = !readsHostWorkspace(operation);
    const { runtimeId, generation, workspace } = await this.store.executionScope(projectId, write);
    const binding = this.current.get(runtimeId);
    if (this.closing || !binding || binding.generation !== generation || binding.ws.readyState !== WebSocket.OPEN) throw offline();
    if (!binding.engines?.includes(operation.agentKind)) throw new ConnectorError(409, 'ENGINE_UNAVAILABLE', '当前 Connector 未提供此执行引擎');
    if (readsClaudeBackground(operation.action) && !binding.backgroundTasks)
      throw new ConnectorError(409, 'BACKGROUND_TASKS_UNSUPPORTED', '请升级 Host Connector 后查看后台任务');
    if ('claudePermissionMode' in operation && operation.claudePermissionMode && !binding.permissionModes)
      throw new ConnectorError(409, 'PERMISSION_MODES_UNSUPPORTED', '请升级 Host Connector 后选择 Claude 权限模式');
    if (!binding.models && (operation.action === 'claude-defaults' || operation.action === 'codex-models'
      || 'claudeConfig' in operation && operation.claudeConfig || 'codexModel' in operation && operation.codexModel))
      throw new ConnectorError(409, 'MODELS_UNSUPPORTED', '请升级 Host Connector 后选择模型');
    signal?.throwIfAborted();
    if (operation.action === 'history' && operation.limit === 1) {
      // Overview and activity readers may reach this Gateway from different API replicas.
      // Keep only in-flight reads and let each caller stop waiting independently.
      const key = JSON.stringify([workspace.workspaceId, projectId, operation.agentKind, operation.sessionId, operation.cursor]);
      let read = binding.historyReads.get(key);
      if (!read) {
        read = this.sendOperation(binding, workspace, operation, false, 6_000)
          .finally(() => binding.historyReads.delete(key));
        binding.historyReads.set(key, read);
      }
      return abortable(read, signal);
    }
    const result = await this.sendOperation(binding, workspace, operation, write, connectorExecution.timeoutMs, signal);
    if (operation.action === 'claude-defaults' && !binding.permissionModes && result && typeof result === 'object')
      return { ...result, supportsPermissionModes: false };
    return result;
  }

  private async sendOperation(binding: Connection, workspace: WorkspaceScope, operation: HostExecutionOperation,
    write: boolean, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (binding.pending.size >= connectorExecution.maxPending || binding.ws.bufferedAmount > connectorExecution.maxBytes)
      throw new ConnectorError(429, 'RUNTIME_BUSY', 'Host Connector 繁忙');
    const { runtimeId, generation } = binding;
    const id = randomUUID();
    const metadata = { runtimeId, generation, projectId: workspace.projectId, requestId: id, action: operation.action };
    const deadline = Date.now() + timeoutMs;
    this.audit('runtime.execution_dispatched', metadata);
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timeout); signal?.removeEventListener('abort', abort); binding.pending.delete(id); };
      const complete: PendingRequest = {
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
        disconnected: () => {
          const error = interrupted(write);
          this.audit('runtime.execution_interrupted', { ...metadata, code: error.code });
          complete.reject(error);
        },
      };
      const abort = () => complete.disconnected();
      const timeout = setTimeout(abort, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      binding.pending.set(id, complete);
      binding.ws.send(JSON.stringify({ type: 'execute', generation, id, deadline, workspace, operation }), error => {
        if (error && binding.pending.has(id)) complete.disconnected();
      });
    });
  }

  private fence(connection: Connection, code: number, reason: string) {
    connection.box?.close();
    for (const request of connection.pending.values()) request.disconnected();
    connection.ws.close(code, reason);
  }

  disconnectRevoked(id: string, throughGeneration = Infinity) {
    const connection = this.current.get(id);
    if (connection && connection.generation <= throughGeneration) this.fence(connection, connectorClose.UNAUTHORIZED, 'UNAUTHORIZED');
  }

  async disconnectBox(id: string, throughGeneration: number) {
    this.disconnectRevoked(id, throughGeneration);
    // Every new route also checks the persistent generation. A missed peer
    // notification cannot admit new channels and heartbeat fences old ones.
    await this.peer?.disconnectRevoked(id, throughGeneration).catch(() => {});
  }

  async revoke(id: string) {
    await this.store.revoke(id);
    this.disconnectRevoked(id);
    await this.peer?.disconnectRevoked(id).catch(() => {});
    this.audit('runtime.revoked', { runtimeId: id });
  }

  async close() {
    this.closing = true;
    const servers = this.boxWss ? [this.wss, this.boxWss] : [this.wss];
    await Promise.all(servers.map(server => {
      for (const ws of server.clients) ws.terminate();
      return new Promise<void>(resolve => server.close(() => resolve()));
    }));
    await Promise.all(this.connections);
  }
}

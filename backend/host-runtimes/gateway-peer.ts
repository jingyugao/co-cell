import { createHmac, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createProxyServer } from 'httpxy';
import type { Socket } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { connectorExecution, executionEnvelope, readsHostWorkspace, type HostExecutionOperation } from '../../protocol/runtime-connector.js';
import type { GatewayPeer, HostGateway } from './gateway.js';
import { ConnectorError } from './store.js';
import { boxConnector as boxWire, isBoxId, validClaudeRequest, type ClaudeTunnelRequest } from '../../protocol/cellbox-connector.mjs';
import { resultUnknown, type NativeSocket } from './box-transport.js';

const prefix = '/internal/host-gateway';
const executionPath = prefix + '/execute';
const revokePath = prefix + '/disconnect-revoked';
const boxClaudePath = prefix + '/box/claude';
const boxCodexPath = prefix + '/box/codex';
const routeSchema = z.strictObject({ projectId: z.uuid(), boxId: z.string().refine(isBoxId), boxGeneration: z.coerce.number().int().positive() });

function bearer(secret: string) {
  if (!secret) throw new Error('Host Gateway authentication secret is required');
  return 'Bearer ' + createHmac('sha256', secret).update('cocell/host-gateway/v1').digest('base64url');
}

export function createGatewayPeer(url: string, secret: string): GatewayPeer {
  const origin = new URL(url);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
    throw new Error('Host Gateway URL must be an HTTP origin');
  const authorization = bearer(secret);
  const proxy = createProxyServer({ changeOrigin: false, xfwd: false, followRedirects: false, proxyTimeout: 10_000 });
  proxy.on('proxyReqWs', (upstream, _request, socket) => {
    upstream.on('upgrade', (_, peer) => {
      peer.setTimeout(0);
      socket.once('close', () => peer.destroy());
    });
    socket.once('close', () => upstream.destroy());
  });
  async function request(path: string, body: unknown, signal?: AbortSignal, write = false): Promise<unknown> {
    const timeout = AbortSignal.timeout(connectorExecution.timeoutMs + 3_000);
    let response: Response;
    try {
      signal?.throwIfAborted();
      response = await fetch(new URL(path, origin), { method: 'POST', redirect: 'error',
        headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch {
      if (write) throw path === boxClaudePath ? resultUnknown()
        : new ConnectorError(502, 'RESULT_UNKNOWN', 'Gateway 未确认接收结果，请刷新会话并核对原生状态');
      throw new ConnectorError(503, 'GATEWAY_UNAVAILABLE', 'Host Gateway 暂不可用');
    }
    if (response.status === 204) return;
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      if (typeof result?.code === 'string' && typeof result.error === 'string')
        throw new ConnectorError(response.status, result.code, result.error);
      throw new ConnectorError(503, 'GATEWAY_UNAVAILABLE', 'Host Gateway 暂不可用');
    }
    return result;
  }
  return {
    dispatch: (projectId: string, operation: HostExecutionOperation, signal?: AbortSignal) =>
      request(executionPath, { projectId, operation }, signal, !readsHostWorkspace(operation)),
    async disconnectRevoked(id: string, throughGeneration?: number) {
      await request(revokePath, { id, throughGeneration }, AbortSignal.timeout(2_000));
    },
    async openBoxCodex(route, protocols, signal) {
      signal?.throwIfAborted();
      const target = new URL(boxCodexPath, origin);
      target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
      target.search = new URLSearchParams({ ...route, boxGeneration: String(route.boxGeneration) }).toString();
      return new WebSocket(target, protocols, { headers: { authorization }, maxPayload: boxWire.maxNativeBytes,
        handshakeTimeout: boxWire.openMs + 3_000, perMessageDeflate: false });
    },
    async requestBoxClaude(route, input, signal) {
      return await request(boxClaudePath, { route, input }, signal, input.method !== 'GET') as Awaited<ReturnType<GatewayPeer['requestBoxClaude']>>;
    },
    async upgrade(request, socket, head) {
      delete request.headers.cookie;
      await proxy.ws(request, socket as Socket, { target: origin.origin }, head);
    },
  };
}

function authenticated(supplied: string | undefined, expected: Buffer) {
  const bytes = Buffer.from(supplied ?? '');
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

export function gatewayUpgrades(gateway: HostGateway, secret: string) {
  const expected = Buffer.from(bearer(secret));
  if (!gateway.boxesEnabled) return gateway.upgrade.bind(gateway);
  const selected = new WeakMap<IncomingMessage, string>();
  const server = new WebSocketServer({ noServer: true, maxPayload: boxWire.maxNativeBytes, perMessageDeflate: false,
    handleProtocols: (_protocols, request) => selected.get(request) || false });
  return async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url ?? '/', 'http://gateway.internal');
    if (url.pathname !== boxCodexPath) return gateway.upgrade(request, socket, head);
    let upstream: NativeSocket | undefined;
    const controller = new AbortController();
    const abort = () => { controller.abort(); upstream?.terminate(); };
    socket.once('close', abort);
    socket.once('error', abort);
    const reject = (status: number) => socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    try {
      if (!authenticated(request.headers.authorization, expected)) { reject(401); return; }
      const route = routeSchema.parse(Object.fromEntries(url.searchParams));
      const protocols = (request.headers['sec-websocket-protocol'] ?? '').split(',').map(value => value.trim()).filter(Boolean);
      upstream = await gateway.openBoxCodex(route, protocols, controller.signal);
      const channel = upstream;
      const early: Array<[WebSocket.RawData, boolean]> = [];
      let earlyBytes = 0;
      const size = (data: WebSocket.RawData) => Array.isArray(data) ? data.reduce((total, part) => total + part.length, 0) : data.byteLength;
      const buffer = (data: WebSocket.RawData, binary: boolean) => {
        earlyBytes += size(data);
        if (earlyBytes > boxWire.maxNativeBytes || early.length >= 32) channel.terminate();
        else early.push([data, binary]);
      };
      channel.on('message', buffer);
      await new Promise<void>((resolve, reject) => {
        if (channel.readyState === WebSocket.OPEN) { resolve(); return; }
        if (channel.readyState === WebSocket.CLOSED) { reject(new Error('Box channel already closed')); return; }
        channel.once('open', resolve);
        channel.once('error', reject);
        channel.once('close', () => reject(new Error('Box channel closed')));
      });
      controller.signal.throwIfAborted();
      if (channel.readyState !== WebSocket.OPEN) throw new Error('Box channel closed');
      selected.set(request, channel.protocol);
      server.handleUpgrade(request, socket, head, ws => {
        const close = () => { channel.terminate(); ws.terminate(); };
        const relay = (destination: NativeSocket) => (data: WebSocket.RawData, binary: boolean) => {
          if (destination.readyState !== WebSocket.OPEN || destination.bufferedAmount + size(data) > boxWire.maxFrameBytes) { close(); return; }
          try { destination.send(data, { binary }, error => { if (error) close(); }); }
          catch { close(); }
        };
        channel.off('message', buffer);
        const toClient = relay(ws);
        ws.on('message', relay(channel));
        channel.on('message', toClient);
        ws.once('close', close);
        ws.once('error', close);
        channel.once('error', close);
        channel.once('close', close);
        for (const [data, binary] of early) toClient(data, binary);
      });
    } catch (error) {
      upstream?.terminate();
      if (!socket.destroyed && !controller.signal.aborted) reject(error instanceof ConnectorError ? error.status : error instanceof z.ZodError ? 400 : 503);
    }
  };
}

export function gatewayApp(gateway: HostGateway, secret: string) {
  const app = new Hono();
  const expected = Buffer.from(bearer(secret));
  app.use(prefix + '/*', async (c, next) => {
    if (!authenticated(c.req.header('authorization'), expected)) return c.body(null, 401);
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use(prefix + '/*', (c, next) => bodyLimit({
    maxSize: c.req.path === boxClaudePath ? boxWire.maxFrameBytes : 1024 * 1024, onError: c => c.body(null, 413),
  })(c, next));
  app.onError((error, c) => {
    if (error instanceof ConnectorError) return c.json({ code: error.code, error: error.message }, error.status as 400);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.body(null, 400);
    return c.body(null, 503);
  });
  app.get('/healthz', c => c.body(null, 204));
  app.post(executionPath, async c => {
    const { projectId, operation } = executionEnvelope.parse(await c.req.json());
    return c.json(await gateway.dispatch(projectId, operation, c.req.raw.signal));
  });
  app.post(revokePath, async c => {
    const { id, throughGeneration } = z.strictObject({ id: z.uuid(), throughGeneration: z.number().int().nonnegative().optional() }).parse(await c.req.json());
    gateway.disconnectRevoked(id, throughGeneration);
    return c.body(null, 204);
  });
  if (gateway.boxesEnabled) app.post(boxClaudePath, async c => {
    const { route, input } = z.strictObject({ route: routeSchema, input: z.custom<ClaudeTunnelRequest>(validClaudeRequest) }).parse(await c.req.json());
    return c.json(await gateway.requestBoxClaude(route, input, c.req.raw.signal));
  });
  return app;
}

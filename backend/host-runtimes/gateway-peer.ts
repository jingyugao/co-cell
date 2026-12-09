import { createHmac, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createProxyServer } from 'httpxy';
import type { Socket } from 'node:net';
import { z } from 'zod';
import { connectorExecution, executionEnvelope, readsHostWorkspace, type HostExecutionOperation } from '../../protocol/runtime-connector.js';
import type { GatewayPeer, HostGateway } from './gateway.js';
import { ConnectorError } from './store.js';

const prefix = '/internal/host-gateway';
const executionPath = prefix + '/execute';
const revokePath = prefix + '/disconnect-revoked';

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
      if (write) throw new ConnectorError(502, 'RESULT_UNKNOWN', 'Gateway 未确认接收结果，请刷新会话并核对原生状态');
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
    async disconnectRevoked(id: string) { await request(revokePath, { id }, AbortSignal.timeout(2_000)); },
    async upgrade(request, socket, head) {
      delete request.headers.cookie;
      await proxy.ws(request, socket as Socket, { target: origin.origin }, head);
    },
  };
}

export function gatewayApp(gateway: HostGateway, secret: string) {
  const app = new Hono();
  const expected = Buffer.from(bearer(secret));
  app.use(prefix + '/*', async (c, next) => {
    const supplied = Buffer.from(c.req.header('authorization') ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return c.body(null, 401);
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use(prefix + '/*', bodyLimit({ maxSize: 1024 * 1024, onError: c => c.body(null, 413) }));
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
    const { id } = z.strictObject({ id: z.uuid() }).parse(await c.req.json());
    gateway.disconnectRevoked(id);
    return c.body(null, 204);
  });
  return app;
}

import { request as httpRequest, type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { ManagedToolCommand } from '../../protocol/secret-types.js';
import type { SecretService } from '../secrets/service.js';
import type { createManagedTools } from './managed.js';
import { RESOURCE_NAME, type ApiResourceList } from '../../protocol/api-resource-types.js';
import { HttpError } from '../../util/errors.js';
import type { ApiResourceStore } from './store.js';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const requestHeaders = ['accept', 'accept-encoding', 'accept-language', 'content-type', 'content-encoding', 'content-length',
  'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if-range', 'range', 'user-agent', 'idempotency-key'];
const responseExcluded = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'set-cookie', 'authorization']);

function upstreamPath(endpoint: URL, suffix: string) {
  const query = suffix.indexOf('?');
  const path = query < 0 ? suffix : suffix.slice(0, query);
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { throw new HttpError(400, '请求路径编码无效'); }
  // Reject nested escapes that a second URL decoder could turn into traversal.
  if (/%[a-f0-9]{2}/i.test(decoded) || /[\u0000-\u001f\u007f]/.test(decoded) ||
      decoded.startsWith('//') || decoded.includes('\\') || decoded.split('/').some(part => part === '.' || part === '..'))
    throw new HttpError(400, '无效的上游路径');
  return endpoint.pathname.replace(/\/$/, '') + (path || '/') + (query < 0 ? '' : suffix.slice(query));
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

const managedInput: z.ZodType<ManagedToolCommand> = z.strictObject({
  args: z.array(z.string().max(8192)).max(32),
  originHost: z.string().min(1).max(253).regex(/^[a-z0-9.-]+(?::\d+)?$/i).optional(),
});

async function readCommand(request: IncomingMessage) {
  if (request.method !== 'POST') throw new HttpError(405, '托管工具仅支持 POST');
  if (request.headers.origin || request.headers['content-type'] !== 'application/json')
    throw new HttpError(403, '不允许此托管工具请求');
  const size = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(size) || size < 1 || size > 64 * 1024) throw new HttpError(413, '工具参数长度无效');
  const chunks: Buffer[] = [];
  const deadline = setTimeout(() => request.destroy(), 5000);
  try {
    for await (const chunk of request) chunks.push(chunk);
    return managedInput.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch { throw new HttpError(400, '工具参数无效'); }
  finally { clearTimeout(deadline); }
}

export function createResourceProxy(store: Pick<ApiResourceStore, 'projectForBox' | 'available' | 'upstream'>,
  boxForPeer: (address: string) => Promise<string>,
  project?: (projectId: string, request: IncomingMessage, response: ServerResponse) => Promise<void>,
  managed?: ReturnType<typeof createManagedTools>, secrets?: SecretService) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.on('close', cancel);
    try {
      const box = await boxForPeer(request.socket.remoteAddress ?? '');
      const projectId = await store.projectForBox(box);
      const target = request.url ?? '';
      const oauth = /^\/proxy\/_cocell\/tools\/(lark-cli|meegle)(?:\/(lease|run))?$/.exec(target);
      if (oauth && secrets?.tools.oauth) {
        const action = oauth[2] === 'lease' || oauth[2] === 'run' ? oauth[2] : 'legacy';
        if (action === 'lease' && (request.method !== 'POST' || request.headers.origin ||
            request.headers['content-type'] !== 'application/octet-stream' || request.headers['content-length'] !== '1'))
          throw new HttpError(400, '无效的原生协调请求');
        const { args, originHost } = action === 'lease' ? { args: [], originHost: undefined } : await readCommand(request);
        if (originHost !== undefined) throw new HttpError(400, '不支持此参数');
        await secrets.tools.oauth.handle(secrets, box, projectId, oauth[1], args, action, response, controller.signal);
        return;
      }
      const command = /^\/proxy\/_cocell\/tools\/(glab|hindsight)$/.exec(target);
      if (command && managed) {
        const { args, originHost } = await readCommand(request);
        const result = await managed(box, projectId, command[1], args, controller.signal, originHost);
        response.writeHead(200, { 'Content-Type': Buffer.isBuffer(result) ? 'application/octet-stream' : 'application/json; charset=utf-8',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        response.end(result);
        return;
      }
      if (project && /^\/proxy\/_cocell\/project(?:[/?]|$)/.test(target)) {
        await project(projectId, request, response);
        return;
      }
      if (/^\/proxy\/?(?:\?|$)/.test(target)) {
        if (request.method !== 'GET') throw new HttpError(405, '资源列表仅支持 GET');
        json(response, 200, { resources: await store.available(projectId) } satisfies ApiResourceList);
        return;
      }
      const route = /^\/proxy\/([^/?]+)(.*)$/.exec(target);
      if (!route || !RESOURCE_NAME.test(route[1])) throw new HttpError(400, '代理路径中缺少有效的服务名');
      const [, service, suffix] = route;
      if (!methods.has(request.method ?? '')) throw new HttpError(405, '不支持此请求方法');
      const upstream = await store.upstream(projectId, service);
      const endpoint = new URL(upstream.endpoint);
      const path = upstreamPath(endpoint, suffix);
      const headers: OutgoingHttpHeaders = Object.create(null);
      for (const name of requestHeaders) if (request.headers[name] !== undefined) headers[name] = request.headers[name];
      Object.assign(headers, upstream.headers);
      const timeout = AbortSignal.timeout(60_000);
      const signal = AbortSignal.any([controller.signal, timeout]);
      const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
      // Node streams the original bytes (including compressed bodies) and never follows redirects.
      try {
        const upstreamResponse = await new Promise<IncomingMessage>((resolve, reject) => {
          const outgoing = send(endpoint, { path, method: request.method, headers, signal }, resolve);
          outgoing.on('error', reject);
          request.pipe(outgoing);
          outgoing.once('close', () => request.unpipe(outgoing));
        });
        const connectionHeaders = (upstreamResponse.headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
        const outgoingHeaders = { ...upstreamResponse.headers };
        for (const name of [...responseExcluded, ...connectionHeaders, upstream.authHeader]) delete outgoingHeaders[name];
        // Keep response representation metadata, but suppress echoed custom credential headers.
        const secrets: string[] = [];
        for (const [name, value] of Object.entries(upstream.headers)) {
          if (name.startsWith('content-')) continue;
          delete outgoingHeaders[name];
          if (value) secrets.push(value);
          const token = name === upstream.authHeader && value.match(/^[\w-]+ (.+)$/)?.[1];
          if (token) secrets.push(token);
        }
        for (const [name, value] of Object.entries(outgoingHeaders)) {
          if (secrets.some(secret => String(value).includes(secret))) delete outgoingHeaders[name];
        }
        outgoingHeaders['cache-control'] = 'no-store';
        response.writeHead(upstreamResponse.statusCode ?? 502, outgoingHeaders);
        await pipeline(upstreamResponse, response, { signal });
      } catch {
        throw new HttpError(timeout.aborted ? 504 : 502, timeout.aborted ? '上游请求超时' : '上游连接失败');
      }
    } catch (error) {
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      json(response, error instanceof HttpError ? error.status : 500,
        { error: error instanceof HttpError ? error.message : '代理请求失败' });
    } finally { response.off('close', cancel); }
  };
}

import { parseDocument } from 'yaml';
import { managedGlabPath } from '../../deploy/box-wrap/glab-http.mjs';
import type { ToolAuthorization } from '../../protocol/secret-types.js';
import { HttpError } from '../../util/errors.js';
import type { MountedToolHomes } from '../secrets/mounted-home.js';
import type { SecretService } from '../secrets/service.js';
import { hindsightRequest } from './hindsight.js';

interface ManagedRequest {
  url: URL;
  headers: Record<string, string>;
  body?: string;
  raw?: boolean;
  select?: (value: unknown) => unknown;
}

async function gitlabRequest(auth: ToolAuthorization, homes: MountedToolHomes, originHost?: string): Promise<ManagedRequest> {
  const path = managedGlabPath(auth.args);
  if (!path) throw new HttpError(400, '不支持此 GitLab 查询');
  // No request-supplied file paths or destinations. Multi-host and keyring
  // configurations require native resolution and cannot be guessed here.
  const file = await homes.read('.config/glab-cli/config.yml', 256 * 1024);
  const unavailable = () => new HttpError(503, 'GitLab 原生配置不可用');
  if (!file) throw unavailable();
  try {
    const doc = parseDocument(file.toString('utf8'), { prettyErrors: false });
    if (doc.errors.length || doc.warnings.length) throw unavailable();
    const { host, hosts } = doc.toJS({ maxAliasCount: 0 });
    if (typeof host !== 'string' || !/^[a-z0-9.-]+(?::\d+)?$/i.test(host) ||
        Object.keys(hosts).length !== 1 || !Object.hasOwn(hosts, host)) throw unavailable();
    const site = hosts[host];
    if (site.api_protocol !== 'https' || site.api_host !== host || typeof site.token !== 'string' ||
        !/^[\x21-\x7e]{1,8192}$/.test(site.token) || site.refresh_token || site.expires_at || site.use_keyring)
      throw unavailable();
    const url = new URL('https://' + host + '/api/v4' + path);
    if (originHost && originHost !== url.host) throw new HttpError(403, '当前仓库与托管 GitLab 站点不匹配');
    const raw = /\/(?:jobs\/\d+\/trace|repository\/files\/[^/]+\/raw)$/.test(url.pathname);
    return { url, headers: { 'private-token': site.token }, raw };
  } finally { file.fill(0); }
}

async function readResponse(response: Response, raw: boolean) {
  if (!response.ok || !response.body || (!raw && !response.headers.get('content-type')?.toLowerCase().includes('application/json'))) {
    await response.body?.cancel();
    throw new Error('Invalid upstream response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > (raw ? 16 : 4) * 1024 * 1024) throw new Error('Response too large');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks);
}

export function createManagedTools(secrets: SecretService, send = fetch) {
  return async (boxId: string, projectId: string, tool: string, args: string[], signal: AbortSignal, originHost?: string) => {
    let request: ManagedRequest;
    try {
      const auth = await secrets.authorize(boxId, tool, args, '', projectId);
      const homes = secrets.homes;
      if (!homes) throw new HttpError(503, '原生凭据存储不可用');
      request = tool === 'glab' ? await gitlabRequest(auth, homes, originHost) : await hindsightRequest(auth, homes);
    } catch (error) {
      // Script denial reasons and parser diagnostics may contain arguments or file data.
      throw new HttpError(error instanceof HttpError ? error.status : 503, '托管工具未获授权或配置不可用');
    }
    const timeout = AbortSignal.timeout(30_000);
    const { url, headers, body, select, raw = false } = request;
    try {
      const response = await send(url, { redirect: 'error', signal: AbortSignal.any([timeout, signal]),
        method: body === undefined ? 'GET' : 'POST', body,
        headers: { accept: raw ? '*/*' : 'application/json', ...(body !== undefined && { 'content-type': 'application/json' }), ...headers } });
      const bytes = await readResponse(response, raw);
      const keys = Object.values(headers).map(header => header.replace(/^Bearer /i, ''));
      if (keys.some(key => bytes.includes(key))) throw new Error('Credential in upstream response');
      if (raw) return bytes;
      const text = bytes.toString('utf8');
      const value = JSON.parse(text);
      const output = select ? JSON.stringify(select(value)) : text;
      // Guard against an upstream that echoes the authentication header in its JSON.
      const normalized = JSON.stringify(value);
      if (keys.some(key => normalized.includes(key))) throw new Error('Credential in upstream response');
      return output;
    } catch {
      throw new HttpError(timeout.aborted ? 504 : 502, '托管工具上游请求失败');
    }
  };
}

export const boxConnector = {
  version: 2, subprotocol: 'cocell.connector.v2', capabilities: ['codex-ws', 'claude-http'],
  maxNativeBytes: 8 * 1024 * 1024, maxHttpBytes: 4 * 1024 * 1024, maxFrameBytes: 12 * 1024 * 1024,
  maxChannels: 24, openMs: 10_000, httpMs: 20_000, heartbeatMs: 10_000, timeoutMs: 30_000,
};

export const isBoxId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const id = value => typeof value === 'string' && /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const text = (value, n) => typeof value === 'string' && value.length <= n;
const headers = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.entries(value).every(([key, header]) => allowed.includes(key) && text(header, 4096) && !/[\r\n\0]/.test(header));
const protocols = value => Array.isArray(value) && value.length <= 8 && new Set(value).size === value.length
  && value.every(entry => text(entry, 128) && /^[!#$%&'*+.^_`|~\w-]+$/.test(entry));
const encoded = (value, max) => text(value, Math.ceil(max / 3) * 4) && value.length % 4 === 0
  && !/[^a-zA-Z0-9+/=]/.test(value) && Buffer.byteLength(value, 'base64') <= max;

// Only the Box's own ACP host API is routable. Internal question callbacks stay local.
export function validClaudeRequest(value) {
  if (!value || !['GET', 'POST', 'PUT'].includes(value.method) || !text(value.path, 4096)
    || !headers(value.headers, ['content-type', 'if-none-match'])
    || (value.body !== undefined && (value.method === 'GET' || !text(value.body, boxConnector.maxHttpBytes)
      || Buffer.byteLength(value.body) > boxConnector.maxHttpBytes))) return false;
  if (!value.path.startsWith('/') || /[\\#\x00-\x20\x7f]/.test(value.path)) return false;
  const pathname = value.path.split('?', 1)[0];
  return value.method === 'GET' && ['/health', '/model-defaults'].includes(pathname)
    || /^\/sessions\/[a-zA-Z0-9_-]{1,128}(?:\/(?:verify|binding|writer|kill-writer|takeover|turns|stop|answers|reconcile|background-tasks(?:\/[a-zA-Z0-9_-]{1,96}\/logs)?))?$/.test(pathname);
}

export function parseTunnelFrame(value, direction) {
  if (!value || !id(value.channelId) || !Number.isSafeInteger(value.generation) || value.generation < 1) return undefined;
  switch (value.type) {
    case 'open':
      if (direction === 'toBox' && (value.service === 'codex-ws' && protocols(value.protocols)
        || value.service === 'claude-http' && validClaudeRequest(value.request))) return value;
      break;
    case 'opened':
      if (direction === 'fromBox' && (value.protocol === '' || protocols([value.protocol]))) return value;
      break;
    case 'data':
      if (typeof value.binary === 'boolean' && encoded(value.data, boxConnector.maxNativeBytes)) return value;
      break;
    case 'cancel':
      if (direction === 'toBox') return value;
      break;
    case 'closed':
      if (direction === 'fromBox' && ['UPSTREAM_CLOSED', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_INTERRUPTED', 'RUNTIME_BUSY'].includes(value.code)) return value;
      break;
    case 'result':
      if (direction === 'fromBox' && Number.isInteger(value.status) && value.status >= 200 && value.status <= 599
        && headers(value.headers, ['content-type', 'etag', 'cache-control', 'last-modified', 'retry-after'])
        && encoded(value.body, boxConnector.maxHttpBytes)
        && (![204, 205, 304].includes(value.status) || value.body === '')) return value;
      break;
  }
}

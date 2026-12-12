import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { boxConnector as wire, isBoxId, parseTunnelFrame } from '../../protocol/cellbox-connector.mjs';

const exec = promisify(execFile);
const connectPath = '/api/connector/v1/connect';

export async function hasBoxConnector(boxId, sharedDirectory) {
  if (!isBoxId(boxId)) return false;
  try { await access(join(sharedDirectory, 'runtime', 'connectors', boxId)); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  return true;
}

export async function readBoxCredential(boxId, sharedDirectory, signal) {
  if (boxId && !await hasBoxConnector(boxId, sharedDirectory)) return;
  // Guest reads the private, Box-scoped slot. Credentials are captured in
  // memory and are never passed in argv, printed in logs or stored in the workspace.
  const { stdout } = await exec('/opt/cellbox/bin/cellbox-container-agent', ['tool', 'cocell_tool', '@connector'],
    { timeout: 5_000, maxBuffer: 4096, signal });
  const config = JSON.parse(stdout);
  const matchesBox = boxId ? config?.boxId === boxId : await hasBoxConnector(config?.boxId, sharedDirectory);
  if (matchesBox && /^[a-zA-Z0-9_-]{43}$/.test(config.credential)
    && Number.isSafeInteger(config.boxGeneration) && config.boxGeneration > 0) return config;
}

function gatewayAddress(value) {
  const url = new URL(value);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
      || url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new Error('Invalid Box Gateway origin');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = connectPath;
  return url;
}

async function httpResult(response) {
  const parts = [];
  let length = 0;
  const reader = response.body?.getReader();
  try {
    if (reader) for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > wire.maxHttpBytes) throw new Error('ACP response too large');
      parts.push(value);
    }
  } catch (error) { await reader?.cancel().catch(() => {}); throw error; }
  finally { reader?.releaseLock(); }
  const headers = {};
  for (const name of ['content-type', 'etag', 'cache-control', 'last-modified', 'retry-after']) {
    const value = response.headers.get(name);
    if (value !== null && value.length <= 4096) headers[name] = value;
  }
  return { status: response.status, headers, body: Buffer.concat(parts, length).toString('base64') };
}

function connect(config, { codexUrl, claudeUrl, takeoverToken, signal, onHealthy }) {
  const socket = new WebSocket(gatewayAddress(config.url), wire.subprotocol, {
    headers: { Authorization: 'Bearer ' + config.credential }, maxPayload: wire.maxFrameBytes,
    handshakeTimeout: wire.openMs, perMessageDeflate: false,
  });
  return new Promise(resolve => {
    const channels = new Map();
    let generation, heartbeat, pendingHeartbeat = false, healthy = false;
    const deadline = setTimeout(() => socket.terminate(), wire.timeoutMs);
    const stop = () => socket.terminate();
    signal.addEventListener('abort', stop, { once: true });
    socket.on('error', stop);
    socket.once('close', () => {
      signal.removeEventListener('abort', stop);
      clearTimeout(deadline);
      clearInterval(heartbeat);
      for (const channel of channels.values()) channel.close();
      channels.clear();
      resolve(healthy);
    });
    if (signal.aborted) stop();

    const send = (frame, channelId) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const message = JSON.stringify({ ...frame, generation, ...(channelId && { channelId }) });
      if (Buffer.byteLength(message) + socket.bufferedAmount > wire.maxFrameBytes) { stop(); return; }
      socket.send(message, error => { if (error) stop(); });
    };
    const finish = (id, channel, frame) => {
      if (channels.get(id) !== channel) return;
      channels.delete(id);
      channel.close();
      if (frame) send(frame, id);
    };
    const closed = (id, channel, code) => finish(id, channel, { type: 'closed', code });

    function openCodex(id, protocols) {
      const upstream = new WebSocket(codexUrl, protocols, { maxPayload: wire.maxNativeBytes, handshakeTimeout: wire.openMs, perMessageDeflate: false });
      const channel = {
        close: () => upstream.terminate(),
        data(frame) {
          const data = Buffer.from(frame.data, 'base64');
          if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount + data.length > wire.maxNativeBytes) {
            closed(id, channel, 'UPSTREAM_INTERRUPTED'); return;
          }
          upstream.send(data, { binary: frame.binary }, error => { if (error) closed(id, channel, 'UPSTREAM_INTERRUPTED'); });
        },
      };
      channels.set(id, channel);
      upstream.once('open', () => send({ type: 'opened', protocol: upstream.protocol }, id));
      upstream.on('message', (data, binary) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        send({ type: 'data', binary, data: bytes.toString('base64') }, id);
      });
      upstream.on('error', () => closed(id, channel, 'UPSTREAM_UNAVAILABLE'));
      upstream.once('close', () => closed(id, channel, 'UPSTREAM_CLOSED'));
    }

    function openClaude(id, request) {
      const controller = new AbortController();
      const channel = { close: () => controller.abort() };
      channels.set(id, channel);
      void (async () => {
        try {
          // Only the path varies. Preserve the fixed loopback origin even if
          // a path starts with unusual URL characters.
          const headers = new Headers(request.headers);
          if (takeoverToken && /\/(writer|takeover|kill-writer)$/.test(request.path))
            headers.set('x-cocell-takeover', takeoverToken);
          const response = await fetch(claudeUrl + request.path, { method: request.method, headers,
            body: request.body, redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(wire.httpMs)]) });
          finish(id, channel, { type: 'result', ...await httpResult(response) });
        } catch { closed(id, channel, 'UPSTREAM_INTERRUPTED'); }
      })();
    }

    function sendHeartbeat() {
      if (pendingHeartbeat) return;
      pendingHeartbeat = true;
      send({ type: 'heartbeat' });
    }
    socket.on('message', (raw, binary) => {
      if (binary) { stop(); return; }
      let value;
      try { value = JSON.parse(raw.toString()); } catch { stop(); return; }
      if (!generation) {
        if (value?.type !== 'connected' || value.protocolVersion !== wire.version || !Number.isSafeInteger(value.generation)
          || value.generation < 1 || !Array.isArray(value.capabilities)
          || !wire.capabilities.every(capability => value.capabilities.includes(capability))) { stop(); return; }
        generation = value.generation;
        deadline.refresh();
        heartbeat = setInterval(sendHeartbeat, wire.heartbeatMs);
        sendHeartbeat();
        return;
      }
      if (value?.generation !== generation) { stop(); return; }
      if (value.type === 'heartbeatAck' && pendingHeartbeat) {
        pendingHeartbeat = false;
        deadline.refresh();
        if (!healthy) {
          healthy = true;
          onHealthy?.();
        }
        return;
      }
      const frame = parseTunnelFrame(value, 'toBox');
      if (!frame) { stop(); return; }
      const id = frame.channelId;
      const existing = channels.get(id);
      if (frame.type === 'open') {
        if (existing) { stop(); return; }
        if (channels.size >= wire.maxChannels) send({ type: 'closed', code: 'RUNTIME_BUSY' }, id);
        else if (frame.service === 'codex-ws') openCodex(id, frame.protocols);
        else openClaude(id, frame.request);
      } else if (frame.type === 'cancel' && existing) finish(id, existing);
      else if (frame.type === 'data' && existing?.data) existing.data(frame);
    });
  });
}

export async function runBoxConnector({ boxId, signal, sharedDirectory,
  credential = signal => readBoxCredential(boxId, sharedDirectory, signal),
  codexUrl = 'ws://127.0.0.1:4500', claudeUrl = 'http://127.0.0.1:4501',
  log = () => {}, onHealthy, takeoverToken,
}) {
  // Unassigned Warm Boxes have no bound identity and never consult the slot.
  if (!isBoxId(boxId)) return;
  let backoff = 500;
  while (!signal.aborted) {
    try {
      const config = await credential(signal);
      if (!config) { await delay(5_000, undefined, { signal }); continue; }
      signal.throwIfAborted();
      if (await connect(config, { codexUrl, claudeUrl, takeoverToken, signal, onHealthy })) backoff = 500;
      if (!signal.aborted) log('Box Connector disconnected; retrying');
    } catch {
      if (!signal.aborted) log('Box Connector unavailable; retrying');
    }
    if (signal.aborted) break;
    await delay(backoff + Math.random() * 250, undefined, { signal }).catch(() => {});
    backoff = Math.min(backoff * 2, 10_000);
  }
}

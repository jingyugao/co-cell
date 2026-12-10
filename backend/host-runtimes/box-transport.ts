import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket, type RawData } from 'ws';
import { boxConnector as wire, type BoxReceiveFrame, type BoxSendFrame, type ClaudeTunnelRequest,
  type ClaudeTunnelResult } from '../../protocol/cellbox-connector.mjs';
import { ConnectorError } from './store.js';

export const boxOffline = () => new ConnectorError(503, 'RUNTIME_OFFLINE', 'Box Connector 离线');
const unavailable = () => new ConnectorError(503, 'ENGINE_UNAVAILABLE', 'Box 原生引擎暂不可用');
const busy = () => new ConnectorError(429, 'RUNTIME_BUSY', 'Box Connector 通道已满');
export const resultUnknown = () => new ConnectorError(502, 'RESULT_UNKNOWN', 'Claude 接收结果未知，请刷新会话并核对原生状态');
const interrupted = () => new ConnectorError(504, 'BOX_READ_INTERRUPTED', 'Box 读取中断，请重试');

export interface NativeSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  readonly protocol: string;
  send(data: string | RawData, options?: { binary?: boolean }, done?: (error?: Error) => void): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'message', listener: (data: RawData, binary: boolean) => void): this;
  once(event: 'open', listener: () => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  once(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  off(event: 'open' | 'error' | 'close' | 'message', listener: (...args: any[]) => void): this;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

type Outgoing = BoxSendFrame extends infer Frame ? Frame extends BoxSendFrame ? Omit<Frame, 'channelId' | 'generation'> : never : never;
type Channel = { onFrame(frame: BoxReceiveFrame): void; disconnect(): void };

class CodexChannel extends EventEmitter implements NativeSocket {
  readyState: number = WebSocket.CONNECTING;
  protocol = '';
  constructor(private readonly tunnel: BoxTransport, private readonly id: string, private readonly protocols: string[]) {
    super();
    // EventEmitter must also handle failure during consumer cleanup.
    this.on('error', () => {});
  }
  get bufferedAmount() { return this.tunnel.bufferedAmount; }
  onFrame(frame: BoxReceiveFrame) {
    if (frame.type === 'opened' && this.readyState === WebSocket.CONNECTING && (!frame.protocol || this.protocols.includes(frame.protocol))) {
      this.protocol = frame.protocol;
      this.readyState = WebSocket.OPEN;
      this.emit('open');
    } else if (frame.type === 'data' && this.readyState === WebSocket.OPEN) {
      this.emit('message', Buffer.from(frame.data, 'base64'), frame.binary);
    } else if (frame.type === 'closed') {
      this.finish(frame.code === 'UPSTREAM_CLOSED' ? 1000 : 1011,
        frame.code === 'RUNTIME_BUSY' ? busy() : unavailable());
    } else {
      this.tunnel.cancel(this.id);
      this.finish(1008, unavailable());
    }
  }
  send(data: string | RawData, options?: { binary?: boolean }, done?: (error?: Error) => void) {
    const bytes = Array.isArray(data) ? Buffer.concat(data) : typeof data === 'string' ? Buffer.from(data)
      : Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (this.readyState !== WebSocket.OPEN || bytes.length > wire.maxNativeBytes
        || !this.tunnel.send(this.id, { type: 'data', data: bytes.toString('base64'), binary: options?.binary ?? typeof data !== 'string' })) {
      const error = unavailable();
      if (done) done(error);
      else throw error;
    } else done?.();
  }
  finish(code: number, error?: Error) {
    if (this.readyState === WebSocket.CLOSED) return;
    const opening = this.readyState === WebSocket.CONNECTING;
    this.readyState = WebSocket.CLOSED;
    this.tunnel.remove(this.id);
    if (opening) this.emit('error', error ?? unavailable());
    this.emit('close', code, Buffer.alloc(0));
  }
  disconnect() { this.finish(1011, boxOffline()); }
  close(code = 1000) { this.tunnel.cancel(this.id); this.finish(code); }
  terminate() { this.close(1001); }
}

/** One owner per Box connection. Each channel owns its own upstream and deadline. */
export class BoxTransport {
  private readonly channels = new Map<string, Channel>();
  private closed = false;
  constructor(private readonly socket: WebSocket, readonly generation: number) {}

  get bufferedAmount() { return this.socket.bufferedAmount; }
  get open() { return !this.closed && this.socket.readyState === WebSocket.OPEN; }

  private reserve() {
    if (!this.open) throw boxOffline();
    if (this.channels.size >= wire.maxChannels || this.bufferedAmount >= wire.maxFrameBytes) throw busy();
    return randomUUID();
  }

  openCodex(protocols: string[] = []): NativeSocket {
    const id = this.reserve();
    const channel = new CodexChannel(this, id, protocols);
    const timeout = setTimeout(() => { this.cancel(id); channel.finish(1011, unavailable()); }, wire.openMs);
    channel.once('close', () => clearTimeout(timeout));
    channel.once('open', () => clearTimeout(timeout));
    this.channels.set(id, channel);
    // Attach the consumer's listeners before the first open or failure.
    setImmediate(() => {
      if (this.channels.has(id) && !this.send(id, { type: 'open', service: 'codex-ws', protocols })) channel.disconnect();
    });
    return channel;
  }

  requestClaude(request: ClaudeTunnelRequest, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const id = this.reserve();
    const indeterminate = request.method === 'GET' ? interrupted : resultUnknown;
    return new Promise<ClaudeTunnelResult>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        this.remove(id);
        signal?.removeEventListener('abort', abort);
      };
      const abort = () => { this.cancel(id); cleanup(); reject(indeterminate()); };
      const timeout = setTimeout(abort, wire.httpMs);
      signal?.addEventListener('abort', abort, { once: true });
      this.channels.set(id, {
        onFrame: frame => {
          cleanup();
          if (frame.type === 'result') resolve({ status: frame.status, headers: frame.headers, body: frame.body });
          else if (frame.type === 'closed' && frame.code === 'RUNTIME_BUSY') reject(busy());
          else reject(indeterminate());
        },
        disconnect: () => { cleanup(); reject(indeterminate()); },
      });
      if (!this.send(id, { type: 'open', service: 'claude-http', request })) { cleanup(); reject(boxOffline()); }
    });
  }

  send(id: string, frame: Outgoing) {
    if (!this.open) return false;
    const message = JSON.stringify({ ...frame, channelId: id, generation: this.generation });
    if (Buffer.byteLength(message) + this.bufferedAmount > wire.maxFrameBytes) {
      this.socket.terminate();
      this.close();
      return false;
    }
    this.socket.send(message, error => { if (error) this.socket.terminate(); });
    return true;
  }

  receive(frame: BoxReceiveFrame) { this.channels.get(frame.channelId)?.onFrame(frame); }
  remove(id: string) { this.channels.delete(id); }
  cancel(id: string) { if (this.channels.has(id)) this.send(id, { type: 'cancel' }); }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const channel of this.channels.values()) channel.disconnect();
  }
}

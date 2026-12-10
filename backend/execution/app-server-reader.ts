import { abortable } from '../../util/abortable.js';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerRpcError, CodexAppServerClient } from '../../packages/agentcore/src/index.mjs';
import type { SandboxExtension } from '@co-cell/sandbox';
import type { NativeSocket } from '../host-runtimes/box-transport.js';
import { ConnectorError } from '../host-runtimes/store.js';

export type AppServerEndpoint = { url: string; headers?: Record<string, string>; openSocket?: never }
  | { openSocket(protocols?: string[], signal?: AbortSignal): Promise<NativeSocket>; url?: never; headers?: never };

type Connection = {
  id: string;
  opening: AbortController;
  ready: Promise<CodexAppServerClient>;
  users: number;
  retired: boolean;
  timer?: ReturnType<typeof setTimeout>;
  disposal?: Promise<void>;
  drained: Promise<unknown>;
  finish(error?: unknown): void;
};

/** Execution, history and turn control share a transport without waking a Sandbox. */
export class AppServerReader {
  private connections = new Map<string, Connection>();
  private live = new Set<Connection>();
  private closed = false;

  readonly extension: SandboxExtension = {
    name: 'app-server-read-connections',
    pre: async context => {
      if (!context.sandboxId || !['pause', 'checkpoint', 'destroy'].includes(context.action)) return;
      await this.closeIdle(context.sandboxId);
    },
  };

  constructor(private endpoint: (id: string) => Promise<AppServerEndpoint>,
    private onCleanupError: (error: unknown) => void, private idleMs = 60_000) {}

  /** A listener or a cached connection alone cannot prove a restored process is responsive. */
  async waitUntilReady(id: string, signal?: AbortSignal, timeoutMs = 30_000): Promise<void> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline;
    for (;;) {
      waiting.throwIfAborted();
      try {
        // Opening performs initialize; this read-only RPC also checks cached
        // connections without starting a thread or consuming model tokens.
        await this.read(id, async client => {
          const response = await client.request('thread/loaded/list', {});
          if (!Array.isArray(response?.data)) throw new Error('App Server readiness response is invalid');
        }, waiting);
        return;
      } catch (error) {
        waiting.throwIfAborted();
        // Retry only startup transport races. A connected request waiting for
        // restored pages keeps the entire deadline; RPC/protocol errors surface.
        if (!(error instanceof ConnectorError && error.code === 'RUNTIME_OFFLINE') && (!(error instanceof Error) || ![
          'App Server WebSocket connection failed',
          'App Server WebSocket transport failed',
          'App Server WebSocket closed',
        ].includes(error.message))) throw error;
        await delay(200, undefined, { signal: waiting });
      }
    }
  }

  async read<T>(id: string, action: (client: CodexAppServerClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lease = await this.acquire(id, signal);
    try { return await abortable(action(lease.client), signal); }
    catch (error) {
      if (!(error instanceof AppServerRpcError)) lease.retire();
      throw error;
    } finally { await lease.release(); }
  }

  async acquire(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('App Server reader is closed');
    let connection = this.connections.get(id);
    if (!connection) {
      let finish!: Connection['finish'];
      const drained = new Promise(resolve => { finish = resolve; });
      connection = { id, opening: new AbortController(), ready: undefined!, users: 0, retired: false, drained, finish };
      this.live.add(connection);
      const current = connection;
      this.connections.set(id, current);
      current.ready = this.open(id, current);
    }
    clearTimeout(connection.timer);
    connection.users++;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      connection.users--;
      if (!connection.users) {
        if (connection.retired) { this.dispose(connection); if (signal?.aborted) await connection.drained; }
        else {
          connection.timer = setTimeout(() => this.retire(id, connection!), this.idleMs);
          connection.timer.unref();
        }
      }
    };
    try {
      const client = await abortable(connection.ready, signal);
      return { client, release, retire: () => this.retire(id, connection) };
    } catch (error) {
      this.retire(id, connection);
      await release();
      throw error;
    }
  }

  /** Release our unused cached sockets; active requests and races go to Cellbox admission. */
  async closeIdle(id: string): Promise<void> {
    const idle = [...this.live].filter(connection => connection.id === id && !connection.users);
    for (const connection of idle) this.retire(id, connection);
    const errors = await Promise.all(idle.map(connection => connection.drained));
    const error = errors.find(error => error !== undefined);
    if (error !== undefined) throw error;
  }

  private async open(id: string, connection: Connection) {
    const endpoint = await abortable(this.endpoint(id), connection.opening.signal);
    const client = new CodexAppServerClient({ ...endpoint,
      ...(endpoint.openSocket && { openSocket: () => endpoint.openSocket([], connection.opening.signal) }), requestTimeoutMs: 30_000 });
    client.on('request', message => {
      // Resuming also replays pending questions. Readers leave these for the
      // interactive client; rejecting one would resolve it for every client.
      if (message.method !== 'item/tool/requestUserInput')
        client.respondError(message.id, { code: -32601, message: `Unhandled server request: ${message.method}` });
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await abortable(Promise.race([client.connect(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('App Server connection timed out')), 30_000);
      })]), connection.opening.signal);
      client.once('closed', () => this.retire(id, connection));
      return client;
    } catch (error) {
      try { await client.close(); } catch (cleanupError) { this.onCleanupError(cleanupError); }
      throw error;
    } finally { clearTimeout(timer); }
  }

  private retire(id: string, connection: Connection) {
    connection.retired = true;
    clearTimeout(connection.timer);
    if (this.connections.get(id) === connection) this.connections.delete(id);
    if (!connection.users || this.closed) this.dispose(connection);
  }

  private dispose(connection: Connection) {
    if (connection.disposal) return;
    connection.opening.abort(new Error('App Server read connection retired'));
    connection.disposal = (async () => {
      let failure;
      let client;
      try {
        try { client = await connection.ready; } catch { return; }
        await client.close();
      } catch (error) { failure = error; this.onCleanupError(error); }
      finally { this.live.delete(connection); connection.finish(failure); }
    })();
  }

  async close() {
    this.closed = true;
    const connections = [...this.live];
    for (const connection of connections) this.retire(connection.id, connection);
    await Promise.all(connections.map(connection => connection.drained));
  }
}

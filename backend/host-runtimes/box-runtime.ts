import { setTimeout as delay } from 'node:timers/promises';
import type { BoxCredential, BoxRoute } from '../../protocol/cellbox-connector.mjs';
import type { AppServerEndpoint } from '../execution/app-server-reader.js';
import { ConnectorError } from './store.js';
import type { HostGateway } from './gateway.js';

export class BoxConnectorRuntime {
  private readonly origin: URL;

  constructor(private readonly gateway: HostGateway, publicUrl: string, private readonly secret: string,
    private readonly enableNewBoxes: boolean, private readonly projectIds: readonly string[] = []) {
    this.origin = new URL(publicUrl);
    if (enableNewBoxes && this.origin.protocol !== 'https:'
        && !(this.origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(this.origin.hostname)))
      throw new Error('Cellbox Connector requires an HTTPS public origin');
  }

  enablesNewBox(projectId: string | undefined) {
    return this.enableNewBoxes && Boolean(projectId && (!this.projectIds.length || this.projectIds.includes(projectId)));
  }

  binding(boxId: string) { return this.gateway.store.boxBinding(boxId); }

  async provision(route: BoxRoute): Promise<BoxCredential> {
    const { credential, binding, replacedGeneration } = await this.gateway.store.bindBox(route, this.secret);
    if (replacedGeneration !== undefined) await this.gateway.disconnectBox(binding.runtimeId, replacedGeneration);
    const { projectId, boxId, boxGeneration } = binding;
    return { projectId, boxId, boxGeneration, url: this.origin.origin, credential };
  }

  async revoke(boxId: string) {
    const binding = await this.binding(boxId);
    if (binding) await this.gateway.revoke(binding.runtimeId);
  }

  async appServer(boxId: string): Promise<AppServerEndpoint | undefined> {
    const route = await this.binding(boxId);
    if (route) {
      const { projectId, boxGeneration } = route;
      return { openSocket: (protocols = [], signal) => this.gateway.openBoxCodex({ boxId, projectId, boxGeneration }, protocols, signal) };
    }
  }

  async claude(boxId: string, path: string, options: RequestInit): Promise<Response | undefined> {
    const binding = await this.binding(boxId);
    if (!binding) return;
    const { projectId, boxGeneration } = binding;
    if (options.body !== undefined && typeof options.body !== 'string') throw new Error('Invalid Claude request body');
    const source = new Headers(options.headers);
    const headers: Record<string, string> = {};
    for (const name of ['content-type', 'if-none-match']) {
      const value = source.get(name);
      if (value !== null) headers[name] = value;
    }
    const result = await this.gateway.requestBoxClaude({ boxId, projectId, boxGeneration },
      { path, method: options.method ?? 'GET', headers, body: options.body }, options.signal ?? undefined);
    return new Response(result.body ? Buffer.from(result.body, 'base64') : null, { status: result.status, headers: result.headers });
  }

  async waitClaude(boxId: string, signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted();
      try {
        const response = await this.claude(boxId, '/health', { signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) });
        if (!response) throw new Error('Box Connector binding is missing');
        if (response.ok && (await response.json()).protocol === 'cocell-claude-acp-v1') return;
      } catch (error) {
        if (!(error instanceof ConnectorError && ['RUNTIME_OFFLINE', 'BOX_READ_INTERRUPTED', 'GATEWAY_UNAVAILABLE'].includes(error.code))) throw error;
      }
      await delay(200, undefined, { signal });
    }
  }
}

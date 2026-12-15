import { request, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { decodeCliResult } from '../../deploy/box-wrap/cli-gateway.mjs';
import type { DynamicToolInput } from '../../protocol/tool-types.js';
import { oauthTool } from '../tools/managed.js';
import type { ToolAuthorization } from '../../protocol/secret-types.js';
import { HttpError } from '../../util/errors.js';
import type { SharedCoordinator } from '../infra/storage/coordination.js';
import type { SecretService } from '../secrets/service.js';

const unavailable = () => new HttpError(503, '原生认证服务暂不可用');

/** One shared native identity per tool. Old releases and system callers use
 * the same lock via the protected launcher, independently of the CLI gateway rollout. */
export class OAuthRelay {
  private readonly pending = new Set<string>();
  constructor(private coordinator: SharedCoordinator, private socketDirectory: string, private projects: ReadonlySet<string>,
    private packages: Record<'lark-cli' | 'meegle', string>) {
    if (!['lark-cli', 'meegle'].every(name => /^[a-f0-9]{64}$/.test(packages[name as keyof typeof packages])))
      throw new Error('OAuth relay requires both verified package versions');
  }
  matches(tool: DynamicToolInput) {
    return (tool.name === 'lark-cli' || tool.name === 'meegle') && tool.packageVersion === this.packages[tool.name] && oauthTool(tool);
  }
  forwards(project: string) { return this.projects.has('*') || this.projects.has(project); }
  get forwarding() { return this.projects.size > 0; }

  async exclusive<T>(tool: string, action: (signal: AbortSignal) => Promise<T>, signal = new AbortController().signal) {
    if (tool !== 'lark-cli' && tool !== 'meegle') return action(signal);
    // At most one connection per identity per replica, including under contention.
    const deadline = Date.now() + 5000;
    do {
      signal.throwIfAborted();
      if (!this.pending.has(tool)) {
        this.pending.add(tool);
        try {
          const lease = await this.coordinator.tryAcquire('oauth:' + tool);
          if (lease) {
            try {
              const held = AbortSignal.any([signal, lease.signal]);
              held.throwIfAborted();
              const result = await action(held);
              lease.assertHeld();
              return result;
            } finally { await lease.release(); }
          }
        } finally { this.pending.delete(tool); }
      }
      await delay(150, undefined, { signal });
    } while (Date.now() < deadline);
    throw new HttpError(409, '当前身份正在使用中，请稍后再试');
  }

  async handle(secrets: SecretService, box: string, project: string, tool: string, args: string[],
    action: 'legacy' | 'run' | 'lease', response: ServerResponse, signal: AbortSignal) {
    const authorize = async () => {
      try { return await secrets.authorize(box, tool, args, '', project); }
      catch (error) { throw new HttpError(error instanceof HttpError ? error.status : 503, '工具未获授权或配置不可用'); }
    };
    // Reject before contending for a lock. Only script-free definitions are eligible.
    const initial = await authorize();
    // Older clients expect a business JSON response. Return them to the
    // protected broker, which now hands them the same CLI gateway client.
    if (action === 'legacy' || (action === 'run' && !this.forwards(project))) {
      response.writeHead(204, { 'X-CoCell-Tool': 'native', 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (action === 'lease' && this.forwards(project)) throw new HttpError(403, '此项目已切换到 CLI 网关');
    await this.exclusive(tool, async held => {
      // Grants or the original package may have changed while waiting.
      const auth = await authorize();
      held.throwIfAborted();
      if (JSON.stringify(initial.execution) !== JSON.stringify(auth.execution)) throw unavailable();
      if (action === 'lease') return hold(response, held, auth.execution.timeoutMs);
      const bytes = await runTool(join(this.socketDirectory, tool, 'relay.sock'), auth, held);
      held.throwIfAborted();
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(bytes);
    }, signal);
  }
}

async function hold(response: ServerResponse, signal: AbortSignal, timeout: number) {
  // An explicit end byte distinguishes a child that has exited from a broken
  // connection. On disconnect allow the guest watchdog time to kill its group.
  if (response.req.complete) throw unavailable();
  response.req.once('end', () => response.end()).resume();
  response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
  const beat = () => { if (!response.write('.')) response.destroy(); };
  beat();
  const timer = setInterval(beat, 500);
  try { await delay(timeout + 1000, undefined, { signal }); }
  catch { /* Client closed after command completion, or lease lost. */ }
  finally {
    clearInterval(timer);
    if (!response.req.complete) {
      response.destroy();
      await delay(2100);
    }
  }
}

async function runTool(socketPath: string, { tool, args, execution }: ToolAuthorization, held: AbortSignal) {
  const { timeoutMs, env } = execution;
  const signal = AbortSignal.any([held, AbortSignal.timeout(timeoutMs + 1000)]);
  const body = Buffer.from(JSON.stringify({ tool, args, timeoutMs, user: env.USER }));
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      request({ socketPath, method: 'POST', path: '/run', signal, agent: false,
        headers: { 'content-type': 'application/json', 'content-length': body.length } }, resolve)
        .once('error', reject).end(body);
    });
    if (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] ?? '')) {
      response.destroy();
      throw unavailable();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      if ((size += chunk.length) > 2 * 1024 * 1024) throw unavailable();
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    decodeCliResult(JSON.parse(bytes.toString('utf8')));
    return bytes;
  } catch { throw new HttpError(signal.aborted ? 504 : 502, 'CLI 网关调用失败'); }
}

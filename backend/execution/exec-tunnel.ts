import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { HttpError } from '../../util/errors.js';

type Route = { projectId: string; path: string; pending: number; sockets: Set<Duplex> };
const busy = () => new HttpError(409, '项目执行中或正在切换 Sandbox');

/** Codex keeps idle environments connected. Cellbox treats even an idle
 * WebSocket as a lifecycle fence, so each Box needs an independently
 * revocable transport. Only the private App Server gets the loopback URL. */
export class ExecTunnels {
  private readonly routes = new Map<string, Route>();
  private readonly locked = new Set<string>();
  private readonly server = createServer((_req, res) => res.writeHead(404).end());
  private constructor(private readonly cellboxUrl: string, private readonly port: number, private readonly clientId?: string) {}

  static async listen(cellboxUrl: string, port: number, clientId?: string) {
    const tunnels = new ExecTunnels(cellboxUrl, port, clientId);
    const { server } = tunnels;
    server.on('upgrade', (req, socket, head) => {
      const id = req.url?.split('/')[1] ?? '';
      const route = tunnels.routes.get(id);
      const key = req.headers['sec-websocket-key'];
      if (!route || route.path !== req.url || !key || req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket')
        return socket.destroy();
      const url = new URL(`${tunnels.cellboxUrl}/v1/boxes/${id}/services/${tunnels.port}/`);
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const upstream = request(url, { agent: false, headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
        ...(tunnels.clientId && { 'X-Cellbox-Client-ID': tunnels.clientId }),
      } });
      route.sockets.add(socket);
      const timeout = setTimeout(() => socket.destroy(), 5000);
      socket.once('error', () => socket.destroy());
      socket.once('close', () => {
        clearTimeout(timeout);
        route.sockets.delete(socket);
        upstream.destroy();
      });
      upstream.once('error', () => socket.destroy());
      upstream.once('response', res => { res.destroy(); socket.destroy(); });
      upstream.once('upgrade', (res, target, first) => {
        clearTimeout(timeout);
        if (socket.destroyed || !res.headers['sec-websocket-accept']) { socket.destroy(); target.destroy(); return; }
        route.sockets.delete(socket);
        route.sockets.add(target);
        socket.once('close', () => target.destroy());
        target.once('error', () => target.destroy());
        target.once('close', () => { route.sockets.delete(target); socket.destroy(); });
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '
          + res.headers['sec-websocket-accept'] + '\r\n\r\n');
        if (first.length) socket.write(first);
        if (head.length) target.write(head);
        socket.pipe(target).pipe(socket);
      });
      upstream.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return tunnels;
  }

  enter(projectId: string, boxId: string) {
    const address = this.server.address();
    if (!address || typeof address === 'string' || !/^[a-z0-9][-a-z0-9]{0,54}$/.test(boxId) || this.locked.has(boxId)) throw busy();
    let route = this.routes.get(boxId);
    if (!route) {
      route = { projectId, path: '/' + boxId + '/' + randomBytes(32).toString('hex'), pending: 0, sockets: new Set() };
      this.routes.set(boxId, route);
    }
    if (route.projectId !== projectId) throw busy();
    route.pending++;
    return { url: `ws://127.0.0.1:${address.port}${route.path}`, leave: () => { route.pending--; } };
  }

  async fence(boxId: string, active: (projectId: string) => Promise<boolean>) {
    if (this.locked.has(boxId)) throw busy();
    this.locked.add(boxId);
    const unlock = () => { this.locked.delete(boxId); };
    try {
      const route = this.routes.get(boxId);
      if (route) {
        if (route.pending || await active(route.projectId)) throw busy();
        this.routes.delete(boxId);
        // Allow Cellbox to release its stream admission before checkpoint.
        // Forget the URL first so automatic reconnect cannot race the drain.
        await Promise.all([...route.sockets].map(socket => new Promise<void>(resolve => {
          const timeout = setTimeout(() => socket.destroy(), 1000);
          socket.once('close', () => { clearTimeout(timeout); resolve(); });
          socket.end();
        })));
      }
      return unlock;
    } catch (error) { unlock(); throw error; }
  }

  close() {
    this.server.close();
    this.server.closeAllConnections();
    for (const route of this.routes.values()) for (const socket of route.sockets) socket.destroy();
    this.routes.clear();
  }
}

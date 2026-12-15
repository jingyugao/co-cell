import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { ExecTunnels } from './exec-tunnel.js';

test('only the idle Box loses its service stream, and its old URL stays revoked after resume', async t => {
  const backend = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => backend.close());
  await once(backend, 'listening');
  const address = backend.address();
  assert(address && typeof address !== 'string');
  const tunnels = await ExecTunnels.listen(`http://127.0.0.1:${address.port}/api`, 39001, 'internal');
  t.after(() => tunnels.close());
  backend.on('connection', (socket, request) => {
    assert.equal(request.headers['x-cellbox-client-id'], 'internal');
    socket.on('message', () => socket.send(request.url!));
  });
  const a = tunnels.enter('one', 'box-a'), b = tunnels.enter('two', 'box-b');
  const left = new WebSocket(a.url), right = new WebSocket(b.url);
  await Promise.all([once(left, 'open'), once(right, 'open')]);
  const reject = async (url: string) => {
    const denied = new WebSocket(url);
    await once(denied, 'error');
  };
  await reject(a.url.replace('box-a', 'box-b'));
  await assert.rejects(tunnels.fence('box-a', async () => false));
  a.leave(); b.leave();
  await assert.rejects(tunnels.fence('box-a', async () => true));
  const closed = once(left, 'close');
  const unlock = await tunnels.fence('box-a', async () => false);
  await closed;
  assert.throws(() => tunnels.enter('one', 'box-a'));
  assert.equal(backend.clients.size, 1);
  unlock();
  const resumed = tunnels.enter('one', 'box-a');
  await reject(a.url);
  const next = new WebSocket(resumed.url);
  await once(next, 'open');
  resumed.leave();
  for (const [socket, box] of [[right, 'box-b'], [next, 'box-a']] as const) {
    socket.send('ping');
    const [data] = await once(socket, 'message');
    assert.equal(String(data), `/api/v1/boxes/${box}/services/39001/`);
  }
  const disconnected = once(right, 'close');
  tunnels.close();
  await disconnected;
});

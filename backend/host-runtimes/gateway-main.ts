import { getRequestListener } from '@hono/node-server';
import { createServer } from 'node:http';
import { createPool } from 'mysql2/promise';
import { HostGateway } from './gateway.js';
import { gatewayApp, gatewayUpgrades } from './gateway-peer.js';
import { HostRuntimeStore } from './store.js';

const { MYSQL_URL, COCELL_PUBLIC_URL, COCELL_ACCESS_TOKEN, PORT = '3001', HOST = '127.0.0.1' } = process.env;
if (!MYSQL_URL || !COCELL_PUBLIC_URL || !COCELL_ACCESS_TOKEN) throw new Error('Host Gateway environment is incomplete');
const pool = createPool({ uri: MYSQL_URL, connectionLimit: 10, charset: 'utf8mb4', timezone: 'Z' });
const store = new HostRuntimeStore(pool);
await store.init();
const gateway = new HostGateway(store, COCELL_PUBLIC_URL, (event, metadata) => console.log(JSON.stringify({ event, ...metadata })),
  undefined, process.env.SANDBOX_PROVIDER !== 'none');
const server = createServer(getRequestListener(gatewayApp(gateway, COCELL_ACCESS_TOKEN).fetch));
const upgrade = gatewayUpgrades(gateway, COCELL_ACCESS_TOKEN);
server.on('upgrade', (request, socket, head) => { void upgrade(request, socket, head).catch(() => socket.destroy()); });
server.listen(Number(PORT), HOST);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  server.close();
  await gateway.close();
  await pool.end();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void shutdown().catch(() => { process.exitCode = 1; }); });

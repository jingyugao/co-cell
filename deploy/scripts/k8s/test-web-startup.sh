#!/usr/bin/env bash
set -euo pipefail

# Exercise the chart's runtime identity and both entry points without credentials.
# Reaching configuration validation proves that tsx and static imports loaded.
docker run --rm --network none --user 1000:1000 --entrypoint /usr/local/bin/node \
  "${1:?expected web image}" --import tsx --input-type=module -e '
    import { rejects } from "node:assert/strict";
    delete process.env.COCELL_ACCESS_TOKEN;
    process.env.SANDBOX_PROVIDER = "cellbox";
    await rejects(import("./backend/index.ts"), /^Error: COCELL_ACCESS_TOKEN must contain at least 32 bytes$/);
    await rejects(import("./backend/host-runtimes/gateway-main.ts"), /^Error: Host Gateway environment is incomplete$/);
  '

# Start each fixed runner as the production UID, with no credentials or network.
for tool in lark-cli meegle; do
  docker run -i --rm --network none --read-only --cap-drop ALL --user 1000:1000 \
    --tmpfs /tmp:mode=1777 --tmpfs /run/cocell-oauth:uid=1000,gid=1000,mode=0700 \
    --entrypoint /usr/local/bin/node "$1" --input-type=module - "$tool" <<'JS'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeCliResult } from './deploy/box-wrap/cli-gateway.mjs';

const tool = process.argv[2];
const socketPath = '/run/cocell-oauth/relay.sock';
const runner = spawn(process.execPath, ['deploy/box-wrap/oauth-relay.mjs', tool], {
  env: { HOME: '/home/debug' }, stdio: 'inherit',
});
function run(name) {
  const data = JSON.stringify({ tool: name, args: ['--version'], timeoutMs: 5000,
    user: name === 'meegle' ? 'fixture' : undefined });
  return new Promise((resolve, reject) => {
    request({ socketPath, method: 'POST', path: '/run', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'content-length': data.length },
    }, async res => {
      let body = '';
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode, body });
    }).on('error', reject).end(data);
  });
}
try {
  for (let i = 0; i < 60 && runner.exitCode === null; i++) {
    if ((await stat(socketPath).catch(() => null))?.isSocket()) break;
    await delay(50);
  }
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  assert.equal((await run(tool === 'meegle' ? 'lark-cli' : 'meegle')).status, 400);
  const reply = await run(tool);
  assert.equal(reply.status, 200);
  const result = decodeCliResult(JSON.parse(reply.body));
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout.toString(), /\d+\.\d+\.\d+/);
} finally {
  runner.kill();
}
JS
done

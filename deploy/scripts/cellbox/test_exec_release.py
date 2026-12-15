"""Exercise the packed executor, shell and protected dispatcher without an Agent or credentials."""
import json
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

import exec_release


class ExecutionReleaseTest(unittest.TestCase):
    def test_tools_in_new_and_existing_home(self):
        node = shutil.which('node')
        bwrap = shutil.which('bwrap')
        if not node or not bwrap or subprocess.run([bwrap, '--unshare-all', '--ro-bind', '/usr', '/usr',
                '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '/usr/bin/true'],
                capture_output=True).returncode:
            self.skipTest('Node and bubblewrap network namespaces are required')
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            profile = root / 'cli/init'
            profile.mkdir(parents=True)
            for name in ('initialize.mjs', 'gitlab-connect.mjs', 'box-init.url'):
                (profile / name).touch()
            (root / 'agent.yaml').write_text('not part of the executor')
            version = json.loads((exec_release.PRODUCT / 'runtime-packages.json').read_text())['codexLinuxX64']['version']
            server = root / 'server'
            server.write_text(f'''#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-exec-server {version}"; exit; fi
exec /release/bin/node /fixture.mjs
''')
            server.chmod(0o755)
            bundle = root / 'execution.tar.gz'
            exec_release.pack(Path(node), server, root, bundle)
            release = root / 'release'
            with tarfile.open(bundle) as archive:
                names = set(archive.getnames())
                self.assertFalse(names.intersection({'agent.yaml', 'apply-agent.mjs', 'harness-entry.mjs'}))
                self.assertFalse(any(name.startswith(('codex/', 'claude/', 'assets/draft/')) for name in names))
                required = {'bin/co-cell', 'commands/co-cell', 'protected/cocell-proxy',
                            'product/cocell/api-resource-client.mjs', 'product/cocell/glab-http.mjs',
                            'product/cocell/lark-http.mjs', 'product/cocell/hindsight-http.mjs', 'product/cocell/cli-gateway.mjs',
                            'product/cocell/protected-tool.mjs', 'product/cocell/tool-client.mjs'}
                self.assertFalse(required - names, required - names)
                archive.extractall(release, filter='data')
            # Simulate only the Cellbox RPC boundary. The command, proxy, policy checks and subprocess are real.
            rpc = root / 'rpc'
            rpc.write_text('''#!/bin/sh
[ "$1" = tool ] && [ "$2" = cocell_tool ] || exit 2
shift 2
export COCELL_TOOL_RUNTIME=/tmp/descriptor
exec /release/protected/cocell-proxy --dynamic cocell_tool "$@"
''')
            rpc.chmod(0o755)
            fixture = root / 'fixture.mjs'
            fixture.write_text(FIXTURE)
            for existing in (False, True):
                with self.subTest(existing=existing):
                    home = root / ('existing' if existing else 'new')
                    home.mkdir()
                    if existing:
                        (home / '.cocell-harness').symlink_to('/previous-release')
                        (home / '.bash_profile').write_text('export EXISTING=yes\n')
                        for folder in ('.codex', '.claude'):
                            (home / folder).mkdir()
                            (home / folder / 'session.jsonl').write_text('unchanged')
                    subprocess.run([bwrap, '--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr',
                        '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
                        '--tmpfs', '/var/lib/cellbox/shared', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', home, '/home/agent',
                        '--ro-bind', release, '/release', '--ro-bind', fixture, '/fixture.mjs',
                        '--ro-bind', rpc, '/opt/cellbox/bin/cellbox-container-agent',
                        '--clearenv', '--setenv', 'CELLBOX_BOX_ID', 'fixture-box',
                        '--setenv', 'COCELL_TOOL_RUNTIME', '/not-for-executor',
                        '--setenv', 'CELLBOX_WORKLOAD_READY_FILE', '/tmp/ready', '/release/launch'],
                        timeout=15, check=True)
                    if (home / 'failed').exists():
                        self.fail((home / 'failed').read_text())
                    for folder in ('.codex', '.claude'):
                        if existing:
                            self.assertEqual((home / folder / 'session.jsonl').read_text(), 'unchanged')
                        else:
                            self.assertFalse((home / folder).exists())
                    self.assertEqual((home / '.cocell-harness').readlink(), Path('/previous-release' if existing else '/release'))
                    self.assertEqual((home / 'result').read_text(), 'allowed,denied,glab,meegle')


# Stand in for the vendor exec-server. Run a real login shell after the launcher signals readiness.
FIXTURE = r"""
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
const calls = [];
const server = createServer(async (request, response) => {
  let data = '';
  for await (const bytes of request) data += bytes;
  if (request.url === '/proxy/glab-http/projects/team%2Frepo/issues/42') {
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.authorization, undefined);
    return response.end('via HTTP');
  }
  if (request.url === '/proxy/_cocell/tools/glab') {
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.authorization, undefined);
    const {args} = JSON.parse(data);
    if (args[1] === 'user') return response.end('{"id":42}');
    return response.writeHead(403).end();
  }
  if (request.url === '/proxy/_cocell/tools/meegle/run') {
    const {args} = JSON.parse(data);
    if (args.at(-1) === '12') return response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ stdout: Buffer.from('native output').toString('base64'), stderr: '', exitCode: 23 }));
    if (args.at(-1) === '13') return response.writeHead(204, { 'X-CoCell-Tool': 'native' }).end();
    return response.writeHead(403).end();
  }
  assert.equal(request.url, '/api/tool-runtime/authorize');
  const { boxId, tool, args } = JSON.parse(data);
  assert.equal(boxId, 'fixture-box');
  if (tool === 'meegle') assert.equal(args.at(-1), '13');
  else assert.deepEqual(args, tool === 'glab' ? ['mr', 'list'] : ['one argument']);
  calls.push(tool);
  if (tool !== 'allowed' && tool !== 'glab' && tool !== 'meegle') return response.writeHead(403).end();
  response.end(JSON.stringify({ tool, args, home: '/home/debug',
    execution: { executable: '/usr/bin/printf', args: ['%s'], env: {}, timeoutMs: 1000 } }));
});
try {
  assert.equal(process.env.COCELL_TOOL_RUNTIME, undefined);
  assert.equal(process.env.COCELL_HARNESS_BIN, '/release/bin');
  writeFileSync('/tmp/descriptor', JSON.stringify({ mode: 'home', boxId: 'fixture-box', url: 'http://127.0.0.1:39001' }));
  const shared = '/var/lib/cellbox/shared';
  mkdirSync(shared + '/runtime', { recursive: true });
  mkdirSync(shared + '/tools/current', { recursive: true });
  writeFileSync(shared + '/runtime/api-proxy-origin', 'http://127.0.0.1:39001');
  writeFileSync(shared + '/tools/current/catalog.json', JSON.stringify([{name:'glab-http', httpResource:'glab-http'}, {name:'glab', managed:true}, {name:'meegle', managed:true}]));
  server.listen(39001, '127.0.0.1');
  while (!existsSync('/tmp/ready')) await delay(10);
  const run = (shell, ...args) => new Promise(resolve => {
    const child = spawn('/bin/bash', [shell, 'co-cell "$@"', 'test', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: '/usr/bin:/bin', BASH_ENV: shell === '-lc' ? '' : process.env.BASH_ENV },
    });
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);
    child.on('close', code => resolve({ code, output }));
  });
  assert.deepEqual(await run('-lc', 'allowed', 'one argument'), { code: 0, output: 'one argument' });
  assert.deepEqual(await run('-lc', 'glab-http', 'issue', 'view', '42', '-R', 'team/repo'), { code: 0, output: 'via HTTP' });
  const denied = await run('-c', 'denied', 'one argument');
  assert.notEqual(denied.code, 0);
  assert.match(denied.output, /HTTP 403/);
  assert.deepEqual(await run('-lc', 'glab', 'api', 'user'), { code: 0, output: '{"id":42}' });
  const rejected = await run('-c', 'glab', 'api', 'projects/42');
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.output, /HTTP 403/);
  assert.deepEqual(await run('-c', 'glab', 'mr', 'list'), { code: 0, output: 'mrlist' });
  const query = ['meegle', 'arbitrary', 'argv with spaces', '--value'];
  assert.deepEqual(await run('-lc', ...query, '12'), { code: 23, output: 'native output' });
  assert.equal((await run('-c', ...query, '13')).code, 0);
  assert.match((await run('-c', ...query, '14')).output, /HTTP 403/);
  writeFileSync('/home/agent/result', calls.join(','));
} catch (error) {
  writeFileSync('/home/agent/failed', String(error.stack));
} finally {
  process.kill(process.ppid, 'SIGTERM');
}
"""

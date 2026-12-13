// Run from a fresh temporary directory with an isolated HOME.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const cwd = process.cwd();
const settings = ['.claude/settings.json', '.codex/hooks.json'];
const existing = [{ hooks: [{ type: 'command', command: 'true' }] }];
const stops = file => JSON.parse(readFileSync(file)).hooks.Stop;
for (const file of settings) {
  mkdirSync(file.split('/')[0]);
  writeFileSync(file, JSON.stringify({ hooks: { Stop: existing } }));
}
const pkg = '../co-cell-hindsight';
const apm = (...args) => execFileSync('apm', args, { stdio: 'inherit' });
apm('install', pkg, '--target', 'claude,codex');
apm('install');

const received = [];
const listen = async () => {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'POST') received.push([req.url, JSON.parse(body).items[0]]);
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
};
const first = await listen();
const second = await listen();
try {
  for (const file of settings) {
    const groups = stops(file);
    assert.equal(groups.length, 2);
    const command = groups[1].hooks[0].command;
    const claude = file.startsWith('.claude');
    const harness = claude ? 'claude-code' : 'codex';
    const lines = ['user', 'assistant'].map(role => JSON.stringify(claude
      ? { type: role, message: { role, content: role + '-example' } }
      : { type: 'response_item', payload: { type: 'message', role, content: [{ text: role + '-example' }] } }));
    const transcript_path = cwd + '/synthetic.jsonl';
    writeFileSync(transcript_path, lines.join('\n') + '\n');
    // Reuse one synthetic session to ensure a new destination never shares the old cursor.
    const session_id = randomUUID();
    for (const [project, server, bank] of [
      ['', first, 'synthetic'], [cwd + '/other', first, 'synthetic'],
      [cwd, first, 'synthetic'], [cwd, second, 'synthetic'], [cwd, second, 'other'],
    ]) {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const child = spawn('sh', ['-c', command], {
        timeout: 10000, stdio: ['pipe', 'inherit', 'inherit'],
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PROJECT_DIR: cwd,
          COCELL_HINDSIGHT_PROJECT: project, COCELL_HINDSIGHT_BANK: bank,
          COCELL_HINDSIGHT_URL: origin,
          HINDSIGHT_BANK_ID: 'wrong-bank',
        },
      });
      child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', cwd, transcript_path, session_id }));
      assert.equal((await once(child, 'close'))[0], 0);
      if (project === cwd) {
        assert.equal(received.length, 1);
        const [path, item] = received.pop();
        assert.equal(path, '/v1/default/banks/' + bank + '/memories');
        const key = createHash('sha256').update(JSON.stringify([cwd, origin, bank])).digest('hex');
        const state = process.env.HOME + '/.co-cell-hindsight/' + key;
        assert.equal(lstatSync(state).mode & 0o777, 0o700);
        const cursor = state + '/hindsight-' + harness + '/' + session_id + '.retain.json';
        assert.equal(JSON.parse(readFileSync(cursor)).bank, bank);
        assert.equal(item.metadata.harness, harness);
        assert.match(item.content, /user-example/);
        assert.match(item.content, /assistant-example/);
      }
      assert.equal(received.length, 0);
    }
  }
} finally {
  first.close();
  second.close();
}
apm('uninstall', pkg);
for (const file of settings) assert.deepEqual(stops(file), existing);

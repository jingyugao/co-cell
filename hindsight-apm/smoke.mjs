// Run from a fresh temporary directory with an isolated HOME.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.method === 'POST') received.push([req.url, JSON.parse(body).items[0]]);
  res.end('{}');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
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
    for (const project of ['', cwd + '/other', cwd]) {
      const child = spawn('sh', ['-c', command], {
        timeout: 10000, stdio: ['pipe', 'inherit', 'inherit'],
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PROJECT_DIR: cwd,
          COCELL_HINDSIGHT_PROJECT: project, COCELL_HINDSIGHT_BANK: 'synthetic',
          COCELL_HINDSIGHT_URL: 'http://127.0.0.1:' + server.address().port,
          HINDSIGHT_BANK_ID: 'wrong-bank',
        },
      });
      child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', cwd, transcript_path, session_id: randomUUID() }));
      assert.equal((await once(child, 'close'))[0], 0);
      if (project === cwd) {
        assert.equal(received.length, 1);
        const [path, item] = received.pop();
        assert.equal(path, '/v1/default/banks/synthetic/memories');
        assert.equal(item.metadata.harness, harness);
        assert.match(item.content, /user-example/);
        assert.match(item.content, /assistant-example/);
      }
      assert.equal(received.length, 0);
    }
  }
} finally {
  server.close();
}
apm('uninstall', pkg);
for (const file of settings) assert.deepEqual(stops(file), existing);

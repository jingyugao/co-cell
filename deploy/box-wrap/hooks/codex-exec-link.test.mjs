import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const handler = fileURLToPath(new URL('./codex-exec-link.mjs', import.meta.url));
const parent = '1df94085-419e-43f6-bcf9-9f52274ffbff';
const otherParent = 'c1d8e7d3-c805-4248-84e6-bc21282591dd';
const session = '019afa59-890b-76f3-9462-daa3bedb60ee';
const turn = '019afa5a-a615-7751-8365-3c582ce617b6';
const transcript = `/home/agent/.codex/sessions/2026/12/08/rollout-2026-12-08T12-00-00-${session}.jsonl`;
const registry = '.cocell/codex-exec-links';
const filename = session + '.json';

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'cocell-exec-link-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function event(cwd, name, fields = {}) {
  return { hook_event_name: name, session_id: session, cwd, transcript_path: transcript, ...fields };
}

async function invoke(input, claude = parent) {
  const run = exec(process.execPath, [handler], {
    env: claude ? { CLAUDE_CODE_SESSION_ID: claude } : {}, timeout: 3500,
  });
  // An oversized input may be rejected before the pipe has drained.
  run.child.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error; });
  run.child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  const { stdout, stderr } = await run;
  assert.equal(stderr, '');
  return stdout.trim();
}

function checkTimestamp(value, earliest) {
  assert.equal(new Date(value).toISOString(), value);
  assert.ok(Date.parse(value) >= earliest && Date.parse(value) <= Date.now());
}

test('native lifecycle events publish one atomic association and preserve the first parent', async t => {
  const cwd = await workspace(t);
  const directory = join(cwd, registry);
  const record = join(directory, filename);
  const read = async () => JSON.parse(await readFile(record, 'utf8'));
  await mkdir(directory, { recursive: true });
  const changes = [];
  const watcher = watch(directory, (change, name) => { if (name === filename) changes.push(change); });
  t.after(() => watcher.close());

  const start = event(cwd, 'SessionStart', { source: 'startup' });
  const stop = event(cwd, 'Stop', { turn_id: turn, last_assistant_message: 'private native response' });
  const end = event(cwd, 'SessionEnd', { reason: 'other' });
  const earliest = Date.now();
  assert.equal(await invoke(start), '');
  const { startedAt } = await read();
  checkTimestamp(startedAt, earliest);
  const initial = { version: 1, claudeSessionId: parent, codexSessionId: session, transcriptPath: transcript, startedAt };
  assert.deepEqual(await read(), initial);
  assert.deepEqual(changes, ['rename']);

  const previous = await open(record, 'r');
  try {
    assert.equal(await invoke(stop), '{}');
    assert.deepEqual(await read(), { ...initial, lastTurnId: turn });
    assert.deepEqual(JSON.parse(await previous.readFile('utf8')), initial);
  } finally { await previous.close(); }

  const ending = Date.now();
  assert.equal(await invoke(end), '');
  const { endedAt } = await read();
  checkTimestamp(endedAt, ending);
  const finished = { ...initial, lastTurnId: turn, endedAt };
  for (const input of [start, stop, end]) await invoke(input, otherParent);
  await invoke(start);
  assert.deepEqual(await read(), finished);
  assert.deepEqual(changes, ['rename', 'rename', 'rename']);
  const resumed = transcript.replace('12-00-00', '13-00-00');
  await invoke({ ...start, source: 'resume', transcript_path: resumed });
  assert.deepEqual(await read(), { ...finished, transcriptPath: resumed });
  assert.deepEqual(await readdir(directory), [filename]);
});

test('unattributed, malformed and oversized input cannot create an association', async t => {
  const cwd = await workspace(t);
  const start = event(cwd, 'SessionStart');
  const stop = event(cwd, 'Stop', { turn_id: turn });
  for (const claude of ['', 'not-a-uuid']) {
    await invoke(start, claude);
    assert.equal(await invoke(stop, claude), '{}');
  }
  for (const id of [undefined, '../outside', [session]]) {
    await invoke({ ...start, session_id: id });
    assert.equal(await invoke({ ...stop, session_id: id }), '{}');
  }
  for (const path of [undefined, 'relative.jsonl', '/tmp/../outside.jsonl']) {
    await invoke({ ...start, transcript_path: path });
  }
  await invoke({ ...start, hook_event_name: 'Other' });
  assert.equal(await invoke({ ...stop, last_assistant_message: 'x'.repeat(2 * 1024 * 1024) }), '{}');
  // Keep valid start metadata at the front to catch prefix-only JSON parsing.
  await invoke(JSON.stringify(start) + ' '.repeat(2 * 1024 * 1024));
  assert.equal(await invoke(JSON.stringify(start) + '\n{}'), '{}');
  assert.equal(await invoke(stop), '{}');
  await invoke(event(cwd, 'SessionEnd'));
  assert.deepEqual(await readdir(cwd), []);

  await invoke(start);
  const record = join(cwd, registry, filename);
  const original = await readFile(record, 'utf8');
  for (const turn_id of [undefined, 'invalid']) {
    assert.equal(await invoke({ ...stop, turn_id }), '{}');
  }
  assert.equal(await readFile(record, 'utf8'), original);
});

test('registry directories and existing records cannot redirect writes through symlinks', async t => {
  const outside = await workspace(t);
  const externalRecord = join(outside, filename);
  const original = JSON.stringify({ version: 1, claudeSessionId: parent, codexSessionId: session,
    transcriptPath: transcript, startedAt: new Date().toISOString() });
  await writeFile(externalRecord, original);
  for (const component of ['.cocell', registry, join(registry, filename)]) {
    const cwd = await workspace(t);
    const target = join(cwd, component);
    await mkdir(join(target, '..'), { recursive: true });
    await symlink(component.endsWith('.json') ? externalRecord : outside, target);
    await invoke(event(cwd, 'SessionStart'));
    assert.equal(await invoke(event(cwd, 'Stop', { turn_id: turn })), '{}');
    assert.deepEqual(await readdir(outside), [filename]);
    assert.equal(await readFile(externalRecord, 'utf8'), original);
  }
});

test('concurrent starts elect one parent and concurrent Stop and SessionEnd retain both observations', async t => {
  const cwd = await workspace(t);
  const directory = join(cwd, registry);
  const recordPath = join(directory, filename);
  await mkdir(directory, { recursive: true });
  const changes = [];
  const watcher = watch(directory, (change, name) => { if (name === filename) changes.push(change); });
  t.after(() => watcher.close());
  await Promise.all([parent, otherParent, parent, otherParent].map(claude => invoke(event(cwd, 'SessionStart'), claude)));
  const { claudeSessionId } = JSON.parse(await readFile(recordPath, 'utf8'));
  assert.ok([parent, otherParent].includes(claudeSessionId));
  assert.deepEqual(changes, ['rename']);
  const earliest = Date.now();
  await Promise.all([invoke(event(cwd, 'Stop', { turn_id: turn }), claudeSessionId),
    invoke(event(cwd, 'SessionEnd'), claudeSessionId)]);
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  assert.equal(record.lastTurnId, turn);
  checkTimestamp(record.endedAt, earliest);
});

test('updates preserve existing ISO timestamps with a UTC offset', async t => {
  const cwd = await workspace(t);
  const directory = join(cwd, registry);
  await mkdir(directory, { recursive: true });
  const path = join(directory, filename);
  const record = { version: 1, claudeSessionId: parent, codexSessionId: session, transcriptPath: transcript,
    startedAt: '2026-12-08T12:00:00+08:00' };
  await writeFile(path, JSON.stringify(record));
  assert.equal(await invoke(event(cwd, 'Stop', { turn_id: turn })), '{}');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { ...record, lastTurnId: turn });
});

test('release archive contains regular product hooks and the selected root manifest', async t => {
  const directory = await workspace(t);
  const scripts = fileURLToPath(new URL('../../scripts/cellbox/', import.meta.url));
  // Run the actual packer with tiny stand-ins for the downloaded vendor binaries.
  await exec('uv', ['run', '--no-project', 'python', '-B', '-c', `
import json, sys, tarfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
import harness_release as release
root = Path(sys.argv[2])
pins = json.loads((release.PRODUCT / "runtime-packages.json").read_text())
node = root / "node"
node.write_text("#!/bin/sh\\ncase $2 in process.versions.node) echo 22.18.0;; *) echo linux-x64;; esac\\n")
node.chmod(0o755)
for name in release.HARNESS_ARTIFACTS:
    with tarfile.open(root / pins[name]["file"], "w:gz") as vendor:
        for entry in {"claudeAcp": ["claude", "claude-agent-acp"], "codexLinuxX64": ["package/vendor/x86_64-unknown-linux-musl/bin/codex"],
                      "connectorWs": ["package/index.js"]}.get(name, []):
            vendor.add(node, entry)
assets = root / "assets"
assets.mkdir()
(assets / "hooks").mkdir()
(assets / "hooks/codex-exec-link.mjs").write_text("untrusted profile hook")
selected = assets / "agent.yaml"
selected.write_text("# selected profile revision\\n" + (release.PRODUCT / "agent.yaml").read_text())
with patch.object(release, "matches_pin", return_value=True):
    digests = {}
    for source in (None, assets, assets):
        expected = release.PRODUCT / "agent.yaml" if source is None else selected
        output = root / "release.tar.gz"
        release.pack(root, node, output, source)
        with tarfile.open(output) as archive:
            for name, path in [("agent.yaml", expected), ("hooks/codex-exec-link.mjs", release.PRODUCT / "hooks/codex-exec-link.mjs")]:
                member = archive.getmember(name)
                assert member.isfile()
                assert archive.extractfile(member).read() == path.read_bytes()
            assert "assets/agent.yaml" not in archive.getnames()
            assert "hooks/codex-exec-link.test.mjs" not in archive.getnames()
        digest = release.file_hash(output).hexdigest()
        assert digests.setdefault(source, digest) == digest
    assert digests[None] != digests[assets]
    selected.unlink()
    for replacement in (None, release.PRODUCT / "agent.yaml"):
        if replacement is not None:
            selected.symlink_to(replacement)
        try:
            release.pack(root, node, output, assets)
        except (OSError, ValueError):
            pass
        else:
            raise AssertionError("expected a regular Profile manifest")
        assert release.file_hash(output).hexdigest() == digests[assets]
`, scripts, directory], { timeout: 10_000 });
});

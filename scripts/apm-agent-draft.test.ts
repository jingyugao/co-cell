import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { draftDigest, freezeDraftFiles } from '../backend/agent-builder/drafts.js';

test('prebuilt Skills preserve the draft without tooling and reject non-Skills or conflicting names', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-draft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const draft = join(dir, 'draft.json'), bundle = join(dir, 'skills.json');
  const files = { Agentfile: 'FROM demo\n', 'agent.yaml': 'name: demo\nmodels: { codex: chosen }\n',
    'skills/legacy/SKILL.md': '---\nname: Existing\ndescription: prior\n---\n' };
  writeFileSync(draft, JSON.stringify({ files }));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/apm-agent-draft.ts', ...args, draft],
    { env: { PATH: dir }, encoding: 'utf8' });
  const skill = (name: string) => ({ ['skills/' + name + '/SKILL.md']: '---\nname: ' + name + '\ndescription: demo\n---\n' });
  const added = skill('hello');
  writeFileSync(bundle, JSON.stringify({ files: added }));
  const result = run(bundle);
  assert.equal(result.status, 0, result.stderr);
  const frozen = freezeDraftFiles({ ...files, ...added });
  assert.deepEqual(JSON.parse(result.stdout), { files: JSON.parse(frozen.toString()) });
  assert.deepEqual(JSON.parse(result.stderr), { draftDigest: draftDigest(frozen) });
  for (const bad of [skill('co-cell'), skill('existing'), skill('legacy'), { ...added, 'hooks/run': 'bad' },
    { 'skills/hello/SKILL.md': '---\nname: other\ndescription: invalid\n---\n' }]) {
    writeFileSync(bundle, JSON.stringify({ files: bad }));
    const rejected = run(bundle);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
  }
  const missing = run('apm', 'project', '0'.repeat(64));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CELLBOX_APM_SKILLS/);
  assert.equal(missing.stdout, '');
});

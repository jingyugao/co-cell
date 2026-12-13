// pnpm exec tsx scripts/apm-agent-draft.ts SKILLS_JSON DRAFT_JSON > request.json
// SKILLS_JSON is trusted cellbox-apm-skills output. Alternatively pass
// APM_DIST PROJECT LOCK_SHA256 DRAFT_JSON with the tool on PATH or set CELLBOX_APM_SKILLS.
// Pass an existing GET /api/agent-builder/drafts/:id response. To preserve its model channels,
// PUT the output { files } with expectedVersion from that response to the same draft.
// POST /api/agent-builder/drafts/:id/builds with expectedVersion from the PUT response.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { draftDigest, draftFilesInput, draftMetadata, freezeDraftFiles } from '../backend/agent-builder/drafts.js';
import { parseAgentfile } from '../util/agentfile.js';

const skillBundle = z.object({
  files: z.record(z.string().regex(/^skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/), z.string()),
}).strict();
const json = (bytes: Buffer) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
function buildSkills(args: string[]) {
  const tool = process.env.CELLBOX_APM_SKILLS;
  if (tool !== undefined && !isAbsolute(tool)) throw new Error('CELLBOX_APM_SKILLS must be an absolute path');
  const result = spawnSync(tool ?? 'cellbox-apm-skills', args, {
    env: { PATH: process.env.PATH }, timeout: 150_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT')
    throw new Error('Install cellbox-apm-skills on PATH, set CELLBOX_APM_SKILLS, or pass SKILLS_JSON DRAFT_JSON');
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('cellbox-apm-skills failed: ' + result.stderr.toString().trim());
  if (json(result.stderr).lockSha256 !== args[2]) throw new Error('Unexpected cellbox-apm-skills lock digest');
  return result.stdout;
}

const yaml = (bytes: string) => parse(bytes, { maxAliasCount: 0, logLevel: 'silent', prettyErrors: false });
const frontmatter = (text: string) => {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? yaml(match[1]) : undefined;
};

function prepare(args: string[]) {
  if (args.length !== 2 && args.length !== 4)
    throw new Error('Expected SKILLS_JSON DRAFT_JSON or APM_DIST PROJECT LOCK_SHA256 DRAFT_JSON');
  const files = draftFilesInput.parse(json(readFileSync(args.at(-1)!)).files);
  freezeDraftFiles(files);
  const draft = draftMetadata(files);
  if (!Object.keys(draft.models).length || (draft.multiAgent && !draft.models.codex))
    throw new Error('Select at least one model in agent.yaml. Multi-agent requires Codex.');
  if (draft.build?.mode === 'docker' || parseAgentfile(files.Agentfile ?? '').steps.some(s => s.kind === 'skill'))
    throw new Error('Use a file draft without Docker or additional Skill install steps');
  const reserved = new Set(['co-cell']);
  for (const [path, content] of Object.entries(files)) {
    const [directory, name, entry, rest] = path.toLowerCase().split('/');
    if (directory !== 'skills') continue;
    reserved.add(name);
    if (entry === 'skill.md' && !rest) {
      const declared = frontmatter(content)?.name;
      if (typeof declared === 'string') reserved.add(declared.trim().toLowerCase());
    }
  }
  const built = args.length === 4;
  const bundle = skillBundle.parse(json(built ? buildSkills(args.slice(0, 3)) : readFileSync(args[0])));
  const skills = Object.entries(bundle.files);
  if (!skills.length || skills.length > 64) throw new Error('Expected 1 to 64 Skills');
  for (const [path, content] of skills) {
    const name = path.split('/')[1];
    if (reserved.has(name)) throw new Error('Reserved or conflicting Skill: ' + name);
    z.object({ name: z.literal(name), description: z.string().trim().min(1) }).strict().parse(frontmatter(content));
    files[path] = content;
  }
  const frozen = freezeDraftFiles(files);
  console.error(JSON.stringify({ lockSha256: built ? args[2] : undefined, draftDigest: draftDigest(frozen) }));
  console.log('{"files":' + frozen.toString() + '}');
}

try { prepare(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Error ? error.message : 'Unable to prepare draft');
  process.exitCode = 1;
}

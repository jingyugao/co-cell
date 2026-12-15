import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

export const glabReadUsage = `{mr|issue} view ID [-R GROUP/PROJECT]
{mr|issue} list [-R GROUP/PROJECT] [-A|-c] [-p PAGE] [-P SIZE] [--search TEXT] [-l LABEL]
mr list also accepts -M, -s SOURCE and -t TARGET`;

function originProject(git) {
  const result = git && spawnSync(git, ['remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 3000, maxBuffer: 8192 });
  const remote = result?.status === 0 ? result.stdout.trim() : '';
  const match = /^(?:[a-z]+:\/\/[^/]+\/|[^/:]+:)(.+)$/.exec(remote);
  return match?.[1].replace(/\.git$/, '');
}

// Only translate project-scoped reads. The caller owns transport and resource selection.
export function glabReadPath([kind, action, ...args], git) {
  const mr = kind === 'mr';
  const list = action === 'list' || action === 'ls';
  const invalid = () => { throw new Error('Unsupported GitLab read. Usage: ' + glabReadUsage); };
  if ((!mr && kind !== 'issue') || (!list && action !== 'view' && action !== 'show')) invalid();
  const string = short => ({ type: 'string', short });
  const flag = short => ({ type: 'boolean', short });
  const options = { repo: string('R') };
  if (list) Object.assign(options, {
    all: flag('A'), closed: flag('c'), page: string('p'), 'per-page': string('P'),
    search: { type: 'string' }, label: { ...string('l'), multiple: true },
    ...(mr && { merged: flag('M'), 'source-branch': string('s'), 'target-branch': string('t') }),
  });
  let parsed;
  try { parsed = parseArgs({ args, options, allowPositionals: true }); }
  catch { invalid(); }
  const { positionals, values } = parsed;
  const project = values.repo ?? originProject(git);
  if (!project || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(project) || project.split('/').some(s => s === '.' || s === '..')) invalid();
  const path = '/projects/' + encodeURIComponent(project) + (mr ? '/merge_requests' : '/issues');
  if (!list) {
    if (positionals.length !== 1 || !/^[1-9]\d*$/.test(positionals[0])) invalid();
    return path + '/' + positionals[0];
  }
  const page = values.page ?? '1';
  const size = values['per-page'] ?? '30';
  if (positionals.length || (values.closed && values.merged) || !/^[1-9]\d*$/.test(page) ||
      !/^[1-9]\d*$/.test(size) || Number(size) > 100) invalid();
  const state = values.all ? 'all' : values.closed ? 'closed' : values.merged ? 'merged' : 'opened';
  const params = new URLSearchParams({ state, page, per_page: size });
  if (!mr) params.set('in', 'title,description');
  if (values.label) params.set('labels', values.label.join(','));
  for (const key of ['search', 'source-branch', 'target-branch']) {
    if (values[key] !== undefined) params.set(key.replace('-', '_'), values[key]);
  }
  params.sort();
  return path + '?' + params;
}

import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

export const glabReadUsage = `{mr|issue} view ID [-R GROUP/PROJECT]
{mr|issue} list [-R GROUP/PROJECT] [-A|-c] [-p PAGE] [-P SIZE] [--search TEXT] [-l LABEL]
mr list also accepts -M, -s SOURCE and -t TARGET`;

function originRemote(git) {
  const result = git && spawnSync(git, ['remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 3000, maxBuffer: 8192 });
  return result?.status === 0 ? result.stdout.trim() : '';
}

export function glabOriginHost(git) {
  const remote = originRemote(git);
  if (!remote) return;
  const host = URL.parse(remote)?.host || /^(?:[^@/:]+@)?([\w.-]+):[^/]/.exec(remote)?.[1];
  if (!host) throw new Error('Unsupported GitLab remote.');
  return host.toLowerCase();
}

function originProject(git) {
  const remote = originRemote(git);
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

// Only recognize GET forms whose output matches the native CLI byte for byte.
// Both sides run this check; the server never trusts a path from the client.
const queryKeys = new Set(['page', 'per_page', 'ref', 'status', 'scope', 'scope[]', 'state', 'source', 'sha',
  'order_by', 'sort', 'search', 'include_retried', 'recursive', 'path', 'source_branch', 'target_branch', 'labels']);
function gitlabSegment(value) {
  if (!value) return;
  try {
    const decoded = decodeURIComponent(value);
    if (/[\\?#\x00-\x1f\x7f]|%[0-9a-f]{2}/i.test(decoded) ||
        decoded.split('/').some(part => !part || part === '.' || part === '..')) return;
    return decoded;
  } catch { return; }
}

export function managedGlabPath(args) {
  if (args[0] !== 'api') return;
  const input = args.slice(1);
  if (['-X', '--method'].includes(input[0]) && input[1] === 'GET') input.splice(0, 2);
  else if (['-X', '--method'].includes(input[1]) && input[2] === 'GET') input.splice(1, 2);
  if (input.length !== 1 || /[^!-~]|[#\\]/.test(input[0])) return;
  const path = input[0].replace(/^\//, '');
  if (path === 'user') return '/user';
  const [pathname, query, ...extra] = path.split('?');
  if (extra.length || [...new URLSearchParams(query).keys()].some(key => !queryKeys.has(key))) return;
  const [root, id, ...parts] = pathname.split('/');
  const project = gitlabSegment(id);
  if (root !== 'projects' || !project || !/^(?:[1-9]\d*|[\w.-]+(?:\/[\w.-]+)+)$/.test(project)) return;
  const resource = parts.join('/');
  if (!parts.length ||
      /^(?:merge_requests|issues)(?:\/[1-9]\d*)?$/.test(resource) ||
      /^pipelines(?:\/[1-9]\d*(?:\/jobs)?)?$/.test(resource) ||
      /^jobs(?:\/[1-9]\d*(?:\/trace)?)?$/.test(resource) ||
      /^repository\/(?:tree|branches)$/.test(resource)) return '/' + path;
  if (parts[0] !== 'repository' || !gitlabSegment(parts[2])) return;
  if (parts[1] === 'branches' && parts.length === 3) return '/' + path;
  if (parts[1] === 'files' && (parts.length === 3 || (parts.length === 4 && parts[3] === 'raw'))) return '/' + path;
}

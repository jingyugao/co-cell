import { createHash } from 'node:crypto';
import { signedOssRequest } from '../archives/oss-download.js';
import { maxBytes, maxFiles, skillName, type AssetFile } from '../shared-files/github-skill.js';
import { validateSkillPackagePaths, validateSkillPath } from '../skills/catalog.js';
import type { SkillCatalog } from '../skills/catalog.js';
import { readSkillZip } from '../skills/zip.js';
import type { AgentStep } from '../../protocol/agent-builder.js';
import type { ModuleSources } from './modules.js';

export type PreparedStep =
  | { kind: 'plugin'; source: string }
  | { kind: 'skill'; source: string; name: string; pin: { digest: string; version?: string }; files: { path: string; content: string; executable: boolean }[] }
  | { kind: 'instructions'; source: string; pin: { digest: string; version?: string }; content: string };

export type BuildSourceOptions = {
  catalog: Pick<SkillCatalog, 'get' | 'snapshotForBuild'>;
  oss?: { bucket: string; prefix?: string; endpoint: string; region: string; accessKey: string; secretKey: string };
  githubApiOrigin?: string;
  githubRawOrigin?: string;
  gitlabOrigin?: string;
  modules?: ModuleSources;
};

const hash = (bytes: Buffer | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const commitPattern = /^[a-f0-9]{40}$/;
const segmentPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;

function origin(value: string): URL {
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid configured source origin');
  }
  return parsed;
}

export async function readResponse(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Source request failed with HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error('Source exceeds size limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks, size);
}

async function get(url: URL, limit: number, signal: AbortSignal) {
  return readResponse(await fetch(url, { redirect: 'error', signal, headers: { 'User-Agent': 'CoCell-agent-builder' } }), limit);
}

function pathParts(path: string, allowEmpty = false): string[] {
  if (!path && allowEmpty) return [];
  const parts = path.split('/');
  if (parts.some(part => !segmentPattern.test(part) || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Invalid source path');
  }
  return parts;
}

function parseGit(source: string) {
  const match = /^(github|gitlab):([^#]+)#([^:]+):(.*)$/.exec(source);
  if (!match) throw new Error('Invalid Git skill source');
  const [, kind, repository, ref, directory] = match;
  const repoParts = pathParts(repository);
  if (repoParts.length < 2 || (kind === 'github' && repoParts.length !== 2) || ref.length > 255 ||
      ref === '.' || ref.includes('..') || /[\x00-\x20\x7f\\~^?*\[\]]/.test(ref)) {
    throw new Error('Invalid Git skill source');
  }
  const dirParts = pathParts(directory, true);
  const name = dirParts.at(-1) ?? repoParts.at(-1)!.replace(/\.git$/, '');
  if (!skillName.test(name)) throw new Error('Invalid Skill name');
  return { kind, repository: repoParts.join('/'), ref, directory: dirParts.join('/'), name };
}

async function gitSkill(source: string, options: BuildSourceOptions, signal: AbortSignal) {
  const spec = parseGit(source);
  const files: AssetFile[] = [];
  let commit: string;
  let entries: { path: string; mode: string }[];
  let fileUrl: (path: string) => URL;
  if (spec.kind === 'github') {
    const api = origin(options.githubApiOrigin ?? 'https://api.github.com');
    const raw = origin(options.githubRawOrigin ?? 'https://raw.githubusercontent.com');
    const repo = spec.repository.split('/').map(encodeURIComponent).join('/');
    const json = async (path: string) => JSON.parse((await get(new URL(path, api), 8 << 20, signal)).toString());
    const info = await json(`/repos/${repo}/commits/${encodeURIComponent(spec.ref)}`);
    commit = info.sha;
    if (!commitPattern.test(commit) || !commitPattern.test(info.commit?.tree?.sha)) throw new Error('Invalid Git commit');
    let tree: string = info.commit.tree.sha;
    for (const part of pathParts(spec.directory, true)) {
      const listing = await json(`/repos/${repo}/git/trees/${tree}`);
      if (listing.truncated !== false || !Array.isArray(listing.tree)) throw new Error('Invalid Git tree');
      const paths = new Set<string>();
      for (const entry of listing.tree) {
        if (typeof entry.path !== 'string' || paths.has(entry.path)) throw new Error('Invalid Git tree entries');
        paths.add(entry.path);
      }
      tree = listing.tree.find((entry: { path: string; type: string }) => entry.path === part && entry.type === 'tree')?.sha;
      if (!commitPattern.test(tree ?? '')) throw new Error('Skill directory does not exist');
    }
    const listing = await json(`/repos/${repo}/git/trees/${tree}?recursive=1`);
    if (listing.truncated !== false || !Array.isArray(listing.tree)) throw new Error('Invalid Git tree');
    if (listing.tree.some((entry: { type: string }) => !['tree', 'blob'].includes(entry.type))) throw new Error('Unsupported Git tree entry');
    const paths = new Set<string>();
    for (const entry of listing.tree) {
      if (typeof entry.path !== 'string' || paths.has(entry.path)) throw new Error('Invalid duplicate Git tree entries');
      validateSkillPath(entry.path, 422);
      paths.add(entry.path);
    }
    entries = listing.tree.filter((entry: { type: string }) => entry.type !== 'tree');
    fileUrl = path => new URL(`/${repo}/${commit}/${[spec.directory, path].filter(Boolean).join('/').split('/').map(encodeURIComponent).join('/')}`, raw);
  } else {
    const api = origin(options.gitlabOrigin ?? 'https://gitlab.com');
    const project = encodeURIComponent(spec.repository);
    const json = async (path: string) => JSON.parse((await get(new URL(path, api), 8 << 20, signal)).toString());
    const info = await json(`/api/v4/projects/${project}/repository/commits/${encodeURIComponent(spec.ref)}`);
    commit = info.id;
    if (!commitPattern.test(commit)) throw new Error('Invalid Git commit');
    entries = [];
    const paths = new Set<string>();
    for (let page = 1; page <= 7; page++) {
      const query = new URLSearchParams({ ref: commit, recursive: 'true', per_page: '100', page: String(page), path: spec.directory });
      const response = await fetch(new URL(`/api/v4/projects/${project}/repository/tree?${query}`, api), {
        redirect: 'error', signal, headers: { 'User-Agent': 'CoCell-agent-builder' },
      });
      const nextPage = response.headers.get('x-next-page');
      const listing = JSON.parse((await readResponse(response, 8 << 20)).toString());
      if (!Array.isArray(listing)) throw new Error('Invalid Git tree');
      if (nextPage === null || (nextPage !== '' && nextPage !== String(page + 1))) throw new Error('Invalid Git pagination');
      for (const entry of listing) {
        const prefix = spec.directory ? spec.directory + '/' : '';
        if (typeof entry.path !== 'string' || !entry.path.startsWith(prefix)) throw new Error('Invalid Git tree path');
        const relative = entry.path.slice(prefix.length);
        validateSkillPath(relative, 422);
        if (paths.has(relative)) throw new Error('Invalid duplicate Git tree entries');
        paths.add(relative);
        if (entry.type === 'tree') continue;
        if (entry.type !== 'blob') throw new Error('Unsupported Git tree entry');
        entries.push({ path: relative, mode: entry.mode });
      }
      if (nextPage === '') break;
      if (page === 7) throw new Error('Skill directory exceeds entry limit');
    }
    fileUrl = path => new URL(`/api/v4/projects/${project}/repository/files/${encodeURIComponent([spec.directory, path].filter(Boolean).join('/'))}/raw?ref=${commit}`, api);
  }
  if (entries.length > maxFiles) throw new Error('Skill contains too many files');
  validateSkillPackagePaths(entries.map(entry => entry.path));
  let total = 0;
  for (const entry of entries) {
    if (!['100644', '100755'].includes(entry.mode)) throw new Error('Unsupported Git tree entry');
    const bytes = await get(fileUrl(entry.path), Math.min(4 << 20, maxBytes - total), signal);
    total += bytes.length;
    files.push({ path: entry.path, bytes, executable: entry.mode === '100755' });
  }
  return { name: spec.name, version: commit, files };
}

async function ossBytes(source: string, options: BuildSourceOptions, signal: AbortSignal) {
  const match = /^oss:\/\/([a-z0-9][a-z0-9.-]{2,62})\/([^?#]+)$/.exec(source);
  if (!match || !options.oss || match[1] !== options.oss.bucket) throw new Error('OSS source bucket is not configured');
  const key = pathParts(match[2]).join('/');
  const prefix = options.oss.prefix?.replace(/^\/+|\/+$/g, '');
  if (prefix && key !== prefix && !key.startsWith(prefix + '/')) throw new Error('OSS source is outside configured prefix');
  const config = options.oss;
  return readResponse(await signedOssRequest('GET', config.bucket, key, config.region, config.endpoint, config.accessKey, config.secretKey, undefined, signal), maxBytes);
}

function packagePin(files: AssetFile[]) {
  return hash(JSON.stringify(files.map(file => ({ path: file.path, executable: file.executable, sha256: hash(file.bytes) }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')))));
}

export async function resolveBuildSteps(steps: AgentStep[], localFiles: Record<string, string>, options: BuildSourceOptions): Promise<PreparedStep[]> {
  const result: PreparedStep[] = [];
  const signal = AbortSignal.timeout(120_000);
  let totalBytes = 0;
  let totalFiles = 0;
  function reserve(size: number, count: number) {
    totalBytes += size;
    totalFiles += count;
    if (totalBytes > maxBytes || totalFiles > maxFiles) throw new Error('Agent 构建输入总量超过 16 MiB 或 512 个文件');
  }
  for (const step of steps) {
    signal.throwIfAborted();
    if (step.kind === 'plugin') {
      result.push({ kind: 'plugin', source: step.source });
    } else if (step.kind === 'instructions') {
      let bytes: Buffer;
      if (step.source.startsWith('oss://')) bytes = await ossBytes(step.source, options, signal);
      else {
        pathParts(step.source);
        if (!Object.hasOwn(localFiles, step.source) || typeof localFiles[step.source] !== 'string') throw new Error('Instruction source does not exist');
        bytes = Buffer.from(localFiles[step.source], 'utf8');
      }
      if (bytes.length > 1024 * 1024) throw new Error('Instructions exceed size limit');
      reserve(bytes.length, 1);
      result.push({ kind: 'instructions', source: step.source, pin: { digest: hash(bytes) }, content: bytes.toString('base64') });
    } else if (step.kind === 'skill') {
      let files: AssetFile[];
      let name: string;
      let version: string | undefined;
      if (step.source.startsWith('catalog:')) {
        const id = step.source.slice(8);
        const selected = await options.catalog.get(id);
        const snapshot = await options.catalog.snapshotForBuild(id, selected.revision);
        ({ name, files } = snapshot);
        version = selected.revision;
      } else if (step.source.startsWith('oss://')) {
        if (!step.source.endsWith('.zip')) throw new Error('OSS Skill must be a ZIP file');
        name = step.source.split('/').at(-1)!.slice(0, -4);
        if (!skillName.test(name)) throw new Error('Invalid Skill name');
        files = await readSkillZip(await ossBytes(step.source, options, signal), signal);
      } else {
        const git = await gitSkill(step.source, options, signal);
        ({ name, files, version } = git);
      }
      validateSkillPackagePaths(files.map(file => file.path));
      if (!skillName.test(name)) throw new Error('Invalid Skill name');
      reserve(files.reduce((sum, file) => sum + file.bytes.length, 0), files.length);
      result.push({ kind: 'skill', source: step.source, name, pin: { digest: packagePin(files), ...(version ? { version } : {}) },
        files: files.map(file => ({ path: file.path, content: file.bytes.toString('base64'), executable: file.executable })) });
    } else throw new Error('Invalid Agent step');
  }
  return result;
}

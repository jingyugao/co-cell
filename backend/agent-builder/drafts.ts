import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import type { AgentBuildDraft, AgentDraftInput } from '../../protocol/agent-builder.js';
import { HttpError } from '../../util/errors.js';
import { signedOssRequest } from '../archives/oss-download.js';
import { readResponse, type BuildSourceOptions } from './sources.js';

const maxDraftBytes = 5 * 1024 * 1024;
const maxStoredBytes = 2 * maxDraftBytes + 512 * 512;
const model = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/);
export const modelSelection = z.object({ codex: model.optional(), 'claude-code': model.optional() }).strict();
const dockerBuild = z.object({
  mode: z.literal('docker'),
  base: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  secrets: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/)).max(8)
    .refine(ids => new Set(ids).size === ids.length).optional(),
}).strict();
const metadata = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(''),
  models: modelSelection.default({}),
  multiAgent: z.boolean().default(false),
  build: z.union([dockerBuild, z.object({ mode: z.literal('legacy') }).strict()]).optional(),
}).strict();

export const draftFilesInput = z.record(z.string(), z.string());
const rootFiles = new Set(['Agentfile', 'AGENTS.md', 'agent.yaml', 'imports.yaml', 'module.yaml', 'codex/config.toml', 'codex/sol.config.toml', 'codex/terra.config.toml', 'claude/settings.json']);
const directories = new Set(['docs', 'skills', 'plugins', 'hooks', 'cli']);
export function freezeDraftFiles(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  if (paths.length > 512) throw new HttpError(413, '草稿最多包含 512 个文件');
  const seen = new Set<string>();
  let total = 0;
  for (const path of paths) {
    const parts = path.split('/');
    const [root, name] = parts;
    if (Buffer.byteLength(path) > 256 || Buffer.from(path).toString() !== path ||
        parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || /[\\%:\x00-\x1f\x7f]/.test(part)) ||
        (!rootFiles.has(path) && (!directories.has(root) || parts.length < 2)) ||
        (root === 'skills' && (parts.length < 3 || name.toLowerCase() === 'co-cell'))) {
      throw new HttpError(422, '草稿文件路径不允许：' + path);
    }
    const lower = path.toLowerCase();
    if (seen.has(lower) || parts.some((_, index) => index > 0 && seen.has(parts.slice(0, index).join('/').toLowerCase())) ||
        [...seen].some(previous => previous.startsWith(lower + '/'))) {
      throw new HttpError(422, '草稿文件与现有路径冲突：' + path);
    }
    seen.add(lower);
    const content = files[path];
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content) || Buffer.from(content).toString() !== content)
      throw new HttpError(422, '草稿仅支持 UTF-8 文本：' + path);
    const size = Buffer.byteLength(content);
    if (size > (path === 'Agentfile' ? 64 * 1024 : 1024 * 1024))
      throw new HttpError(413, '草稿文件超过大小限制：' + path);
    total += size;
  }
  if (total > maxDraftBytes) throw new HttpError(413, '草稿文件总量限制为 5 MiB');
  return Buffer.from(JSON.stringify(Object.fromEntries(paths.map(path => [path, files[path]]))));
}

export const draftDigest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function draftMetadata(files: Record<string, string>) {
  try { return metadata.parse(parseYaml(files['agent.yaml'] ?? '', { maxAliasCount: 0 })); }
  catch { throw new HttpError(422, 'agent.yaml 需要有效的 name，可选 description、models、multiAgent 和 build'); }
}

export function legacyDraftFiles({ name, description, models, multiAgent, agentfile, files }: AgentDraftInput) {
  const next = { ...files, Agentfile: agentfile };
  if (Object.hasOwn(files, 'Agentfile') || Object.hasOwn(files, 'agent.yaml'))
    throw new HttpError(422, '旧草稿的文件名与新配置冲突，请保留并另行复制原文件');
  return { ...next, 'agent.yaml': stringifyYaml({ name, description, models, multiAgent }) };
}

export function describeDraft(id: string, version: string, files: Record<string, string>): AgentBuildDraft {
  let options: Partial<Pick<AgentDraftInput, 'name' | 'description' | 'models' | 'multiAgent'>> = {};
  try { options = draftMetadata(files); } catch { /* Allow unfinished text to be saved and reopened. */ }
  return { id, version, agentfile: files.Agentfile ?? '', name: options.name ?? '未命名草稿', description: options.description ?? '',
    models: options.models ?? {}, multiAgent: options.multiAgent ?? false, files };
}

export interface AgentDraftObjects {
  get(key: string): Promise<Buffer>;
  put(key: string, bytes: Buffer): Promise<void>;
}

export function agentDraftObjects(oss?: BuildSourceOptions['oss']): AgentDraftObjects | undefined {
  if (!oss) return;
  const request = (method: 'GET' | 'PUT', key: string, bytes?: Buffer) =>
    signedOssRequest(method, oss.bucket, key, oss.region, oss.endpoint, oss.accessKey, oss.secretKey, bytes, AbortSignal.timeout(20_000));
  return {
    async get(key) {
      try { return await readResponse(await request('GET', key), maxStoredBytes); }
      catch { throw new HttpError(502, '无法从 OSS 读取 Agent 草稿'); }
    },
    async put(key, bytes) {
      try {
        const response = await request('PUT', key, bytes);
        await response.body?.cancel();
        if (!response.ok) throw new Error('OSS PUT failed');
      } catch { throw new HttpError(502, '无法将 Agent 草稿保存到 OSS'); }
    },
  };
}

const productFiles = [
  'Harness.Dockerfile', 'agent.yaml', 'runtime-packages.json', 'harness-entry.mjs', 'launcher.mjs',
  'apply-agent.mjs', 'release-skills.mjs', 'release-shell.mjs', 'agent-cli.mjs', 'project-cli.mjs', 'coordinator-codex.mjs',
  'codex/sol.config.toml', 'codex/terra.config.toml',
  'tool-client.mjs', 'tools/cocell-proxy', 'api-resource-client.mjs', 'glab-http.mjs', 'lark-http.mjs', 'hindsight-http.mjs', 'cli-gateway.mjs',
  'protected-tool.mjs', 'oss-archive-restore.mjs',
  'install-retain-hooks.mjs', 'hooks/codex-exec-link.mjs', 'skills/co-cell/SKILL.md',
  'acp/host.mjs', 'acp/server.mjs', 'acp/native-history.mjs', 'acp/native-writer.mjs', 'acp/model-settings.mjs', 'acp/questions.mjs', 'acp/background-tasks.mjs',
];

export const builtinPaths = [
  ...productFiles.map(path => 'deploy/box-wrap/' + path),
  'deploy/scripts/cellbox/harness_release.py', 'deploy/scripts/cellbox/agent_image.py', 'deploy/scripts/cellbox/agent_build_worker.py',
  'deploy/scripts/cellbox/agent_build_worker_install.py', 'deploy/scripts/cellbox/claude_plugins.py',
  'deploy/scripts/cellbox/agent_docker_build.py', 'deploy/box-wrap/AgentBuilder.Dockerfile', 'deploy/box-wrap/agent-build-cli.mjs',
  'deploy/scripts/cellbox/agent_modules.py', 'deploy/scripts/cellbox/agent_module_pack.py',
  'protocol/harness-types.ts', 'protocol/agent-builder.ts', 'protocol/agent-profile-types.ts',
  'util/tool-working-directory.mjs', 'util/tool-runtime-identity.mjs', 'util/dynamic-tool-config.mjs',
].sort();

export async function readBuiltin(path: string) {
  if (!builtinPaths.includes(path)) throw new HttpError(404, '内置文件不存在');
  return { path, content: await readFile(new URL('../../' + path, import.meta.url), 'utf8') };
}

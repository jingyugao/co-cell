import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, posix } from 'node:path';
import type { SandboxHandle } from '@co-cell/sandbox';
import { AgentProfiles, assetFiles } from './agent-profiles.js';
import { agentCodexProvider, harnessBaseUrl, harnessKinds, type AgentHarnessCredentials } from './agent-harnesses.js';
import { HttpError } from '../../util/errors.js';

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const shared = '/var/lib/cellbox/shared';
const workspace = '/home/agent/workspace';
export function guestNode(boxId: string, fallback: string) {
  // Platform scripts use the selected Harness Node independently of the project PATH.
  const harness = shared + '/harness';
  return `node_bin=${quote(fallback)}; if rev=$(cat ${quote(harness + '/boxes/' + boxId)} 2>/dev/null || cat ${quote(harness + '/current')} 2>/dev/null); then candidate=${quote(harness + '/versions/')}"$rev/bin/node"; if [ -x "$candidate" ]; then node_bin="$candidate"; fi; fi; "$node_bin"`;
}

interface BoxAgent {
  projectId: string;
  agentId: string;
  revision: string;
  modelRuntime?: boolean;
  installed?: true;
  refreshedCodexCwd?: string;
}

export class AgentRuntime {
  constructor(
    private profiles: AgentProfiles,
    private projectAgent: (projectId: string) => Promise<string>,
    private node: string,
    private credentials: AgentHarnessCredentials,
  ) {}
  private pin(boxId: string) {
    if (!/^[\w-]{1,128}$/.test(boxId)) throw Error('Invalid Box ID');
    return join(this.profiles.root, 'boxes', boxId + '.json');
  }
  private async selection(boxId: string): Promise<BoxAgent | null> {
    return JSON.parse(
      await readFile(this.pin(boxId), 'utf8').catch((e) => {
        if (e.code === 'ENOENT') return 'null';
        throw e;
      }),
    );
  }
  private async saveSelection(pin: string, selection: BoxAgent) {
    await mkdir(posix.dirname(pin), { recursive: true });
    const next = pin + '.' + randomUUID();
    try {
      await writeFile(next, JSON.stringify(selection), { flag: 'wx' });
      await rename(next, pin);
    } finally {
      await rm(next, { force: true });
    }
  }
  async forget(boxId: string) {
    await this.profiles.lock('box:' + boxId, () => rm(this.pin(boxId), { force: true }));
  }
  async projectRuntime(projectId?: string, boxId?: string) {
    if (boxId) {
      const pin = await this.selection(boxId);
      if (!pin?.installed && !pin?.modelRuntime) return {};
      if (pin.projectId !== projectId) throw new HttpError(409, 'Sandbox 的 Agent 安装记录与项目不匹配');
      return { runtime: await this.profiles.runtime(pin.revision), modelRuntime: true, installed: pin.installed };
    }
    const agentId = projectId ? await this.projectAgent(projectId) : 'default';
    const { revision } = await this.profiles.get(agentId);
    return { runtime: await this.profiles.runtime(revision) };
  }

  async requireInstalled(boxId: string, projectId?: string) {
    const selection = await this.selection(boxId);
    if (!selection?.installed || (projectId !== undefined && selection.projectId !== projectId))
      throw new HttpError(409, 'Sandbox 尚未完成当前项目的 Agent 安装');
  }

  async hasInstalledRuntime(boxId: string) {
    const selection = await this.selection(boxId);
    return Boolean(selection?.installed || selection?.modelRuntime);
  }

  async refreshCodexSkills(boxId: string, projectId: string, cwd: string, reload: () => Promise<void>) {
    await this.profiles.lock('box:' + boxId, async () => {
      const selection = await this.selection(boxId);
      if (!selection || selection.projectId !== projectId || selection.refreshedCodexCwd === cwd) return;
      await reload();
      await this.saveSelection(this.pin(boxId), { ...selection, refreshedCodexCwd: cwd });
    });
  }

  /** Runs on a new Box before activation and before publishing its project binding. */
  async install(handle: SandboxHandle, projectId: string, signal: AbortSignal) {
    const id = handle.sandboxId;
    return this.profiles.lock('box:' + id, async () => {
      signal.throwIfAborted();
      const previous = await this.selection(id);
      if (previous && previous.projectId !== projectId) throw new HttpError(409, 'Sandbox 的 Agent 安装记录与项目不匹配');
      if (previous?.installed) return previous.revision;
      const agentId = previous?.agentId ?? await this.projectAgent(projectId);
      const revision = previous?.revision ?? (await this.profiles.get(agentId)).revision;
      const runtime = await this.profiles.runtime(revision);
      const local = this.profiles.assets(revision);
      const remote = workspace + '/.cocell/agent-versions/' + revision + '/assets';
      const launcher = guestNode(id, this.node) + ' "${node_bin%/bin/node}/apply-agent.mjs" ';
      const support = await handle.commands.run(launcher + '--supports-cold-agent-install', { user: 'agent', timeoutMs: 5000, signal });
      if (support.exitCode !== 0) throw new HttpError(409, '当前 Sandbox 的 Harness 不支持安装 Agent 配置');
      const run = async (command: string) => {
        const result = await handle.commands.run(command, { user: 'agent', timeoutMs: 30_000, signal });
        if (result.exitCode !== 0) throw new HttpError(502, '无法在 Sandbox 中安装 Agent 文件');
      };
      const staged = posix.dirname(remote) + '.' + randomUUID();
      try {
        await run('mkdir -p ' + quote(staged + '/assets/docs') + ' ' + quote(staged + '/assets/skills'));
        for (const f of await assetFiles(local)) {
          const dest = staged + '/assets/' + f.path;
          await run('mkdir -p ' + quote(posix.dirname(dest)));
          await handle.files.write(dest, Uint8Array.from(f.bytes).buffer, { user: 'agent', signal });
          if (f.executable) await run('chmod 755 ' + quote(dest));
        }
        const destination = quote(posix.dirname(remote));
        await run('rm -rf ' + destination + ' && mv -T ' + quote(staged) + ' ' + destination);
      } finally {
        await handle.commands.run('rm -rf ' + quote(staged), { user: 'agent', timeoutMs: 5000 }).catch(() => {});
      }
      const install = launcher + [remote, workspace, '/home/agent'].map(quote).join(' ');
      const harnesses = Object.fromEntries(harnessKinds.flatMap(kind => {
        const entry = runtime?.harnesses[kind];
        if (!entry) return [];
        return [[kind, { endpoint: harnessBaseUrl(kind, entry.endpoint), model: entry.model, authMode: entry.authMode,
          claudeModelAliases: entry.claudeModelAliases, credential: this.credentials.open(kind, entry),
          ...(kind === 'codex' ? { provider: agentCodexProvider(entry) } : {}) }]];
      }));
      const bytes = Buffer.from(JSON.stringify({ revision, harnesses }));
      const chunks = bytes.toString('base64').match(/.{1,4096}/g)!;
      try {
        const result = await handle.commands.run(install, { user: 'agent', timeoutMs: 30_000, signal,
          envs: Object.fromEntries(chunks.map((chunk, index) => ['COCELL_AGENT_RUNTIME_' + index, chunk])) });
        if (result.exitCode !== 0) throw Error();
      } catch {
        signal.throwIfAborted();
        throw new HttpError(502, '无法在 Sandbox 中安装 Agent 运行配置');
      }
      signal.throwIfAborted();
      await this.saveSelection(this.pin(id), { projectId, agentId, revision, installed: true });
      return revision;
    });
  }
}

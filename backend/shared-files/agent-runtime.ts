import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, posix } from 'node:path';
import type { SandboxHandle } from '@co-cell/sandbox';
import type { AgentInstallationSummary, Project } from '../../protocol/types.js';
import type { AgentProfile } from '../../protocol/agent-profile-types.js';
import type { AgentImageRef } from '../../protocol/agent-builder.js';
import { AgentProfiles, assetFiles } from './agent-profiles.js';
import { agentCodexProvider, agentModelAsset, agentModelFile, harnessBaseUrl, harnessKinds, sameClaudeConnection,
  type AgentHarnessCredentials, type AgentModelManifest, type StoredAgentHarnesses } from './agent-harnesses.js';
import { HttpError } from '../../util/errors.js';
import { selectHarness } from './harness.js';
import type { AssetFile } from './github-skill.js';

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const shared = '/var/lib/cellbox/shared';
const workspace = '/home/agent/workspace';
const agentAssetsPath = (revision: string) => `.cocell/agent-versions/${revision}/assets`;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export function guestNode(boxId: string, fallback: string, revision?: string) {
  // Platform scripts use the selected Harness Node independently of the project PATH.
  const harness = shared + '/harness';
  if (revision) {
    const selected = quote(posix.join(harness, 'boxes', boxId));
    return 'node_bin=' + quote(posix.join(harness, 'versions', revision, 'bin/node'))
      + '; test "$(cat ' + selected + ')" = ' + quote(revision) + ' && "$node_bin"';
  }
  return `node_bin=${quote(fallback)}; if rev=$(cat ${quote(harness + '/boxes/' + boxId)} 2>/dev/null || cat ${quote(harness + '/current')} 2>/dev/null); then candidate=${quote(harness + '/versions/')}"$rev/bin/node"; if [ -x "$candidate" ]; then node_bin="$candidate"; fi; fi; "$node_bin"`;
}

interface BoxAgent {
  projectId: string;
  agentId: string;
  revision: string;
  modelRuntime?: boolean;
  installed?: true;
  modelsDigest?: string;
  refreshedCodexCwd?: string;
  harnessRevision?: string;
  image?: AgentImageRef;
  reserved?: true;
}

export class AgentRuntime {
  constructor(
    private profiles: AgentProfiles,
    private projectAgent: (projectId: string) => Promise<string>,
    private node: string,
    private credentials: AgentHarnessCredentials,
    private readBoxFile?: (boxId: string, path: string, signal: AbortSignal) => Promise<Uint8Array | undefined>,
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

  async installationFor(project: Pick<Project, 'id' | 'sandbox'>): Promise<AgentInstallationSummary | undefined> {
    const boxId = project.sandbox?.id;
    if (!boxId) return undefined;
    const pin = await this.selection(boxId);
    if (!pin || pin.reserved) return undefined;
    if (pin.projectId !== project.id) throw new HttpError(409, 'Sandbox 的 Agent 安装记录与项目不匹配');
    const { agentId, revision } = pin;
    if (typeof agentId !== 'string' || typeof revision !== 'string') return undefined;
    return { agentId, revision };
  }

  async projectRuntime(projectId?: string, boxId?: string, readSandbox?: AbortSignal): Promise<{
    runtime?: StoredAgentHarnesses;
    frozen?: boolean;
    centralModelDefaults?: AgentProfile['centralModelDefaults'];
    modelRuntime?: boolean;
    installed?: true;
    installedClaudeModel?: string;
  }> {
    if (boxId) {
      const pin = await this.selection(boxId);
      if (!pin?.installed && !pin?.modelRuntime) return {};
      if (pin.projectId !== projectId) throw new HttpError(409, 'Sandbox 的 Agent 安装记录与项目不匹配');
      const runtime = await this.profiles.runtime(pin.revision);
      const pinned = runtime?.harnesses['claude-code'];
      const connection = { modelRuntime: true, installed: pin.installed, installedClaudeModel: pinned?.model };
      if (pin.modelsDigest) {
        if (!runtime || !readSandbox || !this.readBoxFile) return { runtime, ...connection };
        const bytes = await this.readBoxFile(boxId, `${agentAssetsPath(pin.revision)}/${agentModelFile}`, readSandbox);
        if (!bytes) return { runtime, ...connection };
        if (digest(bytes) !== pin.modelsDigest) throw new HttpError(409, 'Sandbox 的模型清单与已安装的 Agent 版本不匹配');
        const manifest = JSON.parse(Buffer.from(bytes).toString('utf8')) as AgentModelManifest;
        const harnesses = { ...runtime.harnesses };
        for (const kind of harnessKinds) {
          const entry = harnesses[kind];
          if (entry && manifest[kind]) harnesses[kind] = { ...entry, ...manifest[kind] };
        }
        return { runtime: { harnesses }, ...connection };
      }
      if (!runtime || !pinned) return { runtime, ...connection };
      const current = (await this.profiles.profileRuntime(pin.agentId))?.harnesses['claude-code'];
      // Older installs used the current model list with the existing Box credential.
      if (!current?.models || !sameClaudeConnection(pinned, current)) return { runtime, ...connection };
      return { ...connection, runtime: { harnesses: { ...runtime.harnesses,
        'claude-code': { ...pinned, models: current.models, model: current.model } } } };
    }
    const agentId = projectId ? await this.projectAgent(projectId) : 'default';
    return this.profiles.projectHarnesses(agentId);
  }

  async requireInstalled(boxId: string, projectId?: string) {
    const selection = await this.selection(boxId);
    if (!selection?.installed || (projectId !== undefined && selection.projectId !== projectId))
      throw new HttpError(409, 'Sandbox 尚未完成当前项目的 Agent 安装');
  }

  async upgradeSelection(boxId: string, requested?: string) {
    const selection = await this.selection(boxId);
    if (requested && selection?.harnessRevision && requested !== selection.harnessRevision)
      throw new HttpError(409, '此 Box 的 Agent Release 已固定 Harness，请重建以切换版本');
    return { revision: selection?.harnessRevision ?? requested, modelRuntime: Boolean(selection?.installed || selection?.modelRuntime),
      verify: async (revision: string) => {
        const fixed = selection?.harnessRevision;
        const image = await this.profiles.verifyImage(revision, fixed ? selection.revision : undefined, fixed ? selection.image : undefined);
        if (selection && !fixed) await this.saveSelection(this.pin(boxId), { ...selection, image });
      } };
  }

  async selectForBox(sharedRoot: string, boxId: string, projectId: string, templatePin?: string) {
    return this.profiles.lock('box:' + boxId, async () => {
      const previous = await this.selection(boxId);
      if (previous && previous.projectId !== projectId) throw new HttpError(409, 'Sandbox 的 Agent 安装记录与项目不匹配');
      const profile = previous ? undefined : await this.profiles.get(await this.projectAgent(projectId));
      const required = previous?.harnessRevision ?? profile?.release?.harnessRevision;
      if (required && templatePin && templatePin !== required)
        throw new HttpError(409, '镜像模板固定了其他 Harness，请选择兼容的模板');
      return selectHarness(sharedRoot, boxId, required ?? templatePin, true, async revision => {
        if ((required && required !== revision) || (templatePin && templatePin !== revision))
          throw new HttpError(409, '已有 Box 的 Harness 与 Agent Release 不匹配');
        const image = await this.profiles.verifyImage(revision, required ? previous?.revision ?? profile?.revision : undefined, previous?.image);
        // Reserve the verified pair before publishing the selector or activating the Box.
        if (profile) await this.saveSelection(this.pin(boxId), { projectId, agentId: profile.id, revision: profile.revision,
          reserved: true, ...(required ? { harnessRevision: required } : {}), ...(image ? { image } : {}) });
      });
    });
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
      const profile = previous ? undefined : await this.profiles.get(agentId);
      if (profile?.release) throw new HttpError(409, 'Agent Release 需要支持只读 Harness 选择的 Box');
      const revision = previous?.revision ?? profile!.revision;
      const runtime = await this.profiles.runtime(revision);
      const local = this.profiles.assets(revision);
      const remote = `${workspace}/${agentAssetsPath(revision)}`;
      const models = agentModelAsset(runtime);
      const releaseRoot = previous?.harnessRevision && posix.join(shared, 'harness/versions', previous.harnessRevision);
      const launcher = guestNode(id, this.node, previous?.harnessRevision) + ' "${node_bin%/bin/node}/apply-agent.mjs" ';
      const support = await handle.commands.run(launcher + '--supports-cold-agent-install', { user: 'agent', timeoutMs: 5000, signal });
      if (support.exitCode !== 0) throw new HttpError(409, '当前 Sandbox 的 Harness 不支持安装 Agent 配置');
      const run = async (command: string) => {
        const result = await handle.commands.run(command, { user: 'agent', timeoutMs: 30_000, signal });
        if (result.exitCode !== 0) throw new HttpError(502, '无法在 Sandbox 中安装 Agent 文件');
      };
      const staged = posix.dirname(remote) + '.' + randomUUID();
      try {
        const stageAssets = staged + '/assets';
        let files: AssetFile[] = [];
        if (releaseRoot) {
          const released = releaseRoot + '/assets';
          await run(['set -eu', 'src=' + quote(released), 'dst=' + quote(stageAssets),
            'mkdir -p "$dst"', 'test -f "$src/AGENTS.md"', 'ln -s "$src/AGENTS.md" "$dst/AGENTS.md"',
            'for dir in docs skills; do if test -d "$src/$dir"; then ln -s "$src/$dir" "$dst/$dir"; else mkdir "$dst/$dir"; fi; done',
            'if test -f "$src/cocell-skill-disabled"; then ln -s "$src/cocell-skill-disabled" "$dst/"; fi'].join('\n'));
        } else {
          await run('mkdir -p ' + quote(stageAssets + '/docs') + ' ' + quote(stageAssets + '/skills'));
          files = await assetFiles(local);
        }
        if (models) files.push(models);
        for (const f of files) {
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
      if (releaseRoot) {
        // Native engines can write their home configs. Keep the Release snapshot on the read-only mount.
        await run(['set -eu', 'umask 077',
          'snapshot=' + quote(releaseRoot + '/assets/draft'),
          'native=' + quote(releaseRoot + '/assets/native'),
          'project=' + quote(workspace + '/.cocell'),
          'if test -d "$native"; then snapshot="$native"; fi',
          'for path in codex/config.toml codex/sol.config.toml codex/terra.config.toml codex/hooks.json claude/settings.json; do',
          '  src="$snapshot/$path"; dest="$project/$path"',
          '  case "$path" in codex/sol.config.toml|codex/terra.config.toml) if [ ! -f "$src" ]; then src=' + quote(releaseRoot + '/assets/codex-profiles') + '/${path#codex/}; fi;; esac',
          '  applied="$dest.cocell-' + revision + '"',
          '  if [ ! -f "$src" ] || [ -f "$applied" ]; then continue; fi',
          '  mkdir -p "${dest%/*}"',
          '  tmp=$(mktemp "${dest%/*}/.agent-config.XXXXXX")',
          '  trap \'rm -f "$tmp"\' EXIT',
          '  cat "$src" > "$tmp"',
          '  mv -T "$tmp" "$dest"',
          '  touch "$applied"',
          '  trap - EXIT',
          'done',
          'for src in "$native"/codex/plugins/cache/*; do',
          '  if [ ! -d "$src" ]; then continue; fi',
          '  dest="$project/codex/plugins/cache/${src##*/}"',
          '  if [ -d "$dest" ]; then continue; fi',
          '  mkdir -p "${dest%/*}"',
          '  temp=$(mktemp -d "${dest%/*}/.agent-cache.XXXXXX")',
          '  trap \'rm -rf "$temp"\' EXIT',
          '  cp -R "$src/." "$temp"',
          '  mv -T "$temp" "$dest"',
          '  trap - EXIT',
          'done'].join('\n'));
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
      await this.saveSelection(this.pin(id), { projectId, agentId, revision, installed: true, harnessRevision: previous?.harnessRevision,
        ...(previous?.image ? { image: previous.image } : {}),
        ...(models ? { modelsDigest: digest(models.bytes) } : {}) });
      return revision;
    });
  }
}

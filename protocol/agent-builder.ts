export type AgentStep = { kind: 'plugin' | 'skill' | 'instructions'; source: string; op?: 'ADD' | 'COPY' };

export type AgentDraftInput = {
  name: string;
  description: string;
  agentfile: string;
  files: Record<string, string>;
  models: { codex?: string; 'claude-code'?: string };
  multiAgent: boolean;
};

export type AgentBuildDraft = AgentDraftInput & { id: string; version: string };
export type AgentDraftSummary = Pick<AgentBuildDraft, 'id' | 'version' | 'name'>;

export type AgentBuild = {
  id: string;
  draftId: string;
  draftVersion?: string;
  status: 'queued' | 'running' | 'failed' | 'succeeded' | 'cancelled';
  logs: string[];
  createdAt: string;
  error?: string;
  release?: {
    id: string;
    digest: string;
    harnessRevision: string;
    pins: { kind: string; source: string; digest: string; version?: string }[];
  };
};

export type AgentBuilderOptions = {
  bases: { name: string; digest: string }[];
  models: { codex?: string[]; 'claude-code'?: string[] };
  marketplaces: string[];
  configured: boolean;
  fileDrafts: boolean;
  draftStorageConfigured: boolean;
  moduleImports?: boolean;
  dockerBuilds?: boolean;
};

export type AgentDockerBuild = { mode: 'docker'; base: string; secrets?: string[] };

export type AgentModuleAssembly = {
  modules: { alias: string; name: string; version: string; source: string; digest: string }[];
  configs: { path: string; digest: string; sources: string[] }[];
};

/** Publisher-local, immutable Release to Agent Image mapping. Digests cover raw manifest bytes. */
export interface AgentImageRef {
  registry: string;
  repository: string;
  revision: string;
  digest: string;
  engineDigest: string;
}

/** Exact JSON bytes from GET /api/agents/:id/release hash to the published digest. */
export type AgentReleaseManifest = Pick<AgentDraftInput, 'name' | 'description' | 'agentfile' | 'models' | 'multiAgent'> & {
  format: 1;
  base: string;
  baseDigest: string;
  harnessRevision: string;
  runtimeDigest: string;
  draftDigest?: string;
  builder?: 'docker';
  pins: NonNullable<AgentBuild['release']>['pins'];
  assembly?: AgentModuleAssembly;
};

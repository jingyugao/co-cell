import type { ModelAuthMode } from './model-types.js';
import type { SkillSource } from './skill-types.js';
import type { AgentKind } from './types.js';

export interface RemoteSkill {
  name: string;
  repository: string;
  ref: string;
  directory: string;
  commit: string;
}
export interface AgentSkill {
  skillId: string;
  revision: string;
  latestRevision: string;
  name: string;
  description: string;
  source: SkillSource;
  updateAvailable: boolean;
}
export interface AgentProfile {
  id: string;
  name: string;
  description: string;
  revision: string;
  readonly remoteSkills: readonly RemoteSkill[];
  skills: AgentSkill[];
  coCellSkillEnabled: boolean;
  harnesses?: AgentHarnesses<AgentHarnessConfig>;
  /** Built releases are immutable project choices. */
  release?: { digest: string; harnessRevision: string };
}
export interface AgentHarnessConfig {
  endpoint: string;
  model: string;
  models?: string[];
  hasCredential: boolean;
  authMode?: ModelAuthMode;
}

export interface AgentHarnessInput {
  endpoint: string;
  model: string;
  models?: string[];
  /** Authentication header selection for Claude Code. */
  authMode?: ModelAuthMode;
  /** Omit or leave blank to keep the credential. Use null to clear it. */
  credential?: string | null;
}

export interface AgentModelDiscoveryRequest {
  kind: AgentKind;
  agentId?: string;
  endpoint: string;
  authMode?: ModelAuthMode;
  credential?: string | null;
}

export interface AgentModelDiscoveryResponse {
  models: string[];
}

/** An omitted harness is disabled. */
export interface AgentHarnesses<T> {
  codex?: T;
  'claude-code'?: T;
}

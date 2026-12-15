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
  /** Preferences for central sessions only. Build inputs remain in harnesses. */
  centralModelDefaults?: AgentHarnesses<string>;
  centralDefaultsEnabled?: boolean;
  /** Built releases are immutable project choices. */
  release?: { digest: string; harnessRevision: string };
}
/** Fresh upstream catalog. When present, compatible limits choices to native Codex models. */
export interface AgentModelCatalog {
  revision: string;
  endpoint: string;
  models: string[];
  compatible?: string[];
  enabled: string[];
  model: string;
  /** Legacy Codex has not opted into a restricted native model set. */
  explicit: boolean;
}
export interface AgentModelCatalogInput {
  expectedRevision: string;
  models: string[];
  model: string;
}
export interface AgentModelDefaults {
  /** Covers both the Agent assets and the preferences. Independent of the asset revision. */
  revision: string;
  engines: AgentHarnesses<{ model: string; originalModel: string; models: string[]; error?: string }>;
}
export interface AgentModelDefaultsInput {
  expectedRevision: string;
  model: string | null;
}
export interface AgentHarnessConfig {
  endpoint: string;
  model: string;
  models?: string[];
  hasCredential: boolean;
  authMode?: ModelAuthMode;
}

export interface AgentConnectionInput {
  expectedRevision: string;
  endpoint: string;
  /** Claude Code only. */
  authMode?: ModelAuthMode;
  /** null clears the key. A changed destination or authentication scheme requires an explicit choice. */
  credential?: string | null;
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

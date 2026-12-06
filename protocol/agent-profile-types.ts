export interface RemoteSkill {
  name: string;
  repository: string;
  ref: string;
  directory: string;
  commit: string;
}
export interface AgentProfile {
  id: string;
  name: string;
  description: string;
  revision: string;
  remoteSkills: RemoteSkill[];
  coCellSkillEnabled: boolean;
  harnesses?: AgentHarnesses<AgentHarnessConfig>;
}
import type { ModelAuthMode } from './model-types.js';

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

/** An omitted harness is disabled. */
export interface AgentHarnesses<T> {
  codex?: T;
  'claude-code'?: T;
}

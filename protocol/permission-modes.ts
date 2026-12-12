import type { AgentKind } from './types.js';

export const permissionModes = {
  codex: ['default', 'read-only', 'workspace-write', 'danger-full-access'],
  'claude-code': ['default', 'manual', 'acceptEdits', 'plan', 'bypassPermissions'],
} as const;

export type PermissionMode = typeof permissionModes[AgentKind][number];
const allPermissionModes: readonly PermissionMode[] = [...permissionModes.codex, ...permissionModes['claude-code']];

export function normalizePermissionMode<K extends AgentKind>(value: unknown, agentKind: K): typeof permissionModes[K][number] | undefined;
export function normalizePermissionMode(value: unknown): PermissionMode | undefined;
export function normalizePermissionMode(value: unknown, agentKind?: AgentKind): PermissionMode | undefined {
  if (value === undefined) return undefined;
  const modes: readonly PermissionMode[] = agentKind ? permissionModes[agentKind] : allPermissionModes;
  return modes.find(mode => mode === value) ?? 'default';
}

export function claudeAcpPermissionMode(value: unknown) {
  const mode = normalizePermissionMode(value, 'claude-code');
  if (mode === 'manual') return 'default';
  return mode === 'default' ? undefined : mode;
}

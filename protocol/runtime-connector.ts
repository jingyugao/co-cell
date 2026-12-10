import { z } from 'zod';
import { claudeBackgroundLogQuery, claudeBackgroundTaskId } from './claude-background-tasks.ts';

export const connectorV1 = {
  register: '/api/connector/v1/register',
  workspaces: '/api/connector/v1/workspaces',
  connect: '/api/connector/v1/connect',
  subprotocol: 'cocell.connector.v1',
  workspaceProjectIdHeader: 'x-cocell-workspace-project-id',
  executionHeader: 'x-cocell-connector-execution',
  modelsHeader: 'x-cocell-connector-models',
  backgroundTasksHeader: 'x-cocell-connector-background-tasks',
  pairingCodes: '/api/runtimes/pairing-codes',
  heartbeatMs: 10_000,
  timeoutMs: 30_000,
} as const;

export const connectorExecution = { maxBytes: 8 * 1024 * 1024, maxPending: 8, timeoutMs: 45_000 } as const;
export const hostAgentKind = z.enum(['codex', 'claude-code']);
const engines = z.array(hostAgentKind).max(2);

export const connectorClose = { UNAUTHORIZED: 4001, WORKSPACE_DENIED: 4003, HEARTBEAT_TIMEOUT: 4008, STALE_GENERATION: 4009 } as const;

export interface HostRuntimeSummary {
  id: string;
  kind: 'host';
  name: string;
  configurationMode: 'native';
  protocolVersion: 1;
  status: 'online' | 'offline' | 'revoked';
  generation: number;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  engines?: z.infer<typeof engines>;
}

/** Workspace authorization and Runtime connectivity are independent. */
export type WorkspaceBindingStatus = 'bound' | 'unbound';

// Operator endpoints use the existing CoCell authentication. The pairing code
// is redeemed at register, then only the Runtime bearer is used on the wire.
export interface PairingCodeGrant { code: string; expiresAt: string }
const name = z.string().trim().min(1).max(100);
const path = z.string().min(1).max(4096);
const wslRuntime = z.literal('wsl').optional();
export const cellboxProjectRegistration = z.object({ runtimeType: z.literal('cellbox').default('cellbox') });
export const registerHostRequest = z.strictObject({ code: z.string().min(1).max(128), name, runtimeType: wslRuntime });
export const registerWorkspaceRequest = z.strictObject({ path, name: name.optional(), runtimeType: wslRuntime });
export const runtimeIdentity = z.strictObject({ runtimeId: z.uuid(), credential: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
// Earlier v1 receipts identify only the Runtime/path. New receipts also name
// the Project, which changes when that path is deleted and registered again.
const workspaceBinding = z.strictObject({ workspaceId: z.string().regex(/^[a-f0-9]{64}$/), projectId: z.uuid().optional() });
export const workspaceScope = workspaceBinding.extend({ path });
export type WorkspaceScope = z.infer<typeof workspaceScope>;
export const executionWorkspace = workspaceScope.required({ projectId: true });
export const workspaceRegistration = workspaceScope.extend({ runtimeId: z.uuid(), projectId: z.uuid(), runtimeType: wslRuntime });
export type WorkspaceRegistration = z.infer<typeof workspaceRegistration>;
export const heartbeatFrame = z.strictObject({
  type: z.literal('heartbeat'), generation: z.number().int().positive(), workspace: workspaceScope.optional(), engines: engines.optional(),
});
const operation = z.strictObject({ agentKind: hostAgentKind });
const conversation = operation.extend({ sessionId: z.uuid() });
const mutation = conversation.extend({ requestId: z.uuid() });
const cursor = z.string().min(1).max(4096).optional();
const envValue = z.string().max(8192).refine(value => !value.includes('\0'));
const claudeConfig = z.strictObject({
  model: z.string().min(1).max(200),
  env: z.strictObject({
    ANTHROPIC_BASE_URL: envValue, ANTHROPIC_MODEL: envValue,
    ANTHROPIC_API_KEY: envValue.optional(), ANTHROPIC_AUTH_TOKEN: envValue.optional(),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: envValue.optional(), ANTHROPIC_DEFAULT_SONNET_MODEL: envValue.optional(),
    ANTHROPIC_DEFAULT_OPUS_MODEL: envValue.optional(),
  }),
});
export const nativeConversationImport = z.strictObject({ agentKind: hostAgentKind, sourceNativeId: z.uuid(), requestId: z.uuid() });
export const MAX_NATIVE_IMPORT_BATCH = 12;
export const nativeConversationImportBatch = z.strictObject({ confirmed: z.literal(true), conversations: z.array(nativeConversationImport)
  .min(1).max(MAX_NATIVE_IMPORT_BATCH).refine(items => new Set(items.map(item => item.requestId)).size === items.length, '导入请求标识重复') });
export type NativeConversationImportResult = {
  requestId: string;
  session?: import('./types.js').Session;
  error?: string;
  code?: string;
};
export const claudeWriterMode = z.enum(['cocell', 'terminal']);
const terminateExternal = z.string().regex(/^[a-f0-9]{64}$/).optional();
const claudeWriterChangeFields = {
  mode: claudeWriterMode,
  confirmUnanchored: z.literal(true).optional(),
  terminateExternal,
};
const claudeWriterChangeBody = z.strictObject(claudeWriterChangeFields);
export type ClaudeWriterChange = z.infer<typeof claudeWriterChangeBody>;
const validClaudeWriterChange = (value: ClaudeWriterChange) =>
  value.mode === 'cocell' || (!value.confirmUnanchored && !value.terminateExternal);
export const claudeWriterChange = claudeWriterChangeBody.refine(validClaudeWriterChange);
export const claudeWriterState = z.object({
  mode: claudeWriterMode,
  owner: z.enum(['idle', 'cocell', 'terminal', 'conflict', 'unknown']),
  headUuid: z.uuid().optional(),
  terminateExternal,
});
export type ClaudeWriterState = z.infer<typeof claudeWriterState>;
export const nativeConversationDiscovery = operation.extend({ cursor });
export interface NativeConversationCandidate { nativeId: string; title: string; updatedAt: string }
export interface NativeConversationPage { conversations: NativeConversationCandidate[]; nextCursor?: string | null }

// Claude pagination is opt-in via this cursor prefix, preserving old v1 peers.
export const claudeHistoryCursorPrefix = 'cocell-page-v1:';

// Optional v1 history transport for a single page too large for one frame.
// Each cursor is opaque, short-lived and scoped to the same session.
export const claudeHistoryFragment = z.object({ nativeId: z.uuid().nullable(), fragment: z.string().max(700_000),
  nextFragment: z.string().max(4096).nullable() });
export const executionOperation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('claude-defaults'), agentKind: z.literal('claude-code') }),
  z.strictObject({ action: z.literal('codex-models'), agentKind: z.literal('codex') }),
  nativeConversationDiscovery.extend({ action: z.literal('discover') }),
  nativeConversationImport.extend({ action: z.literal('import'), sessionId: z.uuid() }),
  conversation.extend({ action: z.literal('history'), cursor, limit: z.number().int().min(1).max(20).optional() }),
  conversation.extend({ action: z.literal('claude-background-tasks'), agentKind: z.literal('claude-code'), nativeId: z.uuid().optional() }),
  conversation.extend({ action: z.literal('claude-background-log'), agentKind: z.literal('claude-code'), nativeId: z.uuid().optional(),
    taskId: claudeBackgroundTaskId, ...claudeBackgroundLogQuery.shape }),
  conversation.extend({ action: z.literal('claude-writer'), agentKind: z.literal('claude-code'), ...claudeWriterChangeFields }),
  mutation.extend({ action: z.literal('submit'), prompt: z.string().min(1).max(200_000), claudeConfig: claudeConfig.optional(),
    codexModel: z.string().min(1).max(200).optional() }),
  mutation.extend({ action: z.literal('stop') }),
  mutation.extend({ action: z.literal('answer'), turnId: z.string().min(1).max(191), inputId: z.string().min(1).max(191),
    answers: z.array(z.string().min(1).max(20_000)).min(1).max(10), claudeConfig: claudeConfig.optional() }),
]).refine(value => (!('claudeConfig' in value && value.claudeConfig) || value.agentKind === 'claude-code')
  && (!('codexModel' in value && value.codexModel) || value.agentKind === 'codex')
  && (value.action !== 'claude-writer' || validClaudeWriterChange(value)));
export type HostExecutionOperation = z.infer<typeof executionOperation>;
export const readsClaudeBackground = (action: HostExecutionOperation['action']) =>
  action === 'claude-background-tasks' || action === 'claude-background-log';
export const readsHostWorkspace = ({ action }: HostExecutionOperation) =>
  action === 'discover' || action === 'history' || action === 'claude-defaults' || action === 'codex-models' || readsClaudeBackground(action);
export const executionEnvelope = z.strictObject({ projectId: z.uuid(), operation: executionOperation });
export const executionResult = z.strictObject({ type: z.literal('executionResult'), generation: z.number().int().positive(), id: z.uuid() });
export const clientFrame = z.union([heartbeatFrame,
  executionResult.extend({ ok: z.literal(true), result: z.unknown() }),
  executionResult.extend({ ok: z.literal(false), status: z.number().int().min(400).max(599), code: z.string().regex(/^[A-Z_]{2,40}$/),
    message: z.string().max(320) }),
]);
export const serverFrame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('connected'), protocolVersion: z.literal(1), runtimeId: z.uuid(), generation: z.number().int().positive() }),
  z.strictObject({ type: z.literal('heartbeatAck'), generation: z.number().int().positive(),
    // An archived or removed binding retires only the matching receipt. The
    // acknowledgement also refreshes the connection's Runtime heartbeat.
    rejectedWorkspace: workspaceBinding.extend({ code: z.literal('WORKSPACE_UNREGISTERED') }).optional() }),
  z.strictObject({ type: z.literal('execute'), generation: z.number().int().positive(), id: z.uuid(), deadline: z.number().int().positive(),
    workspace: executionWorkspace, operation: executionOperation }),
]);

export { boxConnector } from './cellbox-connector.mjs';
export type { BoxCredential, BoxRoute, ClaudeTunnelRequest, ClaudeTunnelResult } from './cellbox-connector.mjs';

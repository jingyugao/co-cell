import { EventEmitter } from 'node:events';
import type { InputRequestHook, InputThreadRequest, ThreadEvent } from './types.js';
export type * from './types.js';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface RpcError { code: number; message: string; data?: unknown }
export interface AppServerEvent { method: string; params?: any }
export interface AppServerSocket {
  readonly readyState: number;
  on(event: 'open' | 'close', listener: () => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'message', listener: (data: unknown) => void): this;
  off(event: 'open' | 'close' | 'error', listener: () => void): this;
  send(data: string): void;
  terminate(): void;
}
export interface AppServerClientOptions { command?: string; args?: string[]; cwd?: string; env?: NodeJS.ProcessEnv; url?: string; headers?: Record<string, string>;
  openSocket?: () => Promise<AppServerSocket>; requestTimeoutMs?: number }
export class AppServerRpcError extends Error { readonly rpc: RpcError; constructor(rpc: RpcError, method: string); }
export class CodexThreadProviderMismatchError extends Error {
  readonly code: 'CODEX_THREAD_PROVIDER_MISMATCH';
  readonly threadId: string;
  readonly expectedProvider: string;
  readonly actualProvider: string;
  constructor(threadId: string, expectedProvider: string, actualProvider: string);
}
export class CodexAppServerClient extends EventEmitter {
  constructor(options?: AppServerClientOptions);
  static spawn(options?: AppServerClientOptions): Promise<CodexAppServerClient>;
  connect(): Promise<void>;
  request<T = any>(method: string, params?: unknown): Promise<T>;
  notify(method: string, params?: unknown): void;
  respond(id: string | number, result: unknown): void;
  respondError(id: string | number, error: RpcError): void;
  events(): AsyncIterableIterator<AppServerEvent> & { drain(): AppServerEvent[]; return(): Promise<IteratorResult<AppServerEvent>> };
  threadStart(params: unknown): Promise<any>;
  threadResume(params: unknown): Promise<any>;
  turnStart(params: unknown, onInputRequest?: InputRequestHook, threadRequest?: InputThreadRequest): Promise<any>;
  steerTurn(threadId: string, expectedTurnId: string, text: string, onInputRequest?: InputRequestHook, threadRequest?: InputThreadRequest): Promise<boolean>;
  turnInterrupt(params: unknown): Promise<any>;
  close(): Promise<void>;
}
export type AgentEvent = ThreadEvent;
export class AppServerEventAdapter { seed(items: Array<{ id: string }>): void; convert(item: any): any; accept(event: AppServerEvent): AgentEvent[]; }
export type UserInput = { type: 'text'; text: string } | { type: 'local_image'; path: string };
export type Input = string | UserInput[];
export interface CodexOptions { appServerClient?: CodexAppServerClient; codexPathOverride?: string; config?: Record<string, unknown>; configOverrides?: string[]; apiKey?: string; baseUrl?: string; env?: Record<string, string>; appServerUrl?: string; appServerHeaders?: Record<string, string> }
export type NativeSandboxPolicy = { type: 'dangerFullAccess' } | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };
export interface ThreadOptions {
 model?: string; modelProvider?: string; providerConfig?: Record<string, unknown>; workingDirectory?: string; sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
 modelReasoningEffort?: string; webSearchMode?: 'disabled' | 'cached' | 'live'; networkAccessEnabled?: boolean;
 collaborationMode?: 'default' | 'plan'; fastMode?: boolean;
 approvalPolicy?: 'never' | 'on-request' | 'on-failure' | 'untrusted'; additionalDirectories?: string[]; skipGitRepoCheck?: boolean;
 sandboxPolicy?: NativeSandboxPolicy;
 onInputRequest?: InputRequestHook;
}
export interface NativeTurnOptions {
 sandboxPolicy?: NativeSandboxPolicy;
 approvalPolicy?: ThreadOptions['approvalPolicy'];
 model?: string;
 effort?: string;
 serviceTier?: 'fast' | 'default';
 collaborationMode?: { mode: 'default' | 'plan'; settings: { model: string; reasoning_effort: string | null; developer_instructions: null } };
}
export function managedCodexPermissions(mode: unknown): { sandboxMode: NonNullable<ThreadOptions['sandboxMode']>;
 approvalPolicy: 'never'; networkAccessEnabled: boolean; sandboxPolicy?: NativeSandboxPolicy };
export function nativeTurnOptions(options: Pick<ThreadOptions, 'model' | 'modelReasoningEffort' | 'collaborationMode' | 'fastMode' | 'sandboxPolicy' | 'approvalPolicy'>, model?: string): NativeTurnOptions;
export interface NativeCodexModel { model: string; isDefault: boolean }
export function nativeModelList(client: CodexAppServerClient): Promise<NativeCodexModel[]>;
export class Codex { constructor(options?: CodexOptions); startThread(options?: ThreadOptions): Thread; resumeThread(id: string, options?: ThreadOptions): Thread; close(): Promise<void>; }
export class Thread { readonly id: string | null; steer(text: string, onInputRequest?: InputRequestHook): Promise<boolean>; runStreamed(input: Input, options?: { signal?: AbortSignal; outputSchema?: unknown; onInputRequest?: InputRequestHook }): Promise<{ events: AsyncGenerator<AgentEvent> }>; }
export function appServerArgs(config?: Record<string, unknown>, configOverrides?: string[]): string[];

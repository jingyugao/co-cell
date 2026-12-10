export const boxConnector: {
  version: 2; subprotocol: 'cocell.connector.v2'; capabilities: ['codex-ws', 'claude-http'];
  maxNativeBytes: number; maxHttpBytes: number; maxFrameBytes: number; maxChannels: number;
  openMs: number; httpMs: number; heartbeatMs: number; timeoutMs: number;
};
export function isBoxId(value: unknown): value is string;
export interface ClaudeTunnelRequest { method: string; path: string; headers: Record<string, string>; body?: string }
export interface ClaudeTunnelResult { status: number; headers: Record<string, string>; body: string }
export interface BoxRoute { projectId: string; boxId: string; boxGeneration: number }
export interface BoxCredential extends BoxRoute { url: string; credential: string }
type ServerFrame =
  | { type: 'open'; service: 'codex-ws'; protocols: string[] }
  | { type: 'open'; service: 'claude-http'; request: ClaudeTunnelRequest }
  | { type: 'cancel' };
type DataFrame = { type: 'data'; binary: boolean; data: string };
export type BoxSendFrame = { channelId: string; generation: number } & (ServerFrame | DataFrame);
export type BoxReceiveFrame = { channelId: string; generation: number } & (DataFrame
  | { type: 'opened'; protocol: string }
  | { type: 'closed'; code: 'UPSTREAM_CLOSED' | 'UPSTREAM_UNAVAILABLE' | 'UPSTREAM_INTERRUPTED' | 'RUNTIME_BUSY' }
  | ({ type: 'result' } & ClaudeTunnelResult));
export function parseTunnelFrame(value: unknown, direction: 'fromBox'): BoxReceiveFrame | undefined;
export function parseTunnelFrame(value: unknown, direction: 'toBox'): BoxSendFrame | undefined;
export function validClaudeRequest(value: unknown): value is ClaudeTunnelRequest;

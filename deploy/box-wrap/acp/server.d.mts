export interface ClaudeAcpHostOptions {
  directory: string;
  workspace?: string;
  agentHome?: string;
  sharedDirectory?: string;
  command?: string;
  claude?: string;
  agentModel?: unknown;
  host?: string;
  port?: number;
  takeoverToken?: string;
  localToken?: string;
}

export function startClaudeAcpHost(options: ClaudeAcpHostOptions): Promise<{ port: number; close(): Promise<void> }>;

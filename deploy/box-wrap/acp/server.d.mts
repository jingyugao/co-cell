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
  localToken?: string;
  remote?: { boxId: string; cwd: string; cellboxUrl: string };
}

export function startClaudeAcpHost(options: ClaudeAcpHostOptions): Promise<{ port: number; close(): Promise<void> }>;

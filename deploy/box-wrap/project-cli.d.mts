export function projectCommand(args: string[], context: (values: { server?: string }) => Promise<{
  request: (path: string, body?: unknown, sessionId?: string) => Promise<any>;
  resolveDefaultProject: (projects: import('../../protocol/types.js').ProjectSummary[]) => Promise<string>;
  env?: NodeJS.ProcessEnv;
}>, options?: { sandbox?: boolean }): Promise<void>;

export function runSandboxProjectCommand(args: string[]): Promise<void>;

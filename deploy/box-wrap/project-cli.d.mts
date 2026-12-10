export function projectCommand(args: string[], context: (values: { server?: string }) => Promise<{
  request: (path: string, body?: unknown) => Promise<any>;
  resolveDefaultProject: (projects: import('../../protocol/types.js').ProjectSummary[]) => Promise<string>;
  env?: NodeJS.ProcessEnv;
}>): Promise<void>;

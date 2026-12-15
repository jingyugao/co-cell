export function runCliGateway(origin: URL, tool: string, args: string[]): Promise<boolean>;
export function decodeCliResult(value: unknown): { stdout: Buffer; stderr: Buffer; exitCode: number };

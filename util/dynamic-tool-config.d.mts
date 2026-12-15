export interface DynamicToolExecutionConfig {
  executable: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
}

export const MAX_TOOL_TIMEOUT_MS: number;
export function validToolPackagePath(path: string): boolean;
export function validToolEntry(path: string, packaged: boolean): boolean;
export function validateToolOptions(value: Omit<DynamicToolExecutionConfig, 'executable'>, credentialAvailable?: boolean): void;

/** Validate the runtime execution config before it reaches spawn(). */
export function validateDynamicToolExecution(value: unknown, options?: { credentialAvailable?: boolean }): DynamicToolExecutionConfig;

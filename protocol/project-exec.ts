import { z } from 'zod';

export const requestIdSchema = z.uuid().toLowerCase();
const argument = z.string().refine(value => !value.includes('\0'));
export const execRequest = z.strictObject({
  requestId: requestIdSchema,
  timeoutMs: z.int().min(1).max(300_000).default(30_000),
  engine: z.enum(['claude', 'codex']).optional(),
  argv: z.array(argument),
}).refine(input => input.engine || !!input.argv[0]);

export const execReceipt = z.object({
  requestId: requestIdSchema,
  projectId: z.guid(),
  operationId: z.string().optional(),
  boxId: z.string().optional(),
  generation: z.int().optional(),
  execId: z.string().optional(),
  state: z.enum(['running', 'exited', 'unknown']),
  result: z.object({ stdout: z.string(), stderr: z.string(), exitCode: z.int(), truncated: z.boolean() }).optional(),
}).refine(value => (value.state === 'exited') === !!value.result);

export type ExecRequest = z.infer<typeof execRequest>;
export type ExecReceipt = z.infer<typeof execReceipt>;
export const execPath = (projectId: string, requestId: string) => `/api/projects/${projectId}/exec/${requestId}`;

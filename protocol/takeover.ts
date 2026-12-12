import { z } from 'zod';

export const takeoverSnapshot = z.string().regex(/^[a-f0-9]{64}$/);
export const takeoverAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('takeover'), to: z.enum(['client', 'local']),
    prompt: z.string().trim().min(1).max(200000).optional(), expected: takeoverSnapshot.optional() }).strict(),
  z.object({ action: z.literal('kill'), force: z.literal(true), expected: takeoverSnapshot,
    reason: z.string().trim().min(1).max(512) }).strict(),
]);
export type TakeoverRequest = z.infer<typeof takeoverAction> | { action: 'status' };
export const takeoverPath = (projectId: string, sessionId: string) =>
  `/api/projects/${projectId}/sessions/${sessionId}/takeover`;

export const writerState = z.object({
  threadId: z.guid(), occupancy: z.enum(['idle', 'busy', 'unknown']),
  lastTurn: z.object({ id: z.string().min(1), status: z.string() }).nullable(),
  writer: z.guid().optional(), killable: z.boolean(), submittedTurnId: z.string().optional(),
});
export type WriterState = z.infer<typeof writerState>;
export interface TakeoverResult extends Omit<WriterState, 'threadId'> {
  threadId: string | null;
  projectId: string;
  sessionId: string;
  engine: 'codex' | 'claude-code';
  boxId: string;
  generation?: number;
  boxStatus: string;
  snapshot?: string;
  observedAt: string;
  to?: 'local' | 'client';
  writerExited?: boolean;
}

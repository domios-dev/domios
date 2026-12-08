import { z } from 'zod';
import type { Ask, OpsRequest, OpsResult } from '../src/shared/contract';
import { selectionSchema, askSchema } from './schemas';
import { OpInvalidError } from './ops-engine';

export const askFileSchema = z.object({ nextId: z.number().int().nonnegative(), asks: z.array(askSchema) });
export type AskFile = { nextId: number; asks: Ask[] };
const opSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('ask.add'), question: z.string().trim().min(1), selection: selectionSchema, context: z.record(z.string(), z.unknown()), capturedStill: z.string().nullable(), tags: z.array(z.string().min(1)).optional() }),
  z.object({ op: z.literal('ask.reply'), id: z.string(), text: z.string().trim().min(1) }),
  z.object({ op: z.literal('ask.set_status'), id: z.string(), status: z.enum(['open', 'answered', 'resolved']) }),
]);

/** Apply a question batch to its own state; callers persist it under the project lock. */
export function applyAskBatch(file: AskFile, request: OpsRequest, revision: number): { file: AskFile; result: OpsResult } {
  const next = structuredClone(file);
  const diff: OpsResult['diff'] = { added: [], updated: [], removed: [] };
  for (const [index, raw] of request.ops.entries()) {
    const parsed = opSchema.safeParse(raw);
    if (!parsed.success) throw new OpInvalidError([{ index, op: raw.op, rule: 'invalid_value', message: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') }]);
    const op = parsed.data;
    if (op.op === 'ask.add') {
      const id = `ask${++next.nextId}`;
      const tags = op.tags ? [...new Set(op.tags.map(t => t.trim()).filter(Boolean))] : [];
      next.asks.push({ id, author: request.actor, createdAt: new Date().toISOString(), question: op.question, status: 'open', selection: op.selection, context: op.context, capturedStill: op.capturedStill, revision, replies: [], ...(tags.length ? { tags } : {}) });
      diff.added.push(id);
    } else {
      const ask = next.asks.find(item => item.id === op.id);
      if (!ask) throw new OpInvalidError([{ index, op: op.op, id: op.id, rule: 'unknown_id', message: `Unknown ask "${op.id}".` }]);
      if (op.op === 'ask.reply') {
        ask.replies.push({ author: request.actor, at: new Date().toISOString(), text: op.text });
        if (request.actor.kind === 'agent' && ask.status === 'open') ask.status = 'answered';
      } else ask.status = op.status;
      if (!diff.updated.includes(op.id) && !diff.added.includes(op.id)) diff.updated.push(op.id);
    }
  }
  return { file: next, result: { revision, entryId: null, applied: request.ops.length, dryRun: Boolean(request.dryRun), diff, summary: 'Updated questions', newIds: {} } };
}

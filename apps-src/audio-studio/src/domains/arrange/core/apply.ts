import type { Actor, OpsResult, Refusal, ServerContext } from '../../../shared/contract';
import { diffArrangement, refusalHttpStatus } from './diff';
import { parseArrangement } from './parse';

export interface ApplyArrangementRequest {
  text: string;
  dryRun?: boolean;
  expectedRevision?: number;
  allowOutside?: boolean;
  actor?: Actor;
  note?: string;
}

export interface ApplyArrangementSuccess {
  ok: true;
  revision: number;
  previousRevision: number;
  entryId: string | null;
  applied: number;
  dryRun: boolean;
  descriptions: string[];
  diff: OpsResult['diff'];
  newIds: Record<string, string>;
}

export interface ApplyArrangementError {
  ok: false;
  status: number;
  error: string;
  currentRevision?: number;
  refusals: Refusal[];
}

export type ApplyArrangementResult = ApplyArrangementSuccess | ApplyArrangementError;

export async function applyArrangementText(
  ctx: ServerContext,
  slug: string,
  req: ApplyArrangementRequest,
): Promise<ApplyArrangementResult> {
  const doc = await ctx.store.get(slug);
  const dryRun = Boolean(req.dryRun);
  const actor: Actor = req.actor ?? { kind: 'agent', label: 'arrange-apply' };

  const parsed = parseArrangement(req.text, doc.tempo.sig);
  const diffRes = diffArrangement(doc, parsed, {
    expectedRevision: req.expectedRevision,
    allowOutside: Boolean(req.allowOutside),
  });

  if (!diffRes.ok) {
    const isRevConflict = diffRes.refusals.some((r) => r.rule === 'revision_conflict');
    return {
      ok: false,
      status: diffRes.status,
      error: isRevConflict ? 'revision_conflict' : 'apply_refused',
      ...(isRevConflict ? { currentRevision: doc.revision } : {}),
      refusals: diffRes.refusals,
    };
  }

  // No-op round trip: 0 ops, unchanged revision, nothing written
  if (diffRes.ops.length === 0) {
    return {
      ok: true,
      revision: doc.revision,
      previousRevision: doc.revision,
      entryId: null,
      applied: 0,
      dryRun,
      descriptions: [],
      diff: { added: [], updated: [], removed: [] },
      newIds: {},
    };
  }

  try {
    const opsResult = await ctx.store.applyOps(slug, {
      expectedRevision: diffRes.expectedRevision,
      actor,
      ops: diffRes.ops,
      dryRun,
      ...(typeof req.note === 'string' && req.note.trim() ? { note: req.note.trim() } : {}),
    });
    return {
      ok: true,
      revision: opsResult.revision,
      previousRevision: doc.revision,
      entryId: opsResult.entryId,
      applied: opsResult.applied,
      dryRun: opsResult.dryRun,
      descriptions: diffRes.descriptions,
      diff: opsResult.diff,
      newIds: opsResult.newIds,
    };
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 400;
    const body = err?.body;
    const errCode = err?.code ?? body?.error;
    const currentRevision = err?.currentRevision ?? body?.currentRevision;
    const rawRefusals = Array.isArray(err?.refusals)
      ? err.refusals
      : Array.isArray(body?.refusals)
        ? body.refusals
        : null;

    if (status === 409 && errCode === 'revision_conflict') {
      const hdr = parsed.header;
      return {
        ok: false,
        status: 409,
        error: 'revision_conflict',
        currentRevision,
        refusals: [
          {
            line: hdr?.line ?? 1,
            col: hdr?.revCol ?? 1,
            rule: 'revision_conflict',
            message: `Project changed to revision ${currentRevision}; re-read and retry.`,
          },
        ],
      };
    }
    if (status === 403 && errCode === 'owner_read_only') {
      return {
        ok: false,
        status: 403,
        error: 'owner_read_only',
        refusals: [
          {
            line: 1,
            col: 1,
            rule: 'owner_read_only',
            message: 'Owner surface is read-only for arrangement edits.',
          },
        ],
      };
    }
    if (rawRefusals) {
      const mapped: Refusal[] = rawRefusals.map((r: Refusal) => {
        const meta = typeof r.index === 'number' ? diffRes.opMeta[r.index] : undefined;
        return {
          ...r,
          line: r.line ?? meta?.line ?? 1,
          col: r.col ?? meta?.col ?? 1,
          id: r.id ?? meta?.id,
        };
      });
      return {
        ok: false,
        status: mapped.length > 0 ? refusalHttpStatus(mapped[0].rule) : status,
        error: 'apply_refused',
        refusals: mapped,
      };
    }
    return {
      ok: false,
      status,
      error: 'apply_refused',
      refusals: [
        {
          line: 1,
          col: 1,
          rule: 'apply_failed',
          message: err instanceof Error ? err.message : 'Failed to apply arrangement.',
        },
      ],
    };
  }
}

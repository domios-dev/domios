import crypto from 'node:crypto';
import { enablePatches, produceWithPatches, type Patch } from 'immer';
import { toJSONSchema } from 'zod';
import type {
  Actor,
  ApplyContext,
  IdPrefix,
  Op,
  OpHandler,
  OpsRequest,
  OpsResult,
  ProjectDoc,
  Refusal,
  Services,
} from '../src/shared/contract';
import { formatChangeSentence } from '../src/app/format';
import { studioConfigSchema } from './config';
import { projectDocSchema } from './schemas';

enablePatches();

export class RevisionConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'revision_conflict' as const;
  readonly currentRevision: number;
  constructor(currentRevision: number) {
    super(`Revision conflict: current revision is ${currentRevision}.`);
    this.currentRevision = currentRevision;
  }
}

export class OwnerReadOnlyError extends Error {
  readonly status = 403 as const;
  readonly code = 'owner_read_only' as const;
  readonly op: string;
  constructor(op: string) {
    super(`Operation "${op}" is not allowed for the owner surface.`);
    this.op = op;
  }
}

export class OpInvalidError extends Error {
  readonly status = 400 as const;
  readonly code = 'op_invalid' as const;
  readonly refusals: Refusal[];
  constructor(refusals: Refusal[]) {
    super(refusals[0]?.message ?? 'One or more operations are invalid.');
    this.refusals = refusals;
  }
}

export class UndoConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'undo_conflict' as const;
  readonly ids: string[];
  constructor(ids: string[]) {
    super(`Cannot undo entry because a later revision modified: ${ids.join(', ')}.`);
    this.ids = ids;
  }
}

export class NotFoundError extends Error {
  readonly status = 404 as const;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class ConflictError extends Error {
  readonly status = 409 as const;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class BadRequestError extends Error {
  readonly status = 400 as const;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

class RefusalSignal {
  readonly rule: string;
  readonly message: string;
  readonly id?: string;
  constructor(rule: string, message: string, id?: string) {
    this.rule = rule;
    this.message = message;
    this.id = id;
  }
}

export interface ChangelogPublicEntry {
  entryId: string;
  revision: number;
  actor: Actor;
  summary: string;
  at: string;
  changedIds?: string[];
  kinds?: string[];
}

export interface EntityUndoStep {
  collection: 'project' | 'samples' | 'slices' | 'instruments' | 'patterns' | 'notes' | 'sections' | 'lanes' | 'clips';
  action: 'restore' | 'remove' | 'insert';
  id: string;
  parentId?: string;
  index?: number;
  before?: unknown;
}

export interface ChangelogEntry extends ChangelogPublicEntry {
  ops: Op[];
  diff: OpsResult['diff'];
  touchedIds: string[];
  patches: Patch[];
  inversePatches: Patch[];
  undoSteps: EntityUndoStep[];
  undoes?: string;
}

type TopCollection = 'samples' | 'instruments' | 'patterns' | 'sections' | 'lanes' | 'clips';
const TOP_COLLECTIONS: TopCollection[] = [
  'samples',
  'instruments',
  'patterns',
  'sections',
  'lanes',
  'clips',
];

function stripNestedForCompare(collection: TopCollection, item: unknown): unknown {
  if (collection === 'samples') {
    const { slices: _slices, ...rest } = item as Record<string, unknown>;
    return rest;
  }
  if (collection === 'patterns') {
    const { notes: _notes, ...rest } = item as Record<string, unknown>;
    return rest;
  }
  return item;
}

function projectHeaderSnapshot(doc: ProjectDoc) {
  return {
    title: doc.title,
    sampleRate: doc.sampleRate,
    tempo: doc.tempo,
    bars: doc.bars,
    ...(doc.master !== undefined ? { master: doc.master } : {}),
    ...(doc.buses !== undefined ? { buses: doc.buses } : {}),
    ...(doc.automation !== undefined ? { automation: doc.automation } : {}),
  };
}

export function computeDiffAndUndoSteps(
  before: ProjectDoc,
  after: ProjectDoc,
): { diff: OpsResult['diff']; touchedIds: string[]; undoSteps: EntityUndoStep[] } {
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const undoSteps: EntityUndoStep[] = [];

  const beforeHeader = projectHeaderSnapshot(before);
  const afterHeader = projectHeaderSnapshot(after);
  if (JSON.stringify(beforeHeader) !== JSON.stringify(afterHeader)) {
    updated.push('project');
    undoSteps.push({
      collection: 'project',
      action: 'restore',
      id: 'project',
      before: structuredClone(beforeHeader),
    });
  }

  for (const col of TOP_COLLECTIONS) {
    const beforeArr = before[col] as Array<{ id: string }>;
    const afterArr = after[col] as Array<{ id: string }>;
    const beforeMap = new Map<string, { item: { id: string }; index: number }>();
    const afterMap = new Map<string, { item: { id: string }; index: number }>();

    beforeArr.forEach((item, index) => beforeMap.set(item.id, { item, index }));
    afterArr.forEach((item, index) => afterMap.set(item.id, { item, index }));

    for (const [id, { item, index }] of beforeMap) {
      if (!afterMap.has(id)) {
        removed.push(id);
        undoSteps.push({
          collection: col,
          action: 'insert',
          id,
          index,
          before: structuredClone(item),
        });
        // Also record removed nested items in diff so undo conflict detects them.
        if (col === 'samples') {
          const sample = item as unknown as ProjectDoc['samples'][number];
          for (const slc of sample.slices) removed.push(slc.id);
        } else if (col === 'patterns') {
          const pat = item as unknown as ProjectDoc['patterns'][number];
          for (const n of pat.notes) removed.push(n.id);
        }
      }
    }

    for (const [id, { item }] of afterMap) {
      const prev = beforeMap.get(id);
      if (!prev) {
        added.push(id);
        undoSteps.push({
          collection: col,
          action: 'remove',
          id,
        });
        if (col === 'samples') {
          const sample = item as unknown as ProjectDoc['samples'][number];
          for (const slc of sample.slices) added.push(slc.id);
        } else if (col === 'patterns') {
          const pat = item as unknown as ProjectDoc['patterns'][number];
          for (const n of pat.notes) added.push(n.id);
        }
      } else {
        const prevComp = stripNestedForCompare(col, prev.item);
        const nextComp = stripNestedForCompare(col, item);
        if (JSON.stringify(prevComp) !== JSON.stringify(nextComp)) {
          updated.push(id);
          undoSteps.push({
            collection: col,
            action: 'restore',
            id,
            before: structuredClone(prevComp),
          });
        }
        // Diff nested slices / notes for surviving parents.
        if (col === 'samples') {
          diffNested(
            'slices',
            id,
            (prev.item as unknown as ProjectDoc['samples'][number]).slices,
            (item as unknown as ProjectDoc['samples'][number]).slices,
            added,
            updated,
            removed,
            undoSteps,
          );
        } else if (col === 'patterns') {
          diffNested(
            'notes',
            id,
            (prev.item as unknown as ProjectDoc['patterns'][number]).notes,
            (item as unknown as ProjectDoc['patterns'][number]).notes,
            added,
            updated,
            removed,
            undoSteps,
          );
        }
      }
    }
  }

  const touchedSet = new Set<string>([...added, ...updated, ...removed]);
  return {
    diff: { added, updated, removed },
    touchedIds: [...touchedSet],
    undoSteps,
  };
}

function diffNested(
  collection: 'slices' | 'notes',
  parentId: string,
  beforeArr: Array<{ id: string }>,
  afterArr: Array<{ id: string }>,
  added: string[],
  updated: string[],
  removed: string[],
  undoSteps: EntityUndoStep[],
) {
  const beforeMap = new Map<string, { item: { id: string }; index: number }>();
  const afterMap = new Map<string, { item: { id: string }; index: number }>();
  beforeArr.forEach((item, index) => beforeMap.set(item.id, { item, index }));
  afterArr.forEach((item, index) => afterMap.set(item.id, { item, index }));

  for (const [id, { item, index }] of beforeMap) {
    if (!afterMap.has(id)) {
      removed.push(id);
      undoSteps.push({ collection, action: 'insert', id, parentId, index, before: structuredClone(item) });
    }
  }
  for (const [id, { item }] of afterMap) {
    const prev = beforeMap.get(id);
    if (!prev) {
      added.push(id);
      undoSteps.push({ collection, action: 'remove', id, parentId });
    } else if (JSON.stringify(prev.item) !== JSON.stringify(item)) {
      updated.push(id);
      undoSteps.push({ collection, action: 'restore', id, parentId, before: structuredClone(prev.item) });
    }
  }
}

function substitutePlaceholders<T>(value: T, newIds: Record<string, string>): T {
  if (typeof value === 'string') {
    if (value.startsWith('+') && Object.prototype.hasOwnProperty.call(newIds, value)) {
      return newIds[value] as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => substitutePlaceholders(item, newIds)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substitutePlaceholders(v, newIds);
    }
    return out as T;
  }
  return value;
}

export function generateEntryId(revision: number): string {
  return `e${revision}_${crypto.randomBytes(3).toString('hex')}`;
}

export interface ExecutedBatch {
  nextDoc: ProjectDoc;
  result: OpsResult;
  entry: ChangelogEntry | null;
  changed: boolean;
}

export function executeOpsBatch(
  doc: ProjectDoc,
  req: OpsRequest,
  handlers: ReadonlyMap<string, OpHandler<any>>,
  services: Services,
  prepared?: ReadonlyMap<number, unknown>,
): ExecutedBatch {
  if (req.expectedRevision !== doc.revision) {
    throw new RevisionConflictError(doc.revision);
  }

  const dryRun = Boolean(req.dryRun);
  const refusals: Refusal[] = [];
  const parsedOps: Array<{ index: number; op: Op; handler: OpHandler<any> }> = [];

  for (let i = 0; i < req.ops.length; i += 1) {
    const rawOp = req.ops[i];
    const handler = handlers.get(rawOp.op);
    if (!handler) {
      if (req.actor.kind === 'owner') {
        throw new OwnerReadOnlyError(rawOp.op);
      }
      refusals.push({
        index: i,
        op: rawOp.op,
        rule: 'unknown_op',
        message: `Unknown operation "${rawOp.op}".`,
      });
      continue;
    }

    if (req.actor.kind === 'owner' && !handler.ownerAllowed) {
      throw new OwnerReadOnlyError(rawOp.op);
    }

    const parsed = handler.schema.safeParse(rawOp);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = issue.path.length ? `${issue.path.join('.')}: ` : '';
        refusals.push({
          index: i,
          op: rawOp.op,
          id: typeof rawOp.id === 'string' ? rawOp.id : undefined,
          rule: 'invalid_value',
          message: `${field}${issue.message}`,
        });
      }
      continue;
    }
    parsedOps.push({ index: i, op: parsed.data as Op, handler });
  }

  if (refusals.length > 0) {
    throw new OpInvalidError(refusals);
  }

  if (parsedOps.length === 0) {
    return {
      nextDoc: doc,
      result: {
        revision: doc.revision,
        entryId: null,
        applied: 0,
        dryRun,
        diff: { added: [], updated: [], removed: [] },
        summary: 'no changes',
        newIds: {},
      },
      entry: null,
      changed: false,
    };
  }

  const newIds: Record<string, string> = {};
  const runtimeRefusals: Refusal[] = [];
  const resolvedOps: Op[] = [];

  const [producedDoc, patches, rawInversePatches] = produceWithPatches(doc, (draft) => {
    for (const { index, op, handler } of parsedOps) {
      const resolvedOp = substitutePlaceholders(op, newIds);
      resolvedOps.push(resolvedOp);
      let newIdCount = 0;
      const explicitPlaceholder =
        typeof op.id === 'string' && op.id.startsWith('+') && op.id.length > 1 ? op.id : null;

      const ctx: ApplyContext = {
        actor: req.actor,
        services,
        prepared: prepared?.get(index),
        newId(prefix: IdPrefix): string {
          const nextNum = (draft.nextId[prefix] ?? 0) + 1;
          draft.nextId[prefix] = nextNum;
          const allocated = `${prefix}${nextNum}`;
          if (newIdCount === 0) {
            const key = explicitPlaceholder ?? `+${index}`;
            newIds[key] = allocated;
          } else {
            newIds[`+${index}.${newIdCount}`] = allocated;
          }
          newIdCount += 1;
          return allocated;
        },
        refuse(rule: string, message: string, id?: string): never {
          throw new RefusalSignal(rule, message, id);
        },
      };

      try {
        handler.apply(draft, resolvedOp, ctx);
      } catch (err) {
        if (err instanceof RefusalSignal) {
          runtimeRefusals.push({
            index,
            op: op.op,
            id: err.id ?? (typeof resolvedOp.id === 'string' ? resolvedOp.id : undefined),
            rule: err.rule,
            message: err.message,
          });
        } else {
          throw err;
        }
      }
    }
  });

  if (runtimeRefusals.length > 0) {
    throw new OpInvalidError(runtimeRefusals);
  }

  const { diff, touchedIds, undoSteps } = computeDiffAndUndoSteps(doc, producedDoc);
  const customNote = typeof req.note === 'string' ? req.note.trim() : '';
  const summary = customNote || formatChangeSentence(doc, producedDoc, resolvedOps, diff);
  const changed = patches.length > 0 && (touchedIds.length > 0 || diff.added.length > 0 || diff.updated.length > 0 || diff.removed.length > 0);

  if (dryRun) {
    return {
      nextDoc: doc,
      result: {
        revision: doc.revision,
        entryId: null,
        applied: parsedOps.length,
        dryRun: true,
        diff,
        summary,
        newIds,
      },
      entry: null,
      changed: false,
    };
  }

  if (!changed) {
    return {
      nextDoc: doc,
      result: {
        revision: doc.revision,
        entryId: null,
        applied: 0,
        dryRun: false,
        diff: { added: [], updated: [], removed: [] },
        summary: 'no changes',
        newIds,
      },
      entry: null,
      changed: false,
    };
  }

  const nextRevision = doc.revision + 1;
  const finalDoc: ProjectDoc = { ...producedDoc, revision: nextRevision };
  const entryId = generateEntryId(nextRevision);
  // Strip nextId mutations from inversePatches so undone IDs are never reused (CONTRACT §3).
  const inversePatches = rawInversePatches.filter((p) => p.path[0] !== 'nextId' && p.path[0] !== 'revision');

  const entry: ChangelogEntry = {
    entryId,
    revision: nextRevision,
    actor: req.actor,
    summary,
    at: new Date().toISOString(),
    ops: parsedOps.map((p) => p.op),
    diff,
    touchedIds,
    patches,
    inversePatches,
    undoSteps,
  };

  return {
    nextDoc: finalDoc,
    result: {
      revision: nextRevision,
      entryId,
      applied: parsedOps.length,
      dryRun: false,
      diff,
      summary,
      newIds,
    },
    entry,
    changed: true,
  };
}

export function executeUndo(
  doc: ProjectDoc,
  changelog: ChangelogEntry[],
  entryId: string,
  expectedRevision: number,
  actor: Actor,
): ExecutedBatch {
  if (expectedRevision !== doc.revision) {
    throw new RevisionConflictError(doc.revision);
  }

  const targetIndex = changelog.findIndex((e) => e.entryId === entryId);
  if (targetIndex < 0) {
    throw new NotFoundError('entry_not_found', `Changelog entry "${entryId}" was not found.`);
  }
  const target = changelog[targetIndex];
  if (actor.kind === 'owner' && target.actor.kind !== 'owner') {
    throw new OwnerReadOnlyError('undo');
  }
  const targetIds = new Set(target.touchedIds);

  // Check all later entries for overlapping touched IDs or duplicate undo.
  const conflicting = new Set<string>();
  for (let i = targetIndex + 1; i < changelog.length; i += 1) {
    const later = changelog[i];
    if (later.undoes === entryId) {
      conflicting.add(entryId);
    }
    for (const id of later.touchedIds) {
      if (targetIds.has(id)) {
        conflicting.add(id);
      }
    }
  }

  if (conflicting.size > 0) {
    throw new UndoConflictError([...conflicting]);
  }

  const [producedDoc, patches, rawInversePatches] = produceWithPatches(doc, (draft) => {
    for (const step of target.undoSteps) {
      applyUndoStep(draft, step);
    }
  });

  const { diff, touchedIds, undoSteps } = computeDiffAndUndoSteps(doc, producedDoc);
  const nextRevision = doc.revision + 1;
  const finalDoc: ProjectDoc = { ...producedDoc, revision: nextRevision };
  const newEntryId = generateEntryId(nextRevision);
  const inversePatches = rawInversePatches.filter((p) => p.path[0] !== 'nextId' && p.path[0] !== 'revision');
  const summary = `Reverted rev ${target.revision}`;

  const entry: ChangelogEntry = {
    entryId: newEntryId,
    revision: nextRevision,
    actor,
    summary,
    at: new Date().toISOString(),
    ops: [{ op: 'undo', entryId }],
    diff,
    touchedIds,
    patches,
    inversePatches,
    undoSteps,
    undoes: entryId,
  };

  return {
    nextDoc: finalDoc,
    result: {
      revision: nextRevision,
      entryId: newEntryId,
      applied: 1,
      dryRun: false,
      diff,
      summary,
      newIds: {},
    },
    entry,
    changed: true,
  };
}

function applyUndoStep(draft: ProjectDoc, step: EntityUndoStep) {
  if (step.collection === 'project') {
    const before = step.before as {
      title: string;
      sampleRate: number;
      tempo: { bpm: number; sig: [number, number] };
      bars: number;
      master?: ProjectDoc['master'];
      buses?: ProjectDoc['buses'];
      automation?: ProjectDoc['automation'];
    };
    draft.title = before.title;
    draft.sampleRate = before.sampleRate;
    draft.tempo = structuredClone(before.tempo);
    draft.bars = before.bars;
    if (before.master !== undefined) {
      draft.master = structuredClone(before.master);
    } else {
      delete draft.master;
    }
    if (before.buses !== undefined) draft.buses = structuredClone(before.buses);
    else delete draft.buses;
    if (before.automation !== undefined) {
      draft.automation = structuredClone(before.automation);
    } else {
      delete draft.automation;
    }
    return;
  }

  if (step.collection === 'slices') {
    const sample = draft.samples.find((s) => s.id === step.parentId);
    if (!sample) return;
    if (step.action === 'remove') {
      const idx = sample.slices.findIndex((s) => s.id === step.id);
      if (idx >= 0) sample.slices.splice(idx, 1);
    } else if (step.action === 'insert') {
      const idx = Math.min(step.index ?? sample.slices.length, sample.slices.length);
      sample.slices.splice(idx, 0, structuredClone(step.before) as ProjectDoc['samples'][number]['slices'][number]);
    } else if (step.action === 'restore') {
      const idx = sample.slices.findIndex((s) => s.id === step.id);
      if (idx >= 0) {
        sample.slices[idx] = structuredClone(step.before) as ProjectDoc['samples'][number]['slices'][number];
      }
    }
    return;
  }

  if (step.collection === 'notes') {
    const pattern = draft.patterns.find((p) => p.id === step.parentId);
    if (!pattern) return;
    if (step.action === 'remove') {
      const idx = pattern.notes.findIndex((n) => n.id === step.id);
      if (idx >= 0) pattern.notes.splice(idx, 1);
    } else if (step.action === 'insert') {
      const idx = Math.min(step.index ?? pattern.notes.length, pattern.notes.length);
      pattern.notes.splice(idx, 0, structuredClone(step.before) as ProjectDoc['patterns'][number]['notes'][number]);
    } else if (step.action === 'restore') {
      const idx = pattern.notes.findIndex((n) => n.id === step.id);
      if (idx >= 0) {
        pattern.notes[idx] = structuredClone(step.before) as ProjectDoc['patterns'][number]['notes'][number];
      }
    }
    return;
  }

  const arr = draft[step.collection] as Array<{ id: string }>;
  if (step.action === 'remove') {
    const idx = arr.findIndex((item) => item.id === step.id);
    if (idx >= 0) arr.splice(idx, 1);
  } else if (step.action === 'insert') {
    const idx = Math.min(step.index ?? arr.length, arr.length);
    arr.splice(idx, 0, structuredClone(step.before) as { id: string });
  } else if (step.action === 'restore') {
    const idx = arr.findIndex((item) => item.id === step.id);
    if (idx >= 0) {
      const existing = arr[idx] as Record<string, unknown>;
      const restored = structuredClone(step.before) as Record<string, unknown>;
      if (step.collection === 'samples') {
        arr[idx] = { ...restored, slices: existing.slices } as unknown as { id: string };
      } else if (step.collection === 'patterns') {
        arr[idx] = { ...restored, notes: existing.notes } as unknown as { id: string };
      } else {
        arr[idx] = restored as unknown as { id: string };
      }
    }
  }
}

export function buildApiSchema(handlers: ReadonlyMap<string, OpHandler<any>>) {
  const ops: Record<string, { ownerAllowed: boolean; schema: unknown }> = {};
  for (const [name, handler] of [...handlers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    ops[name] = {
      ownerAllowed: Boolean(handler.ownerAllowed),
      schema: toJSONSchema(handler.schema, { unrepresentable: 'any' }),
    };
  }
  return {
    schema: 'aus.schema/1',
    document: toJSONSchema(projectDocSchema, { unrepresentable: 'any' }),
    config: toJSONSchema(studioConfigSchema, { unrepresentable: 'any' }),
    ops,
  };
}

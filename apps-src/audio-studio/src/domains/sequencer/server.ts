import { z } from 'zod';
import { compileExpression } from '../synth/core/expression';
import type { ApplyContext, DomainModule, Note, OpHandler, Pattern, ProjectDoc } from '../../shared/contract';

const EPS = 1e-9;

const noteFieldsSchema = z.object({
  pitch: z.number(),
  startBeat: z.number(),
  durBeats: z.number(),
  velocity: z.number(),
  pitchExpression: z.string().optional(),
});

const patternAddSchema = z.object({
  op: z.literal('pattern.add'),
  name: z.string().min(1),
  lengthBeats: z.number(),
  instrumentId: z.string().optional(),
  notes: z.array(noteFieldsSchema).optional(),
  lyrics: z.string().optional(),
});

const patternSetSchema = z.object({
  op: z.literal('pattern.set'),
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  lengthBeats: z.number().optional(),
  instrumentId: z.string().nullable().optional(),
  lyrics: z.string().nullable().optional(),
});

const patternRmSchema = z.object({
  op: z.literal('pattern.rm'),
  id: z.string().min(1),
});

const noteAddSingleSchema = z.object({
  op: z.literal('note.add'),
  patternId: z.string().min(1),
  pitch: z.number(),
  startBeat: z.number(),
  durBeats: z.number(),
  velocity: z.number(),
  pitchExpression: z.string().optional(),
});

const noteAddBatchSchema = z.object({
  op: z.literal('note.add'),
  patternId: z.string().min(1),
  notes: z.array(noteFieldsSchema).min(1),
});

const noteAddSchema = z.union([noteAddBatchSchema, noteAddSingleSchema]);

const notePatchSchema = z.object({
  id: z.string().min(1),
  patternId: z.string().min(1).optional(),
  pitch: z.number().optional(),
  startBeat: z.number().optional(),
  durBeats: z.number().optional(),
  velocity: z.number().optional(),
  pitchExpression: z.string().nullable().optional(),
});

const noteSetSingleSchema = z.object({
  op: z.literal('note.set'),
  patternId: z.string().min(1).optional(),
  id: z.string().min(1),
  pitch: z.number().optional(),
  startBeat: z.number().optional(),
  durBeats: z.number().optional(),
  velocity: z.number().optional(),
  pitchExpression: z.string().nullable().optional(),
});

const noteSetBatchSchema = z.object({
  op: z.literal('note.set'),
  patternId: z.string().min(1).optional(),
  notes: z.array(notePatchSchema).min(1),
});

const noteSetSchema = z.union([noteSetBatchSchema, noteSetSingleSchema]);

const noteRmSingleSchema = z.object({
  op: z.literal('note.rm'),
  patternId: z.string().min(1).optional(),
  id: z.string().min(1),
});

const noteRmBatchSchema = z.object({
  op: z.literal('note.rm'),
  patternId: z.string().min(1).optional(),
  ids: z.array(z.string().min(1)).min(1),
});

const noteRmSchema = z.union([noteRmBatchSchema, noteRmSingleSchema]);

const noteClearSchema = z.object({ op: z.literal('note.clear'), patternId: z.string().min(1) });
const noteReplaceSchema = z.object({
  op: z.literal('note.replace'),
  patternId: z.string().min(1),
  notes: z.array(noteFieldsSchema),
});

function validateNoteValues(
  note: { pitch: number; startBeat: number; durBeats: number; velocity: number; pitchExpression?: string | null },
  patternLengthBeats: number,
  ctx: ApplyContext,
  refId?: string,
): void {
  if (note.pitchExpression != null) {
    try { compileExpression(note.pitchExpression); }
    catch (error) { return ctx.refuse('invalid_value', (error as Error).message, refId); }
  }
  if (!Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127) {
    ctx.refuse('out_of_range', `Note pitch ${note.pitch} must be an integer in 0..127`, refId);
  }
  if (!Number.isFinite(note.velocity) || note.velocity < 0 || note.velocity > 1) {
    ctx.refuse('out_of_range', `Note velocity ${note.velocity} must be in 0..1`, refId);
  }
  if (!Number.isFinite(note.startBeat) || note.startBeat < -EPS) {
    ctx.refuse('out_of_bounds', `Note startBeat ${note.startBeat} must be >= 0`, refId);
  }
  if (!Number.isFinite(note.durBeats) || note.durBeats <= 0) {
    ctx.refuse('out_of_range', `Note durBeats ${note.durBeats} must be > 0`, refId);
  }
  if (note.startBeat + note.durBeats > patternLengthBeats + EPS) {
    ctx.refuse(
      'out_of_bounds',
      `Note end (${note.startBeat + note.durBeats}) exceeds pattern length (${patternLengthBeats})`,
      refId,
    );
  }
}

function findPatternAndNote(
  draft: ProjectDoc,
  noteId: string,
  patternId: string | undefined,
  ctx: ApplyContext,
): { pattern: Pattern; noteIndex: number; note: Note } {
  if (patternId !== undefined) {
    const pattern = draft.patterns.find((p) => p.id === patternId);
    if (!pattern) {
      ctx.refuse('unknown_ref', `Pattern "${patternId}" not found`, patternId);
    }
    const noteIndex = pattern.notes.findIndex((n) => n.id === noteId);
    if (noteIndex < 0) {
      ctx.refuse('unknown_id', `Note "${noteId}" not found in pattern "${patternId}"`, noteId);
    }
    return { pattern, noteIndex, note: pattern.notes[noteIndex] };
  }

  for (const pattern of draft.patterns) {
    const noteIndex = pattern.notes.findIndex((n) => n.id === noteId);
    if (noteIndex >= 0) {
      return { pattern, noteIndex, note: pattern.notes[noteIndex] };
    }
  }
  ctx.refuse('unknown_id', `Note "${noteId}" not found`, noteId);
}

const patternAddHandler: OpHandler<z.infer<typeof patternAddSchema>> = {
  schema: patternAddSchema,
  apply(draft, op, ctx) {
    if (!Number.isFinite(op.lengthBeats) || op.lengthBeats <= 0) {
      ctx.refuse('out_of_range', `Pattern lengthBeats (${op.lengthBeats}) must be positive`);
    }
    if (op.instrumentId !== undefined) {
      const exists = draft.instruments.some((ins) => ins.id === op.instrumentId);
      if (!exists) {
        ctx.refuse('unknown_ref', `Instrument "${op.instrumentId}" not found`, op.instrumentId);
      }
    }

    const patId = ctx.newId('pat');
    const notes: Note[] = [];
    if (op.notes) {
      for (const n of op.notes) {
        validateNoteValues(n, op.lengthBeats, ctx, patId);
        notes.push({
          id: ctx.newId('n'),
          pitch: n.pitch,
          startBeat: Math.max(0, n.startBeat),
          durBeats: n.durBeats,
          velocity: n.velocity,
          ...(n.pitchExpression !== undefined ? { pitchExpression: n.pitchExpression } : {}),
        });
      }
    }

    const cleanLyrics = typeof op.lyrics === 'string' && op.lyrics.trim().length > 0 ? op.lyrics.trim() : undefined;
    const pattern: Pattern = {
      id: patId,
      name: op.name,
      lengthBeats: op.lengthBeats,
      notes,
      ...(op.instrumentId !== undefined ? { instrumentId: op.instrumentId } : {}),
      ...(cleanLyrics !== undefined ? { lyrics: cleanLyrics } : {}),
    };
    draft.patterns.push(pattern);
  },
};

const patternSetHandler: OpHandler<z.infer<typeof patternSetSchema>> = {
  schema: patternSetSchema,
  apply(draft, op, ctx) {
    const pattern = draft.patterns.find((p) => p.id === op.id);
    if (!pattern) {
      return ctx.refuse('unknown_id', `Pattern "${op.id}" not found`, op.id);
    }

    if (op.instrumentId !== undefined && op.instrumentId !== null) {
      const exists = draft.instruments.some((ins) => ins.id === op.instrumentId);
      if (!exists) {
        ctx.refuse('unknown_ref', `Instrument "${op.instrumentId}" not found`, op.instrumentId);
      }
    }

    if (op.lengthBeats !== undefined) {
      if (!Number.isFinite(op.lengthBeats) || op.lengthBeats <= 0) {
        ctx.refuse('out_of_range', `Pattern lengthBeats (${op.lengthBeats}) must be positive`, op.id);
      }
      for (const note of pattern.notes) {
        const endBeat = note.startBeat + note.durBeats;
        if (endBeat > op.lengthBeats + EPS) {
          ctx.refuse(
            'out_of_bounds',
            `Pattern length (${op.lengthBeats}) is shorter than note ${note.id} end (${endBeat})`,
            op.id,
          );
        }
      }
      pattern.lengthBeats = op.lengthBeats;
    }

    if (op.name !== undefined) {
      pattern.name = op.name;
    }
    if (op.instrumentId === null) {
      delete pattern.instrumentId;
    } else if (op.instrumentId !== undefined) {
      pattern.instrumentId = op.instrumentId;
    }
    if (op.lyrics === null) {
      delete pattern.lyrics;
    } else if (op.lyrics !== undefined) {
      const trimmed = op.lyrics.trim();
      if (trimmed.length === 0) {
        delete pattern.lyrics;
      } else {
        pattern.lyrics = trimmed;
      }
    }
  },
};

const patternRmHandler: OpHandler<z.infer<typeof patternRmSchema>> = {
  schema: patternRmSchema,
  apply(draft, op, ctx) {
    const idx = draft.patterns.findIndex((p) => p.id === op.id);
    if (idx < 0) {
      ctx.refuse('unknown_id', `Pattern "${op.id}" not found`, op.id);
    }

    const referencingClip = draft.clips.find(
      (c) => c.source.kind === 'pattern' && c.source.patternId === op.id,
    );
    if (referencingClip) {
      ctx.refuse(
        'in_use',
        `Pattern "${op.id}" is still referenced by clip "${referencingClip.id}"`,
        op.id,
      );
    }

    draft.patterns.splice(idx, 1);
  },
};

const noteAddHandler: OpHandler<z.infer<typeof noteAddSchema>> = {
  schema: noteAddSchema,
  apply(draft, op, ctx) {
    const pattern = draft.patterns.find((p) => p.id === op.patternId);
    if (!pattern) {
      return ctx.refuse('unknown_ref', `Pattern "${op.patternId}" not found`, op.patternId);
    }

    const list = 'notes' in op
      ? op.notes
      : [{ pitch: op.pitch, startBeat: op.startBeat, durBeats: op.durBeats, velocity: op.velocity, pitchExpression: op.pitchExpression }];

    for (const item of list) {
      validateNoteValues(item, pattern.lengthBeats, ctx, pattern.id);
      pattern.notes.push({
        id: ctx.newId('n'),
        pitch: item.pitch,
        startBeat: Math.max(0, item.startBeat),
        durBeats: item.durBeats,
        velocity: item.velocity,
        ...(item.pitchExpression !== undefined ? { pitchExpression: item.pitchExpression } : {}),
      });
    }
  },
};

const noteSetHandler: OpHandler<z.infer<typeof noteSetSchema>> = {
  schema: noteSetSchema,
  apply(draft, op, ctx) {
    const patches = 'notes' in op
      ? op.notes.map((p) => ({ ...p, patternId: p.patternId ?? op.patternId }))
      : [{
          id: op.id,
          patternId: op.patternId,
          pitch: op.pitch,
          startBeat: op.startBeat,
          durBeats: op.durBeats,
          velocity: op.velocity,
          pitchExpression: op.pitchExpression,
        }];

    for (const patch of patches) {
      const { pattern, note } = findPatternAndNote(draft, patch.id, patch.patternId, ctx);
      const next = {
        pitch: patch.pitch ?? note.pitch,
        startBeat: patch.startBeat ?? note.startBeat,
        durBeats: patch.durBeats ?? note.durBeats,
        velocity: patch.velocity ?? note.velocity,
        pitchExpression: patch.pitchExpression === undefined ? note.pitchExpression : patch.pitchExpression,
      };
      validateNoteValues(next, pattern.lengthBeats, ctx, note.id);
      note.pitch = next.pitch;
      note.startBeat = Math.max(0, next.startBeat);
      note.durBeats = next.durBeats;
      note.velocity = next.velocity;
      if (next.pitchExpression == null) delete note.pitchExpression;
      else note.pitchExpression = next.pitchExpression;
    }
  },
};

const noteRmHandler: OpHandler<z.infer<typeof noteRmSchema>> = {
  schema: noteRmSchema,
  apply(draft, op, ctx) {
    const ids = 'ids' in op ? op.ids : [op.id];
    for (const id of ids) {
      const { pattern, noteIndex } = findPatternAndNote(draft, id, op.patternId, ctx);
      pattern.notes.splice(noteIndex, 1);
    }
  },
};

const noteClearHandler: OpHandler<z.infer<typeof noteClearSchema>> = {
  schema: noteClearSchema,
  apply(draft, op, ctx) {
    const pattern = draft.patterns.find((p) => p.id === op.patternId);
    if (!pattern) return ctx.refuse('unknown_ref', `Pattern "${op.patternId}" not found`, op.patternId);
    pattern.notes = [];
  },
};

const noteReplaceHandler: OpHandler<z.infer<typeof noteReplaceSchema>> = {
  schema: noteReplaceSchema,
  apply(draft, op, ctx) {
    const pattern = draft.patterns.find((p) => p.id === op.patternId);
    if (!pattern) return ctx.refuse('unknown_ref', `Pattern "${op.patternId}" not found`, op.patternId);
    for (const note of op.notes) validateNoteValues(note, pattern.lengthBeats, ctx, pattern.id);
    pattern.notes = op.notes.map((note) => ({ id: ctx.newId('n'), ...note }));
  },
};

const sequencerDomain: DomainModule = {
  id: 'sequencer',
  ops: {
    'pattern.add': patternAddHandler,
    'pattern.set': patternSetHandler,
    'pattern.rm': patternRmHandler,
    'note.add': noteAddHandler,
    'note.set': noteSetHandler,
    'note.rm': noteRmHandler,
    'note.clear': noteClearHandler,
    'note.replace': noteReplaceHandler,
  },
};

export default sequencerDomain;

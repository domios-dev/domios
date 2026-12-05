import { z } from 'zod';
import type { OpHandler, Sample, Slice } from '../../shared/contract';

// ---------- op schemas ----------

const projectSetSchema = z.object({
  op: z.literal('project.set'),
  title: z.string().min(1).max(200).optional(),
  bpm: z.number().min(20).max(300).optional(),
  sig: z
    .tuple([
      z.number().int().min(1).max(16),
      z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16)]),
    ])
    .optional(),
  bars: z.number().int().min(1).max(1024).optional(),
});

const derivedFromSchema = z.object({
  source: z.union([
    z.object({
      sampleId: z.string().min(1),
      sliceId: z.string().min(1).optional(),
    }),
    z.object({
      render: z.object({
        revision: z.number().int().nonnegative(),
        stem: z.string().min(1).optional(),
      }),
    }),
  ]),
  ops: z.array(z.object({ op: z.string().min(1) }).catchall(z.unknown())),
});

export const sampleAddSchema = z.object({
  op: z.literal('sample.add'),
  id: z.string().optional(),
  name: z.string().min(1).max(200),
  file: z.string().min(1),
  sha256: z.string().min(1),
  durationSec: z.number().nonnegative(),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().positive(),
  rootNote: z.number().int().min(0).max(127).optional(),
  tags: z.array(z.string()).optional(),
  derivedFrom: derivedFromSchema.optional(),
});

const rangeOrNullSchema = z
  .object({
    startSec: z.number().nonnegative(),
    endSec: z.number().positive(),
  })
  .nullable();

const sampleSetSchema = z.object({
  op: z.literal('sample.set'),
  id: z.string().min(1),
  name: z.string().min(1).max(200).optional(),
  rootNote: z.number().int().min(0).max(127).nullable().optional(),
  tags: z.array(z.string()).optional(),
  trim: rangeOrNullSchema.optional(),
  loop: rangeOrNullSchema.optional(),
});

const sampleRmSchema = z.object({
  op: z.literal('sample.rm'),
  id: z.string().min(1),
});

const sliceAddSchema = z.object({
  op: z.literal('slice.add'),
  id: z.string().optional(),
  sampleId: z.string().min(1),
  name: z.string().min(1).max(200).optional(),
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  gainDb: z.number().min(-60).max(24).optional(),
});

const sliceSetSchema = z.object({
  op: z.literal('slice.set'),
  id: z.string().min(1),
  sampleId: z.string().min(1).optional(),
  name: z.string().min(1).max(200).nullable().optional(),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().positive().optional(),
  gainDb: z.number().min(-60).max(24).nullable().optional(),
});

const sliceRmSchema = z.object({
  op: z.literal('slice.rm'),
  id: z.string().min(1),
  sampleId: z.string().min(1).optional(),
});

export const sliceAutoSchema = z.object({
  op: z.literal('slice.auto'),
  sampleId: z.string().min(1),
  sensitivity: z.number().min(0).max(1).optional(),
  minGapSec: z.number().min(0.01).max(10).optional(),
  replace: z.boolean().optional(),
  onsets: z.array(z.number().nonnegative()).optional(),
});

function findSliceOwner(
  samples: Sample[],
  sliceId: string,
  sampleId?: string,
): { sample: Sample; slice: Slice; index: number } | undefined {
  const candidates = sampleId ? samples.filter((s) => s.id === sampleId) : samples;
  for (const sample of candidates) {
    const index = sample.slices.findIndex((sl) => sl.id === sliceId);
    if (index >= 0) {
      return { sample, slice: sample.slices[index], index };
    }
  }
  return undefined;
}

export const ops: Record<string, OpHandler<any>> = {
  'project.set': {
    schema: projectSetSchema,
    apply(draft, op: z.infer<typeof projectSetSchema>, ctx) {
      const nextSig = op.sig ?? draft.tempo.sig;
      const nextBars = op.bars ?? draft.bars;
      const maxBeats = nextBars * nextSig[0];

      for (const clip of draft.clips) {
        if (clip.startBeat + clip.lengthBeats > maxBeats + 1e-6) {
          ctx.refuse(
            'out_of_bounds',
            `Cannot reduce project length to ${nextBars} bars because clip ${clip.id} extends past bar ${nextBars}.`,
            clip.id,
          );
        }
      }

      if (op.title !== undefined) draft.title = op.title;
      if (op.bpm !== undefined) draft.tempo.bpm = op.bpm;
      if (op.sig !== undefined) draft.tempo.sig = [op.sig[0], op.sig[1]];
      if (op.bars !== undefined) draft.bars = op.bars;
    },
  },

  'sample.add': {
    schema: sampleAddSchema,
    ownerAllowed: true,
    apply(draft, op: z.infer<typeof sampleAddSchema>, ctx) {
      const id = ctx.newId('smp');
      const sample: Sample = {
        id,
        name: op.name,
        file: op.file,
        sha256: op.sha256,
        durationSec: op.durationSec,
        sampleRate: op.sampleRate,
        channels: op.channels,
        ...(op.rootNote !== undefined ? { rootNote: op.rootNote } : {}),
        slices: [],
        tags: op.tags ? [...op.tags] : [],
        ...(op.derivedFrom !== undefined ? { derivedFrom: op.derivedFrom } : {}),
      };
      draft.samples.push(sample);
    },
  },

  'sample.set': {
    schema: sampleSetSchema,
    apply(draft, op: z.infer<typeof sampleSetSchema>, ctx) {
      const sample = draft.samples.find((s) => s.id === op.id);
      if (!sample) {
        return ctx.refuse('unknown_id', `Sample "${op.id}" was not found.`, op.id);
      }
      if (op.trim !== undefined && op.trim !== null) {
        if (op.trim.startSec >= op.trim.endSec || op.trim.endSec > sample.durationSec + 1e-6) {
          return ctx.refuse(
            'out_of_range',
            `Trim range ${op.trim.startSec}..${op.trim.endSec}s is outside sample duration ${sample.durationSec.toFixed(3)}s.`,
            sample.id,
          );
        }
      }
      if (op.loop !== undefined && op.loop !== null) {
        if (op.loop.startSec >= op.loop.endSec || op.loop.endSec > sample.durationSec + 1e-6) {
          return ctx.refuse(
            'out_of_range',
            `Loop range ${op.loop.startSec}..${op.loop.endSec}s is outside sample duration ${sample.durationSec.toFixed(3)}s.`,
            sample.id,
          );
        }
      }

      if (op.name !== undefined) sample.name = op.name;
      if (op.rootNote === null) delete sample.rootNote;
      else if (op.rootNote !== undefined) sample.rootNote = op.rootNote;
      if (op.tags !== undefined) sample.tags = [...op.tags];
      if (op.trim === null) delete sample.trim;
      else if (op.trim !== undefined) sample.trim = { startSec: op.trim.startSec, endSec: op.trim.endSec };
      if (op.loop === null) delete sample.loop;
      else if (op.loop !== undefined) sample.loop = { startSec: op.loop.startSec, endSec: op.loop.endSec };
    },
  },

  'sample.rm': {
    schema: sampleRmSchema,
    apply(draft, op: z.infer<typeof sampleRmSchema>, ctx) {
      const idx = draft.samples.findIndex((s) => s.id === op.id);
      if (idx < 0) {
        return ctx.refuse('unknown_id', `Sample "${op.id}" was not found.`, op.id);
      }
      const inUseClip = draft.clips.find(
        (c) => c.source.kind === 'sample' && c.source.sampleId === op.id,
      );
      if (inUseClip) {
        return ctx.refuse(
          'in_use',
          `Sample "${op.id}" is still referenced by clip "${inUseClip.id}".`,
          op.id,
        );
      }
      draft.samples.splice(idx, 1);
    },
  },

  'slice.add': {
    schema: sliceAddSchema,
    apply(draft, op: z.infer<typeof sliceAddSchema>, ctx) {
      const sample = draft.samples.find((s) => s.id === op.sampleId);
      if (!sample) {
        return ctx.refuse('unknown_ref', `Sample "${op.sampleId}" was not found.`, op.sampleId);
      }
      if (op.startSec >= op.endSec || op.endSec > sample.durationSec + 1e-6) {
        return ctx.refuse(
          'out_of_range',
          `Slice range ${op.startSec}..${op.endSec}s is outside sample duration ${sample.durationSec.toFixed(3)}s.`,
          sample.id,
        );
      }
      const id = ctx.newId('slc');
      const slice: Slice = {
        id,
        ...(op.name !== undefined ? { name: op.name } : {}),
        startSec: op.startSec,
        endSec: Math.min(op.endSec, sample.durationSec),
        ...(op.gainDb !== undefined ? { gainDb: op.gainDb } : {}),
      };
      sample.slices.push(slice);
      sample.slices.sort((a, b) => a.startSec - b.startSec);
    },
  },

  'slice.set': {
    schema: sliceSetSchema,
    apply(draft, op: z.infer<typeof sliceSetSchema>, ctx) {
      const found = findSliceOwner(draft.samples, op.id, op.sampleId);
      if (!found) {
        return ctx.refuse('unknown_id', `Slice "${op.id}" was not found.`, op.id);
      }
      const { sample, slice } = found;
      const nextStart = op.startSec ?? slice.startSec;
      const nextEnd = op.endSec ?? slice.endSec;
      if (nextStart >= nextEnd || nextEnd > sample.durationSec + 1e-6) {
        return ctx.refuse(
          'out_of_range',
          `Slice range ${nextStart}..${nextEnd}s is outside sample duration ${sample.durationSec.toFixed(3)}s.`,
          slice.id,
        );
      }
      if (op.name === null) delete slice.name;
      else if (op.name !== undefined) slice.name = op.name;
      slice.startSec = nextStart;
      slice.endSec = Math.min(nextEnd, sample.durationSec);
      if (op.gainDb === null) delete slice.gainDb;
      else if (op.gainDb !== undefined) slice.gainDb = op.gainDb;
      sample.slices.sort((a, b) => a.startSec - b.startSec);
    },
  },

  'slice.rm': {
    schema: sliceRmSchema,
    apply(draft, op: z.infer<typeof sliceRmSchema>, ctx) {
      if (op.sampleId && !draft.samples.some((s) => s.id === op.sampleId)) {
        return ctx.refuse('unknown_id', `Sample "${op.sampleId}" was not found.`, op.sampleId);
      }
      const found = findSliceOwner(draft.samples, op.id, op.sampleId);
      if (!found) {
        const onSample = op.sampleId ? ` on sample "${op.sampleId}"` : '';
        return ctx.refuse('unknown_id', `Slice "${op.id}" was not found${onSample}.`, op.id);
      }
      const inUseClip = draft.clips.find(
        (c) => c.source.kind === 'sample' && c.source.sliceId === op.id,
      );
      if (inUseClip) {
        return ctx.refuse(
          'in_use',
          `Slice "${op.id}" is still referenced by clip "${inUseClip.id}".`,
          op.id,
        );
      }
      found.sample.slices.splice(found.index, 1);
    },
  },

  'slice.auto': {
    schema: sliceAutoSchema,
    apply(draft, op: z.infer<typeof sliceAutoSchema>, ctx) {
      const sample = draft.samples.find((s) => s.id === op.sampleId);
      if (!sample) {
        return ctx.refuse('unknown_ref', `Sample "${op.sampleId}" was not found.`, op.sampleId);
      }

      const prepared = ctx.prepared as { sha256: string; onsets: number[] } | undefined;
      if (!op.onsets && (!prepared || prepared.sha256 !== sample.sha256)) {
        return ctx.refuse('media_missing', `Sample media for "${sample.id}" was not prepared.`, sample.id);
      }
      const onsets = [...(op.onsets ?? prepared!.onsets)]
        .filter((t) => t >= 0 && t < sample.durationSec)
        .sort((a, b) => a - b);

      const replace = op.replace ?? true;
      if (replace) {
        // Refuse if an existing slice is referenced by a clip.
        for (const existing of sample.slices) {
          const inUse = draft.clips.find(
            (c) => c.source.kind === 'sample' && c.source.sliceId === existing.id,
          );
          if (inUse) {
            return ctx.refuse(
              'in_use',
              `Cannot replace slices on "${sample.id}" because slice "${existing.id}" is referenced by clip "${inUse.id}".`,
              existing.id,
            );
          }
        }
        sample.slices = [];
      }

      const endBoundary = sample.trim?.endSec ?? sample.durationSec;
      const filteredOnsets = onsets.filter((t) => t < endBoundary - 1e-4);

      for (let i = 0; i < filteredOnsets.length; i += 1) {
        const startSec = filteredOnsets[i];
        const endSec = i + 1 < filteredOnsets.length ? filteredOnsets[i + 1] : endBoundary;
        if (endSec <= startSec + 1e-5) continue;
        const id = ctx.newId('slc');
        sample.slices.push({
          id,
          name: `Slice ${i + 1}`,
          startSec,
          endSec,
        });
      }
      sample.slices.sort((a, b) => a.startSec - b.startSec);
    },
  },
};

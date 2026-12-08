import { INSERT_AUTO_PARAM, isInsertAutoParam } from '../../shared/plugin-param.mjs';
import { z } from 'zod';
import { compileExpression } from '../synth/core/expression';
import type {
  ApplyContext,
  AutomationLane,
  AuxBuses,
  AutoPoint,
  Clip,
  Lane,
  LaneDrive,
  LaneFilter,
  MasterBus,
  OpHandler,
  ProjectDoc,
} from '../../shared/contract';
import {
  AUTO_PARAMS,
  autoParamRange,
  cleanNumber,
  EPS,
  isZeroEq,
  totalProjectBeats,
} from './core/units';

const MAX_STEM_LEN = 40;
const STEM_REGEX = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Assigns a stable stem name per CONTRACT §7.2:
 * slugified lane name ([a-z0-9-], max 40), `lane-<n>` if empty, `-2`, `-3` ... on collision.
 */
export function assignLaneStem(name: string, existingStems: Iterable<string>, laneId: string): string {
  const used = new Set(existingStems);
  let base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_STEM_LEN)
    .replace(/-+$/g, '');

  if (!base) {
    const numMatch = /(\d+)$/.exec(laneId);
    base = `lane-${numMatch ? numMatch[1] : '1'}`;
  }

  if (!used.has(base)) return base;

  let n = 2;
  while (true) {
    const suffix = `-${n}`;
    const prefix = base.slice(0, MAX_STEM_LEN - suffix.length).replace(/-+$/g, '') || 'lane';
    const candidate = `${prefix}${suffix}`;
    if (!used.has(candidate)) return candidate;
    n += 1;
  }
}

export function clipsOverlap(a: Pick<Clip, 'startBeat' | 'lengthBeats'>, b: Pick<Clip, 'startBeat' | 'lengthBeats'>): boolean {
  const aEnd = a.startBeat + a.lengthBeats;
  const bEnd = b.startBeat + b.lengthBeats;
  return a.startBeat < bEnd - EPS && b.startBeat < aEnd - EPS;
}

function validateClipInDoc(draft: ProjectDoc, clip: Clip, ctx: ApplyContext): void {
  const lane = draft.lanes.find((l) => l.id === clip.laneId);
  if (!lane) {
    ctx.refuse('unknown_ref', `Unknown lane "${clip.laneId}".`, clip.id);
  }
  if (lane.kind === 'instrument' && clip.source.kind !== 'pattern') {
    ctx.refuse('lane_kind_mismatch', `Instrument lane "${lane.id}" only accepts pattern clips.`, clip.id);
  }
  if (lane.kind === 'audio' && clip.source.kind !== 'sample') {
    ctx.refuse('lane_kind_mismatch', `Audio lane "${lane.id}" only accepts sample clips.`, clip.id);
  }

  const src = clip.source;
  if (src.kind === 'pattern') {
    const pat = draft.patterns.find((p) => p.id === src.patternId);
    if (!pat) {
      return ctx.refuse('unknown_ref', `Unknown pattern "${src.patternId}".`, clip.id);
    }
  } else {
    const smp = draft.samples.find((s) => s.id === src.sampleId);
    if (!smp) {
      return ctx.refuse('unknown_ref', `Unknown sample "${src.sampleId}".`, clip.id);
    }
    if (src.sliceId) {
      const sliceId = src.sliceId;
      const slc = smp.slices.find((sl) => sl.id === sliceId);
      if (!slc) {
        return ctx.refuse('unknown_ref', `Unknown slice "${sliceId}" on sample "${smp.id}".`, clip.id);
      }
    }
  }

  if (!Number.isFinite(clip.lengthBeats) || clip.lengthBeats <= EPS) {
    ctx.refuse('out_of_range', `Clip "${clip.id}" length must be greater than 0.`, clip.id);
  }
  if (!Number.isFinite(clip.offsetBeats) || clip.offsetBeats < -EPS) {
    ctx.refuse('out_of_range', `Clip "${clip.id}" offset must be >= 0.`, clip.id);
  }
  if (!Number.isFinite(clip.gainDb) || clip.gainDb < -60 - EPS || clip.gainDb > 12 + EPS) {
    ctx.refuse('out_of_range', `Clip "${clip.id}" gain must be between -60 and +12 dB.`, clip.id);
  }

  const maxBeats = totalProjectBeats(draft);
  if (
    !Number.isFinite(clip.startBeat) ||
    clip.startBeat < -EPS ||
    clip.startBeat + clip.lengthBeats > maxBeats + EPS
  ) {
    ctx.refuse(
      'out_of_bounds',
      `Clip "${clip.id}" (${clip.startBeat}..${clip.startBeat + clip.lengthBeats}) exceeds project length (${draft.bars} bars = ${maxBeats} beats).`,
      clip.id,
    );
  }

  for (const other of draft.clips) {
    if (other.id === clip.id || other.laneId !== clip.laneId) continue;
    if (clipsOverlap(clip, other)) {
      ctx.refuse('overlap', `Clip "${clip.id}" overlaps "${other.id}" on "${clip.laneId}".`, clip.id);
    }
  }
}

function validateEq(eq: NonNullable<Lane['eq']>, ctx: ApplyContext, id?: string): NonNullable<Lane['eq']> | undefined {
  for (const [band, val] of [
    ['lowDb', eq.lowDb],
    ['midDb', eq.midDb],
    ['highDb', eq.highDb],
  ] as const) {
    if (!Number.isFinite(val) || val < -18 - EPS || val > 12 + EPS) {
      ctx.refuse('out_of_range', `EQ ${band} (${val}dB) must be between -18 and +12 dB.`, id);
    }
  }
  const cleaned = {
    lowDb: cleanNumber(eq.lowDb),
    midDb: cleanNumber(eq.midDb),
    highDb: cleanNumber(eq.highDb),
  };
  return isZeroEq(cleaned) ? undefined : cleaned;
}

function validateHpfHz(hz: number, ctx: ApplyContext, id?: string): number {
  if (!Number.isFinite(hz) || hz < 20 - EPS || hz > 1000 + EPS) {
    ctx.refuse('out_of_range', `HPF frequency (${hz}Hz) must be between 20 and 1000 Hz.`, id);
  }
  return cleanNumber(hz);
}

function validateLaneComp(comp: NonNullable<Lane['comp']>, ctx: ApplyContext, id?: string): NonNullable<Lane['comp']> {
  if (!Number.isFinite(comp.thresholdDb) || comp.thresholdDb < -60 - EPS || comp.thresholdDb > 0 + EPS) {
    ctx.refuse('out_of_range', `Compressor threshold (${comp.thresholdDb}dB) must be between -60 and 0 dB.`, id);
  }
  if (!Number.isFinite(comp.ratio) || comp.ratio < 1 - EPS || comp.ratio > 20 + EPS) {
    ctx.refuse('out_of_range', `Compressor ratio (${comp.ratio}) must be between 1 and 20.`, id);
  }
  if (comp.attackMs !== undefined && (!Number.isFinite(comp.attackMs) || comp.attackMs < 0.1 - EPS || comp.attackMs > 200 + EPS)) {
    ctx.refuse('out_of_range', `Compressor attack (${comp.attackMs}ms) must be between 0.1 and 200 ms.`, id);
  }
  if (comp.releaseMs !== undefined && (!Number.isFinite(comp.releaseMs) || comp.releaseMs < 10 - EPS || comp.releaseMs > 2000 + EPS)) {
    ctx.refuse('out_of_range', `Compressor release (${comp.releaseMs}ms) must be between 10 and 2000 ms.`, id);
  }
  return {
    thresholdDb: cleanNumber(comp.thresholdDb),
    ratio: cleanNumber(comp.ratio),
    ...(comp.attackMs !== undefined ? { attackMs: cleanNumber(comp.attackMs) } : {}),
    ...(comp.releaseMs !== undefined ? { releaseMs: cleanNumber(comp.releaseMs) } : {}),
  };
}

function validateLaneDrive(drive: LaneDrive, ctx: ApplyContext, id?: string): LaneDrive {
  if (!Number.isFinite(drive.amount) || drive.amount < -EPS || drive.amount > 1 + EPS) {
    ctx.refuse('out_of_range', `Drive amount (${drive.amount}) must be between 0 and 1.`, id);
  }
  if (
    drive.toneHz !== undefined &&
    (!Number.isFinite(drive.toneHz) || drive.toneHz < 200 - EPS || drive.toneHz > 20000 + EPS)
  ) {
    ctx.refuse('out_of_range', `Drive tone (${drive.toneHz}Hz) must be between 200 and 20000 Hz.`, id);
  }
  if (drive.downsample !== undefined) {
    if (drive.mode !== 'crush') {
      ctx.refuse('invalid_value', 'Drive downsample is only valid for crush mode.', id);
    }
    if (!Number.isFinite(drive.downsample) || drive.downsample < 1 - EPS || drive.downsample > 64 + EPS) {
      ctx.refuse('out_of_range', `Drive downsample (${drive.downsample}) must be between 1 and 64.`, id);
    }
  }
  return {
    mode: drive.mode,
    amount: cleanNumber(drive.amount),
    ...(drive.toneHz !== undefined ? { toneHz: cleanNumber(drive.toneHz) } : {}),
    ...(drive.mode === 'crush' && drive.downsample !== undefined && drive.downsample > 1 + EPS
      ? { downsample: cleanNumber(drive.downsample) }
      : {}),
  };
}

function validateLaneFilter(filter: LaneFilter, ctx: ApplyContext, id?: string): LaneFilter {
  if (!Number.isFinite(filter.cutoffHz) || filter.cutoffHz < 20 - EPS || filter.cutoffHz > 20000 + EPS) {
    ctx.refuse('out_of_range', `Filter cutoff (${filter.cutoffHz}Hz) must be between 20 and 20000 Hz.`, id);
  }
  if (!Number.isFinite(filter.res) || filter.res < -EPS || filter.res > 1 + EPS) {
    ctx.refuse('out_of_range', `Filter resonance (${filter.res}) must be between 0 and 1.`, id);
  }
  return {
    mode: filter.mode,
    cutoffHz: cleanNumber(filter.cutoffHz),
    res: cleanNumber(filter.res),
  };
}

function sortAutomationLanes(draft: ProjectDoc, list: AutomationLane[]): AutomationLane[] {
  const laneOrder = new Map(draft.lanes.map((l, idx) => [l.id, idx]));
  const paramOrder = new Map(AUTO_PARAMS.map((p, idx) => [p, idx]));
  return [...list].sort((a, b) => {
    const la = a.target === 'master' ? Number.MAX_SAFE_INTEGER : (laneOrder.get(a.target) ?? Number.MAX_SAFE_INTEGER - 1);
    const lb = b.target === 'master' ? Number.MAX_SAFE_INTEGER : (laneOrder.get(b.target) ?? Number.MAX_SAFE_INTEGER - 1);
    if (la !== lb) return la - lb;
    if (a.target !== b.target) return a.target.localeCompare(b.target);
    return (paramOrder.get(a.param) ?? 99) - (paramOrder.get(b.param) ?? 99) || a.param.localeCompare(b.param);
  });
}

// ---------- Zod schemas ----------

export const LANE_GAIN_RANGE = { min: -60, max: 12 } as const;
const Eq3BandSchema = z.object({
  lowDb: z.number(),
  midDb: z.number(),
  highDb: z.number(),
});

const LaneCompSchema = z.object({
  thresholdDb: z.number(),
  ratio: z.number(),
  attackMs: z.number().optional(),
  releaseMs: z.number().optional(),
});

const LaneDriveSchema = z.object({
  mode: z.enum(['tanh', 'hard', 'fold', 'crush']),
  amount: z.number(),
  toneHz: z.number().optional(),
  downsample: z.number().optional(),
});

const LaneFilterSchema = z.object({
  mode: z.enum(['lp', 'hp', 'bp']),
  cutoffHz: z.number(),
  res: z.number(),
});

const AutoParamSchema = z.enum([
  'filter.cutoff',
  'filter.res',
  'drive.amount',
  'gain',
  'pan',
  'pitch',
  'master.gain',
  'master.pump.depth', 'master.punch.attack', 'master.glue.threshold', 'master.mb.low.threshold', 'master.width',
]).or(z.string().refine(isInsertAutoParam).transform((v) => v as `lane.ins${number}.${string}`));

const AutoPointSchema = z.object({
  beat: z.number(),
  value: z.number(),
  curve: z.enum(['lin', 'exp', 'step', 'expression']).optional(),
  expression: z.string().optional(),
});

const AutoSetSchema = z.object({
  op: z.literal('auto.set'),
  target: z.string(),
  param: AutoParamSchema,
  points: z.array(AutoPointSchema).min(1),
});

const AutoClearSchema = z.object({
  op: z.literal('auto.clear'),
  target: z.string(),
  param: AutoParamSchema.optional(),
});

const GlueCompSchema = z.object({
  thresholdDb: z.number(),
  ratio: z.number(),
});

const LimitSchema = z.object({
  ceilingDb: z.number(),
});

const MasterSetSchema = z.object({
  op: z.literal('master.set'),
  mb: z.object({ lowHz: z.number().min(20).max(5000), highHz: z.number().min(40).max(20000), low: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(.1).max(200), releaseMs: z.number().min(1).max(5000) }), mid: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(.1).max(200), releaseMs: z.number().min(1).max(5000) }), high: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(.1).max(200), releaseMs: z.number().min(1).max(5000) }) }).refine((v) => v.lowHz < v.highHz, 'low crossover must be below high crossover').nullable().optional(),
  clip: z.object({ ceilingDb: z.number().min(-24).max(0), knee: z.number().min(0).max(1) }).nullable().optional(),
  pump: z.object({ source: z.string().min(1), depth: z.number().min(0).max(1), attackMs: z.number().min(0).max(1000), releaseMs: z.number().min(1).max(5000) }).nullable().optional(),
  punch: z.object({ attack: z.number().min(-1).max(1), sustain: z.number().min(-1).max(1) }).nullable().optional(),
  parallel: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), mix: z.number().min(0).max(1) }).nullable().optional(),
  gainDb: z.number().nullable().optional(),
  eq: Eq3BandSchema.nullable().optional(),
  glue: GlueCompSchema.nullable().optional(),
  limit: LimitSchema.nullable().optional(),
  targetLufs: z.number().nullable().optional(),
  width: z.number().nullable().optional(),
  tape: z.number().nullable().optional(),
  noiseDb: z.number().nullable().optional(),
});
export const BusSetSchema = z.object({
  op: z.literal('bus.set'),
  reverb: z.object({ type: z.enum(['room','plate','hall']), decay: z.number().min(.1).max(30), predelayMs: z.number().min(0).max(500), damp: z.number().min(0).max(1), hpfHz: z.number().min(20).max(1000), mixGainDb: z.number().min(-60).max(12), size: z.number().min(.25).max(2) }).nullable().optional(),
  delay: z.object({ division: z.string(), feedback: z.number().min(0).max(.95), toneHz: z.number().min(20).max(20000), pingpong: z.boolean() }).nullable().optional(),
});

const SectionAddSchema = z.object({
  op: z.literal('section.add'),
  name: z.string(),
  startBeat: z.number(),
  endBeat: z.number(),
});

const SectionSetSchema = z.object({
  op: z.literal('section.set'),
  id: z.string(),
  name: z.string().optional(),
  startBeat: z.number().optional(),
  endBeat: z.number().optional(),
});

const SectionRmSingleSchema = z.object({
  op: z.literal('section.rm'),
  id: z.string(),
});
const SectionRmAllSchema = z.object({ op: z.literal('section.rm'), all: z.literal(true) });
const SectionRmSchema = z.union([SectionRmSingleSchema, SectionRmAllSchema]);

const LaneAddSchema = z.object({
  op: z.literal('lane.add'),
  name: z.string(),
  kind: z.enum(['instrument', 'audio']),
  instrumentId: z.string().optional(),
  gainDb: z.number().optional(),
  pan: z.number().optional(),
  mute: z.boolean().optional(),
  solo: z.boolean().optional(),
  stem: z.string().optional(),
  index: z.number().int().min(0).optional(),
  eq: Eq3BandSchema.optional(),
  hpfHz: z.number().optional(),
  drive: LaneDriveSchema.optional(),
  filter: LaneFilterSchema.optional(),
  chorus: z.object({ rateHz: z.number().min(0.01).max(8), depthMs: z.number().min(0).max(20), mix: z.number().min(0).max(1) }).optional(),
  comp: LaneCompSchema.optional(),
});

const LaneSetSchema = z.object({
  op: z.literal('lane.set'),
  id: z.string(),
  name: z.string().optional(),
  kind: z.enum(['instrument', 'audio']).optional(),
  instrumentId: z.string().nullable().optional(),
  gainDb: z.number().optional(),
  pan: z.number().optional(),
  mute: z.boolean().optional(),
  solo: z.boolean().optional(),
  stem: z.string().optional(),
  index: z.number().int().min(0).optional(),
  eq: Eq3BandSchema.nullable().optional(),
  hpfHz: z.number().nullable().optional(),
  drive: LaneDriveSchema.nullable().optional(),
  filter: LaneFilterSchema.nullable().optional(),
  chorus: z.object({ rateHz: z.number().min(0.01).max(8), depthMs: z.number().min(0).max(20), mix: z.number().min(0).max(1) }).nullable().optional(),
  comp: LaneCompSchema.nullable().optional(),
  sends: z.object({ reverb: z.number().min(0).max(1).optional(), delay: z.number().min(0).max(1).optional() }).nullable().optional(),
  duck: z.object({ sourceLaneId: z.string(), depth: z.number().min(0).max(1), releaseMs: z.number().min(1).max(5000) }).nullable().optional(),
  insert: z.object({ slot: z.number().int().min(1).max(16), plugin: z.object({ id: z.string(), version: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).nullable() }).optional(),
  insertParam: z.object({ slot: z.number().int().min(1).max(16), param: z.string().min(1), value: z.number().finite() }).optional(),
});

const LaneRmSchema = z.object({
  op: z.literal('lane.rm'),
  id: z.string(),
});

const ClipSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pattern'), patternId: z.string() }),
  z.object({ kind: z.literal('sample'), sampleId: z.string(), sliceId: z.string().optional() }),
]);

const ClipAddSchema = z.object({
  op: z.literal('clip.add'),
  laneId: z.string(),
  startBeat: z.number(),
  lengthBeats: z.number(),
  source: ClipSourceSchema,
  offsetBeats: z.number().optional(),
  loop: z.boolean().optional(),
  gainDb: z.number().optional(),
});

const ClipPatchSchema = z.object({
  id: z.string(),
  laneId: z.string().optional(),
  startBeat: z.number().optional(),
  lengthBeats: z.number().optional(),
  source: ClipSourceSchema.optional(),
  offsetBeats: z.number().optional(),
  loop: z.boolean().optional(),
  gainDb: z.number().optional(),
});

const ClipSetSchema = z.union([
  ClipPatchSchema.extend({ op: z.literal('clip.set') }),
  z.object({ op: z.literal('clip.set'), items: z.array(ClipPatchSchema).min(1) }),
]);

const ClipRmSingleSchema = z.object({
  op: z.literal('clip.rm'),
  id: z.string(),
});
const ClipRmLaneSchema = z.union([
  z.object({ op: z.literal('clip.rm'), laneId: z.string().min(1), all: z.literal(true) }),
  z.object({
    op: z.literal('clip.rm'), laneId: z.string().min(1),
    startBeat: z.number().nonnegative(), endBeat: z.number().positive(),
  }),
]);
const ClipRmSchema = z.union([ClipRmSingleSchema, ClipRmLaneSchema]);

// ---------- Op handlers ----------

export const arrangeOps: Record<string, OpHandler<any>> = {
  'section.add': {
    schema: SectionAddSchema,
    apply(draft, op: z.infer<typeof SectionAddSchema>, ctx) {
      if (!op.name.trim()) {
        ctx.refuse('invalid_value', 'Section name cannot be empty.');
      }
      if (!Number.isFinite(op.startBeat) || !Number.isFinite(op.endBeat) || op.endBeat <= op.startBeat + EPS) {
        ctx.refuse('invalid_value', 'Section end must be greater than start.');
      }
      const maxBeats = totalProjectBeats(draft);
      if (op.startBeat < -EPS || op.endBeat > maxBeats + EPS) {
        ctx.refuse('out_of_bounds', `Section range exceeds project length (${draft.bars} bars).`);
      }
      const id = ctx.newId('sec');
      draft.sections.push({
        id,
        name: op.name,
        startBeat: op.startBeat,
        endBeat: op.endBeat,
      });
    },
  },

  'section.set': {
    schema: SectionSetSchema,
    apply(draft, op: z.infer<typeof SectionSetSchema>, ctx) {
      const sec = draft.sections.find((s) => s.id === op.id);
      if (!sec) {
        return ctx.refuse('unknown_id', `Unknown section "${op.id}".`, op.id);
      }
      if (op.name !== undefined && !op.name.trim()) {
        ctx.refuse('invalid_value', 'Section name cannot be empty.', op.id);
      }
      const nextStart = op.startBeat ?? sec.startBeat;
      const nextEnd = op.endBeat ?? sec.endBeat;
      if (!Number.isFinite(nextStart) || !Number.isFinite(nextEnd) || nextEnd <= nextStart + EPS) {
        ctx.refuse('invalid_value', 'Section end must be greater than start.', op.id);
      }
      const maxBeats = totalProjectBeats(draft);
      if (nextStart < -EPS || nextEnd > maxBeats + EPS) {
        ctx.refuse('out_of_bounds', `Section "${op.id}" range exceeds project length (${draft.bars} bars).`, op.id);
      }
      if (op.name !== undefined) sec.name = op.name;
      sec.startBeat = nextStart;
      sec.endBeat = nextEnd;
    },
  },

  'section.rm': {
    schema: SectionRmSchema,
    apply(draft, op: z.infer<typeof SectionRmSchema>, ctx) {
      if ('all' in op) {
        draft.sections = [];
        return;
      }
      const idx = draft.sections.findIndex((s) => s.id === op.id);
      if (idx === -1) {
        ctx.refuse('unknown_id', `Unknown section "${op.id}".`, op.id);
      }
      draft.sections.splice(idx, 1);
    },
  },

  'lane.add': {
    schema: LaneAddSchema,
    apply(draft, op: z.infer<typeof LaneAddSchema>, ctx) {
      if (!op.name.trim()) {
        ctx.refuse('invalid_value', 'Lane name cannot be empty.');
      }
      const gainDb = op.gainDb ?? 0;
      const pan = op.pan ?? 0;
      if (!Number.isFinite(gainDb) || gainDb < LANE_GAIN_RANGE.min - EPS || gainDb > LANE_GAIN_RANGE.max + EPS) {
        ctx.refuse('out_of_range', 'Lane gain must be between -60 and +12 dB.');
      }
      if (!Number.isFinite(pan) || pan < -1 - EPS || pan > 1 + EPS) {
        ctx.refuse('out_of_range', 'Lane pan must be between -1 and 1.');
      }
      if (op.instrumentId !== undefined) {
        if (op.kind !== 'instrument') {
          ctx.refuse('lane_kind_mismatch', 'Only instrument lanes may reference an instrument.');
        }
        if (!draft.instruments.some((i) => i.id === op.instrumentId)) {
          ctx.refuse('unknown_ref', `Unknown instrument "${op.instrumentId}".`, op.instrumentId);
        }
      }
      const existingStems = draft.lanes.map((l) => l.stem);
      const id = ctx.newId('lane');
      let stem: string;
      if (op.stem !== undefined) {
        if (!STEM_REGEX.test(op.stem)) {
          ctx.refuse('invalid_value', `Invalid stem name "${op.stem}".`, id);
        }
        if (existingStems.includes(op.stem)) {
          ctx.refuse('duplicate_id', `Stem "${op.stem}" is already in use.`, id);
        }
        stem = op.stem;
      } else {
        stem = assignLaneStem(op.name, existingStems, id);
      }

      const eq = op.eq !== undefined ? validateEq(op.eq, ctx, id) : undefined;
      const hpfHz = op.hpfHz !== undefined ? validateHpfHz(op.hpfHz, ctx, id) : undefined;
      const drive = op.drive !== undefined ? validateLaneDrive(op.drive, ctx, id) : undefined;
      const filter = op.filter !== undefined ? validateLaneFilter(op.filter, ctx, id) : undefined;
      const chorus = op.chorus;
      const comp = op.comp !== undefined ? validateLaneComp(op.comp, ctx, id) : undefined;

      const lane: Lane = {
        id,
        name: op.name,
        kind: op.kind,
        ...(op.instrumentId !== undefined ? { instrumentId: op.instrumentId } : {}),
        gainDb,
        pan,
        mute: op.mute ?? false,
        solo: op.solo ?? false,
        stem,
        ...(eq !== undefined ? { eq } : {}),
        ...(hpfHz !== undefined ? { hpfHz } : {}),
        ...(drive !== undefined ? { drive } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(chorus !== undefined ? { chorus } : {}),
        ...(comp !== undefined ? { comp } : {}),
      };
      if (op.index !== undefined && op.index < draft.lanes.length) {
        draft.lanes.splice(op.index, 0, lane);
      } else {
        draft.lanes.push(lane);
      }
    },
  },

  'lane.set': {
    schema: LaneSetSchema,
    apply(draft, op: z.infer<typeof LaneSetSchema>, ctx) {
      const idx = draft.lanes.findIndex((l) => l.id === op.id);
      if (idx === -1) {
        ctx.refuse('unknown_id', `Unknown lane "${op.id}".`, op.id);
      }
      const lane = draft.lanes[idx];
      if (op.kind !== undefined && op.kind !== lane.kind) {
        ctx.refuse('readonly_field', `Lane "${op.id}" kind (${lane.kind}) is read-only after creation.`, op.id);
      }
      if (op.name !== undefined && !op.name.trim()) {
        ctx.refuse('invalid_value', 'Lane name cannot be empty.', op.id);
      }
      if (op.gainDb !== undefined && (!Number.isFinite(op.gainDb) || op.gainDb < LANE_GAIN_RANGE.min - EPS || op.gainDb > LANE_GAIN_RANGE.max + EPS)) {
        ctx.refuse('out_of_range', 'Lane gain must be between -60 and +12 dB.', op.id);
      }
      if (op.pan !== undefined && (!Number.isFinite(op.pan) || op.pan < -1 - EPS || op.pan > 1 + EPS)) {
        ctx.refuse('out_of_range', 'Lane pan must be between -1 and 1.', op.id);
      }
      if (op.instrumentId !== undefined && op.instrumentId !== null) {
        if (lane.kind !== 'instrument') {
          ctx.refuse('lane_kind_mismatch', `Audio lane "${op.id}" cannot reference an instrument.`, op.id);
        }
        if (!draft.instruments.some((i) => i.id === op.instrumentId)) {
          ctx.refuse('unknown_ref', `Unknown instrument "${op.instrumentId}".`, op.instrumentId);
        }
      }
      if (op.stem !== undefined) {
        if (!STEM_REGEX.test(op.stem)) {
          ctx.refuse('invalid_value', `Invalid stem name "${op.stem}".`, op.id);
        }
        if (draft.lanes.some((l) => l.id !== lane.id && l.stem === op.stem)) {
          ctx.refuse('duplicate_id', `Stem "${op.stem}" is already in use.`, op.id);
        }
      }

      const nextEq =
        op.eq === null ? null : op.eq !== undefined ? (validateEq(op.eq, ctx, op.id) ?? null) : undefined;
      const nextHpf =
        op.hpfHz === null ? null : op.hpfHz !== undefined ? validateHpfHz(op.hpfHz, ctx, op.id) : undefined;
      const nextDrive =
        op.drive === null ? null : op.drive !== undefined ? validateLaneDrive(op.drive, ctx, op.id) : undefined;
      const nextFilter =
        op.filter === null ? null : op.filter !== undefined ? validateLaneFilter(op.filter, ctx, op.id) : undefined;
      const nextChorus = op.chorus;
      const nextComp =
        op.comp === null ? null : op.comp !== undefined ? validateLaneComp(op.comp, ctx, op.id) : undefined;

      if (op.name !== undefined) lane.name = op.name;
      if (op.instrumentId === null) delete lane.instrumentId;
      else if (op.instrumentId !== undefined) lane.instrumentId = op.instrumentId;
      if (op.gainDb !== undefined) lane.gainDb = op.gainDb;
      if (op.pan !== undefined) lane.pan = op.pan;
      if (op.mute !== undefined) lane.mute = op.mute;
      if (op.solo !== undefined) lane.solo = op.solo;
      if (op.stem !== undefined) lane.stem = op.stem;
      if (nextEq === null) delete lane.eq;
      else if (nextEq !== undefined) lane.eq = nextEq;
      if (nextHpf === null) delete lane.hpfHz;
      else if (nextHpf !== undefined) lane.hpfHz = nextHpf;
      if (nextDrive === null) delete lane.drive;
      else if (nextDrive !== undefined) lane.drive = nextDrive;
      if (nextFilter === null) delete lane.filter;
      else if (nextFilter !== undefined) lane.filter = nextFilter;
      if (nextChorus === null) delete lane.chorus;
      else if (nextChorus !== undefined) lane.chorus = nextChorus;
      if (nextComp === null) delete lane.comp;
      else if (nextComp !== undefined) lane.comp = nextComp;
      if (op.sends === null) delete lane.sends;
      else if (op.sends !== undefined) lane.sends = { ...lane.sends, ...op.sends };
      if (op.duck === null) delete lane.duck;
      else if (op.duck !== undefined) lane.duck = op.duck;
      if (op.insert) {
        if (draft.automation?.some((curve) => curve.target === lane.id && curve.param.startsWith(`lane.ins${op.insert!.slot}.`))) return ctx.refuse('in_use', 'Clear insert automation before replacing or removing this slot.', op.id);
        const inserts = lane.inserts ?? [];
        const idx = inserts.findIndex((entry) => entry.slot === op.insert!.slot);
        if (idx >= 0) inserts.splice(idx, 1);
        if (op.insert.plugin) {
          if (!ctx.services['plugin.resolve']) return ctx.refuse('invalid_plugin', 'Plugin store unavailable.', op.id);
          let descriptor: ReturnType<NonNullable<typeof ctx.services['plugin.resolve']>>;
          try { descriptor = ctx.services['plugin.resolve'](op.insert.plugin); }
          catch (error) { return ctx.refuse('invalid_plugin', (error as Error).message, op.id); }
          if (descriptor.kind !== 'effect') ctx.refuse('invalid_plugin', 'Lane inserts require an effect plugin.', op.id);
          inserts.push({ slot: op.insert.slot, plugin: op.insert.plugin, params: Object.fromEntries(descriptor.parameters.map((p) => [p.id, p.default])), state: structuredClone(descriptor.state) });
        }
        if (inserts.length) lane.inserts = inserts.sort((a, b) => a.slot - b.slot); else delete lane.inserts;
      }
      if (op.insertParam) {
        const insert = lane.inserts?.find((entry) => entry.slot === op.insertParam!.slot);
        if (!insert || !ctx.services['plugin.resolve']) return ctx.refuse('invalid_plugin', 'Insert slot is empty or unavailable.', op.id);
        let descriptor: ReturnType<NonNullable<typeof ctx.services['plugin.resolve']>>;
        try { descriptor = ctx.services['plugin.resolve'](insert.plugin); }
        catch (error) { return ctx.refuse('invalid_plugin', (error as Error).message, op.id); }
        const param = descriptor.parameters.find((p) => p.id === op.insertParam!.param);
        if (!param || op.insertParam.value < param.min || op.insertParam.value > param.max) return ctx.refuse('invalid_param', 'Invalid insert parameter value.', op.id);
        insert.params[param.id] = op.insertParam.value;
      }

      if (op.index !== undefined) {
        const target = Math.max(0, Math.min(op.index, draft.lanes.length - 1));
        if (target !== idx) {
          const [moved] = draft.lanes.splice(idx, 1);
          draft.lanes.splice(target, 0, moved);
        }
      }
    },
  },

  'lane.rm': {
    schema: LaneRmSchema,
    apply(draft, op: z.infer<typeof LaneRmSchema>, ctx) {
      const idx = draft.lanes.findIndex((l) => l.id === op.id);
      if (idx === -1) {
        ctx.refuse('unknown_id', `Unknown lane "${op.id}".`, op.id);
      }
      const remaining = draft.clips.filter((c) => c.laneId === op.id);
      if (remaining.length > 0) {
        ctx.refuse('in_use', `Lane "${op.id}" still has ${remaining.length} clip(s).`, op.id);
      }
      draft.lanes.splice(idx, 1);
      if (draft.automation) {
        const kept = draft.automation.filter((a) => a.target !== op.id);
        if (kept.length === 0) delete draft.automation;
        else draft.automation = kept;
      }
    },
  },

  'clip.add': {
    schema: ClipAddSchema,
    apply(draft, op: z.infer<typeof ClipAddSchema>, ctx) {
      const id = ctx.newId('clip');
      const clip: Clip = {
        id,
        laneId: op.laneId,
        startBeat: op.startBeat,
        lengthBeats: op.lengthBeats,
        source: op.source,
        offsetBeats: op.offsetBeats ?? 0,
        loop: op.loop ?? false,
        gainDb: op.gainDb ?? 0,
      };
      validateClipInDoc(draft, clip, ctx);
      draft.clips.push(clip);
    },
  },

  'clip.set': {
    schema: ClipSetSchema,
    apply(draft, op: z.infer<typeof ClipSetSchema>, ctx) {
      const patches = 'items' in op ? op.items : [op];
      const touched: Clip[] = [];
      for (const patch of patches) {
        const clip = draft.clips.find((c) => c.id === patch.id);
        if (!clip) {
          return ctx.refuse('unknown_id', `Unknown clip "${patch.id}".`, patch.id);
        }
        if (patch.laneId !== undefined) clip.laneId = patch.laneId;
        if (patch.startBeat !== undefined) clip.startBeat = patch.startBeat;
        if (patch.lengthBeats !== undefined) clip.lengthBeats = patch.lengthBeats;
        if (patch.source !== undefined) clip.source = patch.source;
        if (patch.offsetBeats !== undefined) clip.offsetBeats = patch.offsetBeats;
        if (patch.loop !== undefined) clip.loop = patch.loop;
        if (patch.gainDb !== undefined) clip.gainDb = patch.gainDb;
        touched.push(clip);
      }
      for (const clip of touched) {
        validateClipInDoc(draft, clip, ctx);
      }
    },
  },

  'clip.rm': {
    schema: ClipRmSchema,
    apply(draft, op: z.infer<typeof ClipRmSchema>, ctx) {
      if ('laneId' in op) {
        if (!draft.lanes.some((lane) => lane.id === op.laneId)) {
          return ctx.refuse('unknown_ref', `Unknown lane "${op.laneId}".`, op.laneId);
        }
        if ('startBeat' in op && op.endBeat <= op.startBeat) {
          return ctx.refuse('invalid_value', 'Clip removal range end must be greater than start.', op.laneId);
        }
        draft.clips = draft.clips.filter((clip) => {
          if (clip.laneId !== op.laneId) return true;
          if ('all' in op) return false;
          return clip.startBeat + clip.lengthBeats <= op.startBeat || clip.startBeat >= op.endBeat;
        });
        return;
      }
      const idx = draft.clips.findIndex((c) => c.id === op.id);
      if (idx === -1) {
        ctx.refuse('unknown_id', `Unknown clip "${op.id}".`, op.id);
      }
      draft.clips.splice(idx, 1);
    },
  },

  'master.set': {
    schema: MasterSetSchema,
    apply(draft, op: z.infer<typeof MasterSetSchema>, ctx) {
      const next: MasterBus = draft.master ? { ...draft.master } : {};

      if (op.mb !== undefined) {
        if (op.mb === null) delete next.mb;
        else {
          if (op.mb.highHz >= draft.sampleRate / 2) ctx.refuse('out_of_range', 'High crossover must be below Nyquist.');
          next.mb = op.mb;
        }
      }
      if (op.clip !== undefined) { if (op.clip === null) delete next.clip; else next.clip = op.clip; }
      for (const key of ['pump', 'punch', 'parallel'] as const) {
        const value = op[key];
        if (value === undefined) continue;
        if (value === null) delete next[key];
        else if (key === 'pump') {
          const pump = op.pump!;
          if (pump.source !== '1/4' && !draft.lanes.some((lane) => lane.id === pump.source)) ctx.refuse('unknown_ref', `Unknown pump source "${pump.source}".`);
          next.pump = pump;
        } else if (key === 'punch') next.punch = op.punch!;
        else next.parallel = op.parallel!;
      }
      if (op.gainDb !== undefined) {
        if (op.gainDb === null) {
          delete next.gainDb;
        } else {
          if (!Number.isFinite(op.gainDb) || op.gainDb < -60 - EPS || op.gainDb > 12 + EPS) {
            ctx.refuse('out_of_range', `Master gain (${op.gainDb}dB) must be between -60 and +12 dB.`);
          }
          const g = cleanNumber(op.gainDb);
          if (Math.abs(g) <= EPS) delete next.gainDb;
          else next.gainDb = g;
        }
      }

      if (op.eq !== undefined) {
        if (op.eq === null) {
          delete next.eq;
        } else {
          const validEq = validateEq(op.eq, ctx);
          if (validEq === undefined) delete next.eq;
          else next.eq = validEq;
        }
      }

      if (op.glue !== undefined) {
        if (op.glue === null) {
          delete next.glue;
        } else {
          if (!Number.isFinite(op.glue.thresholdDb) || op.glue.thresholdDb < -60 - EPS || op.glue.thresholdDb > 0 + EPS) {
            ctx.refuse('out_of_range', `Master glue threshold (${op.glue.thresholdDb}dB) must be between -60 and 0 dB.`);
          }
          if (!Number.isFinite(op.glue.ratio) || op.glue.ratio < 1 - EPS || op.glue.ratio > 20 + EPS) {
            ctx.refuse('out_of_range', `Master glue ratio (${op.glue.ratio}) must be between 1 and 20.`);
          }
          next.glue = {
            thresholdDb: cleanNumber(op.glue.thresholdDb),
            ratio: cleanNumber(op.glue.ratio),
          };
        }
      }

      if (op.limit !== undefined) {
        if (op.limit === null) {
          delete next.limit;
        } else {
          if (!Number.isFinite(op.limit.ceilingDb) || op.limit.ceilingDb < -6 - EPS || op.limit.ceilingDb > 0 + EPS) {
            ctx.refuse('out_of_range', `Master limiter ceiling (${op.limit.ceilingDb}dBFS) must be between -6 and 0 dBFS.`);
          }
          next.limit = { ceilingDb: cleanNumber(op.limit.ceilingDb) };
        }
      }

      if (op.targetLufs !== undefined) {
        if (op.targetLufs === null) {
          delete next.targetLufs;
        } else {
          if (!Number.isFinite(op.targetLufs) || op.targetLufs < -30 - EPS || op.targetLufs > -6 + EPS) {
            ctx.refuse('out_of_range', `Master target loudness (${op.targetLufs} LUFS) must be between -30 and -6 LUFS.`);
          }
          next.targetLufs = cleanNumber(op.targetLufs);
        }
      }

      for (const [key, lo, hi] of [['width',0,2],['tape',0,1],['noiseDb',-120,0]] as const) {
        const value = op[key];
        if (value === undefined) continue;
        if (value === null) delete next[key];
        else {
          if (!Number.isFinite(value) || value < lo - EPS || value > hi + EPS) ctx.refuse('out_of_range', `Master ${key} must be between ${lo} and ${hi}.`);
          next[key] = cleanNumber(value);
        }
      }

      if (Object.keys(next).length === 0) {
        delete draft.master;
      } else {
        draft.master = next;
      }
    },
  },

  'bus.set': {
    schema: BusSetSchema,
    apply(draft, op: z.infer<typeof BusSetSchema>) {
      const next: AuxBuses = draft.buses ? { ...draft.buses } : {};
      if (op.reverb !== undefined) { if (op.reverb === null) delete next.reverb; else next.reverb = op.reverb; }
      if (op.delay !== undefined) { if (op.delay === null) delete next.delay; else next.delay = op.delay; }
      if (Object.keys(next).length) draft.buses = next; else delete draft.buses;
    },
  },

  'auto.set': {
    schema: AutoSetSchema,
    apply(draft, op: z.infer<typeof AutoSetSchema>, ctx) {
      if (op.param.startsWith('master.')) {
        if (op.target !== 'master') {
          ctx.refuse('invalid_value', `Parameter "master.gain" requires target "master" (got "${op.target}").`, op.target);
        }
      } else {
        if (op.target === 'master') {
          ctx.refuse('invalid_value', `Parameter "${op.param}" targets a lane, not "master".`, op.target);
        }
        if (!draft.lanes.some((l) => l.id === op.target)) {
          ctx.refuse('unknown_ref', `Unknown lane "${op.target}".`, op.target);
        }
      }

      const maxBeats = totalProjectBeats(draft);
      let [minVal, maxVal] = autoParamRange(op.param);
      const pluginParam = INSERT_AUTO_PARAM.exec(op.param);
      if (pluginParam) {
        const insert = draft.lanes.find((lane) => lane.id === op.target)?.inserts?.find((entry) => entry.slot === Number(pluginParam[1]));
        if (!insert || !ctx.services['plugin.resolve']) return ctx.refuse('invalid_plugin', 'Automation insert is unavailable.', op.target);
        let descriptor: ReturnType<NonNullable<typeof ctx.services['plugin.resolve']>>;
        try { descriptor = ctx.services['plugin.resolve'](insert.plugin); }
        catch (error) { return ctx.refuse('invalid_plugin', (error as Error).message, op.target); }
        const param = descriptor.parameters.find((entry) => entry.id === pluginParam[2]);
        if (!param) return ctx.refuse('invalid_param', 'Unknown insert parameter.', op.target);
        [minVal, maxVal] = [param.min, param.max];
      }
      const cleaned: AutoPoint[] = [];

      for (const pt of op.points) {
        if ((pt.curve === 'expression') !== (pt.expression !== undefined)) {
          return ctx.refuse('invalid_value', 'Expression curves require expression text, and other curves cannot have it.', op.target);
        }
        if (pt.expression !== undefined) {
          try { compileExpression(pt.expression); }
          catch (error) { return ctx.refuse('invalid_value', (error as Error).message, op.target); }
        }
        if (!Number.isFinite(pt.beat) || pt.beat < -EPS || pt.beat > maxBeats + EPS) {
          ctx.refuse(
            'out_of_bounds',
            `Automation point beat ${pt.beat} exceeds project length (${draft.bars} bars = ${maxBeats} beats).`,
            op.target,
          );
        }
        if (!Number.isFinite(pt.value) || pt.value < minVal - EPS || pt.value > maxVal + EPS) {
          ctx.refuse(
            'out_of_range',
            `Automation ${op.param} value ${pt.value} is out of range (${minVal}..${maxVal}).`,
            op.target,
          );
        }
        cleaned.push({
          beat: cleanNumber(pt.beat),
          value: cleanNumber(pt.value),
          ...(pt.curve !== undefined ? { curve: pt.curve } : {}),
          ...(pt.expression !== undefined ? { expression: pt.expression } : {}),
        });
      }

      cleaned.sort((a, b) => a.beat - b.beat);
      if (cleaned[0].curve === 'expression') return ctx.refuse('invalid_value', 'The first automation point cannot have an incoming expression.', op.target);
      for (let i = 1; i < cleaned.length; i++) {
        if (Math.abs(cleaned[i].beat - cleaned[i - 1].beat) <= EPS) {
          ctx.refuse(
            'invalid_value',
            `Duplicate automation breakpoint at beat ${cleaned[i].beat} on ${op.target} ${op.param}.`,
            op.target,
          );
        }
      }
      // First point has no incoming segment curve
      const normalized: AutoPoint[] = cleaned.map((pt, idx) =>
        idx === 0
          ? { beat: pt.beat, value: pt.value }
          : { beat: pt.beat, value: pt.value, curve: pt.curve ?? 'lin', ...(pt.expression !== undefined ? { expression: pt.expression } : {}) },
      );

      const list = draft.automation ? [...draft.automation] : [];
      const existingIdx = list.findIndex((a) => a.target === op.target && a.param === op.param);
      const entry: AutomationLane = { target: op.target, param: op.param, points: normalized };
      if (existingIdx >= 0) {
        list[existingIdx] = entry;
      } else {
        list.push(entry);
      }
      draft.automation = sortAutomationLanes(draft, list);
    },
  },

  'auto.clear': {
    schema: AutoClearSchema,
    apply(draft, op: z.infer<typeof AutoClearSchema>, ctx) {
      if (op.target !== 'master' && !draft.lanes.some((l) => l.id === op.target)) {
        ctx.refuse('unknown_ref', `Unknown lane "${op.target}".`, op.target);
      }
      if (!draft.automation || draft.automation.length === 0) return;
      const kept = draft.automation.filter((a) =>
        op.param !== undefined ? !(a.target === op.target && a.param === op.param) : a.target !== op.target,
      );
      if (kept.length === 0) {
        delete draft.automation;
      } else {
        draft.automation = kept;
      }
    },
  },


};

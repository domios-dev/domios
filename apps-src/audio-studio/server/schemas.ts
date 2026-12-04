import { isInsertAutoParam } from '../src/shared/plugin-param.mjs';
import { z } from 'zod';
import { ID_PREFIXES } from '../src/shared/contract';

export const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const slugSchema = z.string().regex(SLUG_REGEX, 'Slug must match ^[a-z0-9][a-z0-9-]{0,63}$');

export const actorSchema = z.object({
  kind: z.enum(['agent', 'owner', 'system']),
  tab: z.string().optional(),
  task: z.string().optional(),
  label: z.string().optional(),
});

export const sliceSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  gainDb: z.number().optional(),
});

export const rangeSecSchema = z.object({
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
});

export const sampleSchema = z.object({
  id: z.string(),
  name: z.string(),
  file: z.string(),
  sha256: z.string(),
  durationSec: z.number().nonnegative(),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().positive(),
  rootNote: z.number().int().min(0).max(127).optional(),
  trim: rangeSecSchema.optional(),
  loop: rangeSecSchema.optional(),
  slices: z.array(sliceSchema),
  tags: z.array(z.string()),
});

export const envelopeParamSchema = z.object({
  a: z.number().nonnegative(),
  d: z.number().nonnegative(),
  s: z.number().min(0).max(1),
  r: z.number().nonnegative(),
  curve: z.enum(['exp', 'lin']).optional(),
});

export const paramValueSchema = z.union([
  z.number(),
  z.string(),
  z.boolean(),
  envelopeParamSchema,
  z.array(z.union([z.tuple([z.number(), z.number()]), z.tuple([z.number(), z.number(), z.number()])])),
  z.object({ lo: z.number(), hi: z.number() }),
  z.record(
    z.string(),
    z.object({
      slice: z.string(),
      gainDb: z.number().optional(),
      tuneCents: z.number().optional(),
    }),
  ),
]);

const pluginPinSchema = z.object({ id: z.string().min(1), version: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export const instrumentSchema = z.object({
  id: z.string(),
  name: z.string(),
  engine: z.string(),
  plugin: pluginPinSchema.optional(),
  pluginState: z.record(z.string(), z.unknown()).optional(),
  params: z.record(z.string(), paramValueSchema),
  source: z
    .object({
      sampleId: z.string().optional(),
      analysisId: z.string().optional(),
      fitError: z.number().optional(),
    })
    .optional(),
  version: z.number().int().positive(),
});

export const noteSchema = z.object({
  id: z.string(),
  pitch: z.number().int().min(0).max(127),
  startBeat: z.number().nonnegative(),
  durBeats: z.number().positive(),
  velocity: z.number().min(0).max(1),
  pitchExpression: z.string().optional(),
});

export const patternSchema = z.object({
  id: z.string(),
  name: z.string(),
  instrumentId: z.string().optional(),
  lengthBeats: z.number().positive(),
  notes: z.array(noteSchema),
  lyrics: z.string().optional(),
});

export const sectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  startBeat: z.number().nonnegative(),
  endBeat: z.number().positive(),
});

export const eq3BandSchema = z.object({
  lowDb: z.number().min(-18).max(12),
  midDb: z.number().min(-18).max(12),
  highDb: z.number().min(-18).max(12),
});

export const laneCompSchema = z.object({
  thresholdDb: z.number().min(-60).max(0),
  ratio: z.number().min(1).max(20),
  attackMs: z.number().min(0.1).max(200).optional(),
  releaseMs: z.number().min(10).max(2000).optional(),
});

export const laneDriveSchema = z.object({
  mode: z.enum(['tanh', 'hard', 'fold', 'crush']),
  amount: z.number().min(0).max(1),
  toneHz: z.number().min(200).max(20000).optional(),
  downsample: z.number().min(1).max(64).optional(),
});

export const laneFilterSchema = z.object({
  mode: z.enum(['lp', 'hp', 'bp']),
  cutoffHz: z.number().min(20).max(20000),
  res: z.number().min(0).max(1),
});

export const autoCurveSchema = z.enum(['lin', 'exp', 'step', 'expression']);

export const autoParamSchema = z.enum([
  'filter.cutoff',
  'filter.res',
  'drive.amount',
  'gain',
  'pan',
  'pitch',
  'master.gain',
  'master.pump.depth', 'master.punch.attack', 'master.glue.threshold', 'master.mb.low.threshold', 'master.width',
]).or(z.string().refine(isInsertAutoParam));

export const autoPointSchema = z.object({
  beat: z.number().nonnegative(),
  value: z.number(),
  curve: autoCurveSchema.optional(),
  expression: z.string().optional(),
});

export const automationLaneSchema = z.object({
  target: z.string().min(1),
  param: autoParamSchema,
  points: z.array(autoPointSchema).min(1),
});

export const masterBusSchema = z.object({
  gainDb: z.number().min(-60).max(12).optional(),
  eq: eq3BandSchema.optional(),
  glue: z
    .object({
      thresholdDb: z.number().min(-60).max(0),
      ratio: z.number().min(1).max(20),
    })
    .optional(),
  limit: z
    .object({
      ceilingDb: z.number().min(-6).max(0),
    })
    .optional(),
  pump: z.object({ source: z.string().min(1), depth: z.number().min(0).max(1), attackMs: z.number().min(0).max(1000), releaseMs: z.number().min(1).max(5000) }).optional(),
  punch: z.object({ attack: z.number().min(-1).max(1), sustain: z.number().min(-1).max(1) }).optional(),
  parallel: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), mix: z.number().min(0).max(1) }).optional(),
  mb: z.object({ lowHz: z.number().min(20).max(5000), highHz: z.number().min(40).max(20000), low: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(.1).max(200), releaseMs: z.number().min(1).max(5000) }), mid: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(.1).max(200), releaseMs: z.number().min(1).max(5000) }), high: z.object({ thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(.1).max(200), releaseMs: z.number().min(1).max(5000) }) }).refine((v) => v.lowHz < v.highHz, 'low crossover must be below high crossover').optional(),
  clip: z.object({ ceilingDb: z.number().min(-24).max(0), knee: z.number().min(0).max(1) }).optional(),
  targetLufs: z.number().min(-30).max(-6).optional(),
  width: z.number().min(0).max(2).optional(),
  tape: z.number().min(0).max(1).optional(),
  noiseDb: z.number().min(-120).max(0).optional(),
});

export const laneSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['instrument', 'audio']),
  instrumentId: z.string().optional(),
  gainDb: z.number(),
  pan: z.number().min(-1).max(1),
  mute: z.boolean(),
  solo: z.boolean(),
  stem: z.string(),
  eq: eq3BandSchema.optional(),
  hpfHz: z.number().min(20).max(1000).optional(),
  drive: laneDriveSchema.optional(),
  filter: laneFilterSchema.optional(),
  chorus: z.object({ rateHz: z.number().min(0.01).max(8), depthMs: z.number().min(0).max(20), mix: z.number().min(0).max(1) }).optional(),
  comp: laneCompSchema.optional(),
  sends: z.object({ reverb: z.number().min(0).max(1).optional(), delay: z.number().min(0).max(1).optional() }).optional(),
  duck: z.object({ sourceLaneId: z.string(), depth: z.number().min(0).max(1), releaseMs: z.number().min(1).max(5000) }).optional(),
  inserts: z.array(z.object({ slot: z.number().int().min(1).max(16), plugin: pluginPinSchema, params: z.record(z.string(), z.number().finite()), state: z.record(z.string(), z.unknown()) })).optional(),
});

export const clipSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pattern'), patternId: z.string() }),
  z.object({ kind: z.literal('sample'), sampleId: z.string(), sliceId: z.string().optional() }),
]);

export const clipSchema = z.object({
  id: z.string(),
  laneId: z.string(),
  startBeat: z.number().nonnegative(),
  lengthBeats: z.number().positive(),
  source: clipSourceSchema,
  offsetBeats: z.number().nonnegative(),
  loop: z.boolean(),
  gainDb: z.number(),
});

export const selectionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ui_region'), left: z.number(), top: z.number(), width: z.number().positive(), height: z.number().positive() }),
  z.object({
    kind: z.literal('time_range'),
    startBeat: z.number(),
    endBeat: z.number(),
    startSec: z.number(),
    endSec: z.number(),
    laneIds: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('notes'),
    patternId: z.string(),
    noteIds: z.array(z.string()),
    clipId: z.string().optional(),
  }),
  z.object({ kind: z.literal('clip'), clipId: z.string() }),
  z.object({
    kind: z.literal('spectrogram_region'),
    sampleId: z.string(),
    startSec: z.number(),
    endSec: z.number(),
    lowHz: z.number(),
    highHz: z.number(),
  }),
  z.object({
    kind: z.literal('sample_range'),
    sampleId: z.string(),
    startSec: z.number(),
    endSec: z.number(),
  }),
  z.object({ kind: z.literal('item'), targetId: z.string() }),
]);

export const askSchema = z.object({
  id: z.string(),
  author: actorSchema,
  createdAt: z.string(),
  question: z.string(),
  status: z.enum(['open', 'answered', 'resolved']),
  context: z.record(z.string(), z.unknown()),
  capturedStill: z.string().nullable(),
  tags: z.array(z.string()).optional(),
  selection: selectionSchema,
  revision: z.number().int().nonnegative(),
  replies: z.array(
    z.object({
      author: actorSchema,
      at: z.string(),
      text: z.string(),
    }),
  ),
});

const nextIdShape: Record<string, z.ZodOptional<z.ZodNumber>> = {};
for (const prefix of ID_PREFIXES) {
  nextIdShape[prefix] = z.number().int().nonnegative().optional();
}

export const projectDocSchema = z.object({
  schema: z.literal('aus.project/1'),
  slug: slugSchema,
  title: z.string(),
  revision: z.number().int().nonnegative(),
  sampleRate: z.number().int().positive(),
  tempo: z.object({
    bpm: z.number().min(20).max(300),
    sig: z.tuple([z.number().int().min(1).max(16), z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16)])]),
  }),
  bars: z.number().int().min(1).max(1024),
  nextId: z.object(nextIdShape),
  samples: z.array(sampleSchema),
  instruments: z.array(instrumentSchema),
  patterns: z.array(patternSchema),
  sections: z.array(sectionSchema),
  lanes: z.array(laneSchema),
  clips: z.array(clipSchema),
  master: masterBusSchema.optional(),
  buses: z.object({
    reverb: z.object({ type: z.enum(['room','plate','hall']), decay: z.number().min(.1).max(30), predelayMs: z.number().min(0).max(500), damp: z.number().min(0).max(1), hpfHz: z.number().min(20).max(1000), mixGainDb: z.number().min(-60).max(12), size: z.number().min(.25).max(2) }).optional(),
    delay: z.object({ division: z.string(), feedback: z.number().min(0).max(.95), toneHz: z.number().min(20).max(20000), pingpong: z.boolean() }).optional(),
  }).optional(),
  automation: z.array(automationLaneSchema).optional(),
});

export const opsRequestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  actor: actorSchema,
  ops: z.array(z.object({ op: z.string().min(1) }).passthrough()),
  dryRun: z.boolean().optional(),
  note: z.string().max(400).optional(),
});

export const undoRequestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  actor: actorSchema,
});

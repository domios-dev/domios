import { execFile } from 'node:child_process';
import { LRUCache } from 'lru-cache';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  BadRequestError,
  NotFoundError,
} from '../../../server/ops-engine';
import { atomicWriteFile } from '../../../server/store';
import { serveWavFile } from '../../../server/media-stream';
import { etag } from 'etag';
import { resolveFfmpeg } from '../../../server/tools';

const execFileAsync = promisify(execFile);

async function decodeAudioToWavWithFfmpeg(
  ffmpegPath: string,
  inputPath: string,
  outputPath: string,
  sampleRate?: number,
): Promise<void> {
  const args = ['-y', '-i', inputPath, '-vn', '-acodec', 'pcm_f32le'];
  if (sampleRate && Number.isFinite(sampleRate)) {
    args.push('-ar', String(Math.round(sampleRate)));
  }
  args.push('-f', 'wav', outputPath);
  await execFileAsync(ffmpegPath, args, { windowsHide: true, timeout: 60_000 });
}
import type {
  Actor,
  DomainModule,
  OpHandler,
  Pcm,
  ProjectDoc,
  RenderManifest,
  Sample,
  ServerContext,
  Slice,
} from '../../shared/contract';
import { renderDefaultOneShots } from './core/defaults';
import {
  parseBarsRangeToSec,
  parseSecRange,
  type ProcessOptions,
} from './core/process';
import { runMediaWorker } from './media-jobs';
import { isWavBytes, type DecodedWav } from './core/wav';
import type { ProcessResult } from './core/process';

type PeakPyramid = Array<Array<[number, number]>>;
const peakFlights = new Map<string, { cachePath: string; promise: Promise<PeakPyramid> }>();

async function getPeakPyramid(filePath: string, cachePath: string, sha256: string): Promise<PeakPyramid> {
  try {
    const cached = JSON.parse(await fs.readFile(cachePath, 'utf8')) as { version: number; levels: PeakPyramid };
    if (cached.version === 1 && cached.levels?.length === 10) return cached.levels;
  } catch { /* Missing or invalid cache is rebuilt. */ }
  let flight = peakFlights.get(sha256);
  if (!flight) {
    const promise = (async () => {
      const levels = await runMediaWorker<PeakPyramid>({ kind: 'peaks', file: filePath });
      await atomicWriteFile(cachePath, JSON.stringify({ version: 1, levels }));
      return levels;
    })();
    flight = { cachePath, promise };
    peakFlights.set(sha256, flight);
    const current = flight;
    void promise.finally(() => { if (peakFlights.get(sha256) === current) peakFlights.delete(sha256); }).catch(() => {});
  }
  const levels = await flight.promise;
  if (flight.cachePath !== cachePath) await atomicWriteFile(cachePath, JSON.stringify({ version: 1, levels }));
  return levels;
}

const transientResults = new LRUCache<string, number[]>({ max: 64 });
const transientJobs = new Map<string, Promise<number[]>>();
function getTransients(file: string, sha256: string, sensitivity?: number, minGapSec?: number): Promise<number[]> {
  const key = JSON.stringify([sha256, sensitivity ?? null, minGapSec ?? null]);
  const cached = transientResults.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = transientJobs.get(key);
  if (existing) return existing;
  const job = runMediaWorker<number[]>({ kind: 'transients', file, sensitivity, minGapSec });
  transientJobs.set(key, job);
  void job.then((result) => transientResults.set(key, result)).finally(() => transientJobs.delete(key)).catch(() => {});
  return job;
}

const pcmCache = new LRUCache<string, Pcm>({ maxSize: 256 * 1024 * 1024,
  sizeCalculation: (pcm) => Math.max(1, pcm.channels.reduce((bytes, channel) => bytes + channel.byteLength, 0)) });
function cachePcm(sha256: string, pcm: Pcm): Pcm {
  pcmCache.set(sha256, pcm);
  return pcm;
}

async function loadPcmAsync(filePath: string, sha256: string): Promise<Pcm> {
  const cached = pcmCache.get(sha256);
  if (cached) return cached;
  const decoded = await runMediaWorker<DecodedWav>({ kind: 'decode', file: filePath });
  return cachePcm(sha256, decoded.pcm);
}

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

const sampleAddSchema = z.object({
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

const sliceAutoSchema = z.object({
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

const ops: Record<string, OpHandler<any>> = {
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

function parseActor(raw: unknown, fallbackKind: Actor['kind'] = 'agent'): Actor {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.kind === 'agent' || obj.kind === 'owner' || obj.kind === 'system') {
      return {
        kind: obj.kind,
        ...(typeof obj.tab === 'string' ? { tab: obj.tab } : {}),
        ...(typeof obj.task === 'string' ? { task: obj.task } : {}),
        ...(typeof obj.label === 'string' ? { label: obj.label } : {}),
      };
    }
  }
  return { kind: fallbackKind };
}

async function importSampleAudio(
  ctx: ServerContext,
  slug: string,
  input: {
    bytes: Uint8Array;
    originalName: string;
    displayName?: string;
    expectedRevision?: number;
    expectedSha256?: string;
    actor: Actor;
  },
) {
  let wavBytes = input.bytes;

  if (!isWavBytes(wavBytes)) {
    const ffmpeg = await resolveFfmpeg(ctx.config);
    if (!ffmpeg) {
      throw new BadRequestError(
        'unsupported_format',
        `Unsupported audio format for "${input.originalName}": only WAV files are supported natively; install ffmpeg to convert other formats.`,
      );
    }
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-import-'));
    const ext = path.extname(input.originalName) || '.audio';
    const inFile = path.join(tmpDir, `input${ext}`);
    const outFile = path.join(tmpDir, 'output.wav');
    try {
      await fs.writeFile(inFile, wavBytes);
      await decodeAudioToWavWithFfmpeg(ffmpeg, inFile, outFile, ctx.config.sampleRate);
      const converted = await fs.readFile(outFile);
      wavBytes = new Uint8Array(converted.buffer, converted.byteOffset, converted.byteLength);
    } catch (err) {
      throw new BadRequestError(
        'unsupported_format',
        `Failed to convert "${input.originalName}" to WAV with ffmpeg: ${(err as Error).message}`,
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  let decoded: DecodedWav & { sha256: string };
  try {
    decoded = await runMediaWorker<DecodedWav & { sha256: string }>({ kind: 'decode', bytes: wavBytes });
  } catch (err) {
    throw new BadRequestError(
      'unsupported_format',
      `Could not decode WAV "${input.originalName}": ${(err as Error).message}`,
    );
  }

  const sha256 = decoded.sha256;
  if (input.expectedSha256 && sha256 !== input.expectedSha256) throw new BadRequestError('hash_mismatch', 'Sample asset hash does not match the essence.');
  const shortHash = sha256.slice(0, 12);
  const relFile = `media/${shortHash}.wav`;
  const projectDir = ctx.store.dir(slug);
  const absFile = path.join(projectDir, relFile);

  let reusedMedia = false;
  try {
    await fs.access(absFile);
    reusedMedia = true;
  } catch {
    await atomicWriteFile(absFile, wavBytes);
  }

  cachePcm(sha256, decoded.pcm);

  const doc = await ctx.store.get(slug);
  const expectedRevision = input.expectedRevision ?? doc.revision;
  const sampleName = (input.displayName || path.basename(input.originalName) || `${shortHash}.wav`).trim();

  const opResult = await ctx.store.applyOps(slug, {
    expectedRevision,
    actor: input.actor,
    ops: [
      {
        op: 'sample.add',
        name: sampleName,
        file: relFile,
        sha256,
        durationSec: decoded.durationSec,
        sampleRate: decoded.sampleRate,
        channels: decoded.channels,
      },
    ],
  });

  const updatedDoc = await ctx.store.get(slug);
  const newId = opResult.newIds['+0'] ?? opResult.diff.added[0];
  const sample = updatedDoc.samples.find((s) => s.id === newId);

  return {
    sample,
    revision: opResult.revision,
    entryId: opResult.entryId,
    reusedMedia,
  };
}

interface PersistedPcmMeta {
  relFile: string;
  sha256: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  reusedMedia: boolean;
}

async function persistPcmMedia(
  ctx: ServerContext,
  slug: string,
  pcm: Pcm,
  dryRun = false,
): Promise<PersistedPcmMeta> {
  const { bytes: wavBytes, sha256 } = await runMediaWorker<{ bytes: Uint8Array; sha256: string }>({ kind: 'encode', pcm });
  const shortHash = sha256.slice(0, 12);
  const relFile = `media/${shortHash}.wav`;
  const absFile = path.join(ctx.store.dir(slug), relFile);

  let reusedMedia = false;
  try {
    await fs.access(absFile);
    reusedMedia = true;
  } catch {
    if (!dryRun) {
      await atomicWriteFile(absFile, wavBytes);
    }
  }

  if (!dryRun) {
    // Re-decode or store quantized PCM in cache so subsequent reads match disk
    const decoded = await runMediaWorker<DecodedWav>({ kind: 'decode', file: absFile });
    cachePcm(sha256, decoded.pcm);
  }

  const frameCount = pcm.channels[0]?.length ?? 0;
  const durationSec = pcm.sampleRate > 0 ? frameCount / pcm.sampleRate : 0;
  return {
    relFile,
    sha256,
    durationSec,
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.length,
    reusedMedia,
  };
}

async function storeDerivedSample(
  ctx: ServerContext,
  slug: string,
  input: {
    pcm: Pcm;
    name: string;
    derivedFrom: NonNullable<Sample['derivedFrom']>;
    tags?: string[];
    rootNote?: number;
    expectedRevision?: number;
    actor: Actor;
    dryRun?: boolean;
  },
) {
  const dryRun = Boolean(input.dryRun);
  const media = await persistPcmMedia(ctx, slug, input.pcm, dryRun);
  const doc = await ctx.store.get(slug);
  const expectedRevision = input.expectedRevision ?? doc.revision;

  const opResult = await ctx.store.applyOps(slug, {
    expectedRevision,
    actor: input.actor,
    dryRun,
    ops: [
      {
        op: 'sample.add',
        name: input.name,
        file: media.relFile,
        sha256: media.sha256,
        durationSec: media.durationSec,
        sampleRate: media.sampleRate,
        channels: media.channels,
        ...(input.rootNote !== undefined ? { rootNote: input.rootNote } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
        derivedFrom: input.derivedFrom,
      },
    ],
  });

  const newId = opResult.newIds['+0'] ?? opResult.diff.added[0] ?? 'smp?';
  let sample: Sample | undefined;
  if (!dryRun) {
    const updatedDoc = await ctx.store.get(slug);
    sample = updatedDoc.samples.find((s) => s.id === newId);
  } else {
    sample = {
      id: newId,
      name: input.name,
      file: media.relFile,
      sha256: media.sha256,
      durationSec: media.durationSec,
      sampleRate: media.sampleRate,
      channels: media.channels,
      ...(input.rootNote !== undefined ? { rootNote: input.rootNote } : {}),
      slices: [],
      tags: input.tags ? [...input.tags] : [],
      derivedFrom: input.derivedFrom,
    };
  }

  return {
    sample,
    revision: opResult.revision,
    entryId: opResult.entryId,
    dryRun: opResult.dryRun,
    reusedMedia: media.reusedMedia,
  };
}

function parseExpectedRevision(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  return undefined;
}

async function readRenderManifestForSlug(
  ctx: ServerContext,
  slug: string,
  revision?: number,
): Promise<RenderManifest | null> {
  const manifestPath =
    revision !== undefined
      ? path.join(ctx.config.renderRoot, slug, String(revision), 'render.json')
      : path.join(ctx.config.renderRoot, slug, 'latest.json');
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    return JSON.parse(raw) as RenderManifest;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

async function readSnapshotTempo(
  ctx: ServerContext,
  slug: string,
  revision: number,
  fallbackDoc: ProjectDoc,
): Promise<{ bpm: number; sig: [number, number] }> {
  const snapPath = path.join(ctx.store.dir(slug), 'revisions', `${revision}.json`);
  try {
    const raw = await fs.readFile(snapPath, 'utf8');
    const snap = JSON.parse(raw) as Partial<ProjectDoc>;
    if (snap?.tempo && typeof snap.tempo.bpm === 'number' && Array.isArray(snap.tempo.sig)) {
      return { bpm: snap.tempo.bpm, sig: [snap.tempo.sig[0], snap.tempo.sig[1]] };
    }
  } catch {
    // Fall back to live doc tempo
  }
  return { bpm: fallbackDoc.tempo.bpm, sig: [fallbackDoc.tempo.sig[0], fallbackDoc.tempo.sig[1]] };
}

const INBOX_DIR_NAME = '.domios-inbox';

interface AllowedInboxRoot {
  inboxDir: string;
  realBaseDir: string;
  realInboxDir: string;
}

function isStrictlyInsideDir(candidatePath: string, rootDir: string): boolean {
  const normRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir;
  const normCand = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(normRoot, normCand);
  if (rel === '' || rel === '..' || path.isAbsolute(rel)) return false;
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) return false;
  return true;
}

async function collectAllowedInboxRoots(ctx: ServerContext): Promise<AllowedInboxRoot[]> {
  const rawBases: string[] = [];
  const envAppDir = process.env.DOMIOS_APP_DIR?.trim();
  if (envAppDir) {
    rawBases.push(path.resolve(envAppDir));
  }
  rawBases.push(path.resolve(ctx.config.workspaceDir));

  const seenBases = new Set<string>();
  const roots: AllowedInboxRoot[] = [];

  for (const base of rawBases) {
    const key = process.platform === 'win32' ? base.toLowerCase() : base;
    if (seenBases.has(key)) continue;
    seenBases.add(key);

    const realBaseDir = await fs.realpath(base).catch(() => null);
    if (!realBaseDir) continue;

    const inboxCandidate = path.join(realBaseDir, INBOX_DIR_NAME);
    const inboxLstat = await fs.lstat(inboxCandidate).catch(() => null);
    if (!inboxLstat || !inboxLstat.isDirectory() || inboxLstat.isSymbolicLink()) continue;

    const realInboxDir = await fs.realpath(inboxCandidate).catch(() => null);
    if (!realInboxDir) continue;

    roots.push({
      inboxDir: path.join(base, INBOX_DIR_NAME),
      realBaseDir,
      realInboxDir,
    });
  }

  return roots;
}

type InboxResolution =
  | { ok: true; canonicalPath: string; entryPath: string }
  | { ok: false; code: 'path_not_allowed' | 'file_not_found' };

async function resolveAllowedInboxFile(ctx: ServerContext, rawPath: string): Promise<InboxResolution> {
  if (!rawPath || rawPath.includes('\0')) {
    return { ok: false, code: 'path_not_allowed' };
  }

  // Reject any explicit traversal segment immediately before touching the filesystem.
  if (rawPath.split(/[\\/]+/).includes('..')) {
    return { ok: false, code: 'path_not_allowed' };
  }

  // Reject Windows drive-relative paths like "C:foo.wav".
  if (!path.isAbsolute(rawPath) && /^[A-Za-z]:/.test(rawPath)) {
    return { ok: false, code: 'path_not_allowed' };
  }

  const roots = await collectAllowedInboxRoots(ctx);
  if (roots.length === 0) {
    return { ok: false, code: 'path_not_allowed' };
  }

  if (path.isAbsolute(rawPath)) {
    const resolved = path.resolve(rawPath);
    const matchedRoot = roots.find(
      (root) => isStrictlyInsideDir(resolved, root.inboxDir) || isStrictlyInsideDir(resolved, root.realInboxDir),
    );
    if (!matchedRoot) {
      return { ok: false, code: 'path_not_allowed' };
    }

    try {
      await fs.lstat(resolved);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: false, code: 'file_not_found' };
      }
      return { ok: false, code: 'path_not_allowed' };
    }

    const canonical = await fs.realpath(resolved).catch(() => null);
    if (!canonical || !isStrictlyInsideDir(canonical, matchedRoot.realInboxDir)) {
      return { ok: false, code: 'path_not_allowed' };
    }

    const stat = await fs.stat(canonical).catch(() => null);
    if (!stat || !stat.isFile()) {
      return { ok: false, code: 'path_not_allowed' };
    }

    return { ok: true, canonicalPath: canonical, entryPath: resolved };
  }

  const cleaned = rawPath.replace(/^(?:\.[\\/])+/, '');
  const hasInboxPrefix = /^\.domios-inbox[\\/]/.test(cleaned);
  let sawMissing = false;

  for (const root of roots) {
    const candidate = hasInboxPrefix
      ? path.resolve(root.realBaseDir, cleaned)
      : path.resolve(root.realInboxDir, cleaned);
    if (!isStrictlyInsideDir(candidate, root.realInboxDir)) {
      continue;
    }

    try {
      await fs.lstat(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        sawMissing = true;
        continue;
      }
      return { ok: false, code: 'path_not_allowed' };
    }

    const canonical = await fs.realpath(candidate).catch(() => null);
    if (!canonical || !isStrictlyInsideDir(canonical, root.realInboxDir)) {
      return { ok: false, code: 'path_not_allowed' };
    }

    const stat = await fs.stat(canonical).catch(() => null);
    if (!stat || !stat.isFile()) {
      return { ok: false, code: 'path_not_allowed' };
    }

    return { ok: true, canonicalPath: canonical, entryPath: candidate };
  }

  return { ok: false, code: sawMissing ? 'file_not_found' : 'path_not_allowed' };
}

function registerRoutes(api: Hono, ctx: ServerContext) {
  api.post('/projects/:slug/samples', async (c) => {
    const slug = c.req.param('slug');
    // Ensure project exists before processing upload.
    await ctx.store.get(slug);

    const contentType = c.req.header('content-type') || '';

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const fileEntry = form.get('file');
      if (!fileEntry || typeof fileEntry === 'string') {
        throw new BadRequestError('missing_file', 'Multipart upload must include a "file" field.');
      }
      const arrayBuf = await fileEntry.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      const nameField = form.get('name');
      const revField = form.get('expectedRevision');
      const actorField = form.get('actor');

      let actor: Actor = { kind: 'owner' };
      if (typeof actorField === 'string' && actorField.trim()) {
        try {
          actor = parseActor(JSON.parse(actorField), 'owner');
        } catch {
          actor = { kind: 'owner' };
        }
      }

      const expectedRevision =
        typeof revField === 'string' && revField.trim() !== '' && Number.isInteger(Number(revField))
          ? Number(revField)
          : undefined;

      const result = await importSampleAudio(ctx, slug, {
        bytes,
        originalName: fileEntry.name || 'sample.wav',
        displayName: typeof nameField === 'string' && nameField.trim() ? nameField.trim() : undefined,
        expectedRevision,
        actor,
      });
      return c.json(result, 201);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Sample import expects multipart/form-data or JSON { path }.');
    }

    if (typeof body.path !== 'string' || !body.path.trim()) {
      throw new BadRequestError('missing_path', 'JSON sample import requires a non-empty "path" field.');
    }
    const sourcePath = path.resolve(body.path);
    let fileBuf: Buffer;
    try {
      fileBuf = await fs.readFile(sourcePath);
    } catch (err) {
      throw new NotFoundError('file_not_found', `Audio file "${body.path}" could not be read: ${(err as Error).message}`);
    }

    const expectedRevision =
      typeof body.expectedRevision === 'number' && Number.isInteger(body.expectedRevision)
        ? body.expectedRevision
        : undefined;

    const result = await importSampleAudio(ctx, slug, {
      bytes: new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength),
      originalName: path.basename(sourcePath),
      displayName: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
      expectedRevision,
      ...(typeof body.expectedSha256 === 'string' ? { expectedSha256: body.expectedSha256 } : {}),
      actor: parseActor(body.actor, 'agent'),
    });
    return c.json(result, 201);
  });

  api.post('/projects/:slug/samples/import-inbox', async (c) => {
    const slug = c.req.param('slug');
    await ctx.store.get(slug);

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Inbox sample import expects JSON { path, name? }.');
    }

    if (typeof body.path !== 'string' || !body.path.trim()) {
      throw new BadRequestError('missing_path', 'Inbox sample import requires a non-empty "path" field.');
    }

    const resolved = await resolveAllowedInboxFile(ctx, body.path.trim());
    if (!resolved.ok) {
      if (resolved.code === 'file_not_found') {
        throw new NotFoundError('file_not_found', 'Dropped file could not be found in the app inbox.');
      }
      return c.json(
        {
          error: 'path_not_allowed',
          message: 'Dropped file path must resolve inside the app inbox.',
        },
        403,
      );
    }

    let fileBuf: Buffer;
    try {
      fileBuf = await fs.readFile(resolved.canonicalPath);
    } catch (err) {
      throw new NotFoundError('file_not_found', `Dropped file could not be read: ${(err as Error).message}`);
    }

    const rawName = typeof body.name === 'string' && body.name.trim() ? path.basename(body.name.trim()) : undefined;
    const inboxBasename = path.basename(resolved.canonicalPath);
    const originalName =
      rawName && path.extname(rawName) ? rawName : path.extname(inboxBasename) ? inboxBasename : rawName || inboxBasename;
    const expectedRevision = parseExpectedRevision(body.expectedRevision);

    const result = await importSampleAudio(ctx, slug, {
      bytes: new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength),
      originalName,
      displayName: rawName,
      expectedRevision,
      actor: parseActor(body.actor, 'owner'),
    });

    await fs.unlink(resolved.canonicalPath).catch(() => {});
    if (resolved.entryPath !== resolved.canonicalPath) {
      await fs.unlink(resolved.entryPath).catch(() => {});
    }

    return c.json(result, 201);
  });

  api.get('/projects/:slug/samples/:id/audio', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const doc = await ctx.store.get(slug);
    const sample = doc.samples.find((s) => s.id === id);
    if (!sample) {
      throw new NotFoundError('sample_not_found', `Sample "${id}" was not found.`);
    }

    const filePath = path.join(ctx.store.dir(slug), sample.file);
    try {
      return await serveWavFile(filePath, c.req.raw, { tag: etag(sample.sha256), cacheControl: 'public, max-age=3600' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundError('media_missing', `Media file for sample "${id}" was not found.`);
      throw error;
    }
  });

  api.get('/projects/:slug/samples/:id/peaks', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const pxRaw = c.req.query('px');
    const px = pxRaw ? Number(pxRaw) : 800;
    const clampedPx = Number.isFinite(px) ? Math.max(16, Math.min(8192, Math.floor(px))) : 800;

    const doc = await ctx.store.get(slug);
    const sample = doc.samples.find((s) => s.id === id);
    if (!sample) {
      throw new NotFoundError('sample_not_found', `Sample "${id}" was not found.`);
    }
    const filePath = path.join(ctx.store.dir(slug), sample.file);
    const cachePath = path.join(ctx.store.dir(slug), 'cache', 'analysis', `${encodeURIComponent(sample.sha256)}-peaks.json`);
    const levels = await getPeakPyramid(filePath, cachePath, sample.sha256);
    const peaks = levels.reduce((best, level) => Math.abs(level.length - clampedPx) < Math.abs(best.length - clampedPx) ? level : best);

    return c.json({
      sampleId: sample.id,
      px: peaks.length,
      durationSec: sample.durationSec,
      sampleRate: sample.sampleRate,
      channels: sample.channels,
      peaks,
    });
  });

  api.get('/projects/:slug/samples/:id/transients', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const sensRaw = c.req.query('sensitivity');
    const minGapRaw = c.req.query('minGapSec');
    const sensitivity = sensRaw !== undefined ? Number(sensRaw) : undefined;
    const minGapSec = minGapRaw !== undefined ? Number(minGapRaw) : undefined;

    const doc = await ctx.store.get(slug);
    const sample = doc.samples.find((s) => s.id === id);
    if (!sample) {
      throw new NotFoundError('sample_not_found', `Sample "${id}" was not found.`);
    }
    const filePath = path.join(ctx.store.dir(slug), sample.file);
    const onsets = await getTransients(filePath, sample.sha256, Number.isFinite(sensitivity) ? sensitivity : undefined, Number.isFinite(minGapSec) ? minGapSec : undefined);

    return c.json({
      sampleId: sample.id,
      onsets,
      count: onsets.length,
    });
  });

  // POST /projects/:slug/samples/from-render (CONTRACT §15.1)
  api.post('/projects/:slug/samples/from-render', async (c) => {
    const slug = c.req.param('slug');
    const doc = await ctx.store.get(slug);

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }

    const revRaw = body.revision ?? body.rev;
    let requestedRev: number | undefined;
    if (revRaw !== undefined && revRaw !== null) {
      const n = Number(revRaw);
      if (!Number.isInteger(n) || n < 0) {
        throw new BadRequestError('invalid_value', `Invalid revision "${String(revRaw)}"; expected a non-negative integer.`);
      }
      requestedRev = n;
    }

    let manifest = await readRenderManifestForSlug(ctx, slug, requestedRev);
    if (!manifest) {
      const msg =
        requestedRev !== undefined
          ? `Render for revision ${requestedRev} was not found; run "aus render" first.`
          : `No rendered audio exists for project "${slug}"; run "aus render" first.`;
      throw new NotFoundError('render_not_found', msg);
    }

    const stemArg = typeof body.stem === 'string' && body.stem.trim() ? body.stem.trim() : undefined;
    if (stemArg && ctx.services['render.ensureStems']) manifest = await ctx.services['render.ensureStems'](slug, manifest.revision);
    let targetRelPath = manifest.path;
    let silentStem = false;
    let resolvedStemName: string | undefined;
    if (stemArg) {
      const foundStem = manifest.stems.find((s) => s.name === stemArg || s.lane === stemArg);
      if (!foundStem) {
        const available = manifest.stems.map((s) => s.name).join(', ') || 'none';
        throw new NotFoundError(
          'stem_not_found',
          `Stem "${stemArg}" was not found in rendered revision ${manifest.revision} (available: ${available}).`,
        );
      }
      targetRelPath = foundStem.path;
      silentStem = foundStem.silent === true;
      resolvedStemName = foundStem.name;
    }

    let decoded: DecodedWav;
    if (silentStem) {
      const frames = Math.round(manifest.durationSec * manifest.sampleRate);
      decoded = { pcm: { sampleRate: manifest.sampleRate, channels: [new Float32Array(frames), new Float32Array(frames)] }, bitDepth: 16, audioFormat: 1, durationSec: manifest.durationSec, channels: 2, sampleRate: manifest.sampleRate };
    } else {
      const wavAbsPath = path.join(ctx.config.renderRoot, targetRelPath);
      let wavBuf: Buffer;
      try { wavBuf = await fs.readFile(wavAbsPath); }
      catch { throw new NotFoundError('render_not_found', `Rendered audio file "${targetRelPath}" is missing; run "aus render" to regenerate it.`); }
      decoded = await runMediaWorker<DecodedWav>({ kind: 'decode', bytes: new Uint8Array(wavBuf.buffer, wavBuf.byteOffset, wavBuf.byteLength) });
    }
    const tempo = await readSnapshotTempo(ctx, slug, manifest.revision, doc);

    const hasBars = body.bars !== undefined && body.bars !== null;
    const hasSec = body.sec !== undefined && body.sec !== null;
    if (!hasBars && !hasSec) {
      throw new BadRequestError('invalid_value', 'Specify either "bars" (a..b) or "sec" (a..b) to cut from a render.');
    }
    if (hasBars && hasSec) {
      throw new BadRequestError('invalid_value', 'Specify only one of "bars" or "sec", not both.');
    }

    let startSec: number;
    let endSec: number;
    let rangeLabel: string;
    const opRecord: { op: string; [param: string]: unknown } = { op: 'from-render' };

    if (hasBars) {
      try {
        const barsStr =
          typeof body.bars === 'string'
            ? body.bars
            : typeof body.bars === 'object' && body.bars !== null && 'startBar' in body.bars && 'endBar' in body.bars
              ? `${(body.bars as { startBar: number }).startBar}..${(body.bars as { endBar: number }).endBar}`
              : '';
        const parsed = parseBarsRangeToSec(barsStr, tempo.sig[0], tempo.bpm);
        startSec = parsed.startSec;
        endSec = parsed.endSec;
        rangeLabel = `bars-${parsed.startBar}-${parsed.endBar}`;
        opRecord.bars = `${parsed.startBar}..${parsed.endBar}`;
        opRecord.bpm = tempo.bpm;
        opRecord.sig = tempo.sig;
      } catch (err) {
        throw new BadRequestError('invalid_value', (err as Error).message);
      }
    } else {
      try {
        if (typeof body.sec === 'string') {
          const parsed = parseSecRange(body.sec);
          startSec = parsed.startSec;
          endSec = parsed.endSec;
        } else if (typeof body.sec === 'object' && body.sec !== null) {
          const s = body.sec as { startSec?: unknown; endSec?: unknown };
          startSec = Number(s.startSec);
          endSec = Number(s.endSec);
          if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
            throw new Error('Invalid sec range; startSec must be >= 0 and endSec > startSec.');
          }
        } else {
          throw new Error('Invalid sec range; expected "a..b" or { startSec, endSec }.');
        }
        rangeLabel = `${startSec.toFixed(2)}s-${endSec.toFixed(2)}s`;
      } catch (err) {
        throw new BadRequestError('invalid_value', (err as Error).message);
      }
    }

    if (startSec >= decoded.durationSec - 1e-6) {
      throw new BadRequestError(
        'out_of_range',
        `Requested start ${startSec.toFixed(3)}s exceeds rendered duration ${decoded.durationSec.toFixed(3)}s.`,
      );
    }
    if (endSec > decoded.durationSec + 0.05) {
      throw new BadRequestError(
        'out_of_range',
        `Requested end ${endSec.toFixed(3)}s exceeds rendered duration ${decoded.durationSec.toFixed(3)}s.`,
      );
    }
    const clampedEnd = Math.min(endSec, decoded.durationSec);
    opRecord.startSec = Math.round(startSec * 1_000_000) / 1_000_000;
    opRecord.endSec = Math.round(clampedEnd * 1_000_000) / 1_000_000;

    let cutPcm: Pcm;
    try {
      cutPcm = await runMediaWorker<Pcm>({ kind: 'crop', pcm: decoded.pcm, startSec, endSec: clampedEnd });
    } catch (err) {
      throw new BadRequestError('out_of_range', (err as Error).message);
    }

    const defaultName = `render-r${manifest.revision}${resolvedStemName ? `-${resolvedStemName}` : ''}-${rangeLabel}`;
    const displayName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : defaultName;

    const result = await storeDerivedSample(ctx, slug, {
      pcm: cutPcm,
      name: displayName,
      derivedFrom: {
        source: {
          render: {
            revision: manifest.revision,
            ...(resolvedStemName ? { stem: resolvedStemName } : {}),
          },
        },
        ops: [opRecord],
      },
      expectedRevision: parseExpectedRevision(body.expectedRevision),
      actor: parseActor(body.actor, 'agent'),
      dryRun: Boolean(body.dryRun),
    });

    return c.json(result, result.dryRun ? 200 : 201);
  });

  // POST /projects/:slug/samples/:id/crop (CONTRACT §15.1)
  api.post('/projects/:slug/samples/:id/crop', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const doc = await ctx.store.get(slug);
    const sample = doc.samples.find((s) => s.id === id);
    if (!sample) {
      throw new NotFoundError('sample_not_found', `Sample "${id}" was not found.`);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }

    let startSec: number;
    let endSec: number;
    if (typeof body.sec === 'string') {
      try {
        const parsed = parseSecRange(body.sec);
        startSec = parsed.startSec;
        endSec = parsed.endSec;
      } catch (err) {
        throw new BadRequestError('invalid_value', (err as Error).message);
      }
    } else {
      startSec = Number(body.startSec);
      endSec = Number(body.endSec);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
        throw new BadRequestError('invalid_value', 'Crop requires valid startSec >= 0 and endSec > startSec.');
      }
    }

    if (endSec > sample.durationSec + 1e-4) {
      throw new BadRequestError(
        'out_of_range',
        `Crop range ${startSec.toFixed(3)}..${endSec.toFixed(3)}s exceeds sample duration ${sample.durationSec.toFixed(3)}s.`,
      );
    }

    const filePath = path.join(ctx.store.dir(slug), sample.file);
    const pcm = await loadPcmAsync(filePath, sample.sha256);
    const clampedEnd = Math.min(endSec, sample.durationSec);
    let cropped: Pcm;
    try {
      cropped = await runMediaWorker<Pcm>({ kind: 'crop', pcm, startSec, endSec: clampedEnd });
    } catch (err) {
      throw new BadRequestError('out_of_range', (err as Error).message);
    }

    const defaultName = `${sample.name} (${startSec.toFixed(2)}s..${clampedEnd.toFixed(2)}s)`;
    const displayName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : defaultName;

    const result = await storeDerivedSample(ctx, slug, {
      pcm: cropped,
      name: displayName,
      derivedFrom: {
        source: { sampleId: sample.id },
        ops: [{ op: 'crop', startSec, endSec: clampedEnd }],
      },
      rootNote: sample.rootNote,
      expectedRevision: parseExpectedRevision(body.expectedRevision),
      actor: parseActor(body.actor, 'agent'),
      dryRun: Boolean(body.dryRun),
    });

    return c.json(result, result.dryRun ? 200 : 201);
  });

  // POST /projects/:slug/samples/:id/process (CONTRACT §15.1)
  api.post('/projects/:slug/samples/:id/process', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const doc = await ctx.store.get(slug);
    const sample = doc.samples.find((s) => s.id === id);
    if (!sample) {
      throw new NotFoundError('sample_not_found', `Sample "${id}" was not found.`);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }

    const procOpts: ProcessOptions = {};
    if (body.crop !== undefined && body.crop !== null) {
      if (typeof body.crop === 'string') {
        try {
          procOpts.crop = parseSecRange(body.crop);
        } catch (err) {
          throw new BadRequestError('invalid_value', (err as Error).message);
        }
      } else if (typeof body.crop === 'object') {
        const cr = body.crop as { startSec?: unknown; endSec?: unknown };
        const startSec = Number(cr.startSec);
        const endSec = Number(cr.endSec);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
          throw new BadRequestError('invalid_value', 'Crop requires valid startSec >= 0 and endSec > startSec.');
        }
        procOpts.crop = { startSec, endSec };
      } else {
        throw new BadRequestError('invalid_value', 'Invalid crop parameter.');
      }
    }

    const numField = (key: string): number | undefined => {
      const v = body[key];
      if (v === undefined || v === null) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n)) {
        throw new BadRequestError('invalid_value', `Parameter "${key}" must be a finite number.`);
      }
      return n;
    };

    procOpts.trimSilenceDb = numField('trimSilenceDb');
    if (body.reverse === true) procOpts.reverse = true;
    procOpts.pitchSemitones = numField('pitchSemitones');
    procOpts.stretchRatio = numField('stretchRatio');
    procOpts.gainDb = numField('gainDb');
    procOpts.normalizeDbfs = numField('normalizeDbfs');
    procOpts.fadeInMs = numField('fadeInMs');
    procOpts.fadeOutMs = numField('fadeOutMs');
    if (body.mono === true) procOpts.mono = true;

    const filePath = path.join(ctx.store.dir(slug), sample.file);
    const pcm = await loadPcmAsync(filePath, sample.sha256);

    let processed;
    try {
      processed = await runMediaWorker<ProcessResult>({ kind: 'process', pcm, options: procOpts });
    } catch (err) {
      throw new BadRequestError('invalid_value', (err as Error).message);
    }

    if (processed.ops.length === 0) {
      throw new BadRequestError('invalid_value', 'Specify at least one sample processing option.');
    }

    const defaultName = `${sample.name} (${processed.ops.map((o) => o.op).join('+')})`;
    const displayName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : defaultName;

    const result = await storeDerivedSample(ctx, slug, {
      pcm: processed.pcm,
      name: displayName,
      derivedFrom: {
        source: { sampleId: sample.id },
        ops: processed.ops,
      },
      rootNote: sample.rootNote,
      expectedRevision: parseExpectedRevision(body.expectedRevision),
      actor: parseActor(body.actor, 'agent'),
      dryRun: Boolean(body.dryRun),
    });

    return c.json(result, result.dryRun ? 200 : 201);
  });

  // POST /projects/:slug/samples/:id/slices/export (CONTRACT §15.1)
  api.post('/projects/:slug/samples/:id/slices/export', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const doc = await ctx.store.get(slug);
    const sample = doc.samples.find((s) => s.id === id);
    if (!sample) {
      throw new NotFoundError('sample_not_found', `Sample "${id}" was not found.`);
    }

    let body: Record<string, unknown> = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }

    let targetSlices: Slice[];
    if (Array.isArray(body.sliceIds) && body.sliceIds.length > 0) {
      targetSlices = [];
      for (const rawId of body.sliceIds) {
        const slId = String(rawId).trim();
        const found = sample.slices.find((sl) => sl.id === slId);
        if (!found) {
          throw new NotFoundError('slice_not_found', `Slice "${slId}" was not found on sample "${sample.id}".`);
        }
        targetSlices.push(found);
      }
    } else {
      targetSlices = [...sample.slices];
    }

    if (targetSlices.length === 0) {
      throw new BadRequestError('no_slices', `Sample "${sample.id}" has no slices to export.`);
    }

    const dryRun = Boolean(body.dryRun);
    const filePath = path.join(ctx.store.dir(slug), sample.file);
    const pcm = await loadPcmAsync(filePath, sample.sha256);

    const addOps: Array<Record<string, unknown>> = [];
    for (const sl of targetSlices) {
      const cut = await runMediaWorker<Pcm>({ kind: 'slice', pcm, startSec: sl.startSec, endSec: sl.endSec, gainDb: sl.gainDb });
      const media = await persistPcmMedia(ctx, slug, cut, dryRun);
      const exportName = sl.name ? `${sample.name} - ${sl.name}` : `${sample.name} - ${sl.id}`;
      addOps.push({
        op: 'sample.add',
        name: exportName,
        file: media.relFile,
        sha256: media.sha256,
        durationSec: media.durationSec,
        sampleRate: media.sampleRate,
        channels: media.channels,
        derivedFrom: {
          source: { sampleId: sample.id, sliceId: sl.id },
          ops: [
            {
              op: 'slice.export',
              startSec: sl.startSec,
              endSec: sl.endSec,
              ...(sl.gainDb !== undefined ? { gainDb: sl.gainDb } : {}),
            },
          ],
        },
      });
    }

    const opResult = await ctx.store.applyOps(slug, {
      expectedRevision: parseExpectedRevision(body.expectedRevision) ?? doc.revision,
      actor: parseActor(body.actor, 'agent'),
      dryRun,
      ops: addOps as Array<{ op: string; [k: string]: unknown }>,
    });

    let exportedSamples: Sample[] = [];
    if (!dryRun) {
      const updatedDoc = await ctx.store.get(slug);
      const addedIds = new Set(opResult.diff.added);
      exportedSamples = updatedDoc.samples.filter((s) => addedIds.has(s.id));
    } else {
      exportedSamples = addOps.map((o, idx) => ({
        id: opResult.newIds[`+${idx}`] ?? `+${idx}`,
        name: String(o.name),
        file: String(o.file),
        sha256: String(o.sha256),
        durationSec: Number(o.durationSec),
        sampleRate: Number(o.sampleRate),
        channels: Number(o.channels),
        slices: [],
        tags: [],
        derivedFrom: o.derivedFrom as Sample['derivedFrom'],
      }));
    }

    return c.json(
      {
        samples: exportedSamples,
        revision: opResult.revision,
        entryId: opResult.entryId,
        dryRun: opResult.dryRun,
      },
      dryRun ? 200 : 201,
    );
  });

  // POST /projects/:slug/library/defaults (CONTRACT §15.2)
  api.post('/projects/:slug/library/defaults', async (c) => {
    const slug = c.req.param('slug');
    const doc = await ctx.store.get(slug);

    const createVoice = ctx.services['synth.createVoice'];
    if (!createVoice) {
      return c.json(
        {
          error: 'service_unavailable',
          service: 'synth.createVoice',
          message: 'Audio engine not available in this build.',
        },
        503,
      );
    }

    let body: Record<string, unknown> = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }

    const kitFlag = body.kit === true;
    const oneshotsFlag = body.oneshots === true;
    const includeKit = kitFlag || (!kitFlag && !oneshotsFlag);
    const includeOneshots = oneshotsFlag || (!kitFlag && !oneshotsFlag);
    const dryRun = Boolean(body.dryRun);
    const sampleRate = doc.sampleRate || ctx.config.sampleRate || 48000;

    const rendered = renderDefaultOneShots(createVoice, sampleRate, {
      kit: includeKit,
      oneshots: includeOneshots,
    });

    const opsBatch: Array<Record<string, unknown>> = [];
    const gmMapPlaceholders: Record<string, { slice: string }> = {};

    for (const item of rendered) {
      const media = await persistPcmMedia(ctx, slug, item.pcm, dryRun);
      const placeholder = `+def_${item.spec.key.replace(/[^a-z0-9]/gi, '_')}`;
      opsBatch.push({
        op: 'sample.add',
        id: placeholder,
        name: item.spec.name,
        file: media.relFile,
        sha256: media.sha256,
        durationSec: media.durationSec,
        sampleRate: media.sampleRate,
        channels: media.channels,
        ...(item.spec.rootNote !== undefined ? { rootNote: item.spec.rootNote } : {}),
        tags: item.spec.tags,
      });
      if (item.spec.gmNote) {
        gmMapPlaceholders[item.spec.gmNote] = { slice: placeholder };
      }
    }

    let kitOpIndex: number | null = null;
    if (includeKit && Object.keys(gmMapPlaceholders).length > 0) {
      kitOpIndex = opsBatch.length;
      const firstDrumSample = Object.values(gmMapPlaceholders)[0].slice;
      opsBatch.push({
        op: 'instrument.add',
        name: 'Basic kit',
        engine: 'sampler',
        params: {
          sample: firstDrumSample,
          map: gmMapPlaceholders,
        },
      });
    }

    const opResult = await ctx.store.applyOps(slug, {
      expectedRevision: parseExpectedRevision(body.expectedRevision) ?? doc.revision,
      actor: parseActor(body.actor, 'agent'),
      dryRun,
      ops: opsBatch as Array<{ op: string; [k: string]: unknown }>,
    });

    let addedSamples: Sample[] = [];
    let kitInstrument: unknown = null;

    if (!dryRun) {
      const updatedDoc = await ctx.store.get(slug);
      const addedSet = new Set(opResult.diff.added);
      addedSamples = updatedDoc.samples.filter((s) => addedSet.has(s.id));
      const kitId =
        kitOpIndex !== null
          ? opResult.newIds[`+${kitOpIndex}`] ?? opResult.diff.added.find((id) => id.startsWith('ins'))
          : undefined;
      kitInstrument = kitId ? updatedDoc.instruments.find((i) => i.id === kitId) ?? null : null;
    } else {
      addedSamples = opsBatch
        .filter((o) => o.op === 'sample.add')
        .map((o) => ({
          id: opResult.newIds[String(o.id)] ?? String(o.id),
          name: String(o.name),
          file: String(o.file),
          sha256: String(o.sha256),
          durationSec: Number(o.durationSec),
          sampleRate: Number(o.sampleRate),
          channels: Number(o.channels),
          ...(typeof o.rootNote === 'number' ? { rootNote: o.rootNote } : {}),
          slices: [],
          tags: Array.isArray(o.tags) ? (o.tags as string[]) : [],
        }));
      if (kitOpIndex !== null) {
        const resolvedMap: Record<string, { slice: string }> = {};
        for (const [k, v] of Object.entries(gmMapPlaceholders)) {
          resolvedMap[k] = { slice: opResult.newIds[v.slice] ?? v.slice };
        }
        kitInstrument = {
          id: opResult.newIds[`+${kitOpIndex}`] ?? `+${kitOpIndex}`,
          name: 'Basic kit',
          engine: 'sampler',
          params: { map: resolvedMap },
        };
      }
    }

    return c.json(
      {
        samples: addedSamples,
        kit: kitInstrument,
        revision: opResult.revision,
        entryId: opResult.entryId,
        dryRun: opResult.dryRun,
      },
      dryRun ? 200 : 201,
    );
  });
}

const libraryModule: DomainModule = {
  id: 'library',
  ops,
  routes: registerRoutes,
  init(ctx) {
    ctx.services['library.prepareOps'] = async (doc, request) => {
      const added = new Map<string, { file: string; sha256: string }>();
      const prepared = new Map<number, unknown>();
      for (let index = 0; index < request.ops.length; index += 1) {
        const op = request.ops[index];
        if (op.op === 'sample.add') {
          const parsed = sampleAddSchema.safeParse(op);
          if (parsed.success) added.set(parsed.data.id?.startsWith('+') ? parsed.data.id : `+${index}`, parsed.data);
        }
        if (op.op !== 'slice.auto' || op.onsets !== undefined) continue;
        const parsed = sliceAutoSchema.safeParse(op);
        if (!parsed.success) continue;
        const sample = doc.samples.find((s) => s.id === parsed.data.sampleId) ?? added.get(parsed.data.sampleId);
        if (!sample) continue;
        const file = path.join(ctx.store.dir(doc.slug), sample.file);
        try {
          const onsets = await getTransients(file, sample.sha256, parsed.data.sensitivity, parsed.data.minGapSec);
          prepared.set(index, { sha256: sample.sha256, onsets });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
      }
      return prepared;
    };
    ctx.services['library.pcm'] = async (project: string, sampleId: string, sliceId?: string): Promise<Pcm> => {
      const doc = await ctx.store.get(project);
      const sample = doc.samples.find((s) => s.id === sampleId);
      if (!sample) {
        throw new NotFoundError('sample_not_found', `Sample "${sampleId}" was not found in project "${project}".`);
      }
      const filePath = path.join(ctx.store.dir(project), sample.file);
      const pcm = await loadPcmAsync(filePath, sample.sha256);

      if (sliceId) {
        const slice = sample.slices.find((sl) => sl.id === sliceId);
        if (!slice) {
          throw new NotFoundError('slice_not_found', `Slice "${sliceId}" was not found on sample "${sampleId}".`);
        }
        return runMediaWorker<Pcm>({ kind: 'slice', pcm, startSec: slice.startSec, endSec: slice.endSec });
      }
      return runMediaWorker<Pcm>({ kind: 'clone', pcm });
    };
  },
};

export default libraryModule;

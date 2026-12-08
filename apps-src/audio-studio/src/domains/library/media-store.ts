import { execFile } from 'node:child_process';
import { LRUCache } from 'lru-cache';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BadRequestError } from '../../../server/ops-engine';
import { atomicWriteFile } from '../../../server/store';
import { resolveFfmpeg } from '../../../server/tools';
import type { Actor, Pcm, Sample, ServerContext } from '../../shared/contract';
import { runMediaWorker } from './media-jobs';
import { isWavBytes, type DecodedWav } from './core/wav';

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
type PeakPyramid = Array<Array<[number, number]>>;
const peakFlights = new Map<string, { cachePath: string; promise: Promise<PeakPyramid> }>();

export async function getPeakPyramid(filePath: string, cachePath: string, sha256: string): Promise<PeakPyramid> {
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
export function getTransients(file: string, sha256: string, sensitivity?: number, minGapSec?: number): Promise<number[]> {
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

export async function loadPcmAsync(filePath: string, sha256: string): Promise<Pcm> {
  const cached = pcmCache.get(sha256);
  if (cached) return cached;
  const decoded = await runMediaWorker<DecodedWav>({ kind: 'decode', file: filePath });
  return cachePcm(sha256, decoded.pcm);
}

export async function importSampleAudio(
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

export async function persistPcmMedia(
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

export async function storeDerivedSample(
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

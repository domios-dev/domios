import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type {
  Actor,
  DomainModule,
  EngineDef,
  Pcm,
  ProjectDoc,
  Sample,
  ServerContext,
  Slice,
} from '../../shared/contract';
import { runMediaWorker } from '../library/media-jobs';
import {
  formatAnalysisText,
  formatReadonlyRefusalHuman,
  isAnalysisText,
  parseTimeRange,
  readonlyFormRefusal,
} from './core/analysis-text';
import {
  SPEC_DEFAULT_HEIGHT,
  SPEC_DEFAULT_WIDTH,
} from './core/draw-spectrogram';
import {
  WAVE_DEFAULT_HEIGHT,
  WAVE_DEFAULT_WIDTH,
} from './core/draw-waveform';
import {
  evaluateFitError,
  fitInstrument,
  type FitEngineChoice,
} from './core/fit/index';
import type { AnalysisDetail, AnalysisResult, TimeRange } from './core/types';

export { isAnalysisText, readonlyFormRefusal, formatReadonlyRefusalHuman };

// ---------- Helpers ----------

class HttpError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409 | 503,
    public readonly body: Record<string, unknown>,
  ) {
    super(String(body.message ?? body.error ?? 'error'));
  }
}

function parseSampleRef(
  rawId: string,
  querySliceId?: string,
): { sampleId: string; sliceId?: string } {
  const colonIdx = rawId.indexOf(':');
  if (colonIdx !== -1) {
    const sampleId = rawId.slice(0, colonIdx);
    const sliceId = rawId.slice(colonIdx + 1) || undefined;
    return { sampleId, sliceId: querySliceId ?? sliceId };
  }
  return { sampleId: rawId, sliceId: querySliceId || undefined };
}

function findSampleAndSlice(
  doc: ProjectDoc,
  sampleId: string,
  sliceId?: string,
): { sample: Sample; slice?: Slice } {
  const sample = doc.samples.find((s) => s.id === sampleId);
  if (!sample) {
    throw new HttpError(404, {
      error: 'unknown_ref',
      id: sampleId,
      message: `Sample ${sampleId} not found`,
    });
  }
  if (sliceId) {
    const slice = sample.slices.find((sl) => sl.id === sliceId);
    if (!slice) {
      throw new HttpError(404, {
        error: 'unknown_ref',
        id: sliceId,
        message: `Slice ${sliceId} not found on sample ${sampleId}`,
      });
    }
    return { sample, slice };
  }
  return { sample };
}

function toPosixRelative(fromDir: string, targetPath: string): string {
  const rel = path.relative(fromDir, targetPath).replace(/\\/g, '/');
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return targetPath.replace(/\\/g, '/');
}

function rangeCacheToken(range?: TimeRange): string {
  if (!range) return '';
  return `r${range.startSec.toFixed(6)}-${range.endSec.toFixed(6)}`;
}

function normalizePcmRange(pcm: Pcm, range: TimeRange): TimeRange {
  const frameCount = pcm.channels[0]?.length ?? 0;
  const fullDur = pcm.sampleRate > 0 ? frameCount / pcm.sampleRate : 0;
  if (fullDur <= 0 || range.startSec >= fullDur) {
    throw new HttpError(400, {
      error: 'out_of_range',
      message: `Range ${range.startSec.toFixed(3)}s..${range.endSec.toFixed(3)}s is outside audio duration ${fullDur.toFixed(3)}s`,
    });
  }
  const startSec = Math.max(0, range.startSec);
  const endSec = Math.min(fullDur, range.endSec);
  if (endSec <= startSec) {
    throw new HttpError(400, {
      error: 'out_of_range',
      message: `Range ${range.startSec.toFixed(3)}s..${range.endSec.toFixed(3)}s is empty within audio duration ${fullDur.toFixed(3)}s`,
    });
  }
  return { startSec, endSec };
}

function slicePcmToRange(pcm: Pcm, range: TimeRange): { pcm: Pcm; range: TimeRange } {
  const norm = normalizePcmRange(pcm, range);
  const frameCount = pcm.channels[0]?.length ?? 0;
  const sIdx = Math.floor(norm.startSec * pcm.sampleRate);
  const eIdx = Math.min(frameCount, Math.ceil(norm.endSec * pcm.sampleRate));
  return {
    pcm: {
      sampleRate: pcm.sampleRate,
      channels: pcm.channels.map((ch) => ch.subarray(sIdx, eIdx)),
    },
    range: norm,
  };
}

function cacheFilePath(
  ctx: ServerContext,
  slug: string,
  sha256: string,
  slice?: Slice,
  range?: TimeRange,
): string {
  const parts = [sha256, slice ? `${slice.id}-${slice.startSec}-${slice.endSec}` : 'full'];
  if (range) parts.push(rangeCacheToken(range));
  const key = `${parts.join('-')}.json`;
  return path.join(ctx.store.dir(slug), 'cache', 'analysis', key);
}

function imageFilePath(
  ctx: ServerContext,
  slug: string,
  sampleId: string,
  sliceId: string | undefined,
  kind: 'spectrogram' | 'waveform',
  range?: TimeRange,
): string {
  const parts = [sampleId];
  if (sliceId) parts.push(sliceId);
  if (range) parts.push(rangeCacheToken(range));
  const base = parts.join('.');
  return path.join(ctx.config.renderRoot, slug, 'images', `${base}.${kind}.png`);
}

function imageRelPath(
  ctx: ServerContext,
  slug: string,
  sampleId: string,
  sliceId: string | undefined,
  kind: 'spectrogram' | 'waveform',
  range?: TimeRange,
): string {
  const abs = imageFilePath(ctx, slug, sampleId, sliceId, kind, range);
  return toPosixRelative(ctx.config.workspaceDir, abs);
}

async function atomicWriteFile(filePath: string, data: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, data);
  await rename(tmpPath, filePath);
}

async function readCachedAnalysis(filePath: string): Promise<AnalysisResult | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as AnalysisResult;
    if (parsed && parsed.schema === 'aus.analysis/1') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function loadSamplePcm(
  ctx: ServerContext,
  slug: string,
  sampleId: string,
  sliceId?: string,
): Promise<Pcm> {
  const pcmLoader = ctx.services['library.pcm'];
  if (!pcmLoader) {
    throw new HttpError(503, {
      error: 'service_unavailable',
      service: 'library.pcm',
      message: 'Library PCM service is unavailable',
    });
  }
  return pcmLoader(slug, sampleId, sliceId);
}

async function renderAndSavePng(
  ctx: ServerContext,
  slug: string,
  sampleId: string,
  sliceId: string | undefined,
  kind: 'spectrogram' | 'waveform',
  pcm: Pcm,
  width?: number,
  height?: number,
  range?: TimeRange,
): Promise<Uint8Array> {
  const bytes = await runMediaWorker<Uint8Array>({ kind: 'image', imageKind: kind, pcm, width, height });

  const outPath = imageFilePath(ctx, slug, sampleId, sliceId, kind, range);
  await atomicWriteFile(outPath, bytes);
  return bytes;
}

export async function runOrLoadAnalysis(
  ctx: ServerContext,
  slug: string,
  sampleId: string,
  sliceId?: string,
  opts: { refresh?: boolean; range?: TimeRange } = {},
): Promise<{
  analysisId: string;
  json: AnalysisResult;
  text: string;
}> {
  const doc = await ctx.store.get(slug);
  const { sample, slice } = findSampleAndSlice(doc, sampleId, sliceId);
  const requestedRange = opts.range;

  // Clamp requested range against known sample/slice duration for deterministic cache lookup
  const nominalDur = slice ? Math.max(0, slice.endSec - slice.startSec) : sample.durationSec;
  let lookupRange = requestedRange;
  if (requestedRange && nominalDur > 0) {
    if (requestedRange.startSec >= nominalDur) {
      throw new HttpError(400, {
        error: 'out_of_range',
        message: `Range ${requestedRange.startSec.toFixed(3)}s..${requestedRange.endSec.toFixed(3)}s is outside audio duration ${nominalDur.toFixed(3)}s`,
      });
    }
    lookupRange = {
      startSec: Math.max(0, requestedRange.startSec),
      endSec: Math.min(nominalDur, requestedRange.endSec),
    };
  }

  const cPath = cacheFilePath(ctx, slug, sample.sha256, slice, lookupRange);
  const specRel = imageRelPath(ctx, slug, sampleId, sliceId, 'spectrogram', lookupRange);
  const waveRel = imageRelPath(ctx, slug, sampleId, sliceId, 'waveform', lookupRange);

  if (!opts.refresh) {
    const cached = await readCachedAnalysis(cPath);
    if (cached) {
      // Ensure cached image paths reflect current config
      cached.images = { spectrogram: specRel, waveform: waveRel };
      return {
        analysisId: cached.analysisId,
        json: cached,
        text: formatAnalysisText(cached),
      };
    }
  }

  const pcm = await loadSamplePcm(ctx, slug, sampleId, sliceId);
  const effectiveRange = requestedRange ? normalizePcmRange(pcm, requestedRange) : undefined;
  const effectiveCachePath = cacheFilePath(ctx, slug, sample.sha256, slice, effectiveRange);
  const effectiveSpecRel = imageRelPath(ctx, slug, sampleId, sliceId, 'spectrogram', effectiveRange);
  const effectiveWaveRel = imageRelPath(ctx, slug, sampleId, sliceId, 'waveform', effectiveRange);
  const labelName = slice?.name ? `${sample.name}:${slice.name}` : sample.name;

  const identity = createHash('sha256').update(`${sample.sha256}:${slice?.startSec ?? ''}:${slice?.endSec ?? ''}:${effectiveRange ? `${effectiveRange.startSec}:${effectiveRange.endSec}` : ''}`).digest('hex');
  const analysisId = `ana${BigInt(`0x${identity}`).toString(10)}`;

  const result = await runMediaWorker<AnalysisResult>({ kind: 'analysis', pcm, analysisOptions: {
    analysisId,
    sampleId,
    sliceId,
    name: labelName,
    ...(effectiveRange ? { range: effectiveRange } : {}),
    images: {
      spectrogram: effectiveSpecRel,
      waveform: effectiveWaveRel,
    },
  } });

  await atomicWriteFile(effectiveCachePath, JSON.stringify(result, null, 2));

  // Generate default PNGs for the exact analysed window so paths listed in `images:` exist on disk
  const pngPcm = effectiveRange ? slicePcmToRange(pcm, effectiveRange).pcm : pcm;
  await Promise.all([
    renderAndSavePng(ctx, slug, sampleId, sliceId, 'spectrogram', pngPcm, undefined, undefined, effectiveRange),
    renderAndSavePng(ctx, slug, sampleId, sliceId, 'waveform', pngPcm, undefined, undefined, effectiveRange),
  ]);

  ctx.events.emit({
    type: 'analysis_done',
    project: slug,
    sampleId,
    analysisId,
  });

  return {
    analysisId,
    json: result,
    text: formatAnalysisText(result),
  };
}

// ---------- Routes ----------

const FitRequestSchema = z.object({
  sampleId: z.string().min(1),
  sliceId: z.string().min(1).optional(),
  range: z
    .union([
      z.string().min(1),
      z.object({
        startSec: z.number().nonnegative(),
        endSec: z.number().positive(),
      }),
    ])
    .optional(),
  engine: z
    .enum(['auto', 'additive', 'wavetable', 'fm', 'subtractive', 'sampler'])
    .default('auto'),
  name: z.string().min(1).optional(),
  dryRun: z.boolean().optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  actor: z
    .object({
      kind: z.enum(['agent', 'owner', 'system']),
      tab: z.string().optional(),
      task: z.string().optional(),
      label: z.string().optional(),
    })
    .optional(),
});

function parseOptionalRangeQuery(rangeRaw: string | undefined): TimeRange | undefined {
  if (!rangeRaw) return undefined;
  const parsed = parseTimeRange(rangeRaw);
  if (!parsed) {
    throw new HttpError(400, {
      error: 'invalid_value',
      message: `Invalid range "${rangeRaw}"; expected <start>..<end> in seconds`,
    });
  }
  return parsed;
}

function parseIntQuery(val: string | undefined, lo: number, hi: number): number | undefined {
  if (!val) return undefined;
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function registerRoutes(api: Hono, ctx: ServerContext): void {
  const handleErr = (c: Context, err: unknown) => {
    if (err instanceof HttpError) {
      return c.json(err.body, err.status);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/not found/i.test(msg)) {
      return c.json({ error: 'unknown_id', message: msg }, 404);
    }
    return c.json({ error: 'internal_error', message: msg }, 500);
  };

  // GET /projects/:slug/samples/:id/analysis.txt
  api.get('/projects/:slug/samples/:id/analysis.txt', async (c) => {
    try {
      const slug = c.req.param('slug');
      const { sampleId, sliceId } = parseSampleRef(c.req.param('id'), c.req.query('slice'));
      const detailRaw = c.req.query('detail') ?? 'standard';
      if (detailRaw !== 'summary' && detailRaw !== 'standard' && detailRaw !== 'full') {
        return c.json(
          {
            error: 'invalid_value',
            message: `Invalid detail "${detailRaw}"; expected summary, standard, or full`,
          },
          400,
        );
      }
      const detail: AnalysisDetail = detailRaw;

      const range = parseOptionalRangeQuery(c.req.query('range'));

      const maxLines = parseIntQuery(c.req.query('max_lines'), 1, 10000);
      const maxChars = parseIntQuery(c.req.query('max_chars'), 64, 1_000_000);
      const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';

      const { json } = await runOrLoadAnalysis(ctx, slug, sampleId, sliceId, { refresh, range });
      const text = formatAnalysisText(json, { detail, maxLines, maxChars });
      return c.text(text, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // GET /projects/:slug/samples/:id/analysis.json
  api.get('/projects/:slug/samples/:id/analysis.json', async (c) => {
    try {
      const slug = c.req.param('slug');
      const { sampleId, sliceId } = parseSampleRef(c.req.param('id'), c.req.query('slice'));
      const range = parseOptionalRangeQuery(c.req.query('range'));
      const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
      const { json } = await runOrLoadAnalysis(ctx, slug, sampleId, sliceId, { refresh, range });
      return c.json(json, 200);
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // GET /projects/:slug/samples/:id/spectrogram.png
  api.get('/projects/:slug/samples/:id/spectrogram.png', async (c) => {
    try {
      const slug = c.req.param('slug');
      const { sampleId, sliceId } = parseSampleRef(c.req.param('id'), c.req.query('slice'));
      const range = parseOptionalRangeQuery(c.req.query('range'));
      const doc = await ctx.store.get(slug);
      findSampleAndSlice(doc, sampleId, sliceId);
      const w = parseIntQuery(c.req.query('w'), 32, 4096) ?? SPEC_DEFAULT_WIDTH;
      const h = parseIntQuery(c.req.query('h'), 32, 2048) ?? SPEC_DEFAULT_HEIGHT;
      const fullPcm = await loadSamplePcm(ctx, slug, sampleId, sliceId);
      const sliced = range ? slicePcmToRange(fullPcm, range) : { pcm: fullPcm, range: undefined };
      const pngBytes = await renderAndSavePng(
        ctx,
        slug,
        sampleId,
        sliceId,
        'spectrogram',
        sliced.pcm,
        w,
        h,
        sliced.range,
      );
      return new Response(new Uint8Array(pngBytes), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' },
      });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // GET /projects/:slug/samples/:id/waveform.png
  api.get('/projects/:slug/samples/:id/waveform.png', async (c) => {
    try {
      const slug = c.req.param('slug');
      const { sampleId, sliceId } = parseSampleRef(c.req.param('id'), c.req.query('slice'));
      const range = parseOptionalRangeQuery(c.req.query('range'));
      const doc = await ctx.store.get(slug);
      findSampleAndSlice(doc, sampleId, sliceId);
      const w = parseIntQuery(c.req.query('w'), 32, 4096) ?? WAVE_DEFAULT_WIDTH;
      const h = parseIntQuery(c.req.query('h'), 32, 2048) ?? WAVE_DEFAULT_HEIGHT;
      const fullPcm = await loadSamplePcm(ctx, slug, sampleId, sliceId);
      const sliced = range ? slicePcmToRange(fullPcm, range) : { pcm: fullPcm, range: undefined };
      const pngBytes = await renderAndSavePng(
        ctx,
        slug,
        sampleId,
        sliceId,
        'waveform',
        sliced.pcm,
        w,
        h,
        sliced.range,
      );
      return new Response(new Uint8Array(pngBytes), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' },
      });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // POST /projects/:slug/analysis/fit
  api.post('/projects/:slug/analysis/fit', async (c) => {
    try {
      const slug = c.req.param('slug');
      const rawBody = await c.req.json().catch(() => null);
      const parsed = FitRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_value',
            message: parsed.error.issues.map((i) => i.message).join('; '),
          },
          400,
        );
      }

      const {
        sampleId: rawSampleId,
        sliceId: bodySliceId,
        range: rawRange,
        engine,
        name,
        dryRun,
        expectedRevision,
      } = parsed.data;
      const { sampleId, sliceId } = parseSampleRef(rawSampleId, bodySliceId);

      let range: TimeRange | undefined;
      if (typeof rawRange === 'string') {
        range = parseOptionalRangeQuery(rawRange);
      } else if (rawRange && typeof rawRange === 'object') {
        if (rawRange.endSec <= rawRange.startSec) {
          throw new HttpError(400, {
            error: 'invalid_value',
            message: `Invalid range ${rawRange.startSec}..${rawRange.endSec}; endSec must exceed startSec`,
          });
        }
        range = { startSec: rawRange.startSec, endSec: rawRange.endSec };
      }

      const { json: analysis } = await runOrLoadAnalysis(ctx, slug, sampleId, sliceId, { range });
      const targetEngine = engine === 'auto' ? analysis.suggest.engine : engine;

      let engineDef: EngineDef | undefined;
      if (ctx.services['synth.engines']) {
        engineDef = await ctx.services['synth.engines'].get(targetEngine, slug);
      }

      const patch = fitInstrument(analysis, engine as FitEngineChoice, engineDef);

      let fitError: number | undefined;
      const createVoice = ctx.services['synth.createVoice'];
      if (createVoice && ctx.services['library.pcm']) {
        const fullPcm = await loadSamplePcm(ctx, slug, sampleId, sliceId);
        const evalPcm = range ? slicePcmToRange(fullPcm, range).pcm : fullPcm;
        fitError = evaluateFitError(patch, analysis, evalPcm, createVoice);
      }

      const liveDoc = await ctx.store.get(slug);
      const instName = name ?? `${analysis.sound.name} (${patch.engine})`;
      const actor: Actor = parsed.data.actor ?? { kind: 'agent', label: 'analysis-fit' };
      const effectiveRange = analysis.params.range ?? range;
      const source = {
        sampleId,
        ...(sliceId ? { sliceId } : {}),
        ...(effectiveRange
          ? { range: { startSec: effectiveRange.startSec, endSec: effectiveRange.endSec } }
          : {}),
        analysisId: analysis.analysisId,
        ...(fitError !== undefined ? { fitError } : {}),
      };

      const opsRes = await ctx.store.applyOps(slug, {
        expectedRevision: expectedRevision ?? liveDoc.revision,
        actor,
        dryRun: dryRun ?? false,
        ops: [
          {
            op: 'instrument.add',
            name: instName,
            engine: patch.engine,
            params: patch.params,
            source,
          },
        ],
      });

      const instrumentId = Object.values(opsRes.newIds)[0] ?? null;

      return c.json(
        {
          instrumentId,
          name: instName,
          engine: patch.engine,
          params: patch.params,
          sampleId,
          ...(sliceId ? { sliceId } : {}),
          ...(effectiveRange ? { range: effectiveRange } : {}),
          source,
          analysisId: analysis.analysisId,
          fitError: fitError ?? null,
          verified: fitError !== undefined,
          revision: opsRes.revision,
          entryId: opsRes.entryId,
          dryRun: opsRes.dryRun,
        },
        200,
      );
    } catch (err) {
      // Surface store refusal / conflict errors cleanly
      if (err && typeof err === 'object' && 'status' in err) {
        const e = err as {
          status: number;
          body?: Record<string, unknown>;
          code?: string;
          currentRevision?: number;
          op?: string;
          refusals?: unknown[];
          message?: string;
        };
        if (e.body) {
          return c.json(e.body, e.status as 400 | 403 | 404 | 409 | 503);
        }
        if (e.code === 'revision_conflict') {
          return c.json({ error: e.code, currentRevision: e.currentRevision }, 409);
        }
        if (e.code === 'owner_read_only') {
          return c.json({ error: e.code, op: e.op }, 403);
        }
        if (e.code === 'op_invalid') {
          return c.json({ error: e.code, refusals: e.refusals ?? [] }, 400);
        }
      }
      return handleErr(c, err);
    }
  });
}

// ---------- DomainModule ----------

const analysisModule: DomainModule = {
  id: 'analysis',
  routes: registerRoutes,
  init(ctx) {
    ctx.services['analysis.analyse'] = async (project, sampleId, sliceId) => {
      return runOrLoadAnalysis(ctx, project, sampleId, sliceId);
    };
  },
};

export default analysisModule;

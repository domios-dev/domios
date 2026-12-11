import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { LRUCache } from 'lru-cache';
import type { Context, Hono } from 'hono';
import type { DomainModule, Pcm, ProjectDoc, RenderManifest, ServerContext } from '../../shared/contract';
import type { DecodedWav } from '../library/core/wav';
import { runMediaWorker } from '../library/media-jobs';
import { renderMeasurement } from '../analysis/core/render-measurement';
import { measurementKey, measurementWindow, type RenderMetrics, type RenderMetric, type RenderMetricKind } from '../analysis/core/render-metrics';
import { renderPitchCurvesPng } from './core/curves';
import {
  buildTrackSheetData,
  formatTrackSheet,
  isSheetText,
  readonlySheetFormRefusal,
  type DescribeDetail,
  type SonicRenderData,
  type TrackSheetData,
} from './core/describe';
import {
  LOOK_ARRANGEMENT_DEFAULT_H,
  LOOK_ARRANGEMENT_DEFAULT_W,
  LOOK_MIX_DEFAULT_H,
  LOOK_MIX_DEFAULT_W,
  LOOK_PATTERN_DEFAULT_H,
  LOOK_PATTERN_DEFAULT_W,
  LOOK_SAMPLE_SPEC_H,
  LOOK_SAMPLE_SPEC_W,
  LOOK_SAMPLE_WAVE_H,
  LOOK_SAMPLE_WAVE_W,
  renderArrangementPng,
  renderMixPng,
  renderPatternPng,
  renderSamplePngs,
} from './core/look';

export { isSheetText, readonlySheetFormRefusal };

class HttpError extends Error {
  constructor(
    public readonly status: 400 | 404 | 503,
    public readonly body: Record<string, unknown>,
  ) {
    super(String(body.message ?? body.error ?? 'error'));
  }
}

function toPosixRelative(fromDir: string, targetPath: string): string {
  const rel = path.relative(fromDir, targetPath).replace(/\\/g, '/');
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return targetPath.replace(/\\/g, '/');
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function writeAtomic(filePath: string, bytes: Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, bytes);
  await fs.rename(tmp, filePath);
}

/**
 * Parse a 1-based half-open bar range "a..b" into inclusive [startBar, endBar],
 * or single bar "3" into [3, 3].
 */
function parseBarsInclusive(raw: string | undefined): [number, number] | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const range = /^(\d+)\.\.(\d+)$/.exec(trimmed);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b <= a) {
      throw new HttpError(400, {
        error: 'invalid_value',
        message: `Invalid bars range "${raw}"; expected <a>..<b> with 1 <= a < b.`,
      });
    }
    return [a, b - 1];
  }
  const single = /^(\d+)$/.exec(trimmed);
  if (single) {
    const bar = Number(single[1]);
    if (!Number.isInteger(bar) || bar < 1) {
      throw new HttpError(400, {
        error: 'invalid_value',
        message: `Invalid bar "${raw}"; expected a positive integer.`,
      });
    }
    return [bar, bar];
  }
  throw new HttpError(400, {
    error: 'invalid_value',
    message: `Invalid bars "${raw}"; expected <a>..<b> (e.g. 1..5).`,
  });
}

function parseIntOpt(raw: unknown, lo: number, hi: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

async function loadRenderData(
  ctx: ServerContext,
  slug: string,
  requestedRev?: number,
  includeStems = false,
  knownManifest?: RenderManifest | null,
): Promise<SonicRenderData | null> {
  const manifestPath =
    requestedRev !== undefined
      ? path.join(ctx.config.renderRoot, slug, String(requestedRev), 'render.json')
      : path.join(ctx.config.renderRoot, slug, 'latest.json');

  let manifest: RenderManifest;
  if (knownManifest !== undefined) {
    if (!knownManifest) return null;
    manifest = knownManifest;
  } else {
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      manifest = JSON.parse(raw) as RenderManifest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    }
  }

  if (includeStems && ctx.services['render.ensureStems']) manifest = await ctx.services['render.ensureStems'](slug, manifest.revision);
  const mixPath = path.join(ctx.config.renderRoot, manifest.path);
  let mixPcm:Pcm;
  try { mixPcm=(await runMediaWorker<DecodedWav>({kind:'decode',file:mixPath})).pcm; }
  catch { return null; }

  const stemPcms = new Map<string, Pcm>();
  for (const stem of manifest.stems ?? []) {
    if (stem.silent) {
      const frames = mixPcm.channels[0]?.length ?? 0;
      const pcm=await runMediaWorker<Pcm>({kind:'silence',sampleRate:manifest.sampleRate,frames,channels:2});
      stemPcms.set(stem.lane, pcm); stemPcms.set(stem.name, pcm);
      continue;
    }
    const stemPath = path.join(ctx.config.renderRoot, stem.path);
    try {
      const sPcm=(await runMediaWorker<DecodedWav>({kind:'decode',file:stemPath})).pcm;
      stemPcms.set(stem.lane, sPcm);
      stemPcms.set(stem.name, sPcm);
    } catch {
      // Missing optional stem skipped cleanly
    }
  }

  return { manifest, mixPcm, stemPcms };
}

async function describeMeasurements(ctx:ServerContext, doc:ProjectDoc, render:SonicRenderData, bars?:[number,number], laneId?:string):Promise<RenderMetrics> {
  const result:RenderMetrics=new Map();
  const renderDir=path.join(ctx.config.renderRoot,doc.slug,String(render.manifest.revision));
  const bpm=doc.tempo.bpm>0 ? doc.tempo.bpm : 120;
  const bpb=doc.tempo.sig[0]>0 ? doc.tempo.sig[0] : 4;
  const secPerBeat=(60/bpm)*(4/(doc.tempo.sig[1]||4)), totalBars=Math.max(1,doc.bars);
  const first=bars ? Math.max(1,Math.min(totalBars,bars[0])) : 1;
  const last=bars ? Math.max(first,Math.min(totalBars,bars[1])) : totalBars;
  const fromBeat=(first-1)*bpb, toBeat=last*bpb;
  const ensure=async (kind:Extract<RenderMetricKind,'loudness'|'features'|'extras'>, target:string, pcm:Pcm, startSec?:number, endSec?:number) => {
    const {start,end}=measurementWindow(pcm,startSec,endSec), key=measurementKey(kind,target,start,end,pcm.sampleRate);
    const serialized=JSON.stringify(key); if (result.has(serialized)) return;
    const value=await renderMeasurement({
      projectDir:ctx.store.dir(doc.slug),renderDir,renderSha:render.manifest.sha256,key,
      compute:()=>runMediaWorker<RenderMetric>({kind:kind==='loudness' ? 'render-loudness' : kind==='features' ? 'render-features' : 'render-extras',pcm,startFrame:start,endFrame:end}),
    });
    result.set(serialized,value);
  };
  const window=bars ? [fromBeat*secPerBeat,toBeat*secPerBeat] as const : [];
  await ensure('loudness','mix',render.mixPcm,...window);
  await ensure('features','mix',render.mixPcm,...window);
  await ensure('extras','mix',render.mixPcm,...window);
  for (let bar=first;bar<=last;bar++) await ensure('loudness','mix',render.mixPcm,(bar-1)*bpb*secPerBeat,bar*bpb*secPerBeat);
  for (const section of doc.sections) if (section.startBeat<toBeat && section.endBeat>fromBeat)
    await ensure('loudness','mix',render.mixPcm,Math.max(section.startBeat,fromBeat)*secPerBeat,Math.min(section.endBeat,toBeat)*secPerBeat);
  for (const lane of doc.lanes) {
    if (laneId && lane.id!==laneId) continue;
    const pcm=render.stemPcms.get(lane.id) ?? render.stemPcms.get(lane.stem);
    if (!pcm) continue;
    await ensure('loudness',`stem:${lane.id}`,pcm,...window);
    await ensure('features',`stem:${lane.id}`,pcm,...window);
  }
  return result;
}

function imagesDir(ctx: ServerContext, slug: string): string {
  return path.join(ctx.config.renderRoot, slug, 'images');
}

function isFullBarRange(doc: ProjectDoc, bars: [number, number] | undefined): boolean {
  if (!bars) return true;
  const totalBars = Math.max(1, doc.bars);
  return bars[0] <= 1 && bars[1] >= totalBars;
}

function arrangementImagePath(
  ctx: ServerContext,
  doc: ProjectDoc,
  bars?: [number, number],
): string {
  const suffix = !isFullBarRange(doc, bars) && bars ? `-b${bars[0]}-${bars[1]}` : '';
  return path.join(imagesDir(ctx, doc.slug), `arrangement-r${doc.revision}${suffix}.png`);
}

function mixImagePath(
  ctx: ServerContext,
  doc: ProjectDoc,
  renderRev: number,
  opts: { stem?: string; bars?: [number, number] } = {},
): string {
  const stemPart = opts.stem ? `-${opts.stem.replace(/[^a-zA-Z0-9._-]/g, '_')}` : '';
  const barPart = !isFullBarRange(doc, opts.bars) && opts.bars ? `-b${opts.bars[0]}-${opts.bars[1]}` : '';
  return path.join(
    imagesDir(ctx, doc.slug),
    `mix-r${renderRev}${stemPart}${barPart}.spectrogram.png`,
  );
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function buildDescribeImages(
  ctx: ServerContext,
  doc: ProjectDoc,
  renderRev: number | null,
  bars?: [number, number],
): Promise<{ arrangement?: string; mix?: string; patterns?: Array<{ id: string; path: string }> }> {
  const result: { arrangement?: string; mix?: string; patterns?: Array<{ id: string; path: string }> } = {};

  const arrCandidates = [arrangementImagePath(ctx, doc, bars)];
  const arrFull = arrangementImagePath(ctx, doc);
  if (arrFull !== arrCandidates[0]) arrCandidates.push(arrFull);
  for (const cand of arrCandidates) {
    if (await fileExists(cand)) {
      result.arrangement = toPosixRelative(ctx.config.workspaceDir, cand);
      break;
    }
  }

  if (renderRev !== null) {
    const mixCandidates = [mixImagePath(ctx, doc, renderRev, { bars })];
    const mixFull = mixImagePath(ctx, doc, renderRev);
    if (mixFull !== mixCandidates[0]) mixCandidates.push(mixFull);
    for (const cand of mixCandidates) {
      if (await fileExists(cand)) {
        result.mix = toPosixRelative(ctx.config.workspaceDir, cand);
        break;
      }
    }
  }

  const existingPatterns: Array<{ id: string; path: string }> = [];
  for (const pat of doc.patterns) {
    const patAbs = path.join(imagesDir(ctx, doc.slug), `pattern-${pat.id}-r${doc.revision}.png`);
    if (await fileExists(patAbs)) {
      existingPatterns.push({
        id: pat.id,
        path: toPosixRelative(ctx.config.workspaceDir, patAbs),
      });
    }
  }
  if (existingPatterns.length > 0) {
    result.patterns = existingPatterns;
  }

  return result;
}

function registerRoutes(api: Hono, ctx: ServerContext): void {
  // Render contracts are immutable. Keep only compact derived sheets, not PCM.
  const describeCache = new LRUCache<string, ReturnType<typeof buildTrackSheetData>>({ max: 16 });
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

  async function computeDescribe(
    slug: string,
    query: {
      detailRaw?: string;
      barsRaw?: string;
      laneId?: string;
      revRaw?: string;
      maxLinesRaw?: string;
      maxCharsRaw?: string;
    },
  ) {
    let doc: ProjectDoc;
    try {
      doc = await ctx.store.get(slug);
    } catch {
      throw new HttpError(404, { error: 'unknown_project', message: `Project "${slug}" was not found.` });
    }

    const detailRaw = query.detailRaw ?? 'standard';
    if (detailRaw !== 'summary' && detailRaw !== 'standard' && detailRaw !== 'full') {
      throw new HttpError(400, {
        error: 'invalid_value',
        message: `Invalid detail "${detailRaw}"; expected summary, standard, or full.`,
      });
    }
    const detail: DescribeDetail = detailRaw;

    const bars = parseBarsInclusive(query.barsRaw);
    const laneId = query.laneId?.trim() || undefined;
    if (laneId && !doc.lanes.some((l) => l.id === laneId)) {
      throw new HttpError(404, { error: 'unknown_id', message: `Lane "${laneId}" was not found.` });
    }

    let requestedRev: number | undefined;
    if (query.revRaw !== undefined && query.revRaw !== '') {
      const r = Number(query.revRaw);
      if (!Number.isInteger(r) || r < 0) {
        throw new HttpError(400, { error: 'invalid_value', message: `Invalid rev "${query.revRaw}".` });
      }
      requestedRev = r;
    }

    const maxLines = parseIntOpt(query.maxLinesRaw, 1, 10000);
    const maxChars = parseIntOpt(query.maxCharsRaw, 64, 1_000_000);

    const manifestPath = requestedRev !== undefined
      ? path.join(ctx.config.renderRoot, slug, String(requestedRev), 'render.json')
      : path.join(ctx.config.renderRoot, slug, 'latest.json');
    let manifest: RenderManifest | null = null;
    try { manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as RenderManifest; }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; }
    const images = await buildDescribeImages(ctx, doc, manifest?.revision ?? null, bars);
    const asks = await ctx.store.getAsks(slug);
    const key = sha256Hex(Buffer.from(JSON.stringify({ doc, asks, manifest, detail, bars, laneId, images })));
    let data = describeCache.get(key);
    if (!data) {
      const compute = async () => {
        const renderData = await loadRenderData(ctx,slug,requestedRev,false,manifest);
        const effectiveImages=manifest && !renderData ? await buildDescribeImages(ctx,doc,null,bars) : images;
        const measurements=renderData ? await describeMeasurements(ctx,doc,renderData,bars,laneId) : undefined;
        return { data:await runMediaWorker<TrackSheetData>({kind:'render-describe',doc,describeOptions:{detail,bars,laneId,asks,render:renderData,images:effectiveImages,measurements}}), hasRender:!!renderData };
      };
      const computed = manifest ? await renderMeasurement({
        projectDir:ctx.store.dir(slug),renderDir:path.join(ctx.config.renderRoot,slug,String(manifest.revision)),
        renderSha:manifest.sha256,key:{kind:'sheet-v1',key},compute,shouldCache:value=>value.hasRender,
      }) : await compute();
      data=computed.data;
      if (!manifest || computed.hasRender) describeCache.set(key,data);
    }

    const text = formatTrackSheet(data, { detail, maxLines, maxChars });
    return { doc, data, text };
  }

  // GET /projects/:slug/describe.txt
  api.get('/projects/:slug/describe.txt', async (c) => {
    try {
      const slug = c.req.param('slug');
      const { doc, data, text } = await computeDescribe(slug, {
        detailRaw: c.req.query('detail'),
        barsRaw: c.req.query('bars'),
        laneId: c.req.query('lane'),
        revRaw: c.req.query('rev'),
        maxLinesRaw: c.req.query('max_lines'),
        maxCharsRaw: c.req.query('max_chars'),
      });
      return c.text(text, 200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Aus-Revision': String(doc.revision),
        'X-Aus-Render-Revision': data.renderRevision !== null ? String(data.renderRevision) : 'none',
      });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // GET /projects/:slug/describe.json
  api.get('/projects/:slug/describe.json', async (c) => {
    try {
      const slug = c.req.param('slug');
      const { data, text } = await computeDescribe(slug, {
        detailRaw: c.req.query('detail'),
        barsRaw: c.req.query('bars'),
        laneId: c.req.query('lane'),
        revRaw: c.req.query('rev'),
        maxLinesRaw: c.req.query('max_lines'),
        maxCharsRaw: c.req.query('max_chars'),
      });
      return c.json({ ...data, text }, 200);
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // POST /projects/:slug/text/sheet/apply — read-only refusal (TEXT-FORMATS §6)
  api.post('/projects/:slug/text/sheet/apply', (c) => {
    const refusal = readonlySheetFormRefusal();
    return c.json({ error: 'readonly_form', refusals: [refusal] }, 400);
  });

  // POST /projects/:slug/look/arrangement
  api.post('/projects/:slug/look/arrangement', async (c) => {
    try {
      const slug = c.req.param('slug');
      const doc = await ctx.store.get(slug);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const bars = parseBarsInclusive(typeof body.bars === 'string' ? body.bars : undefined);
      const width = parseIntOpt(body.width ?? body.w, 160, 4096) ?? LOOK_ARRANGEMENT_DEFAULT_W;
      const height = parseIntOpt(body.height ?? body.h, 80, 2048) ?? LOOK_ARRANGEMENT_DEFAULT_H;
      const inline = body.inline === true;

      const pngBytes = renderArrangementPng(doc, { width, height, bars, asks: await ctx.store.getAsks(slug) });
      const outPath = arrangementImagePath(ctx, doc, bars);
      if (!inline) {
        await writeAtomic(outPath, pngBytes);
      }

      return c.json({
        kind: 'arrangement',
        revision: doc.revision,
        path: toPosixRelative(ctx.config.workspaceDir, outPath),
        absolutePath: outPath,
        width,
        height,
        bytes: pngBytes.byteLength,
        sha256: sha256Hex(pngBytes),
        ...(inline ? { pngBase64: Buffer.from(pngBytes).toString('base64') } : {}),
      });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // POST /projects/:slug/look/curves
  api.post('/projects/:slug/look/curves', async (c) => {
    try {
      const slug = c.req.param('slug');
      const doc = await ctx.store.get(slug);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const bars = parseBarsInclusive(typeof body.bars === 'string' ? body.bars : undefined) ?? [1, doc.bars];
      if (bars[0] > doc.bars || bars[1] > doc.bars) throw new HttpError(400, { error: 'out_of_bounds', message: 'Bars exceed project length.' });
      const lanes = typeof body.lanes === 'string' ? body.lanes.split(',').map(value => value.trim()).filter(Boolean) : undefined;
      for (const id of lanes ?? []) if (!doc.lanes.some(lane => lane.id === id)) throw new HttpError(400, { error: 'unknown_id', message: `Unknown lane "${id}".` });
      const width = parseIntOpt(body.width ?? body.w, 160, 4096) ?? 960;
      const height = parseIntOpt(body.height ?? body.h, 80, 2048) ?? 420;
      const fromBeat = (bars[0] - 1) * doc.tempo.sig[0], toBeat = bars[1] * doc.tempo.sig[0];
      const pngBytes = renderPitchCurvesPng(doc, fromBeat, toBeat, width, height, lanes);
      const outPath = path.join(imagesDir(ctx, slug), `curves-r${doc.revision}-${bars[0]}-${bars[1]}.png`);
      if (body.inline !== true) await writeAtomic(outPath, pngBytes);
      return c.json({ kind: 'curves', revision: doc.revision, path: toPosixRelative(ctx.config.workspaceDir, outPath), absolutePath: outPath, width, height, bytes: pngBytes.byteLength, sha256: sha256Hex(pngBytes), ...(body.inline === true ? { pngBase64: Buffer.from(pngBytes).toString('base64') } : {}) });
    } catch (err) { return handleErr(c, err); }
  });

  // POST /projects/:slug/look/pattern/:patId
  api.post('/projects/:slug/look/pattern/:patId', async (c) => {
    try {
      const slug = c.req.param('slug');
      const patId = c.req.param('patId');
      const doc = await ctx.store.get(slug);
      const pattern = doc.patterns.find((p) => p.id === patId);
      if (!pattern) {
        throw new HttpError(404, { error: 'unknown_id', message: `Pattern "${patId}" was not found.` });
      }
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const width = parseIntOpt(body.width ?? body.w, 160, 4096) ?? LOOK_PATTERN_DEFAULT_W;
      const height = parseIntOpt(body.height ?? body.h, 80, 2048) ?? LOOK_PATTERN_DEFAULT_H;
      const inline = body.inline === true;

      const pngBytes = renderPatternPng(doc, pattern, { width, height });
      const outPath = path.join(imagesDir(ctx, slug), `pattern-${patId}-r${doc.revision}.png`);
      if (!inline) {
        await writeAtomic(outPath, pngBytes);
      }

      return c.json({
        kind: 'pattern',
        patternId: patId,
        revision: doc.revision,
        path: toPosixRelative(ctx.config.workspaceDir, outPath),
        absolutePath: outPath,
        width,
        height,
        bytes: pngBytes.byteLength,
        sha256: sha256Hex(pngBytes),
        ...(inline ? { pngBase64: Buffer.from(pngBytes).toString('base64') } : {}),
      });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // POST /projects/:slug/look/mix
  api.post('/projects/:slug/look/mix', async (c) => {
    try {
      const slug = c.req.param('slug');
      const doc = await ctx.store.get(slug);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const bars = parseBarsInclusive(typeof body.bars === 'string' ? body.bars : undefined);
      const width = parseIntOpt(body.width ?? body.w, 160, 4096) ?? LOOK_MIX_DEFAULT_W;
      const height = parseIntOpt(body.height ?? body.h, 120, 2048) ?? LOOK_MIX_DEFAULT_H;
      const stemArg = typeof body.stem === 'string' && body.stem.trim() ? body.stem.trim() : undefined;
      const inline = body.inline === true;

      let requestedRev: number | undefined;
      if (body.rev !== undefined || body.revision !== undefined) {
        const r = Number(body.rev ?? body.revision);
        if (!Number.isInteger(r) || r < 0) {
          throw new HttpError(400, { error: 'invalid_value', message: `Invalid rev "${String(body.rev ?? body.revision)}".` });
        }
        requestedRev = r;
      }

      const renderData = await loadRenderData(ctx, slug, requestedRev, Boolean(stemArg));
      if (!renderData) {
        const msg =
          requestedRev !== undefined
            ? `Render for revision ${requestedRev} was not found; run "aus render" first.`
            : `No rendered audio exists for project "${slug}"; run "aus render" first.`;
        throw new HttpError(404, { error: 'render_not_found', message: msg });
      }

      let targetPcm = renderData.mixPcm;
      let resolvedStem: string | undefined;
      if (stemArg) {
        const stemEntry = renderData.manifest.stems.find((s) => s.name === stemArg || s.lane === stemArg);
        const stemPcm = stemEntry
          ? renderData.stemPcms.get(stemEntry.name) ?? renderData.stemPcms.get(stemEntry.lane)
          : undefined;
        if (!stemEntry || !stemPcm) {
          throw new HttpError(404, {
            error: 'stem_not_found',
            message: `Stem "${stemArg}" was not found in rendered revision ${renderData.manifest.revision}.`,
          });
        }
        targetPcm = stemPcm;
        resolvedStem = stemEntry.name;
      }

      const pngBytes = renderMixPng(doc, targetPcm, {
        width,
        height,
        renderRevision: renderData.manifest.revision,
        stemName: resolvedStem,
        bars,
      });

      const outPath = mixImagePath(ctx, doc, renderData.manifest.revision, {
        stem: resolvedStem,
        bars,
      });
      if (!inline) {
        await writeAtomic(outPath, pngBytes);
      }

      return c.json({
        kind: 'mix',
        revision: doc.revision,
        renderRevision: renderData.manifest.revision,
        stem: resolvedStem ?? null,
        path: toPosixRelative(ctx.config.workspaceDir, outPath),
        absolutePath: outPath,
        width,
        height,
        bytes: pngBytes.byteLength,
        sha256: sha256Hex(pngBytes),
        ...(inline ? { pngBase64: Buffer.from(pngBytes).toString('base64') } : {}),
      });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  // POST /projects/:slug/look/sample/:smpId
  api.post('/projects/:slug/look/sample/:smpId', async (c) => {
    try {
      const slug = c.req.param('slug');
      const smpId = c.req.param('smpId');
      const doc = await ctx.store.get(slug);
      const sample = doc.samples.find((s) => s.id === smpId);
      if (!sample) {
        throw new HttpError(404, { error: 'unknown_id', message: `Sample "${smpId}" was not found.` });
      }
      const pcmLoader = ctx.services['library.pcm'];
      if (!pcmLoader) {
        throw new HttpError(503, {
          error: 'service_unavailable',
          service: 'library.pcm',
          message: 'Library PCM service is unavailable.',
        });
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const sliceId = typeof body.sliceId === 'string' && body.sliceId.trim() ? body.sliceId.trim() : undefined;
      const specWidth = parseIntOpt(body.width ?? body.w, 32, 4096) ?? LOOK_SAMPLE_SPEC_W;
      const specHeight = parseIntOpt(body.height ?? body.h, 32, 2048) ?? LOOK_SAMPLE_SPEC_H;
      const waveWidth = parseIntOpt(body.width ?? body.w, 32, 4096) ?? LOOK_SAMPLE_WAVE_W;
      const waveHeight = parseIntOpt(body.waveHeight, 32, 2048) ?? LOOK_SAMPLE_WAVE_H;
      const inline = body.inline === true;

      const pcm = await pcmLoader(slug, smpId, sliceId);
      const rendered = renderSamplePngs(pcm, { specWidth, specHeight, waveWidth, waveHeight });
      const base = sliceId ? `sample-${smpId}-${sliceId}-r${doc.revision}` : `sample-${smpId}-r${doc.revision}`;
      const specPath = path.join(imagesDir(ctx, slug), `${base}.spectrogram.png`);
      const wavePath = path.join(imagesDir(ctx, slug), `${base}.waveform.png`);
      if (!inline) {
        await Promise.all([writeAtomic(specPath, rendered.spectrogram), writeAtomic(wavePath, rendered.waveform)]);
      }

      return c.json({
        kind: 'sample',
        sampleId: smpId,
        sliceId: sliceId ?? null,
        revision: doc.revision,
        spectrogram: {
          path: toPosixRelative(ctx.config.workspaceDir, specPath),
          absolutePath: specPath,
          width: rendered.specWidth,
          height: rendered.specHeight,
          bytes: rendered.spectrogram.byteLength,
          sha256: sha256Hex(rendered.spectrogram),
          ...(inline ? { pngBase64: Buffer.from(rendered.spectrogram).toString('base64') } : {}),
        },
        waveform: {
          path: toPosixRelative(ctx.config.workspaceDir, wavePath),
          absolutePath: wavePath,
          width: rendered.waveWidth,
          height: rendered.waveHeight,
          bytes: rendered.waveform.byteLength,
          sha256: sha256Hex(rendered.waveform),
          ...(inline ? { pngBase64: Buffer.from(rendered.waveform).toString('base64') } : {}),
        },
      });
    } catch (err) {
      return handleErr(c, err);
    }
  });
}

const perceptionModule: DomainModule = {
  id: 'perception' as DomainModule['id'],
  routes: registerRoutes,
};

export default perceptionModule;

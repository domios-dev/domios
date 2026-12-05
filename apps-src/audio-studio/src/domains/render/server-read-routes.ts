
import { musicChangedBetween, readHistory } from '../../../server/changelog';
import { readProjectHead } from '../../../server/project-locator.mjs';
import { isMusicRevision } from '../../shared/music-revision';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { Hono } from 'hono';
import { z } from 'zod';
import { serveSilentWav, serveWavFile } from '../../../server/media-stream';
import { withProjectFileLock } from '../../../server/lock';
import type { ProjectDoc, RenderManifest, ServerContext } from '../../shared/contract';
import { addPin, getLastSavedRevision, projectRenderDir, readLatestManifest, readPins, readSavedSnapshot, removePin, revisionRenderDir } from './core/contract-writer';

import { parseBarsRange } from './core/schedule';

import { telemetryForSections, type MasterSectionAnalysis } from './core/master-analysis';
import type { MasterTelemetrySeries } from './core/fx/master-telemetry';
import { renderMeasurement } from '../analysis/core/render-measurement';
import { measurementKey } from '../analysis/core/render-metrics';
import type { DecodedWav } from '../library/core/wav';
import { runMediaWorker } from '../library/media-jobs';
import type { LoudnessResult } from './core/loudness';

import type { RenderController } from './server';

const pinBodySchema = z.object({
  action: z.enum(['pin', 'unpin']).optional(),
  unpin: z.boolean().optional(),
  revision: z.number().int().nonnegative(),
  by: z.string().min(1).optional(),
  note: z.string().optional(),
});

const SAFE_STEM_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.wav$/;

export function registerRenderAnalysisRoutes(api: Hono, ctx: ServerContext, ctrl: RenderController): void {
      api.get('/projects/:slug/render-job', async (c) => {
        try { return c.json(await ctrl.getJob(c.req.param('slug'))); }
        catch { return c.json({ error: 'unknown_id', message: 'Project not found' }, 404); }
      });

      // Analyze the published render and its captured telemetry; measurement never renders audio.
      api.post('/projects/:slug/master/analyze', async (c) => {
        const slug = c.req.param('slug');
        let liveDoc: ProjectDoc;
        try { liveDoc = await ctx.store.get(slug); }
        catch (err) { return c.json({ error:'unknown_id', message:err instanceof Error ? err.message : 'Project not found' },404); }
        const manifest = await readLatestManifest(ctx.config.renderRoot,slug);
        if (!manifest) return c.json({error:'no_render',message:'Run aus render before analyzing the master.'},404);
        const snapshot = await readSavedSnapshot(ctx.store.dir(slug),manifest.revision);
        const doc = snapshot ?? (liveDoc.revision === manifest.revision ? liveDoc : null);
        if (!doc) return c.json({error:'no_snapshot',message:'The render snapshot is unavailable.'},404);
        const body = await c.req.json().catch(() => ({})) as {bars?:unknown};
        let window: {fromBeat:number;toBeat:number} | undefined;
        if (body.bars !== undefined) {
          if (typeof body.bars !== 'string') return c.json({error:'invalid_value',message:'bars must be a bar range.'},400);
          try { window=parseBarsRange(body.bars,doc.tempo.sig[0]); }
          catch(error) { return c.json({error:'invalid_value',message:error instanceof Error ? error.message : 'Invalid bars'},400); }
        }
        const allSections = doc.sections.length ? doc.sections : [{id:'song',name:'Song',startBeat:0,endBeat:doc.bars*doc.tempo.sig[0]}];
        const sections = window ? allSections.filter(s=>s.startBeat<window!.toBeat && s.endBeat>window!.fromBeat)
          .map(s=>({...s,startBeat:Math.max(s.startBeat,window!.fromBeat),endBeat:Math.min(s.endBeat,window!.toBeat)})) : allSections;
        const renderDir=revisionRenderDir(ctx.config.renderRoot,slug,manifest.revision);
        try {
          const measured = await renderMeasurement({
            projectDir:ctx.store.dir(slug), renderDir, renderSha:manifest.sha256,
            key:{kind:'master-sections-v1',sections,bpm:doc.tempo.bpm},
            compute:async () => {
              let telemetry: MasterTelemetrySeries | undefined;
              try {
                const artifact=JSON.parse(await fs.readFile(path.join(renderDir,'telemetry.json'),'utf8')) as MasterTelemetrySeries & {sha256:string};
                if (artifact.sha256===manifest.sha256) telemetry=artifact;
              } catch(error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error; }
              const file=path.join(ctx.config.renderRoot,manifest.path);
              const windowStart=window ? Math.max(0,Math.round(window.fromBeat*60/doc.tempo.bpm*manifest.sampleRate)) : 0;
              const windowEnd=window ? Math.max(windowStart,Math.round(window.toBeat*60/doc.tempo.bpm*manifest.sampleRate)) : undefined;
              const pcm=window
                ? await runMediaWorker<import('../../shared/contract').Pcm>({kind:'render-window',file,startFrame:windowStart,endFrame:windowEnd,sampleRate:manifest.sampleRate})
                : (await runMediaWorker<DecodedWav>({kind:'decode',file})).pcm;
              const loudness:LoudnessResult[]=[];
              for (const section of sections) {
                const start=Math.max(windowStart,Math.round(section.startBeat*60/doc.tempo.bpm*pcm.sampleRate));
                const end=Math.min(windowStart+(pcm.channels[0]?.length ?? 0),Math.round(section.endBeat*60/doc.tempo.bpm*pcm.sampleRate));
                loudness.push(await renderMeasurement({
                  projectDir:ctx.store.dir(slug),renderDir,renderSha:manifest.sha256,
                  key:measurementKey('loudness','mix',start,end,pcm.sampleRate),
                  compute:()=>runMediaWorker<LoudnessResult>({kind:'render-loudness',pcm,startFrame:start-windowStart,endFrame:end-windowStart}),
                }));
              }
              return runMediaWorker<MasterSectionAnalysis[]>({kind:'render-master',pcm,sections,bpm:doc.tempo.bpm,offsetFrames:windowStart,
                telemetry:telemetryForSections(telemetry,sections,doc.tempo.bpm),loudnesses:loudness});
            },
          });
          return c.json({project:slug,revision:manifest.revision,sections:measured});
        } catch(error) {
          return c.json({error:'analysis_failed',message:error instanceof Error ? error.message : String(error)},500);
        }
      });

}

export function registerRenderArchiveRoutes(api: Hono, ctx: ServerContext, ctrl: RenderController): void {
      // GET /projects/:slug/info
      api.get('/projects/:slug/info', async (c) => {
        const slug = c.req.param('slug');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        const projectDir = ctx.store.dir(slug);
        const [lastSavedRevision, latest, pins] = await Promise.all([
          getLastSavedRevision(projectDir),
          readLatestManifest(ctx.config.renderRoot, slug),
          readPins(ctx.config.renderRoot, slug),
        ]);

        const active = ctrl.getActiveRender();
        const isRendering = (active?.project === slug) || ctrl.getPendingRevisions().has(slug);
        let renderStatus: 'current' | 'stale' | 'rendering' | 'none';
        if (isRendering) {
          renderStatus = 'rendering';
        } else if (!latest) {
          renderStatus = 'none';
        } else if (!(await musicChangedBetween(projectDir, latest.revision, doc.revision))) {
          renderStatus = 'current';
        } else {
          renderStatus = 'stale';
        }

        return c.json({
          project: doc.slug,
          name: doc.title,
          revision: doc.revision,
          lastSavedRevision,
          renderStatus,
          latestRender: latest
            ? {
                revision: latest.revision,
                path: latest.path,
                durationSec: latest.durationSec,
                sampleRate: latest.sampleRate,
                bitDepth: latest.bitDepth,
                loudnessLufs: latest.loudnessLufs,
                peakDbfs: latest.peakDbfs,
                prePeakDbfs: latest.prePeakDbfs,
                stemsPoint: latest.stemsPoint ?? 'post-lane-pre-master',
                renderedAt: latest.renderedAt,
                sha256: latest.sha256,
              }
            : null,
          stems: latest
            ? latest.stems
            : doc.lanes.map((l) => ({ name: l.stem, lane: l.id, path: null })),
          pins: pins.pins,
          targets: {
            project: doc.slug,
            sections: doc.sections.map((s) => ({ id: s.id, name: s.name })),
            lanes: doc.lanes.map((l) => ({ id: l.id, name: l.name, stem: l.stem })),
          },
          link: {
            renderRoot: ctx.config.renderRoot,
            latest: `${doc.slug}/latest.json`,
            // Linking apps resolve `<library root>/renders/<project>/latest.json`,
            // so the library root is the folder that holds `renders/`.
            library: {
              id: 'audio-renders',
              name: 'Audio renders',
              root: path.dirname(ctx.config.renderRoot),
              libraryLatest: `renders/${doc.slug}/latest.json`,
              ...(path.basename(ctx.config.renderRoot) === 'renders'
                ? {}
                : { warning: 'renderRoot is not named "renders"; linking apps that read <root>/renders/<project>/latest.json will not find it' }),
              readOnly: true,
              importMode: 'reference',
            },
          },
        });
      });

      // GET /projects/:slug/renders/pins
      api.get('/projects/:slug/renders/pins', async (c) => {
        const slug = c.req.param('slug');
        try {
          await ctx.store.get(slug);
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }
        const pins = await readPins(ctx.config.renderRoot, slug);
        return c.json(pins);
      });

      // POST /projects/:slug/renders/pins
      api.post('/projects/:slug/renders/pins', async (c) => {
        const slug = c.req.param('slug');
        try {
          await ctx.store.get(slug);
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch {
          return c.json({ error: 'invalid_value', message: 'Request body must be valid JSON' }, 400);
        }

        const parsed = pinBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json({ error: 'invalid_value', message: parsed.error.issues[0]?.message ?? 'Invalid pin payload' }, 400);
        }

        const isUnpin = parsed.data.action === 'unpin' || parsed.data.unpin === true;
        if (!isUnpin && /video/i.test(parsed.data.by ?? '')) {
          try { await ctx.services['render.ensureStems']!(slug, parsed.data.revision); }
          catch (error) { return c.json({ error: 'render_failed', message: error instanceof Error ? error.message : String(error) }, 409); }
        }
        return withProjectFileLock(ctx.store.dir(slug), async () => {
          if (isUnpin) {
            const updated = await removePin(ctx.config.renderRoot, slug, parsed.data.revision, parsed.data.by);
            return c.json(updated);
          }
          // Serialize pin creation with pruning: a successful pin must never refer
          // to a revision that a concurrent prune has already removed.
          try {
            await fs.access(path.join(revisionRenderDir(ctx.config.renderRoot, slug, parsed.data.revision), 'render.json'));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return c.json({ error: 'unknown_id', message: 'Rendered revision not found' }, 404);
            }
            throw error;
          }
          const updated = await addPin(ctx.config.renderRoot, slug, {
            revision: parsed.data.revision,
            by: parsed.data.by ?? 'user',
            note: parsed.data.note,
          });
          return c.json(updated);
        }, { slug });
      });

      // GET /projects/:slug/renders  (list rendered revision manifests, newest first)
      api.get('/projects/:slug/renders', async (c) => {
        const slug = c.req.param('slug');
        try {
          await ctx.store.get(slug);
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        const dir = projectRenderDir(ctx.config.renderRoot, slug);
        const renders: RenderManifest[] = [];
        try {
          const entries = await fs.readdir(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
            const manifestPath = path.join(dir, entry.name, 'render.json');
            try {
              const raw = await fs.readFile(manifestPath, 'utf8');
              renders.push(JSON.parse(raw) as RenderManifest);
            } catch {
              // Skip incomplete revision dirs without render.json
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            return c.json({ error: 'render_failed', message: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        renders.sort((a, b) => b.revision - a.revision);
        const projectDir = ctx.store.dir(slug);
        let questionRevisions: number[] = [];
        try {
          const head = await readProjectHead(projectDir);
          const history = await readHistory(projectDir, head.historyIndexLen / 24);
          questionRevisions = history.filter(entry => !isMusicRevision(entry)).map(entry => entry.revision);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        return c.json({ project: slug, renders, questionRevisions });
      });

      // GET /projects/:slug/renders/:rev/mix.wav  (contract mix with HTTP Range)
      api.get('/projects/:slug/renders/:rev/mix.wav', async (c) => {
        const slug = c.req.param('slug');
        const revRaw = c.req.param('rev');
        if (!/^\d+$/.test(revRaw)) {
          return c.json({ error: 'invalid_value', message: 'rev must be a non-negative integer' }, 400);
        }
        const rev = Number(revRaw);
        try {
          await ctx.store.get(slug);
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        const revDir = path.resolve(revisionRenderDir(ctx.config.renderRoot, slug, rev));
        const mixFile = path.resolve(revDir, 'mix.wav');
        const rel = path.relative(revDir, mixFile);
        if (rel !== 'mix.wav') {
          return c.json({ error: 'invalid_value', message: 'Invalid render path' }, 400);
        }

        try {
          const manifest = JSON.parse(await fs.readFile(path.join(revDir, 'render.json'), 'utf8')) as RenderManifest;
          return await serveWavFile(mixFile, c.req.raw, { revision: rev, tag: `"${manifest.sha256}"` });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return c.json({ error: 'unknown_id', message: `Rendered mix for revision ${rev} not found` }, 404);
          }
          return c.json({ error: 'render_failed', message: err instanceof Error ? err.message : String(err) }, 500);
        }
      });

      // Materialize the exact saved revision requested by a linking consumer.
      api.post('/projects/:slug/renders/:rev/stems', async (c) => {
        const slug = c.req.param('slug');
        const revRaw = c.req.param('rev');
        if (!/^\d+$/.test(revRaw)) return c.json({ error: 'invalid_value', message: 'Invalid revision' }, 400);
        try {
          await ctx.store.get(slug);
          const manifest = await ctx.services['render.ensureStems']!(slug, Number(revRaw));
          return c.json({ render: manifest });
        } catch (error) {
          return c.json({ error: 'render_failed', message: error instanceof Error ? error.message : String(error) }, 404);
        }
      });

      // GET /projects/:slug/renders/:rev/stems/:stem.wav  (CONTRACT §14.8, HTTP Range, refuses path traversal)
      api.get('/projects/:slug/renders/:rev/stems/*', async (c) => {
        const slug = c.req.param('slug');
        const revRaw = c.req.param('rev');
        if (!/^\d+$/.test(revRaw)) {
          return c.json({ error: 'invalid_value', message: 'rev must be a non-negative integer' }, 400);
        }
        const rev = Number(revRaw);

        // Inspect raw URL pathname after `/stems/` to reject encoded or nested path traversal
        const rawUrl = c.req.url;
        const marker = `/renders/${revRaw}/stems/`;
        const idx = rawUrl.indexOf(marker);
        const rawTailWithQuery = idx >= 0 ? rawUrl.slice(idx + marker.length) : '';
        const rawTail = rawTailWithQuery.split(/[?#]/)[0] ?? '';
        let decodedTail = rawTail;
        try {
          decodedTail = decodeURIComponent(rawTail);
        } catch {
          return c.json({ error: 'invalid_value', message: 'Malformed stem path' }, 400);
        }

        if (
          !decodedTail ||
          rawTail.includes('%2f') ||
          rawTail.includes('%2F') ||
          rawTail.includes('%5c') ||
          rawTail.includes('%5C') ||
          decodedTail.includes('..') ||
          decodedTail.includes('/') ||
          decodedTail.includes('\\') ||
          decodedTail.includes('\0') ||
          !SAFE_STEM_FILE_RE.test(decodedTail)
        ) {
          return c.json({ error: 'invalid_value', message: 'Invalid stem name; path traversal is refused' }, 400);
        }

        try {
          await ctx.store.get(slug);
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        const stemsDir = path.resolve(revisionRenderDir(ctx.config.renderRoot, slug, rev), 'stems');
        const stemPath = path.resolve(stemsDir, decodedTail);
        const rel = path.relative(stemsDir, stemPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
          return c.json({ error: 'invalid_value', message: 'Invalid stem path; traversal is refused' }, 400);
        }

        try {
          const manifest = c.req.method === 'HEAD'
            ? JSON.parse(await fs.readFile(path.join(path.dirname(stemsDir), 'render.json'), 'utf8')) as RenderManifest
            : await ctx.services['render.ensureStems']!(slug, rev);
          const entry = manifest.stems.find((stem) => `${stem.name.replace(/[^a-zA-Z0-9._-]/g, '_')}.wav` === decodedTail);
          const etag = `${manifest.sha256}-${decodedTail}`;
          if (entry?.silent) {
            const frames = Math.round(manifest.durationSec * manifest.sampleRate);
            return serveSilentWav(c.req.raw, { revision: rev, tag: `"${etag}"` }, frames, manifest.sampleRate);
          }
          return await serveWavFile(stemPath, c.req.raw, { revision: rev, tag: `"${etag}"` });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return c.json({ error: 'unknown_id', message: `Stem "${decodedTail}" for revision ${rev} not found` }, 404);
          }
          return c.json({ error: 'render_failed', message: err instanceof Error ? err.message : String(err) }, 500);
        }
      });
}

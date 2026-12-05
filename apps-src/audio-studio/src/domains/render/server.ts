import { loadPluginResources } from '../plugin/store';
import { musicChangedBetween, readHistory } from '../../../server/changelog';
import { readProjectHead } from '../../../server/project-locator.mjs';
import { isMusicRevision } from '../../shared/music-revision';
import { renderPluginLane } from '../plugin/offline';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { serveSilentWav, serveWavBytes, serveWavFile } from '../../../server/media-stream';
import { ProjectBusyError, registerRenderLease, releaseRenderLease, withProjectFileLock } from '../../../server/lock';
import type {
  DomainModule,
  ProjectDoc,
  RenderManifest,
  ServerContext,
  VoiceFactory,
} from '../../shared/contract';
import {
  addPin,
  getLastSavedRevision,
  projectRenderDir,
  pruneRendersAndSnapshots,
  readLatestManifest,
  readPins,
  readSavedSnapshot,
  RenderSupersededError,
  removePin,
  revisionRenderDir,
  runMixKernelInWorker,
  sha256Hex,
  writeContractRender,
  writeContractStems,
  writeFileAtomic,
  writeSavedSnapshot,
  type RenderManifestV11,
} from './core/contract-writer';
import {
  renderProject,
  ServiceUnavailableError,
  type MixKernelRunner,
  type RenderOptions,
  type RenderOutput,
  type RenderProgress,
} from './core/mix';
import { parseBarsRange } from './core/schedule';
import { writePreviewCache } from './core/lane-cache';
import { readLaneBuffer, prepareLaneCache, commitLaneCache, discardLaneCache } from './core/lane-buffer-cache';
import { encodeWav } from './core/wav';
import { telemetryForSections, type MasterSectionAnalysis } from './core/master-analysis';
import type { MasterTelemetrySeries } from './core/fx/master-telemetry';
import { renderMeasurement } from '../analysis/core/render-measurement';
import { measurementKey } from '../analysis/core/render-metrics';
import type { DecodedWav } from '../library/core/wav';
import { runMediaWorker } from '../library/media-jobs';
import type { LoudnessResult } from './core/loudness';
import type { BitDepth } from './core/wav';

export interface RenderTimerAdapter {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export interface RenderDomainOptions {
  timers?: RenderTimerAdapter;
  useWorkerThreads?: boolean;
  /** Test-only hook to observe or intercept the mix kernel execution. */
  kernelRunner?: MixKernelRunner;
  /** Test-only voice factory fallback; omitted in production so missing synth returns 503. */
  fallbackVoiceFactory?: VoiceFactory;
  /** Test-only hook immediately before an autosave obtains its publication lock. */
  beforeAutosavePublish?: () => Promise<void>;
}

const defaultTimers: RenderTimerAdapter = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

interface PendingRenderJob {
  project: string;
  revision: number;
  autosave: boolean;
  stems: boolean;
  waiters: Array<{
    resolve: (manifest: RenderManifestV11) => void;
    reject: (err: Error) => void;
  }>;
}

const exportBodySchema = z
  .object({
    out: z.string().min(1).optional(),
    inline: z.boolean().optional(),
    bars: z.string().optional(),
    stems: z.boolean().optional(),
    bits: z.union([z.literal(16), z.literal(24), z.literal(32)]).optional(),
  })
  .refine((d) => Boolean(d.inline) || (typeof d.out === 'string' && d.out.length > 0), {
    message: 'Either out or inline: true is required',
  });

const saveBodySchema = z.object({
  by: z.string().min(1).optional(),
}).optional();

const renderBodySchema = z.object({
  wait: z.boolean().optional(),
  stems: z.boolean().optional(),
  by: z.string().min(1).optional(),
}).optional();

const pinBodySchema = z.object({
  action: z.enum(['pin', 'unpin']).optional(),
  unpin: z.boolean().optional(),
  revision: z.number().int().nonnegative(),
  by: z.string().min(1).optional(),
  note: z.string().optional(),
});

function sanitizePreviewKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function resolveInsideWorkspace(workspaceDir: string, requestedOut: string): string | null {
  const wsRoot = path.resolve(workspaceDir);
  const resolved = path.resolve(wsRoot, requestedOut);
  const rel = path.relative(wsRoot, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

const SAFE_STEM_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.wav$/;

export class PreviewSupersededError extends Error {
  readonly code = 'preview_superseded';
  constructor(message = 'Preview render superseded by a newer request') {
    super(message);
    this.name = 'PreviewSupersededError';
  }
}

export interface PreviewRenderRequest {
  slug: string;
  doc: ProjectDoc;
  barsKey: string;
  fromBeat?: number;
  toBeat?: number;
}

interface RenderJobState {
  state: 'idle' | 'rendering' | 'done' | 'failed';
  stage: RenderProgress['stage'];
  progress: number;
  etaSec: number | null;
  level: { peakDb: number; rmsDb: number } | null;
  result?: { file: string; durationSec: number; lufs: number; peakDbfs: number; revision: number; revealPath?: string };
  error?: string;
}
const jobResult = (manifest: RenderManifest): NonNullable<RenderJobState['result']> => ({
  file: manifest.path, durationSec: manifest.durationSec, lufs: manifest.loudnessLufs,
  peakDbfs: manifest.peakDbfs, revision: manifest.revision,
});

export interface RenderController {
  saveProject(slug: string, by?: string): Promise<{ revision: number; savedAt: string }>;
  ensureSaved(slug: string, by?: string): Promise<{ revision: number; saved: boolean }>;
  enqueueRender(slug: string, revision: number, autosave?: boolean, stems?: boolean): Promise<RenderManifestV11>;
  getOrRenderPreview(req: PreviewRenderRequest): Promise<Uint8Array>;
  getCachedPreviewPath(req: PreviewRenderRequest): Promise<string | null>;
  getActiveRender(): { project: string; revision: number } | null;
  getPendingRevisions(): Map<string, number>;
  getJob(slug: string): Promise<RenderJobState>;
  dispose(): void;
}

export function createRenderDomain(options: RenderDomainOptions = {}): DomainModule & {
  getController?: () => RenderController | null;
} {
  const timers = options.timers ?? defaultTimers;
  const useWorkerThreads = options.useWorkerThreads ?? true;

  let controller: RenderController | null = null;
  let initializedCtx: ServerContext | null = null;
  const exportTickets = new Map<string, { ctx: ServerContext; slug: string; file: string; revision: number; sha256: string; identity: { dev: number; ino: number; size: number; mtimeMs: number } }>();

  function ensureController(ctx: ServerContext): RenderController {
    if (controller && initializedCtx === ctx) {
      return controller;
    }
    initializedCtx = ctx;

    const pendingByProject = new Map<string, PendingRenderJob>();
    const idleTimers = new Map<string, unknown>();
    const editGeneration = new Map<string, number>();
    const lastSavedByProject = new Map<string, number>();
    const jobs = new Map<string, RenderJobState>();
    let activeJob: {
      project: string;
      revision: number;
      autosave: boolean;
      stems: boolean;
      superseded: boolean;
      acceptingWaiters: boolean;
      abortController: AbortController;
      waiters: PendingRenderJob['waiters'];
    } | null = null;
    let disposed = false;

    const getVoiceFactory = (): VoiceFactory | undefined =>
      ctx.services['synth.createVoice'] ?? options.fallbackVoiceFactory;

    const getKernelRunner = (): MixKernelRunner | undefined =>
      options.kernelRunner ?? (useWorkerThreads ? runMixKernelInWorker : undefined);

    const laneCache = (slug: string) => ({
      read: (laneId: string, key: string) => readLaneBuffer(ctx.store.dir(slug), laneId, key),
      prepare: () => prepareLaneCache(ctx.store.dir(slug)),
      commit: (stage:string, entries:Array<{laneId:string;key:string}>, signal?:AbortSignal) =>
        commitLaneCache(ctx.config.projectsRoot, ctx.store.dir(slug), stage, entries, ctx.config.cache.laneBytes, signal),
      discard: discardLaneCache,
    });

    const verifyWam = async (pin: import('../../shared/contract').PluginPin) => {
      const { descriptor } = await loadPluginResources(ctx.config.workspaceDir, pin);
      if (descriptor.determinism !== 'deterministic') console.warn(`WAM ${pin.id}@${pin.version} is not deterministic; lane cache disabled.`);
      return { deterministic: descriptor.determinism === 'deterministic', tailSec: descriptor.tailSec };
    };
    const runWam: NonNullable<import('./core/mix').RenderDeps['runWam']> = async (pin, state, input, events, sampleRate, signal, automation, seed) => {
      const plugin = await loadPluginResources(ctx.config.workspaceDir, pin);
      signal?.throwIfAborted();
      return renderPluginLane({ descriptor: plugin.descriptor, resources: plugin.resources, sampleRate, input, events, automation, seed, state: state ?? plugin.descriptor.state }, 30_000, signal);
    };
    const renderDocDirect = async (doc: ProjectDoc, opts: RenderOptions): Promise<RenderOutput> => {
      return renderProject(doc, opts, {
        createVoice: getVoiceFactory(),
        loadPcm: ctx.services['library.pcm'],
        runKernel: getKernelRunner(),
        laneCache: laneCache(doc.slug),
        verifyWam, runWam,
      });
    };

    const withStemStage = async <T>(slug:string, stems:boolean, run:(dir:string | undefined)=>Promise<T>): Promise<T> => {
      if (!stems) return run(undefined);
      const root=projectRenderDir(ctx.config.renderRoot,slug);
      await fs.mkdir(root,{recursive:true});
      const dir=await fs.mkdtemp(path.join(root,'.stems-'));
      try { return await run(dir); } finally { await fs.rm(dir,{recursive:true,force:true}); }
    };

    const renderDocForContract = async (doc: ProjectDoc, stems: boolean, signal?: AbortSignal, stemStageDir?:string, onProgress?: (p: RenderProgress) => void): Promise<RenderOutput> => {
      return renderProject(
        doc,
        { stems, bits: 24, signal, captureTelemetry: true, stemStageDir, onProgress },
        {
          createVoice: getVoiceFactory(),
          loadPcm: ctx.services['library.pcm'],
          runKernel: getKernelRunner(),
          laneCache: laneCache(doc.slug),
        verifyWam, runWam,
        },
      );
    };

    const stemJobs = new Map<string, Promise<RenderManifestV11>>();
    const ensureStems = (slug: string, revision: number): Promise<RenderManifestV11> => {
      const key = `${slug}:${revision}`;
      const pending = stemJobs.get(key);
      if (pending) return pending;
      const job = (async () => {
        const projectDir = ctx.store.dir(slug);
        const leaseId = `stems-${process.pid}-${revision}-${Math.random().toString(36).slice(2)}`;
        await registerRenderLease(projectDir, revision, leaseId, { slug });
        try {
          const manifestPath = path.join(revisionRenderDir(ctx.config.renderRoot, slug, revision), 'render.json');
          const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as RenderManifestV11;
          if (manifest.stems.length) return manifest;
          const snapshot = await readSavedSnapshot(projectDir, revision);
          if (!snapshot) throw new Error(`Snapshot for revision ${revision} is unavailable`);
          return await withStemStage(slug,true,async stage => {
            const output = await renderDocForContract(snapshot,true,undefined,stage);
            return writeContractStems({ renderRoot:ctx.config.renderRoot,projectDir,slug,revision,output });
          });
        } finally { await releaseRenderLease(projectDir, leaseId, { slug }); }
      })();
      stemJobs.set(key, job);
      void job.finally(() => stemJobs.delete(key)).catch(() => {});
      return job;
    };
    ctx.services['render.ensureStems'] = ensureStems;

    const pumpQueue = (): void => {
      if (disposed || activeJob !== null || pendingByProject.size === 0) return;

      const firstEntry = pendingByProject.entries().next().value;
      if (!firstEntry) return;
      const [slug, job] = firstEntry;
      pendingByProject.delete(slug);

      activeJob = {
        project: job.project,
        revision: job.revision,
        autosave: job.autosave,
        stems: job.stems,
        superseded: false,
        acceptingWaiters: true,
        abortController: new AbortController(),
        waiters: [...job.waiters],
      };
      jobs.set(slug, { state: 'rendering', stage: 'prepare', progress: 0, etaSec: null, level: null });

      void (async () => {
        const current = activeJob!;
        const projectDir = ctx.store.dir(current.project);
        const leaseId = `${process.pid}-${current.revision}-${timers.now()}-${Math.random().toString(36).slice(2, 8)}`;
        let leaseRegistered = false;
        try {
          const existingLatest = await readLatestManifest(ctx.config.renderRoot, current.project);
          if (existingLatest && current.revision < existingLatest.revision) {
            // Never render an older revision after a newer one
            current.acceptingWaiters = false;
            jobs.set(slug, { state: 'done', stage: 'encode', progress: 1, etaSec: 0, level: null, result: jobResult(existingLatest) });
            ctx.events.emit({ type: 'render_done', project: slug, revision: existingLatest.revision, latest: existingLatest });
            for (const w of current.waiters) w.resolve(existingLatest);
            return;
          }

          await registerRenderLease(projectDir, current.revision, leaseId, {
            slug: current.project,
            now: () => timers.now(),
          });
          leaseRegistered = true;

          ctx.events.emit({
            type: 'render_started',
            project: current.project,
            revision: current.revision,
          });

          // Render input is ALWAYS the frozen saved snapshot, never the live document
          let snapshot = await readSavedSnapshot(projectDir, current.revision);
          if (!snapshot) {
            snapshot = await ctx.store.snapshot(current.project, current.revision);
          }

          const manifestPath = path.join(revisionRenderDir(ctx.config.renderRoot, current.project, current.revision), 'render.json');
          let existing: RenderManifestV11 | undefined;
          try { existing = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as RenderManifestV11; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          let manifest: RenderManifestV11;
          if (existing) {
            manifest = current.stems ? await ensureStems(current.project, current.revision) : existing;
          } else {
            let lastEventAt = -Infinity;
            let renderStartedAt: number | null = null;
            manifest = await withStemStage(current.project,current.stems,async stage => {
              const output = await renderDocForContract(snapshot,current.stems,current.abortController.signal,stage, (p) => {
                const now = timers.now();
                if (renderStartedAt === null) renderStartedAt = now;
                const previous = jobs.get(slug)!;
                const progress = Math.max(previous.progress, p.totalFrames > 0 ? Math.min(1, p.renderedFrames / p.totalFrames) : 0);
                const elapsed = Math.max(0, (now - renderStartedAt) / 1000);
                const etaSec = p.stage === 'render' && progress > 0 && elapsed > 0 ? elapsed * (1 - progress) / progress : null;
                const next: RenderJobState = { state: 'rendering', stage: p.stage, progress, etaSec, level: { peakDb: p.peakDb, rmsDb: p.rmsDb } };
                jobs.set(slug, next);
                if (now - lastEventAt >= 500) {
                  lastEventAt = now;
                  ctx.events.emit({ type: 'render_progress', project: slug, revision: current.revision, job: next });
                }
              });
              if (current.autosave && current.superseded) throw new RenderSupersededError('Autosave render superseded by newer edits');
              return writeContractRender({
                renderRoot:ctx.config.renderRoot, projectDir, slug:current.project, revision:current.revision,
                sampleRate:snapshot.sampleRate || ctx.config.sampleRate || 48000, bitDepth:24, output,
                nowMs:timers.now(), beforePublish:current.autosave ? options.beforeAutosavePublish : undefined,
                mayPublish:async () => !current.autosave || (!current.superseded && (await ctx.store.get(current.project)).revision === current.revision),
              });
            });
          }

          const protectedRevs: number[] = [];
          const pendingForProj = pendingByProject.get(current.project);
          if (pendingForProj) protectedRevs.push(pendingForProj.revision);

          await pruneRendersAndSnapshots({
            renderRoot: ctx.config.renderRoot,
            projectDir,
            slug: current.project,
            renderKeep: ctx.config.renderKeep,
            protectedRevisions: protectedRevs,
          });

          if (current.stems && manifest.stems.length === 0) manifest = await ensureStems(current.project, current.revision);
          current.acceptingWaiters = false;
          jobs.set(slug, { state: 'done', stage: 'encode', progress: 1, etaSec: 0, level: null, result: jobResult(manifest) });
          ctx.events.emit({
            type: 'render_done',
            project: current.project,
            revision: current.revision,
            latest: manifest,
          });

          for (const w of current.waiters) {
            w.resolve(manifest);
          }
        } catch (err) {
          current.acceptingWaiters = false;
          const errorObj = err instanceof Error ? err : new Error(String(err));
          if (errorObj instanceof RenderSupersededError) {
            jobs.delete(slug);
            for (const w of current.waiters) w.reject(errorObj);
            return;
          }
          const previous = jobs.get(slug)!;
          jobs.set(slug, { ...previous, state: 'failed', etaSec: null, error: errorObj.message });
          ctx.events.emit({
            type: 'render_failed',
            project: current.project,
            revision: current.revision,
            error: errorObj.message,
          });
          for (const w of current.waiters) {
            w.reject(errorObj);
          }
        } finally {
          if (leaseRegistered) {
            await releaseRenderLease(projectDir, leaseId, {
              slug: current.project,
              now: () => timers.now(),
            }).catch(() => {});
          }
          activeJob = null;
          pumpQueue();
        }
      })();
    };

    const enqueueRender = (slug: string, revision: number, autosave = false, stems = !autosave): Promise<RenderManifestV11> => {
      return new Promise<RenderManifestV11>((resolve, reject) => {
        // If this exact revision is currently rendering and nothing newer is pending, attach waiter
        if (
          activeJob &&
          activeJob.project === slug &&
          activeJob.revision === revision &&
          activeJob.acceptingWaiters &&
          !activeJob.superseded &&
          !pendingByProject.has(slug)
        ) {
          if (!autosave) activeJob.autosave = false;
          if (stems) activeJob.stems = true;
          activeJob.waiters.push({ resolve, reject });
          return;
        }

        const existing = pendingByProject.get(slug);
        if (existing) {
          if (!autosave) existing.autosave = false;
          if (stems) existing.stems = true;
          // Newest-saved-revision-wins per project: coalesce older into newer
          if (revision > existing.revision) {
            existing.revision = revision;
          }
          existing.waiters.push({ resolve, reject });
        } else {
          pendingByProject.set(slug, {
            project: slug,
            revision,
            autosave,
            stems,
            waiters: [{ resolve, reject }],
          });
        }
        pumpQueue();
      });
    };

    const ensureSaved = async (slug: string, by: string = 'render'): Promise<{ revision: number; saved: boolean }> => {
      const doc = await ctx.store.get(slug);
      const projectDir = ctx.store.dir(slug);
      const lastSaved = await getLastSavedRevision(projectDir);
      const existingSnap = await readSavedSnapshot(projectDir, doc.revision);
      if (lastSaved === null || doc.revision > lastSaved || !existingSnap) {
        await writeSavedSnapshot(projectDir, doc, by, timers.now());
        lastSavedByProject.set(slug, Math.max(lastSavedByProject.get(slug) ?? -1, doc.revision));
        ctx.events.emit({ type: 'project_saved', project: slug, revision: doc.revision });
        return { revision: doc.revision, saved: true };
      }
      lastSavedByProject.set(slug, Math.max(lastSavedByProject.get(slug) ?? -1, lastSaved));
      return { revision: doc.revision, saved: false };
    };

    const saveProject = async (slug: string, by: string = 'api', autosaveGeneration?: number): Promise<{ revision: number; savedAt: string }> => {
      const doc = await ctx.store.get(slug);
      const projectDir = ctx.store.dir(slug);
      const entry = await writeSavedSnapshot(projectDir, doc, by, timers.now());
      lastSavedByProject.set(slug, Math.max(lastSavedByProject.get(slug) ?? -1, doc.revision));

      ctx.events.emit({
        type: 'project_saved',
        project: slug,
        revision: doc.revision,
      });

      // Fire-and-forget enqueue (errors are emitted via render_failed)
      if (autosaveGeneration === undefined || editGeneration.get(slug) === autosaveGeneration) {
        enqueueRender(slug, doc.revision, autosaveGeneration !== undefined, false).catch(() => {});
      }

      return { revision: entry.revision, savedAt: entry.savedAt };
    };

    // Subscribe to ops_applied for idle autosave
    const unsubOps = ctx.events.on('ops_applied', (ev) => {
      if (disposed) return;
      const generation = (editGeneration.get(ev.project) ?? 0) + 1;
      editGeneration.set(ev.project, generation);
      if (activeJob?.project === ev.project && activeJob.autosave) {
        activeJob.superseded = true;
        activeJob.abortController.abort(new RenderSupersededError('Autosave render superseded by newer edits'));
      }
      if (activePreview?.slug === ev.project && activePreview.revision < ev.revision) {
        activePreview.superseded = true;
        activePreview.abortController.abort(new PreviewSupersededError());
      }
      const pending = pendingByProject.get(ev.project);
      if (pending?.autosave) {
        pendingByProject.delete(ev.project);
        for (const waiter of pending.waiters) waiter.reject(new Error('Autosave render superseded by newer edits'));
      }
      const idleSec = ctx.config.autosaveIdleSec;
      if (!idleSec || idleSec <= 0) return;

      const prevTimer = idleTimers.get(ev.project);
      if (prevTimer !== undefined) {
        timers.clearTimeout(prevTimer);
      }

      const handle = timers.setTimeout(() => {
        idleTimers.delete(ev.project);
        if (disposed) return;
        void (async () => {
          try {
            const doc = await ctx.store.get(ev.project);
            const projectDir = ctx.store.dir(ev.project);
            let lastSaved = lastSavedByProject.get(ev.project);
            if (lastSaved === undefined) {
              lastSaved = (await getLastSavedRevision(projectDir)) ?? -1;
              lastSavedByProject.set(ev.project, lastSaved);
            }
            if (doc.revision > lastSaved) {
              await saveProject(ev.project, 'autosave', generation);
            }
          } catch {
            // Project may have been removed; ignore timer fire
          }
        })();
      }, idleSec * 1000);

      idleTimers.set(ev.project, handle);
    });

    // Preview render coordinator:
    // - Reuses renders/<slug>/<rev>/mix.wav for full-song previews (0 duplicate renders)
    // - Single-flight dedup per (slug, rev, barsKey) so concurrent <audio> Range/preload requests share 1 render
    // - Max 1 active preview render globally with latest-wins supersession per project (prevents 22 GB RAM stampedes)
    interface PendingPreviewJob {
      flightKey: string;
      slug: string;
      doc: ProjectDoc;
      barsKey: string;
      fromBeat?: number;
      toBeat?: number;
      projectDir: string;
      cacheKey: string;
      cacheFile: string;
      contractMixFile: string | null;
      waiters: Array<{
        resolve: (bytes: Uint8Array) => void;
        reject: (err: Error) => void;
      }>;
    }

    const inFlightPreviews = new Map<string, Promise<Uint8Array>>();
    const pendingPreviewsBySlug = new Map<string, PendingPreviewJob>();
    let activePreview: {
      flightKey: string;
      slug: string;
      revision: number;
      superseded: boolean;
      abortController: AbortController;
    } | null = null;

    const readExistingPreviewOrContract = async (
      contractMixFile: string | null,
      cacheFile: string,
    ): Promise<Uint8Array | null> => {
      if (contractMixFile) {
        try {
          const existing = await fs.readFile(contractMixFile);
          return new Uint8Array(existing.buffer, existing.byteOffset, existing.byteLength);
        } catch {
          // Not rendered to contract dir yet
        }
      }
      try {
        const cached = await fs.readFile(cacheFile);
        return new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength);
      } catch {
        return null;
      }
    };

    const pumpPreviewQueue = (): void => {
      if (disposed || activePreview !== null || pendingPreviewsBySlug.size === 0) return;

      const firstEntry = pendingPreviewsBySlug.entries().next().value;
      if (!firstEntry) return;
      const [slug, job] = firstEntry;
      pendingPreviewsBySlug.delete(slug);

      activePreview = {
        flightKey: job.flightKey,
        slug: job.slug,
        revision: job.doc.revision,
        superseded: false,
        abortController: new AbortController(),
      };

      void (async () => {
        const current = activePreview!;
        try {
          // Re-check disk before rendering in case a contract render finished while queued
          const alreadyOnDisk = await readExistingPreviewOrContract(job.contractMixFile, job.cacheFile);
          current.abortController.signal.throwIfAborted();
          if (alreadyOnDisk) {
            for (const w of job.waiters) w.resolve(alreadyOnDisk);
            return;
          }

          const out = await ctx.services['render.renderProject']!(job.doc, {
            fromBeat: job.fromBeat,
            toBeat: job.toBeat,
            stems: false,
            bits: 24,
            signal: current.abortController.signal,
          });
          current.abortController.signal.throwIfAborted();
          const wavBytes = out.mix;

          // Best-effort cache write (still serve bytes even if cache write fails)
          await writePreviewCache({
            projectDir: job.projectDir,
            projectsRoot: ctx.config.projectsRoot,
            requireProject: true,
            revision: job.doc.revision,
            key: job.cacheKey,
            data: wavBytes,
            signal: current.abortController.signal,
          }).catch(() => {});

          if (current.abortController.signal.aborted) {
            await fs.unlink(job.cacheFile).catch(() => {});
            current.abortController.signal.throwIfAborted();
          }

          for (const w of job.waiters) w.resolve(wavBytes);
        } catch (err) {
          const errorObj = current.superseded ? new PreviewSupersededError() : err instanceof Error ? err : new Error(String(err));
          for (const w of job.waiters) w.reject(errorObj);
        } finally {
          inFlightPreviews.delete(job.flightKey);
          activePreview = null;
          pumpPreviewQueue();
        }
      })();
    };

    const getCachedPreviewPath = async (req: PreviewRenderRequest): Promise<string | null> => {
      const { slug, doc, barsKey } = req;
      if (barsKey === 'all') {
        const dir = revisionRenderDir(ctx.config.renderRoot, slug, doc.revision);
        try {
          await fs.access(path.join(dir, 'render.json'));
          const file = path.join(dir, 'mix.wav');
          if ((await fs.stat(file)).isFile()) return file;
        } catch { /* No published contract mix. */ }
      }
      const file = path.join(ctx.store.dir(slug), 'cache', 'preview', `rev-${doc.revision}-bars-${barsKey}.wav`);
      try { return (await fs.stat(file)).isFile() ? file : null; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    };

    const getOrRenderPreview = async (req: PreviewRenderRequest): Promise<Uint8Array> => {
      const { slug, doc, barsKey, fromBeat, toBeat } = req;
      const fullSong = barsKey === 'all';
      const projectDir = ctx.store.dir(slug);
      const cacheKey = `rev-${doc.revision}-bars-${barsKey}.wav`;
      const cacheFile = path.join(projectDir, 'cache', 'preview', cacheKey);
      const contractMixFile = fullSong
        ? path.join(ctx.config.renderRoot, slug, String(doc.revision), 'mix.wav')
        : null;

      // 1. Fast path: reuse contract render (full song) or cached preview on disk
      const existing = await readExistingPreviewOrContract(contractMixFile, cacheFile);
      if (existing) return existing;

      // 2. Single-flight dedup: concurrent requests for the exact same (slug, rev, barsKey) share 1 render
      const flightKey = `${slug}:${doc.revision}:${barsKey}`;
      const existingFlight = inFlightPreviews.get(flightKey);
      if (existingFlight) {
        return existingFlight;
      }

      // 3. If a contract render is already running for this exact (slug, rev) full song, passively await it
      if (
        fullSong &&
        contractMixFile &&
        activeJob &&
        activeJob.project === slug &&
        activeJob.revision === doc.revision
      ) {
        const piggyback = new Promise<RenderManifestV11>((resolve, reject) => {
          activeJob!.waiters.push({ resolve, reject });
        }).then(
          async () => {
            const bytes = await readExistingPreviewOrContract(contractMixFile, cacheFile);
            if (bytes) return bytes;
            throw new Error('Contract render completed without mix.wav');
          },
          (err) => {
            if (
              err instanceof RenderSupersededError ||
              (err instanceof Error && /superseded/i.test(err.message))
            ) {
              throw new PreviewSupersededError('Active contract render was superseded by newer edits');
            }
            throw err;
          },
        );
        inFlightPreviews.set(flightKey, piggyback);
        piggyback.finally(() => {
          if (inFlightPreviews.get(flightKey) === piggyback) {
            inFlightPreviews.delete(flightKey);
          }
        }).catch(() => {});
        return piggyback;
      }

      // 4. Latest-wins per project: supersede any stale queued preview for this project,
      //    and mark a lower-revision active preview for this project as superseded.
      const prevQueued = pendingPreviewsBySlug.get(slug);
      if (prevQueued && prevQueued.flightKey !== flightKey) {
        pendingPreviewsBySlug.delete(slug);
        inFlightPreviews.delete(prevQueued.flightKey);
        const err = new PreviewSupersededError();
        for (const w of prevQueued.waiters) w.reject(err);
      }
      if (activePreview && activePreview.slug === slug && activePreview.revision < doc.revision) {
        activePreview.superseded = true;
        activePreview.abortController.abort(new PreviewSupersededError());
      }

      // 5. Enqueue into single-concurrency preview queue
      const promise = new Promise<Uint8Array>((resolve, reject) => {
        pendingPreviewsBySlug.set(slug, {
          flightKey,
          slug,
          doc,
          barsKey,
          fromBeat,
          toBeat,
          projectDir,
          cacheKey,
          cacheFile,
          contractMixFile,
          waiters: [{ resolve, reject }],
        });
        pumpPreviewQueue();
      });

      inFlightPreviews.set(flightKey, promise);
      return promise;
    };

    // Register cross-domain render service
    ctx.services['render.renderProject'] = async (doc, opts) => {
      return renderDocDirect(doc, opts);
    };

    controller = {
      saveProject,
      ensureSaved,
      enqueueRender,
      getOrRenderPreview,
      getCachedPreviewPath,
      getActiveRender: () =>
        activeJob ? { project: activeJob.project, revision: activeJob.revision } : null,
      getPendingRevisions: () =>
        new Map(Array.from(pendingByProject.entries()).map(([k, v]) => [k, v.revision])),
      getJob: async (slug) => {
        await ctx.store.get(slug);
        const latest = jobs.has(slug) ? null : await readLatestManifest(ctx.config.renderRoot, slug);
        const current = jobs.get(slug) ?? (latest
          ? { state: 'done', stage: 'encode', progress: 1, etaSec: 0, level: null, result: jobResult(latest) }
          : { state: 'idle', stage: 'prepare', progress: 0, etaSec: null, level: null }) as RenderJobState;
        const hostRoot = process.env.DOMIOS_APP_DATA_DIR;
        if (current.state === 'done' && current.result && hostRoot) {
          try {
            const root = await fs.realpath(hostRoot);
            const file = await fs.realpath(path.join(revisionRenderDir(ctx.config.renderRoot, slug, current.result.revision), 'mix.wav'));
            const relative = path.relative(root, file);
            if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
              return { ...current, result: { ...current.result, revealPath: file } };
            }
          } catch { /* No usable host-local path. */ }
        }
        return current;
      },
      dispose: () => {
        disposed = true;
        activeJob?.abortController.abort(new RenderSupersededError('Render controller disposed'));
        activePreview?.abortController.abort(new PreviewSupersededError('Render controller disposed'));
        unsubOps();
        for (const handle of idleTimers.values()) {
          timers.clearTimeout(handle);
        }
        idleTimers.clear();
        for (const job of pendingPreviewsBySlug.values()) {
          inFlightPreviews.delete(job.flightKey);
          for (const w of job.waiters) w.reject(new PreviewSupersededError('Render controller disposed'));
        }
        pendingPreviewsBySlug.clear();
      },
    };

    return controller;
  }

  return {
    id: 'render',

    getController: () => controller,

    init(ctx: ServerContext): void {
      ensureController(ctx);
    },

    routes(api: Hono, ctx: ServerContext): void {
      const ctrl = ensureController(ctx);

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

      // GET /projects/:slug/mix.wav?bars=&rev=  (preview render, cached in <project>/cache/preview/)
      api.get('/projects/:slug/mix.wav', async (c) => {
        const slug = c.req.param('slug');
        const barsParam = c.req.query('bars');
        const revParam = c.req.query('rev');
        const solo = c.req.query('solo');
        const quality = c.req.query('quality');
        if (quality !== undefined && quality !== 'preview') return c.json({ error: 'invalid_value', message: 'Unknown preview quality' }, 400);

        let doc: ProjectDoc;
        try {
          if (revParam !== undefined && revParam !== '') {
            const revNum = Number(revParam);
            if (!Number.isInteger(revNum) || revNum < 0) {
              return c.json({ error: 'invalid_value', message: 'rev must be a non-negative integer' }, 400);
            }
            const projectDir = ctx.store.dir(slug);
            const snap = await readSavedSnapshot(projectDir, revNum);
            if (snap) {
              doc = snap;
            } else {
              const live = await ctx.store.get(slug);
              if (live.revision !== revNum) {
                return c.json({ error: 'unknown_id', message: `Snapshot for revision ${revNum} not found` }, 404);
              }
              doc = live;
            }
          } else {
            doc = await ctx.store.get(slug);
          }
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        if (solo !== undefined && !doc.lanes.some((lane) => lane.id === solo)) {
          return c.json({ error: 'unknown_id', message: 'Track not found' }, 404);
        }
        if (solo !== undefined || quality === 'preview') {
          doc = {
            ...doc,
            ...(quality === 'preview' ? { sampleRate: 22050 } : {}),
            ...(solo !== undefined ? { lanes: doc.lanes.map((lane) => ({ ...lane, solo: lane.id === solo, mute: lane.id === solo ? false : lane.mute })) } : {}),
          };
        }

        let fromBeat: number | undefined;
        let toBeat: number | undefined;
        if (barsParam && barsParam.trim() !== '') {
          try {
            const range = parseBarsRange(barsParam, doc.tempo.sig[0] || 4);
            fromBeat = range.fromBeat;
            toBeat = range.toBeat;
          } catch (err) {
            return c.json({ error: 'invalid_value', message: err instanceof Error ? err.message : 'Invalid bars range' }, 400);
          }
        }

        const selection = barsParam?.trim() || 'all';
        const variant = solo !== undefined || quality === 'preview'
          ? `-variant-${sha256Hex(Buffer.from(JSON.stringify({ solo: solo ?? null, quality: quality ?? null }))).slice(0, 24)}` : '';
        const barsKey = `${sanitizePreviewKey(selection)}${variant}`;

        const previewRequest = { slug, doc, barsKey, fromBeat, toBeat };
        const previewTag = async (file: string): Promise<string | undefined> => {
          if (barsKey !== 'all' || file !== path.join(revisionRenderDir(ctx.config.renderRoot, slug, doc.revision), 'mix.wav')) return undefined;
          try { return `"${(JSON.parse(await fs.readFile(path.join(path.dirname(file), 'render.json'), 'utf8')) as RenderManifest).sha256}"`; }
          catch { return undefined; }
        };
        try {
          const cached = await ctrl.getCachedPreviewPath(previewRequest);
          if (cached) {
            try { return await serveWavFile(cached, c.req.raw, { revision: doc.revision, tag: await previewTag(cached) }); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
          if (c.req.method === 'HEAD') return c.json({ error: 'unknown_id', message: 'Preview has not been rendered.' }, 404);
          const wavBytes = await ctrl.getOrRenderPreview(previewRequest);
          const published = await ctrl.getCachedPreviewPath(previewRequest);
          if (published) {
            try { return await serveWavFile(published, c.req.raw, { revision: doc.revision, tag: await previewTag(published) }); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
          return serveWavBytes(wavBytes, c.req.raw, { revision: doc.revision, tag: `W/"${encodeURIComponent(slug)}-${doc.revision}-${barsKey}"` });
        } catch (err) {
          if (err instanceof PreviewSupersededError) return c.json({ error: err.code, message: err.message }, 409);
          if (err instanceof ServiceUnavailableError) return c.json({ error: 'service_unavailable', service: err.service, message: 'audio engine not available in this build' }, 503);
          return c.json({ error: 'render_failed', message: err instanceof Error ? err.message : String(err) }, 500);
        }
      });

      // POST /projects/:slug/export { out, bars?, stems?, bits? }
      api.post('/projects/:slug/export', async (c) => {
        const slug = c.req.param('slug');
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch {
          return c.json({ error: 'invalid_value', message: 'Request body must be valid JSON' }, 400);
        }

        const parsed = exportBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json({ error: 'invalid_value', message: parsed.error.issues[0]?.message ?? 'Invalid export parameters' }, 400);
        }

        const { out, inline = false, bars, stems = false, bits = 24 } = parsed.data;
        let resolvedOut: string | null = null;
        if (!inline) {
          resolvedOut = resolveInsideWorkspace(ctx.config.workspaceDir, out!);
          if (!resolvedOut) {
            return c.json({ error: 'out_of_bounds', message: 'Export path must resolve inside the workspace directory' }, 400);
          }
        }

        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch (err) {
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        let fromBeat: number | undefined;
        let toBeat: number | undefined;
        if (bars !== undefined && bars.trim() !== '') {
          try {
            const range = parseBarsRange(bars, doc.tempo.sig[0] || 4);
            fromBeat = range.fromBeat;
            toBeat = range.toBeat;
          } catch (err) {
            return c.json({ error: 'invalid_value', message: err instanceof Error ? err.message : 'Invalid bars range' }, 400);
          }
        }

        // Deep-clone document snapshot so concurrent edits cannot affect this export
        const frozenDoc = structuredClone(doc);

        let result: RenderOutput;
        try {
          result = await ctx.services['render.renderProject']!(frozenDoc, {
            fromBeat,
            toBeat,
            stems,
            bits: bits as BitDepth,
          });
        } catch (err) {
          if (err instanceof ServiceUnavailableError) {
            return c.json({ error: 'service_unavailable', service: err.service, message: 'audio engine not available in this build' }, 503);
          }
          return c.json({ error: 'render_failed', message: err instanceof Error ? err.message : String(err) }, 500);
        }

        if (inline) {
          return c.json({
            project: slug,
            revision: frozenDoc.revision,
            durationSec: Math.round(result.durationSec * 1000000) / 1000000,
            sampleRate: frozenDoc.sampleRate || ctx.config.sampleRate || 48000,
            bitDepth: bits,
            loudnessLufs: result.loudnessLufs,
            peakDbfs: result.peakDbfs,
            prePeakDbfs: result.prePeakDbfs ?? result.peakDbfs,
            stemsPoint: result.stemsPoint ?? 'post-lane-pre-master',
            sha256: sha256Hex(result.mix),
            mixBase64: Buffer.from(result.mix).toString('base64'),
            stems:
              stems && result.stems.length > 0
                ? result.stems.map((stem) => ({
                    name: stem.name,
                    lane: stem.lane,
                    wavBase64: Buffer.from(stem.wav).toString('base64'),
                  }))
                : [],
          });
        }

        await writeFileAtomic(resolvedOut!, result.mix);

        const writtenStems: Array<{ name: string; lane: string; path: string; absolutePath: string }> = [];
        if (stems && result.stems.length > 0) {
          const stemsDir = path.join(path.dirname(resolvedOut!), 'stems');
          await fs.mkdir(stemsDir, { recursive: true });
          for (const stem of result.stems) {
            const safeName = stem.name.replace(/[^a-zA-Z0-9._-]/g, '_');
            const stemPath = path.join(stemsDir, `${safeName}.wav`);
            await writeFileAtomic(stemPath, stem.wav);
            writtenStems.push({
              name: stem.name,
              lane: stem.lane,
              path: path.relative(ctx.config.workspaceDir, stemPath).split(path.sep).join('/'),
              absolutePath: stemPath,
            });
          }
        }

        // Only files created by this backend receive an opaque download capability.
        const realRoot = await fs.realpath(ctx.config.workspaceDir);
        const realOutput = await fs.realpath(resolvedOut!);
        const outputWithinRoot = resolveInsideWorkspace(realRoot, realOutput);
        let downloadId: string | undefined;
        if (outputWithinRoot) {
          const handle = await fs.open(realOutput, 'r');
          let info: Awaited<ReturnType<typeof handle.stat>>;
          try { info = await handle.stat(); } finally { await handle.close(); }
          downloadId = randomUUID();
          exportTickets.set(downloadId, { ctx, slug, file: realOutput, revision: frozenDoc.revision, sha256: sha256Hex(result.mix), identity: { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs } });
          if (exportTickets.size > 128) exportTickets.delete(exportTickets.keys().next().value!);
        }
        return c.json({
          project: slug,
          revision: frozenDoc.revision,
          ...(downloadId ? { downloadId } : {}),
          out: path.relative(ctx.config.workspaceDir, resolvedOut!).split(path.sep).join('/'),
          absolutePath: resolvedOut!,
          durationSec: Math.round(result.durationSec * 1000000) / 1000000,
          sampleRate: frozenDoc.sampleRate || ctx.config.sampleRate || 48000,
          bitDepth: bits,
          loudnessLufs: result.loudnessLufs,
          peakDbfs: result.peakDbfs,
          prePeakDbfs: result.prePeakDbfs ?? result.peakDbfs,
          stemsPoint: result.stemsPoint ?? 'post-lane-pre-master',
          sha256: sha256Hex(result.mix),
          stems: writtenStems,
        });
      });

      // Opaque per-export capability; never accepts a caller-supplied filesystem path.
      api.on(['GET', 'HEAD'], '/projects/:slug/exports/:id', async (c) => {
        const ticket = exportTickets.get(c.req.param('id'));
        if (!ticket || ticket.ctx !== ctx || ticket.slug !== c.req.param('slug')) return c.json({ error: 'unknown_id', message: 'Export not found; export it again.' }, 404);
        try { await ctx.store.get(ticket.slug); } catch { return c.json({ error: 'unknown_id', message: 'Project not found.' }, 404); }
        try {
          const response = await serveWavFile(ticket.file, c.req.raw, { revision: ticket.revision, tag: `"${ticket.sha256}"`, expectedFile: ticket.identity, cacheControl: 'private, no-store' });
          response.headers.set('Content-Disposition', `attachment; filename="audio.wav"; filename*=UTF-8''${encodeURIComponent(path.basename(ticket.file)).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`);
          return response;
        } catch (error) {
          if (['ENOENT', 'ESTALE'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            exportTickets.delete(c.req.param('id'));
            return c.json({ error: 'export_changed', message: 'Export is unavailable or changed; export it again.' }, 410);
          }
          throw error;
        }
      });

      // POST /projects/:slug/save
      api.post('/projects/:slug/save', async (c) => {
        const slug = c.req.param('slug');
        let rawBody: unknown = undefined;
        try {
          const text = await c.req.text();
          if (text.trim().length > 0) rawBody = JSON.parse(text);
        } catch {
          return c.json({ error: 'invalid_value', message: 'Request body must be valid JSON' }, 400);
        }
        const parsed = saveBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json({ error: 'invalid_value', message: 'Invalid save parameters' }, 400);
        }

        try {
          const saved = await ctrl.saveProject(slug, parsed.data?.by ?? 'api');
          return c.json({
            project: slug,
            revision: saved.revision,
            savedAt: saved.savedAt,
            queued: true,
          });
        } catch (err) {
          if (err instanceof ProjectBusyError) {
            return c.json({ error: err.code, message: err.message }, 503);
          }
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }
      });

      // POST /projects/:slug/render { wait? }
      api.post('/projects/:slug/render', async (c) => {
        const slug = c.req.param('slug');
        let rawBody: unknown = undefined;
        try {
          const text = await c.req.text();
          if (text.trim().length > 0) rawBody = JSON.parse(text);
        } catch {
          return c.json({ error: 'invalid_value', message: 'Request body must be valid JSON' }, 400);
        }
        const parsed = renderBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json({ error: 'invalid_value', message: 'Invalid render parameters' }, 400);
        }

        const wait = parsed.data?.wait ?? true;
        const by = parsed.data?.by ?? 'render';

        let revision: number;
        try {
          const savedState = await ctrl.ensureSaved(slug, by);
          revision = savedState.revision;
        } catch (err) {
          if (err instanceof ProjectBusyError) {
            return c.json({ error: err.code, message: err.message }, 503);
          }
          return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
        }

        const promise = ctrl.enqueueRender(slug, revision, false, parsed.data?.stems ?? true);

        if (!wait) {
          promise.catch(() => {});
          return c.json({ project: slug, revision, status: 'queued' }, 202);
        }

        try {
          const manifest = await promise;
          return c.json({
            project: slug,
            revision: manifest.revision,
            path: manifest.path,
            durationSec: manifest.durationSec,
            sampleRate: manifest.sampleRate,
            bitDepth: manifest.bitDepth,
            loudnessLufs: manifest.loudnessLufs,
            peakDbfs: manifest.peakDbfs,
            prePeakDbfs: manifest.prePeakDbfs,
            stemsPoint: manifest.stemsPoint ?? 'post-lane-pre-master',
            stems: manifest.stems,
            renderedAt: manifest.renderedAt,
            sha256: manifest.sha256,
            render: manifest,
          });
        } catch (err) {
          if (err instanceof ServiceUnavailableError) {
            return c.json({ error: 'service_unavailable', service: err.service, message: 'audio engine not available in this build' }, 503);
          }
          return c.json({ error: 'render_failed', message: err instanceof Error ? err.message : String(err) }, 500);
        }
      });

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
    },
  };
}

const renderDomain: DomainModule = createRenderDomain();
export default renderDomain;

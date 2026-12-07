import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError, atomicWriteJson, resolveContainedPath } from './projects.mjs';
import { HARD_25MB_LIMIT, MAX_LOG_LINES } from './exporter/constants.mjs';
import { CreateExportRequestSchema, ALL_DESTINATION_BATCH_PRESETS, PRESET_CONFIGS, resolveRenderCategory, resolveDestinationMetadata, computeMusicLockState, validateExportFps } from './exporter/presets.mjs';

import { executionMethods } from './exporter/execution.mjs';
import { compositionMethods } from './exporter/composition.mjs';
import { previewMethods } from './exporter/preview.mjs';
import { segmentRenderMethods } from './exporter/segment-render.mjs';

export { CreateExportRequestSchema, ALL_DESTINATION_BATCH_PRESETS, EXPORT_PRESET_CONFIGS, resolveRenderCategory, resolveDestinationMetadata, computeMusicLockState, validateExportFps } from './exporter/presets.mjs';
export { buildLoudnormFilter, buildAspectFramingFilters, buildReelsBlurredFillFilter, FFMPEG_BLEND_MODE_MAP, buildPiecewiseOpacityExpr, buildDiagonalClayRevealFilter, buildPiecewiseVolumeExpr } from './exporter/filters.mjs';
export { computeAudioCrossCorrelationDrift, verifyExportedAudio } from './exporter/audio-verification.mjs';
export { buildAtempoFilters, isImageAsset } from './exporter/assets.mjs';

export class ExportManager {
  constructor({ projectStore, sseHub, configStore = null, getLoopbackOrigin, maxConcurrency = null }) {
    this.projectStore = projectStore;
    this.sseHub = sseHub;
    this.configStore = configStore;
    this.getLoopbackOrigin = getLoopbackOrigin || (() => null);
    const envMax = Number(process.env.VIDEO_STUDIO_MAX_EXPORT_CONCURRENCY);
    this.maxConcurrency = Math.max(
      1,
      Number.isInteger(maxConcurrency) && maxConcurrency > 0
        ? maxConcurrency
        : Number.isInteger(envMax) && envMax > 0
          ? envMax
          : 1,
    );
    this.jobs = new Map();
    this.controllers = new Map();
    this.pendingQueue = [];
    this.runningCount = 0;
  }

  get activeJobCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)) {
        count += 1;
      }
    }
    return count;
  }

  hasActiveJobForProject(slug) {
    for (const job of this.jobs.values()) {
      if (
        job.projectSlug === slug &&
        ['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)
      ) {
        return true;
      }
    }
    return false;
  }

  listJobs(projectSlug = null) {
    const all = [...this.jobs.values()];
    const filtered = projectSlug ? all.filter((j) => j.projectSlug === projectSlug) : all;
    filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return filtered;
  }

  async loadProjectJobsFromDisk(slug) {
    try {
      const projectDir = await this.projectStore.getProjectDir(slug);
      const jobsFile = await resolveContainedPath(projectDir, 'renders', 'jobs.json');
      const raw = await fsp.readFile(jobsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const job of parsed) {
          if (job?.jobId && !this.jobs.has(job.jobId)) {
            this.jobs.set(job.jobId, job);
          }
        }
      }
    } catch {
      // no persisted jobs yet
    }
    return this.listJobs(slug);
  }

  async persistProjectJobs(slug) {
    try {
      const projectDir = await this.projectStore.getProjectDir(slug);
      const jobsFile = await resolveContainedPath(projectDir, 'renders', 'jobs.json');
      const projectJobs = this.listJobs(slug).slice(0, 50);
      await atomicWriteJson(jobsFile, projectJobs);
    } catch {
      // ignore persistence error if project was deleted
    }
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new HttpError(404, `Export job '${jobId}' not found`, 'job_not_found');
    }
    return job;
  }

  appendLog(job, message) {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
    job.logs.push(line);
    if (job.logs.length > MAX_LOG_LINES) {
      job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
    }
  }

  emitJobEvent(job, forceType = null) {
    job.updatedAt = new Date().toISOString();
    const type =
      forceType ||
      (job.status === 'completed'
        ? 'export_complete'
        : job.status === 'failed' || job.status === 'cancelled'
          ? 'export_failed'
          : 'export_progress');

    this.sseHub.broadcast({
      type,
      job: structuredClone(job),
    });
  }

  async ingestExternalProgress(slug, progressPayload) {
    const nowIso = new Date().toISOString();
    const existing = this.jobs.get(progressPayload.jobId);
    const pct =
      progressPayload.progressPct !== undefined
        ? progressPayload.progressPct
        : progressPayload.progress !== undefined
          ? Number((progressPayload.progress * 100).toFixed(1))
          : existing?.progressPct ?? 0;

    const outputs = existing?.outputs ? [...existing.outputs] : [];
    if (progressPayload.outputPath && !outputs.some((o) => o.relPath === progressPayload.outputPath)) {
      outputs.push({
        kind: 'video',
        filename: path.basename(progressPayload.outputPath),
        relPath: progressPayload.outputPath,
        sizeBytes: progressPayload.outputBytes ?? 0,
        mimeType: 'video/mp4',
        under25Mb: progressPayload.outputBytes !== undefined ? progressPayload.outputBytes < HARD_25MB_LIMIT : undefined,
      });
    }
    if (progressPayload.srtPath && !outputs.some((o) => o.relPath === progressPayload.srtPath)) {
      outputs.push({
        kind: 'captions_srt',
        filename: path.basename(progressPayload.srtPath),
        relPath: progressPayload.srtPath,
        sizeBytes: 0,
        mimeType: 'text/plain; charset=utf-8',
      });
    }

    const job = {
      jobId: progressPayload.jobId,
      projectSlug: slug,
      preset: progressPayload.preset,
      status: progressPayload.status,
      phase: progressPayload.phase ?? progressPayload.status,
      progressPct: Math.max(0, Math.min(100, pct)),
      etaSeconds: progressPayload.etaSeconds ?? progressPayload.etaSec ?? existing?.etaSeconds ?? null,
      frame: progressPayload.frame ?? existing?.frame,
      totalFrames: progressPayload.totalFrames ?? existing?.totalFrames,
      fps: progressPayload.fps ?? existing?.fps,
      logs: existing?.logs ?? [],
      outputs,
      under25MbCompliant:
        progressPayload.outputBytes !== undefined
          ? progressPayload.outputBytes < HARD_25MB_LIMIT
          : existing?.under25MbCompliant,
      error: progressPayload.error ?? existing?.error,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      completedAt:
        progressPayload.status === 'completed' ? nowIso : existing?.completedAt,
    };

    this.jobs.set(job.jobId, job);
    await this.persistProjectJobs(slug);
    this.emitJobEvent(job);
    return job;
  }

  assertMusicLockCompliant(project) {
    if (!project.musicLock) return;
    const expectedTrack = String(project.musicLock.track || '').toLowerCase();
    const expectedBase = path
      .basename(project.musicLock.trackPath || project.musicLock.track)
      .toLowerCase();
    const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
    const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));
    const activeAudioClips = project.timeline.clips.filter((c) => {
      const tr = tracksById.get(c.trackId);
      return tr?.kind === 'audio' && !tr.muted && !c.muted && c.volume > 0;
    });
    for (const clip of activeAudioClips) {
      const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
      const candidates = [
        asset?.relPath ? path.basename(asset.relPath).toLowerCase() : '',
        asset?.name ? asset.name.toLowerCase() : '',
        clip.name.toLowerCase(),
      ].filter(Boolean);
      const ok = candidates.some((c) => c === expectedBase || c.includes(expectedTrack));
      if (!ok) {
        const expected = {
          track: project.musicLock.track,
          trackPath: project.musicLock.trackPath ?? null,
          startS: project.musicLock.startS ?? 0,
          dropFrame: project.musicLock.dropFrame ?? 0,
        };
        const actual = {
          clipId: clip.id,
          clipName: clip.name,
          asset: asset?.relPath || clip.name,
        };
        throw new HttpError(
          409,
          `Export refused: audio clip '${clip.name}' differs from music.lock track '${project.musicLock.track}'`,
          'music_lock_mismatch',
          {
            error: 'music_lock_mismatch',
            expected,
            actual,
            expectedTrack: project.musicLock.track,
            actualAsset: actual.asset,
            clipId: clip.id,
          },
        );
      }
    }
  }

  assertPinnedOriginalReferenceCompliant(project) {
    for (const clip of project.timeline.clips) {
      const allRefs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
      const pinnedOrig = allRefs.find((r) => r.role === 'original_reference' && r.sha256);
      if (!pinnedOrig?.sha256) continue;

      const takes = clip.takes || [];
      const activeTake =
        (clip.activeTakeId ? takes.find((t) => t.id === clip.activeTakeId) : null) ??
        takes[takes.length - 1] ??
        null;

      if (activeTake?.originalRefHash && activeTake.originalRefHash !== pinnedOrig.sha256) {
        throw new HttpError(
          409,
          `Export refused: active take '${activeTake.id}' on clip '${clip.id}' does not match pinned original_reference hash`,
          'original_reference_hash_mismatch',
          {
            error: 'original_reference_hash_mismatch',
            clipId: clip.id,
            takeId: activeTake.id,
            expectedHash: pinnedOrig.sha256,
            actualHash: activeTake.originalRefHash,
          },
        );
      }
      if (
        !activeTake &&
        clip.generation?.originalRefHash &&
        clip.generation.originalRefHash !== pinnedOrig.sha256
      ) {
        throw new HttpError(
          409,
          `Export refused: clip '${clip.id}' generation does not match pinned original_reference hash`,
          'original_reference_hash_mismatch',
          {
            error: 'original_reference_hash_mismatch',
            clipId: clip.id,
            expectedHash: pinnedOrig.sha256,
            actualHash: clip.generation.originalRefHash,
          },
        );
      }
    }
  }

  assertNoHeldShotSlots(project) {
    const held = [];
    for (const clip of project.timeline?.clips || []) {
      if (clip.slot?.status === 'hold') {
        held.push({
          clipId: clip.id,
          shotId: clip.slot.shotId,
          cutIndex: clip.slot.cutIndex ?? null,
          reason: clip.slot.holdReason || clip.slot.ownerNote || 'Shot slot is on HOLD',
        });
      }
    }
    if (held.length > 0) {
      const summary = held.map((h) => `${h.shotId} (${h.reason})`).join('; ');
      throw new HttpError(
        409,
        `Export refused: ${held.length} shot slot(s) on HOLD — ${summary}`,
        'slot_on_hold',
        {
          error: 'slot_on_hold',
          heldSlots: held,
        },
      );
    }
  }

  assertExportFpsCompliant(project, preset, requestedFps) {
    const presetCfg = PRESET_CONFIGS[preset];
    if (!presetCfg) return;
    if (presetCfg.mode === 'preview' || presetCfg.mode === 'gif' || presetCfg.mode === 'poster' || presetCfg.mode === 'contact_sheet') {
      return;
    }
    const projectFps = project.metadata.fps ?? 30;
    if (requestedFps === undefined || requestedFps === null) return;
    const check = validateExportFps(projectFps, requestedFps);
    if (!check.ok) {
      throw new HttpError(400, check.error, 'invalid_export_fps', check);
    }
  }

  async resolveDestinationForPreset(preset, fallbackAspect = '16:9') {
    let destinations = [];
    if (this.configStore) {
      try {
        const cfg = await this.configStore.getConfig();
        destinations = cfg?.destinations || [];
      } catch {
        destinations = [];
      }
    }
    return resolveDestinationMetadata(preset, destinations, fallbackAspect);
  }

  enqueueValidatedJob(project, preset, req, { concurrencyLimit = null, destinationMeta = null } = {}) {
    const slug = project.metadata.slug;
    const jobId = `exp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const renderCategory = resolveRenderCategory(preset);
    const dest =
      destinationMeta ||
      resolveDestinationMetadata(preset, [], project.metadata.canvas?.aspectRatio || '16:9');
    const musicLockState = computeMusicLockState(project);
    const job = {
      jobId,
      projectSlug: slug,
      projectTitle: project.metadata.title,
      projectRevision: project.metadata.revision,
      preset,
      renderCategory,
      destinationId: dest.destinationId,
      destinationName: dest.destinationName,
      aspect: dest.aspect,
      musicLockState,
      musicLockTrack: project.musicLock?.track ?? null,
      status: 'queued',
      phase: 'queued',
      progressPct: 0,
      etaSeconds: null,
      theme: req.theme ?? project.metadata.theme ?? 'dark',
      logs: [],
      outputs: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const controller = new AbortController();
    this.jobs.set(jobId, job);
    this.controllers.set(jobId, controller);
    this.appendLog(job, `Queued export job ${jobId} (preset=${preset})`);
    this.emitJobEvent(job, 'export_progress');

    const effectiveLimit = Math.max(
      1,
      Math.min(this.maxConcurrency, concurrencyLimit ?? this.maxConcurrency),
    );
    this.pendingQueue.push({
      job,
      project,
      req: { ...req, preset },
      signal: controller.signal,
      concurrencyLimit: effectiveLimit,
    });
    this.drainQueue();
    return job;
  }

  drainQueue() {
    while (this.pendingQueue.length > 0) {
      const next = this.pendingQueue[0];
      const limit = Math.max(1, Math.min(this.maxConcurrency, next.concurrencyLimit || this.maxConcurrency));
      if (this.runningCount >= limit) break;
      this.pendingQueue.shift();
      if (next.signal.aborted || next.job.status === 'cancelled') continue;
      this.runningCount += 1;
      void this.executeJob(next.job, next.project, next.req, next.signal).finally(() => {
        this.runningCount = Math.max(0, this.runningCount - 1);
        this.drainQueue();
      });
    }
  }

  async startExport(slug, rawRequest) {
    const parsed = CreateExportRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid export request', 'validation_error', parsed.error.flatten());
    }
    const req = parsed.data;
    if (!req.preset) {
      throw new HttpError(400, 'Export request requires preset', 'validation_error');
    }
    const project = await this.projectStore.getProject(slug);
    this.assertNoHeldShotSlots(project);
    this.assertMusicLockCompliant(project);
    this.assertPinnedOriginalReferenceCompliant(project);
    this.assertExportFpsCompliant(project, req.preset, req.fps);

    const destinationMeta = await this.resolveDestinationForPreset(
      req.preset,
      project.metadata.canvas?.aspectRatio || '16:9',
    );
    return this.enqueueValidatedJob(project, req.preset, req, { destinationMeta });
  }

  async startBatchExport(slug, rawRequest) {
    const parsed = CreateExportRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid batch export request', 'validation_error', parsed.error.flatten());
    }
    const req = parsed.data;
    const presets =
      req.presets && req.presets.length > 0
        ? [...new Set(req.presets)]
        : req.all || !req.preset
          ? [...ALL_DESTINATION_BATCH_PRESETS]
          : [req.preset];

    const project = await this.projectStore.getProject(slug);
    // Enforce HOLD cascade, music.lock & pinned original_reference BEFORE queuing ANY job
    this.assertNoHeldShotSlots(project);
    this.assertMusicLockCompliant(project);
    this.assertPinnedOriginalReferenceCompliant(project);
    for (const preset of presets) {
      this.assertExportFpsCompliant(project, preset, req.fps);
    }

    // H6: Enforce bounded batch concurrency respecting req.concurrency and server maxConcurrency
    const effectiveConcurrency = Math.max(1, Math.min(req.concurrency ?? 1, this.maxConcurrency));
    const batchId = `batch_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const jobs = [];
    for (const preset of presets) {
      const destinationMeta = await this.resolveDestinationForPreset(
        preset,
        project.metadata.canvas?.aspectRatio || '16:9',
      );
      jobs.push(
        this.enqueueValidatedJob(project, preset, req, {
          concurrencyLimit: effectiveConcurrency,
          destinationMeta,
        }),
      );
    }
    return { batchId, concurrency: effectiveConcurrency, jobs };
  }

  async cancelJob(jobId) {
    const job = this.getJob(jobId);
    // Remove from pending queue if not started yet
    const qIdx = this.pendingQueue.findIndex((item) => item.job.jobId === jobId);
    if (qIdx >= 0) {
      this.pendingQueue.splice(qIdx, 1);
    }
    const controller = this.controllers.get(jobId);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    if (['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)) {
      job.status = 'cancelled';
      job.phase = 'cancelled';
      job.error = 'Cancelled by user';
      this.appendLog(job, 'Export job cancelled');
      await this.persistProjectJobs(job.projectSlug);
      this.emitJobEvent(job, 'export_failed');
    }
    return job;
  }

  async cancelAllActiveJobs() {
    this.pendingQueue.length = 0;
    for (const [jobId, controller] of this.controllers.entries()) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      const job = this.jobs.get(jobId);
      if (job && ['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)) {
        job.status = 'cancelled';
        job.phase = 'cancelled';
        job.error = 'Server shutting down';
      }
    }
    this.controllers.clear();
  }

}

for (const methods of [executionMethods, compositionMethods, previewMethods, segmentRenderMethods]) {
  const descriptors = Object.getOwnPropertyDescriptors(methods);
  for (const descriptor of Object.values(descriptors)) descriptor.enumerable = false;
  Object.defineProperties(ExportManager.prototype, descriptors);
}

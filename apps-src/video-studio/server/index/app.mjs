import { resolveWorkspaceDir } from '../workspace.mjs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Hono } from 'hono';
import { HttpError, ProjectStore, projectsDirFromConfig, resolveContainedPath } from '../projects.mjs';
import { SseHub } from '../events.mjs';
import { applyOpsBatch } from '../ops.mjs';
import { generateThumbnail, guessMimeType, isImageFilename } from '../media.mjs';
import { setCaptureWorkspaceDir } from '../capture.mjs';
import { ExportManager, computeMusicLockState, resolveDestinationMetadata, resolveRenderCategory } from '../exporter.mjs';
import { EngineAdapterRegistry, StudioConfigStore } from '../config.mjs';
import { createGenerationTransport } from '../adapters/transport.mjs';
import { isExcludedLibraryFile, isVideoLibraryFile, renderPosterThumbRel } from './helpers.mjs';
import { registerCoreRoutes } from './core-routes.mjs';
import { registerLibraryRoutes } from './library-routes.mjs';
import { registerMediaRoutes } from './media-routes.mjs';
import { registerOutputRoutes } from './output-routes.mjs';

export function createStudioApp(options = {}, entryModuleUrl) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir, process.env, process.cwd());
  setCaptureWorkspaceDir(workspaceDir);
  // A launch flag or env var pins the projects folder; otherwise Settings' "Projects folder" (project.root) picks it.
  const pinnedProjectsDir = options.projectsDir || process.env.VIDEO_STUDIO_PROJECTS_DIR || null;
  const projectsDir = path.resolve(pinnedProjectsDir || path.join(workspaceDir, 'projects'));
  const appId = options.appId ?? process.env.DOMIOS_APP_ID ?? null;
  const keepaliveMs = options.keepaliveMs ?? 15_000;

  let boundOrigin = null;
  const getLoopbackOrigin = () => boundOrigin;
  const setLoopbackOrigin = (origin) => {
    boundOrigin = origin;
  };

  const configStore = new StudioConfigStore({
    workspaceDir,
    configPath: options.configPath,
    nodeProbeFn: options.nodeProbeFn,
  });
  const projectStore = new ProjectStore({
    workspaceDir,
    projectsDir,
    resolveProjectsDir: pinnedProjectsDir ? undefined : async () =>
      projectsDirFromConfig(workspaceDir, await configStore.getConfig().catch(() => null)),
  });
  projectStore.configStore = configStore;
  const engineRegistry = new EngineAdapterRegistry({
    workspaceDir,
    enginesDir: options.enginesDir,
  });
  const sseHub = new SseHub({ keepaliveMs });
  const maxImportBytes = options.maxImportBytes;
  const exportManager = new ExportManager({
    projectStore,
    sseHub,
    configStore,
    getLoopbackOrigin,
  });

  function extractActorFromHeaders(c, fallbackKind = 'owner') {
    const kindHeader = c.req.header('x-actor-kind');
    const kind = kindHeader === 'agent' || kindHeader === 'owner' ? kindHeader : fallbackKind;
    const actor = { kind };
    const name = c.req.header('x-actor-name');
    const tab = c.req.header('x-actor-tab');
    const task = c.req.header('x-actor-task');
    if (name) actor.name = name;
    if (tab) actor.tab = tab;
    if (task) actor.task = task;
    return actor;
  }

  function inferPresetFromRenderFilename(filename) {
    const lower = String(filename || '').toLowerCase();
    if (lower.includes('-preview-540p-') || lower.startsWith('preview-')) return 'preview_540p';
    if (lower.includes('-rough-cut-')) return 'rough_cut';
    if (lower.includes('-16x9-4k-')) return 'youtube_16x9_4k';
    if (lower.includes('-16x9-master-')) return 'hero_16x9_master';
    if (lower.includes('-16x9-share-')) return 'hero_16x9_share';
    if (lower.includes('-9x16-cut-')) return 'short_9x16_cut';
    if (lower.includes('-4x5-feed-')) return 'instagram_4x5_feed';
    if (lower.includes('-1x1-square-')) return 'square_1x1';
    if (lower.includes('-threads-9x16-')) return 'threads_9x16';
    if (lower.includes('-poster')) return 'poster_png';
    if (lower.includes('-contact-sheet')) return 'contact_sheet_png';
    if (lower.endsWith('.gif')) return 'silent_gif_loop';
    return 'hero_16x9_master';
  }

  function normalizeRenderVideoFps(rawFps) {
    const n = Number(rawFps);
    if (!Number.isFinite(n) || n <= 0 || n > 120) return null;
    if (Math.abs(n - 23.976) <= 0.02 || Math.abs(n - 23.98) <= 0.02) return 23.98;
    if (Math.abs(n - 29.97) <= 0.02) return 29.97;
    if (Math.abs(n - 59.94) <= 0.02) return 59.94;
    const rounded = Math.round(n);
    if (Math.abs(n - rounded) <= 0.05) return rounded;
    return null;
  }

  function matchesDestinationFilter(item, rawFilter) {
    if (!rawFilter) return true;
    const needle = String(rawFilter).trim().toLowerCase();
    if (!needle) return true;
    const candidates = [
      item.destinationName,
      item.destinationId,
      item.preset,
      item.aspect,
    ]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase());
    return candidates.some((c) => c === needle || c.includes(needle));
  }

  async function collectProjectRenderItems(targetSlug, configDestinations = []) {
    const project = await projectStore.getProject(targetSlug);
    const projectDir = await projectStore.getProjectDir(targetSlug);
    const rendersDir = await resolveContainedPath(projectDir, 'renders');
    const jobs = await exportManager.loadProjectJobsFromDisk(targetSlug);
    const jobByFilename = new Map();
    for (const job of jobs) {
      for (const out of job.outputs || []) {
        if (out?.filename && !jobByFilename.has(out.filename)) {
          jobByFilename.set(out.filename, job);
        }
      }
      if (job.relPath) {
        const base = path.basename(job.relPath);
        if (base && !jobByFilename.has(base)) {
          jobByFilename.set(base, job);
        }
      }
    }

    const renderItems = [];
    let entries;
    try {
      entries = await fsp.readdir(rendersDir, { withFileTypes: true });
    } catch {
      return renderItems;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (isExcludedLibraryFile(entry.name)) continue;
      const abs = path.join(rendersDir, entry.name);
      const st = await fsp.stat(abs);
      const mimeType = guessMimeType(entry.name);
      const job = jobByFilename.get(entry.name) || null;
      const inferredPreset = job?.preset || inferPresetFromRenderFilename(entry.name);
      const renderCategory =
        job?.renderCategory ||
        (inferredPreset === 'preview_540p' || inferredPreset === 'rough_cut'
          ? 'preview'
          : resolveRenderCategory(inferredPreset));
      const destMeta = resolveDestinationMetadata(
        job?.destinationId === 'rough_cut' ? 'rough_cut' : inferredPreset,
        configDestinations,
        project.metadata.canvas?.aspectRatio || '16:9',
      );
      const destinationId = job?.destinationId || destMeta.destinationId;
      const destinationName = job?.destinationName || destMeta.destinationName;
      const aspect = job?.aspect || destMeta.aspect;
      const matchedConfigDest = Array.isArray(configDestinations)
        ? configDestinations.find(
            (d) =>
              d &&
              (d.id === destinationId ||
                d.presetKey === inferredPreset ||
                d.id === inferredPreset),
          )
        : null;
      const fps =
        normalizeRenderVideoFps(job?.targetFps) ??
        normalizeRenderVideoFps(destMeta?.fps) ??
        normalizeRenderVideoFps(matchedConfigDest?.fps) ??
        normalizeRenderVideoFps(project.metadata.fps) ??
        30;
      const durationSec = job?.durationSec ?? project.metadata.durationSec ?? 0;
      const exportedAt = job?.exportedAt || job?.completedAt || st.mtime.toISOString();
      const musicLockState = computeMusicLockState(project, job?.musicLockTrack);

      let thumbUrl;
      let posterUrl;
      if (isImageFilename(entry.name, mimeType)) {
        thumbUrl = `./api/projects/${encodeURIComponent(targetSlug)}/renders/${encodeURIComponent(entry.name)}`;
        posterUrl = thumbUrl;
      } else if (isVideoLibraryFile(entry.name, mimeType)) {
        const thumbRel = renderPosterThumbRel(entry.name);
        try {
          const thumbAbs = await resolveContainedPath(projectDir, thumbRel);
          try {
            await fsp.access(thumbAbs);
          } catch {
            await generateThumbnail(abs, thumbAbs, { kind: 'video', durationSec: 0 });
          }
          thumbUrl = `./api/projects/${encodeURIComponent(targetSlug)}/renders/${encodeURIComponent(entry.name)}/thumb`;
          posterUrl = thumbUrl;
        } catch {
          posterUrl = `./api/projects/${encodeURIComponent(targetSlug)}/renders/${encodeURIComponent(entry.name)}/thumb`;
          thumbUrl = posterUrl;
        }
      }

      renderItems.push({
        id: `render_${targetSlug}_${entry.name}`,
        kind: renderCategory === 'preview' ? 'preview' : 'render',
        renderCategory,
        name: entry.name,
        relPath: `renders/${entry.name}`,
        absPath: abs,
        rendersDirAbsPath: rendersDir,
        mimeType,
        sizeBytes: st.size,
        durationSec,
        fps,
        aspect,
        preset: inferredPreset,
        destinationId,
        destinationName,
        projectSlug: targetSlug,
        projectTitle: job?.projectTitle || project.metadata.title,
        projectRevision: job?.projectRevision ?? project.metadata.revision,
        exportedAt,
        musicLockState,
        ...(thumbUrl ? { thumbUrl, posterUrl } : {}),
        sourceTransport: { kind: 'local', label: 'local-exporter' },
        addedAt: exportedAt,
        usages: [],
      });
    }

    return renderItems;
  }

  const openHandleTransport = createGenerationTransport(
    { transportKind: 'handle', label: 'open-handle' },
    {
      onHandleEvent: async (evt) => {
        if (!evt.slug) {
          throw new HttpError(400, 'Generation handle event requires projectSlug', 'validation_error');
        }
        const opResult = await applyOpsBatch({
          projectStore,
          sseHub,
          configStore,
          slug: evt.slug,
          rawBody: { actor: evt.actor, ops: [evt.op] },
        });
        const targetClipId =
          evt.op.clipId ||
          opResult.diff?.addedClipIds?.[0] ||
          opResult.diff?.updatedClipIds?.[0];
        const updatedClip = opResult.project?.timeline?.clips?.find(
          (cl) => cl.id === targetClipId || (evt.op.generationId && cl.generation?.id === evt.op.generationId),
        );
        if (updatedClip?.generation) {
          sseHub.broadcast({
            type: 'generation_updated',
            projectSlug: evt.slug,
            clipId: updatedClip.id,
            generation: updatedClip.generation,
          });
        }
        return opResult;
      },
    },
  );

  const captureFrameFn = ({ slug, timeSec, aspect, theme }) =>
    exportManager.renderFramePng(slug, { timeSec, aspect, theme });

  const app = new Hono();

  // Global error handler returning structured ApiErrorResponse
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (err.code === 'revision_conflict' && err.details && typeof err.details === 'object') {
        return c.json(
          {
            ok: false,
            error: 'revision_conflict',
            message: err.message,
            code: 'revision_conflict',
            currentRevision: err.details.currentRevision,
            expectedRevision: err.details.expectedRevision,
            details: err.details,
          },
          409,
        );
      }
      if (err.code === 'original_reference_pinned') {
        return c.json(
          {
            ok: false,
            error: 'original_reference_pinned',
            code: 'original_reference_pinned',
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
          403,
        );
      }
      if (err.code === 'stale_version' && err.details && typeof err.details === 'object') {
        return c.json(
          {
            ok: false,
            error: 'stale_version',
            code: 'stale_version',
            message: err.message,
            version: err.details.version,
            newestPassedVersion: err.details.newestPassedVersion,
            details: err.details,
          },
          409,
        );
      }
      if (err.code === 'music_lock_mismatch' && err.details && typeof err.details === 'object') {
        return c.json(
          {
            ok: false,
            error: 'music_lock_mismatch',
            code: 'music_lock_mismatch',
            message: err.message,
            expected: err.details.expected,
            actual: err.details.actual,
            details: err.details,
          },
          409,
        );
      }
      if (err.code === 'original_reference_hash_mismatch' && err.details && typeof err.details === 'object') {
        return c.json(
          {
            ok: false,
            error: 'original_reference_hash_mismatch',
            code: 'original_reference_hash_mismatch',
            message: err.message,
            details: err.details,
          },
          409,
        );
      }
      if (err.code === 'manifest_validation_error' && err.details && typeof err.details === 'object') {
        return c.json(
          {
            ok: false,
            valid: false,
            error: err.message,
            code: 'manifest_validation_error',
            errors: err.details.errors || [],
          },
          400,
        );
      }
      if (err.code === 'owner_cut_conflict' && err.details && typeof err.details === 'object') {
        return c.json(
          {
            ok: false,
            error: err.message,
            code: 'owner_cut_conflict',
            currentRevision: err.details.currentRevision,
            clipId: err.details.clipId,
            details: err.details,
          },
          409,
        );
      }
      if (err.code === 'slot_speed_locked') {
        return c.json(
          {
            ok: false,
            error: 'slot_speed_locked',
            code: 'slot_speed_locked',
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
          409,
        );
      }
      if (err.code === 'slot_on_hold') {
        return c.json(
          {
            ok: false,
            error: 'slot_on_hold',
            code: 'slot_on_hold',
            message: err.message,
            ...(err.details?.heldSlots ? { heldSlots: err.details.heldSlots } : {}),
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
          409,
        );
      }
      if (err.code === 'slot_take_exists') {
        return c.json(
          {
            ok: false,
            error: 'slot_take_exists',
            code: 'slot_take_exists',
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
          409,
        );
      }
      return c.json(
        {
          ok: false,
          error: err.message,
          code: err.code,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
        err.status,
      );
    }
    return c.json(
      {
        ok: false,
        error: err?.message || 'Internal server error',
        code: 'internal_error',
      },
      500,
    );
  });


  const routeContext = {
    app, workspaceDir, appId, getLoopbackOrigin, projectStore, configStore, engineRegistry,
    sseHub, maxImportBytes, exportManager, extractActorFromHeaders, matchesDestinationFilter,
    collectProjectRenderItems, openHandleTransport, captureFrameFn, entryModuleUrl,
  };
  registerCoreRoutes(routeContext);
  registerLibraryRoutes(routeContext);
  registerMediaRoutes(routeContext);
  registerOutputRoutes(routeContext);
  app.notFound((c) => {
    return c.json({ ok: false, error: `Route not found: ${c.req.method} ${c.req.path}`, code: 'not_found' }, 404);
  });

  return {
    app,
    projectStore,
    configStore,
    engineRegistry,
    sseHub,
    exportManager,
    openHandleTransport,
    setLoopbackOrigin,
  };
}

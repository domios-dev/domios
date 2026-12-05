import { resolveWorkspaceDir } from './workspace.mjs';
import crypto from 'node:crypto';
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import {
  ActorSchema,
  ContainerTagsSchema,
  HttpError,
  ImportCaptionsRequestSchema,
  OverlayManifestSchema,
  ProjectStore,
  assertValidSlug,
  atomicWriteJson,
  cuesToSrt,
  parseCaptionsText,
  resolveContainedPath,
  validateOverlayManifestAndParams,
} from './projects.mjs';
import {
  SseHub,
  createRegionComment,
  findCommentAcrossProjects,
  ingestOpenHandle,
  registerSceneAsset,
  reopenRegionComment,
  replyRegionComment,
  resolveRegionComment,
  setClipStatus,
} from './events.mjs';
import {
  applyOpsBatch,
  buildSchemaBundle,
  computeShotSlotsQueue,
  formatPlainEnglishChangeSummary,
  importShotSlotsEdl,
  lintProject,
  undoOpsEntry,
} from './ops.mjs';
import {
  createRangeResponse,
  detectFfmpegTools,
  generateThumbnail,
  generateWaveformPeaks,
  guessMimeType,
  importInboxMedia,
  importWorkspaceMedia,
  isImageFilename,
  probeMediaFile,
  resolveMediaAssetFile,
  resolveSceneAssetFile,
  saveUploadedMedia,
  terminateAllChildProcesses,
} from './media.mjs';
import {
  captureEditorSnapshotPng,
  closeAllBrowsers,
  discoverBrowser,
  renderContactSheetPng,
  sampleSceneCamera,
  setCaptureWorkspaceDir,
  validateOverlayInPlaywright,
} from './capture.mjs';
import {
  ExportManager,
  computeMusicLockState,
  resolveDestinationMetadata,
  resolveRenderCategory,
} from './exporter.mjs';
import { EngineAdapterRegistry, StudioConfigStore } from './config.mjs';
import { createGenerationTransport } from './adapters/transport.mjs';
import { relinkProjectAudioClips, resolveAppLinkedMediaFile } from './audio-link.mjs';
import {
  evaluateClipCompositingAt,
  normalizeLayerMask,
  normalizeLayerTransform,
} from '../src/shared/compositing-core.mjs';
import {
  applyTimelineFormat,
  printAffectedLaneRows,
  printTimelineFormat,
  showElement,
} from './timeline-format.mjs';

// ============================================================================
// Security Guards
// ============================================================================

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const FORBIDDEN_PORTS = new Set([7685]);

function assertSafeBindTarget(host, port) {
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind backend to non-loopback host '${host}'. Strictly bind to 127.0.0.1.`,
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port '${port}'`);
  }
  if (FORBIDDEN_PORTS.has(port)) {
    throw new Error(`Refusing to bind to reserved Domios host port ${port}`);
  }
}

export function hasRawPathTraversal(rawUrl) {
  const pathname = String(rawUrl || '/').split('?')[0];
  if (pathname.includes('\0')) return true;
  if (pathname.includes('\\')) return true;
  if (/%00|%5c/i.test(pathname)) return true;
  if (/(^|\/)(\.\.|%2e%2e|\.%2e|%2e\.)(\/|$)/i.test(pathname)) return true;
  try {
    const decodedOnce = decodeURIComponent(pathname);
    if (decodedOnce.includes('\0') || decodedOnce.includes('\\')) return true;
    if (/(^|\/)\.\.(\/|$)/.test(decodedOnce)) return true;
    if (/(^|\/)%2e%2e(\/|$)/i.test(decodedOnce)) return true;
  } catch {
    return true;
  }
  return false;
}

async function readJsonBody(c) {
  try {
    return await c.req.json();
  } catch {
    throw new HttpError(400, 'Malformed JSON request body', 'invalid_json');
  }
}

function normalizeLibraryKindFilter(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s || s === 'all') return null;
  const map = {
    image: 'image',
    images: 'image',
    video: 'video',
    videos: 'video',
    audio: 'audio',
    scene: 'scene',
    scenes: 'scene',
    html_scene: 'scene',
    generated: 'generated',
    gen: 'generated',
    reference: 'reference',
    references: 'reference',
    ref: 'reference',
    refs: 'reference',
    render: 'render',
    renders: 'render',
    preview: 'preview',
    previews: 'preview',
  };
  return map[s] ?? s;
}

const EXCLUDED_LIBRARY_EXTS = new Set(['.json', '.srt', '.vtt', '.txt', '.tmp', '.lock']);
const VIDEO_LIBRARY_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);

function isExcludedLibraryFile(filenameOrPath) {
  const base = path.basename(String(filenameOrPath || '')).toLowerCase();
  if (!base || base.startsWith('.')) return true;
  if (base === 'manifest.json' || base === 'jobs.json' || base === 'finish.json') return true;
  const ext = path.extname(base);
  return EXCLUDED_LIBRARY_EXTS.has(ext);
}

function isVideoLibraryFile(filenameOrPath, mimeType = '') {
  if (typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('video/')) return true;
  const ext = path.extname(String(filenameOrPath || '')).toLowerCase();
  return VIDEO_LIBRARY_EXTS.has(ext);
}

function renderPosterThumbRel(filename) {
  const digest = crypto.createHash('sha1').update(String(filename)).digest('hex').slice(0, 12);
  return `thumbs/render_${digest}.jpg`;
}

function resolveToAbsolutePath(p, projectDir, workspaceDir) {
  if (!p) return p;
  if (path.isAbsolute(p)) return path.resolve(p);
  const inProject = path.resolve(projectDir, p);
  const inWorkspace = path.resolve(workspaceDir, p);
  return p.startsWith('projects/') || p.startsWith('film/') || p.startsWith('media/')
    ? inWorkspace
    : inProject;
}

// ============================================================================
// Application Factory
// ============================================================================

export function createStudioApp(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir, process.env, process.cwd());
  setCaptureWorkspaceDir(workspaceDir);
  const projectsDir = path.resolve(
    options.projectsDir ||
      process.env.VIDEO_STUDIO_PROJECTS_DIR ||
      path.join(workspaceDir, 'projects'),
  );
  const appId = options.appId ?? process.env.DOMIOS_APP_ID ?? null;
  const keepaliveMs = options.keepaliveMs ?? 15_000;

  let boundOrigin = null;
  const getLoopbackOrigin = () => boundOrigin;
  const setLoopbackOrigin = (origin) => {
    boundOrigin = origin;
  };

  const projectStore = new ProjectStore({ workspaceDir, projectsDir });
  const configStore = new StudioConfigStore({
    workspaceDir,
    configPath: options.configPath,
    nodeProbeFn: options.nodeProbeFn,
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

  // --------------------------------------------------------------------------
  // Health, Machine-Readable Schema & Live SSE
  // --------------------------------------------------------------------------

  app.get('/api/health', async (c) => {
    const [{ ffmpeg, ffprobe }, browser] = await Promise.all([
      detectFfmpegTools(),
      discoverBrowser(),
    ]);
    return c.json({
      ok: true,
      appId,
      workspace: workspaceDir,
      nodeVersion: process.version,
      ffmpeg,
      ffmpegVersion: ffmpeg.version,
      ffprobe,
      browser,
      activeExportJobs: exportManager.activeJobCount,
    });
  });

  app.get('/api/schema', (c) => {
    return c.json(buildSchemaBundle());
  });

  // --------------------------------------------------------------------------
  // Studio Config (studio.config.json) & Engine Adapter Manifests
  // --------------------------------------------------------------------------

  app.get('/api/config', async (c) => {
    const config = await configStore.getConfig();
    return c.json({ ok: true, config, configPath: configStore.configPath });
  });

  app.patch('/api/config', async (c) => {
    const body = await readJsonBody(c);
    const config = await configStore.patchConfig(body);
    return c.json({ ok: true, config, configPath: configStore.configPath });
  });

  app.post('/api/config/nodes/:id/test', async (c) => {
    const nodeId = c.req.param('id');
    const result = await configStore.testRenderNode(nodeId);
    return c.json(result);
  });

  app.get('/api/engines', async (c) => {
    const engines = await engineRegistry.listEngines();
    return c.json({ ok: true, engines });
  });

  app.post('/api/engines/validate', async (c) => {
    const body = await readJsonBody(c);
    const result = engineRegistry.validateManifest(body);
    return c.json({ ok: true, valid: result.valid, errors: result.errors });
  });

  app.get('/api/engines/:id', async (c) => {
    const engineId = c.req.param('id');
    const engine = await engineRegistry.getEngine(engineId);
    return c.json({ ok: true, engine });
  });

  app.post('/api/engines', async (c) => {
    const body = await readJsonBody(c);
    const engine = await engineRegistry.registerEngine(body);
    return c.json({ ok: true, engine }, 201);
  });

  app.get('/api/engines/:id/recipes', async (c) => {
    const engineId = c.req.param('id');
    const recipes = await engineRegistry.listRecipes(engineId);
    return c.json({ ok: true, engineId, recipes });
  });

  app.post('/api/engines/:id/recipes', async (c) => {
    const engineId = c.req.param('id');
    const body = await readJsonBody(c);
    const { recipe, manifest } = await engineRegistry.upsertRecipe(engineId, body);
    return c.json({ ok: true, engineId, recipe, engine: manifest }, 201);
  });

  app.get('/api/events', (c) => {
    const scope = c.req.query('scope') === 'summary' ? 'summary' : 'all';
    const encoder = new TextEncoder();
    let unsubscribe = null;

    const stream = new ReadableStream({
      start(controller) {
        let closed = false;
        const closeController = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        const sendChunk = (chunk) => {
          if (closed) return;
          controller.enqueue(encoder.encode(chunk));
        };

        unsubscribe = sseHub.subscribe(sendChunk, closeController, { scope });

        if (scope === 'summary') {
          void projectStore
            .listProjects()
            .then((projects) => {
              if (!closed) {
                sendChunk(`data: ${JSON.stringify({ type: 'project_summary', projects })}\n\n`);
              }
            })
            .catch(() => {});
        }

        const reqSignal = c.req.raw?.signal;
        if (reqSignal) {
          reqSignal.addEventListener(
            'abort',
            () => {
              unsubscribe?.();
            },
            { once: true },
          );
        }
      },
      cancel() {
        unsubscribe?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  // --------------------------------------------------------------------------
  // Portable Project CRUD, Duplicate, Rename, Lease & Manifest
  // --------------------------------------------------------------------------

  app.get('/api/projects', async (c) => {
    const projects = await projectStore.listProjects();
    return c.json({ projects });
  });

  app.get('/api/app-links', async (c) => {
    const appFilter = String(c.req.query('app') || '').trim().toLowerCase();
    const projectFilter = String(c.req.query('project') || '').trim();
    const summaries = await projectStore.listProjects();
    const links = [];

    for (const summary of summaries) {
      const slug = summary?.slug;
      if (!slug || slug.startsWith('stress-')) continue;
      let proj;
      try {
        proj = await projectStore.getProject(slug);
      } catch {
        continue;
      }
      const clips = proj?.timeline?.clips || [];
      for (const clip of clips) {
        const link = clip?.appLink;
        if (!link || !link.app || !link.project) continue;
        if (appFilter && String(link.app).toLowerCase() !== appFilter) continue;
        if (projectFilter && String(link.project) !== projectFilter) continue;
        links.push({
          videoProjectSlug: proj.metadata.slug,
          videoProjectTitle: proj.metadata.title,
          clipId: clip.id,
          clipName: clip.name,
          app: link.app,
          project: link.project,
          target: link.target || 'mix',
          revision: link.revision ?? null,
          follow: Boolean(link.follow),
          title: link.title || clip.name || link.project,
        });
      }
    }

    return c.json({ ok: true, links });
  });

  app.post('/api/projects', async (c) => {
    const body = await readJsonBody(c);
    const project = await projectStore.createProject(body);
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: project.metadata.slug,
      revision: project.metadata.revision,
      updatedAt: project.metadata.updatedAt,
    });
    return c.json({ ok: true, slug: project.metadata.slug, project }, 201);
  });

  app.get('/api/projects/:slug', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const relinkParam = c.req.query('relink');
    const skipRelink = relinkParam === '0' || relinkParam === 'false';
    if (!skipRelink) {
      const refreshed = await relinkProjectAudioClips({
        projectStore,
        sseHub,
        configStore,
        slug,
        actor: extractActorFromHeaders(c, 'agent'),
        bestEffort: true,
      });
      return c.json(refreshed.project);
    }
    const project = await projectStore.getProject(slug);
    return c.json(project);
  });

  app.post('/api/projects/:slug/audio/relink', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    const contentLength = c.req.header('content-length');
    const contentType = c.req.header('content-type') || '';
    if (contentType.includes('application/json') && contentLength !== '0') {
      const text = await c.req.text();
      if (text.trim().length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new HttpError(400, 'Malformed JSON request body', 'invalid_json');
        }
      }
    }
    const clipId =
      body && typeof body === 'object' && typeof body.clipId === 'string' && body.clipId.trim()
        ? body.clipId.trim()
        : undefined;
    const result = await relinkProjectAudioClips({
      projectStore,
      sseHub,
      configStore,
      slug,
      clipId,
      actor: extractActorFromHeaders(c, 'agent'),
      bestEffort: false,
    });
    return c.json(result);
  });

  app.put('/api/projects/:slug', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const rawProject = body && typeof body === 'object' && 'project' in body ? body.project : body;
    const expectedRevision =
      body && typeof body === 'object' && typeof body.expectedRevision === 'number'
        ? body.expectedRevision
        : undefined;

    const saved = await projectStore.saveProject(slug, rawProject, { expectedRevision });
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: slug,
      revision: saved.metadata.revision,
      updatedAt: saved.metadata.updatedAt,
    });
    return c.json({
      ok: true,
      revision: saved.metadata.revision,
      updatedAt: saved.metadata.updatedAt,
      project: saved,
    });
  });

  app.delete('/api/projects/:slug', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    if (exportManager.hasActiveJobForProject(slug)) {
      throw new HttpError(409, `Cannot delete project '${slug}' while an export job is active`, 'export_in_progress');
    }
    const result = await projectStore.deleteProject(slug);
    return c.json(result);
  });

  app.post('/api/projects/:slug/duplicate', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const newSlug = body?.newSlug || body?.slug;
    if (!newSlug) {
      throw new HttpError(400, 'duplicate requires newSlug', 'validation_error');
    }
    const project = await projectStore.duplicateProject(slug, {
      newSlug,
      title: body?.title,
    });
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: project.metadata.slug,
      revision: project.metadata.revision,
      updatedAt: project.metadata.updatedAt,
    });
    return c.json({ ok: true, slug: project.metadata.slug, project }, 201);
  });

  app.patch('/api/projects/:slug/rename', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (!body?.title && !body?.newSlug) {
      throw new HttpError(400, 'rename requires title or newSlug', 'validation_error');
    }
    const project = await projectStore.renameProject(slug, {
      title: body.title,
      newSlug: body.newSlug,
    });
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: project.metadata.slug,
      revision: project.metadata.revision,
      updatedAt: project.metadata.updatedAt,
    });
    return c.json({ ok: true, slug: project.metadata.slug, project });
  });

  app.patch('/api/projects/:slug/metadata', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const current = await projectStore.getProject(slug);
    const next = structuredClone(current);

    if (body && typeof body === 'object' && body.containerTags && typeof body.containerTags === 'object') {
      const merged = ContainerTagsSchema.safeParse({
        ...(current.metadata.containerTags || {}),
        ...body.containerTags,
      });
      if (!merged.success) {
        throw new HttpError(400, 'Invalid containerTags', 'validation_error', merged.error.flatten());
      }
      next.metadata.containerTags = merged.data;
    }
    if (typeof body?.description === 'string') {
      next.metadata.description = body.description;
    }

    const saved = await projectStore.saveProject(slug, next);
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: slug,
      revision: saved.metadata.revision,
      updatedAt: saved.metadata.updatedAt,
    });
    return c.json({ ok: true, project: saved, metadata: saved.metadata });
  });

  app.post('/api/projects/:slug/lease', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const holderParsed = ActorSchema.safeParse(body?.holder || body?.actor || { kind: 'agent' });
    if (!holderParsed.success) {
      throw new HttpError(400, 'Invalid lease holder', 'validation_error', holderParsed.error.flatten());
    }
    const holder = holderParsed.data;
    const ttlSec = Math.max(5, Math.min(3600, Number(body?.ttlSec ?? 120)));
    const force = Boolean(body?.force);

    let lease = null;
    const { project } = await projectStore.mutateProject(slug, (draft) => {
      const nowMs = Date.now();
      const existing = draft.lease;
      if (existing && !force) {
        const expMs = Date.parse(existing.expiresAt);
        const sameHolder =
          existing.holder.kind === holder.kind &&
          (existing.holder.tab || existing.holder.name) === (holder.tab || holder.name);
        if (Number.isFinite(expMs) && expMs > nowMs && !sameHolder) {
          throw new HttpError(
            409,
            `Project '${slug}' is currently leased by ${existing.holder.name || existing.holder.tab || existing.holder.kind}`,
            'lease_conflict',
            { lease: existing },
          );
        }
      }
      lease = {
        holder,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
      };
      draft.lease = lease;
    });

    sseHub.broadcast({ type: 'lease_updated', projectSlug: slug, lease });
    return c.json({ ok: true, lease, revision: project.metadata.revision });
  });

  app.delete('/api/projects/:slug/lease', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const { project } = await projectStore.mutateProject(slug, (draft) => {
      draft.lease = null;
    });
    sseHub.broadcast({ type: 'lease_updated', projectSlug: slug, lease: null });
    return c.json({ ok: true, lease: null, revision: project.metadata.revision });
  });

  app.get('/api/projects/:slug/manifest', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    return c.json(projectStore.buildDeliveryManifest(project));
  });

  // --------------------------------------------------------------------------
  // Timeline Format (@tf 1) Endpoints: GET timeline-text, show, POST apply
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/timeline-text', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    const cfg = await configStore.getConfig().catch(() => null);

    const tracksParam = c.req.query('tracks');
    if (tracksParam) {
      const trackIds = tracksParam
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const rows = printAffectedLaneRows(project, trackIds);
      const wantJson = c.req.query('json') === '1' || c.req.query('json') === 'true';
      if (wantJson) {
        return c.json({ ok: true, projectSlug: slug, revision: project.metadata.revision, text: rows });
      }
      return c.text(rows, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
    }

    const detail = c.req.query('detail') || undefined;
    const lane = c.req.query('lane') || undefined;
    const fields = c.req.query('fields') || undefined;
    const range = c.req.query('range') || undefined;
    const around = c.req.query('around') || undefined;
    const span = c.req.query('span') || undefined;
    const page = c.req.query('page') || undefined;
    const maxLinesRaw = c.req.query('maxLines');
    const maxCharsRaw = c.req.query('maxChars');
    const expandRaw = c.req.query('expand');
    const expand =
      expandRaw === undefined
        ? undefined
        : expandRaw === '' || expandRaw === '1' || expandRaw === 'true'
          ? true
          : expandRaw;

    const result = printTimelineFormat(project, {
      detail,
      lane,
      fields,
      range,
      around,
      span,
      page,
      ...(maxLinesRaw !== undefined ? { maxLines: Number(maxLinesRaw) } : {}),
      ...(maxCharsRaw !== undefined ? { maxChars: Number(maxCharsRaw) } : {}),
      expand,
      studioConfig: cfg,
    });

    const wantJson = c.req.query('json') === '1' || c.req.query('json') === 'true';
    if (wantJson) {
      return c.json({ ok: true, projectSlug: slug, ...result });
    }
    return c.text(result.text, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  });

  app.get('/api/projects/:slug/timeline-show/:id', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const elementId = c.req.param('id');
    const project = await projectStore.getProject(slug);
    const fields = c.req.query('fields') || undefined;
    const result = showElement(project, elementId, { fields });
    const wantJson = c.req.query('json') === '1' || c.req.query('json') === 'true';
    if (wantJson) {
      return c.json({ ok: true, projectSlug: slug, ...result });
    }
    return c.text(result.text, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  });

  app.post('/api/projects/:slug/timeline/apply', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (!body || typeof body.tf !== 'string') {
      return c.json(
        {
          ok: false,
          status: 400,
          code: 'syntax_error',
          rule: 'syntax_error',
          message: 'Request body must include string field "tf".',
          refusals: [
            {
              line: 1,
              column: 1,
              elementId: null,
              rule: 'syntax_error',
              code: 'syntax_error',
              status: 400,
              message: 'Request body must include string field "tf".',
            },
          ],
        },
        400,
      );
    }
    const actor = ActorSchema.safeParse(body.actor).success
      ? body.actor
      : { kind: 'agent' };

    const result = await applyTimelineFormat({
      projectStore,
      sseHub,
      configStore,
      slug,
      tf: body.tf,
      expectRevision: body.expectRevision,
      dryRun: Boolean(body.dryRun),
      allowOutside: Boolean(body.allowOutside),
      range: body.range,
      actor,
      applyOpsBatch,
    });

    return c.json(result, result.ok ? 200 : result.status || 400);
  });

  // --------------------------------------------------------------------------
  // Operations API (C9): POST /ops, Undo & ChangeLog
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/ops', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const result = await applyOpsBatch({
      projectStore,
      sseHub,
      configStore,
      slug,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/projects/:slug/ops/:entryId/undo', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const entryId = c.req.param('entryId');
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const actor = ActorSchema.safeParse(body?.actor).success
      ? body.actor
      : { kind: 'agent' };
    const result = await undoOpsEntry({
      projectStore,
      sseHub,
      configStore,
      slug,
      entryId,
      actor,
    });
    return c.json(result);
  });

  app.get('/api/projects/:slug/log', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const limit = Math.max(1, Math.min(200, Number(c.req.query('limit') || 50)));
    const project = await projectStore.getProject(slug);
    const entries = [...(project.changeLog || [])].reverse().slice(0, limit);
    return c.json({
      ok: true,
      projectSlug: slug,
      revision: project.metadata.revision,
      entries,
    });
  });

  app.get('/api/projects/:slug/diff', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const rawSince = c.req.query('since');
    const since = rawSince !== undefined && rawSince !== '' ? Number(rawSince) : 0;
    if (!Number.isFinite(since) || since < 0) {
      throw new HttpError(400, 'Query parameter since must be a non-negative integer revision.', 'validation_error');
    }
    const project = await projectStore.getProject(slug);
    const changes = (project.changeLog || [])
      .filter((e) => typeof e.revision === 'number' && e.revision > since)
      .sort((a, b) => a.revision - b.revision)
      .map((e) => ({
        id: e.id,
        revision: e.revision,
        at: e.at,
        actor: e.actor,
        summary: formatPlainEnglishChangeSummary(e),
        changedClipIds: e.changedClipIds || [],
        ...(e.undoneAt ? { undoneAt: e.undoneAt } : {}),
      }));
    return c.json({
      ok: true,
      projectSlug: slug,
      since,
      currentRevision: project.metadata.revision,
      count: changes.length,
      changes,
    });
  });

  // --------------------------------------------------------------------------
  // Cross-Project Final Renders (GET /api/renders?project=&destination=)
  // --------------------------------------------------------------------------

  app.get('/api/renders', async (c) => {
    const projectFilter = c.req.query('project') ? assertValidSlug(c.req.query('project')) : null;
    const destinationFilter = String(c.req.query('destination') || '').trim();
    const cfg = await configStore.getConfig().catch(() => null);
    const configDestinations = cfg?.destinations || [];

    let slugs = [];
    if (projectFilter) {
      await projectStore.getProject(projectFilter);
      slugs = [projectFilter];
    } else {
      const allProjects = await projectStore.listProjects();
      slugs = allProjects.map((p) => p.slug);
    }

    const renders = [];
    for (const s of slugs) {
      const items = await collectProjectRenderItems(s, configDestinations);
      for (const item of items) {
        if (item.renderCategory !== 'render') continue;
        if (destinationFilter && !matchesDestinationFilter(item, destinationFilter)) continue;
        renders.push(item);
      }
    }

    renders.sort((a, b) => String(b.exportedAt || b.addedAt || '').localeCompare(String(a.exportedAt || a.addedAt || '')));
    return c.json({
      ok: true,
      total: renders.length,
      renders,
      items: renders,
    });
  });

  // --------------------------------------------------------------------------
  // Unified Project Library (Images, Video, Audio, Scenes, Generated, Refs, Renders, Previews)
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/library', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const kindFilter = normalizeLibraryKindFilter(c.req.query('kind'));
    const query = String(c.req.query('q') || '').trim().toLowerCase();
    const projectFilter = c.req.query('project') ? String(c.req.query('project')).trim() : '';
    const destinationFilter = String(c.req.query('destination') || '').trim();

    const project = await projectStore.getProject(slug);
    if (projectFilter && projectFilter !== slug) {
      return c.json({ ok: true, projectSlug: slug, total: 0, items: [] });
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const cfg = await configStore.getConfig().catch(() => null);
    const configDestinations = cfg?.destinations || [];
    const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));

    const buildUsages = (mediaId) =>
      project.timeline.clips
        .filter((clip) => clip.mediaId === mediaId)
        .map((clip) => {
          const track = tracksById.get(clip.trackId);
          return {
            clipId: clip.id,
            clipName: clip.name,
            trackId: clip.trackId,
            trackName: track?.name || clip.trackId,
            startSec: clip.startSec,
            endSec: Number((clip.startSec + clip.durationSec).toFixed(6)),
          };
        });

    const items = [];

    // 1. MediaBin items (exclude non-media artifacts; ensure real at-rest poster/thumb URLs)
    for (const asset of project.mediaBin) {
      if (asset.kind !== 'html_scene' && isExcludedLibraryFile(asset.relPath || asset.name)) {
        continue;
      }
      const mappedKind = asset.kind === 'html_scene' ? 'scene' : asset.kind;
      const linkedClip = project.timeline.clips.find(
        (clip) =>
          clip.mediaId === asset.id ||
          clip.generation?.outputMediaId === asset.id ||
          (clip.takes || []).some((t) => t.mediaId === asset.id),
      );
      const linkedTake = (linkedClip?.takes || []).find((t) => t.mediaId === asset.id);
      const itemSourceTransport =
        asset.sourceTransport ||
        linkedTake?.sourceTransport ||
        linkedClip?.generation?.sourceTransport || {
          kind: 'local',
          label: 'project-library',
        };
      const generationWithSource = linkedClip?.generation
        ? {
            ...linkedClip.generation,
            sourceTransport: linkedClip.generation.sourceTransport || itemSourceTransport,
          }
        : undefined;
      const takesWithSource = linkedClip?.takes
        ? linkedClip.takes.map((t) => ({
            ...t,
            sourceTransport: t.sourceTransport || generationWithSource?.sourceTransport || itemSourceTransport,
          }))
        : undefined;

      let thumbUrl;
      let posterUrl;
      const isImgAsset =
        asset.kind === 'image' ||
        ((asset.kind === 'reference' || asset.kind === 'generated') &&
          isImageFilename(asset.relPath || asset.name, asset.mimeType));
      const isVidAsset =
        asset.kind === 'video' ||
        (asset.kind === 'generated' && !isImgAsset && isVideoLibraryFile(asset.relPath || asset.name, asset.mimeType));

      if (isImgAsset) {
        thumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(asset.id)}/stream`;
        posterUrl = thumbUrl;
      } else if (isVidAsset) {
        const thumbRel = asset.thumbRelPath || `thumbs/${asset.id}.jpg`;
        try {
          const thumbAbs = await resolveContainedPath(projectDir, thumbRel);
          try {
            await fsp.access(thumbAbs);
          } catch {
            const { absPath: srcAbs } = await resolveMediaAssetFile(projectStore, slug, asset.id);
            await generateThumbnail(srcAbs, thumbAbs, {
              kind: 'video',
              durationSec: asset.durationSec ?? 0,
            });
          }
          thumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(asset.id)}/thumb`;
          posterUrl = thumbUrl;
        } catch {
          // If source video isn't on disk yet, still expose the on-demand thumb endpoint if thumbRelPath exists
          if (asset.thumbRelPath) {
            thumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(asset.id)}/thumb`;
            posterUrl = thumbUrl;
          }
        }
      }

      items.push({
        id: asset.id,
        kind: mappedKind,
        name: asset.name,
        relPath: asset.relPath,
        absPath: resolveToAbsolutePath(asset.relPath, projectDir, workspaceDir),
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
        durationSec: asset.durationSec,
        width: asset.width,
        height: asset.height,
        sceneId: asset.sceneId,
        ...(thumbUrl ? { thumbUrl, posterUrl } : {}),
        sourceTransport: itemSourceTransport,
        ...(generationWithSource ? { generation: generationWithSource } : {}),
        ...(takesWithSource ? { takes: takesWithSource } : {}),
        addedAt: asset.addedAt,
        usages: buildUsages(asset.id),
      });
    }

    // 2. Clip references (as 'reference' items)
    const seenRefs = new Set();
    for (const clip of project.timeline.clips) {
      const track = tracksById.get(clip.trackId);
      const refs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
      const refSourceTransport = clip.generation?.sourceTransport || {
        kind: 'local',
        label: 'project-reference',
      };
      for (const ref of refs) {
        if (isExcludedLibraryFile(ref.path)) continue;
        const key = `${ref.id}:${ref.path}`;
        if (seenRefs.has(key)) continue;
        seenRefs.add(key);
        let refThumbUrl;
        if (ref.mediaId) {
          refThumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(ref.mediaId)}/stream`;
        } else if (ref.path && !path.isAbsolute(ref.path) && !ref.path.includes('..')) {
          refThumbUrl = `./api/projects/${encodeURIComponent(slug)}/library/thumb?path=${encodeURIComponent(ref.path)}`;
        }
        items.push({
          id: ref.id,
          kind: 'reference',
          name: ref.label || `${ref.role}: ${path.basename(ref.path)}`,
          role: ref.role,
          relPath: ref.path,
          absPath: resolveToAbsolutePath(ref.path, projectDir, workspaceDir),
          ...(refThumbUrl ? { thumbUrl: refThumbUrl, posterUrl: refThumbUrl } : {}),
          sourceTransport: refSourceTransport,
          addedAt: ref.addedAt || project.metadata.updatedAt,
          usages: [
            {
              clipId: clip.id,
              clipName: clip.name,
              trackId: clip.trackId,
              trackName: track?.name || clip.trackId,
              startSec: clip.startSec,
              endSec: Number((clip.startSec + clip.durationSec).toFixed(6)),
            },
          ],
        });
      }
    }

    // 3. Render & Preview artifacts on disk (renders/*) with rich metadata & Renders vs Previews separation
    const renderItems = await collectProjectRenderItems(slug, configDestinations);
    items.push(...renderItems);

    let filtered = items;
    if (kindFilter) {
      if (kindFilter === 'render') {
        filtered = filtered.filter((item) => item.kind === 'render' && item.renderCategory === 'render');
      } else if (kindFilter === 'preview') {
        filtered = filtered.filter((item) => item.kind === 'preview' && item.renderCategory === 'preview');
      } else {
        filtered = filtered.filter((item) => item.kind === kindFilter);
      }
    }
    if (destinationFilter) {
      filtered = filtered.filter((item) => matchesDestinationFilter(item, destinationFilter));
    }
    if (query) {
      filtered = filtered.filter(
        (item) =>
          item.name.toLowerCase().includes(query) ||
          item.relPath.toLowerCase().includes(query) ||
          item.id.toLowerCase().includes(query) ||
          item.kind.toLowerCase().includes(query) ||
          String(item.destinationName || '').toLowerCase().includes(query),
      );
    }

    filtered.sort((a, b) =>
      String(b.exportedAt || b.addedAt || '').localeCompare(String(a.exportedAt || a.addedAt || '')),
    );
    return c.json({ ok: true, projectSlug: slug, total: filtered.length, items: filtered });
  });

  // Contained thumbnail/poster endpoint for library reference items
  app.get('/api/projects/:slug/library/thumb', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const rawRel = c.req.query('path') || '';
    if (!rawRel) {
      throw new HttpError(400, 'Missing path query parameter', 'validation_error');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    let absPath = null;
    for (const root of [projectDir, workspaceDir]) {
      try {
        const candidate = await resolveContainedPath(root, rawRel);
        const st = await fsp.stat(candidate);
        if (st.isFile()) {
          absPath = candidate;
          break;
        }
      } catch {
        // try next root
      }
    }
    if (!absPath) {
      throw new HttpError(404, `Library thumbnail target '${rawRel}' not found`, 'file_not_found');
    }
    if (isImageFilename(absPath)) {
      return createRangeResponse(c.req.raw, absPath);
    }
    if (isVideoLibraryFile(absPath)) {
      const digest = crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 12);
      const thumbAbs = await resolveContainedPath(projectDir, 'thumbs', `lib_${digest}.jpg`);
      try {
        await fsp.access(thumbAbs);
      } catch {
        await generateThumbnail(absPath, thumbAbs, { kind: 'video', durationSec: 0 });
      }
      return createRangeResponse(c.req.raw, thumbAbs, { contentType: 'image/jpeg' });
    }
    throw new HttpError(404, 'No thumbnail available for this library file', 'thumb_unavailable');
  });

  // --------------------------------------------------------------------------
  // Comments (region_feedback) API + Top-Level Aliases
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/comments', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const statusFilter = String(c.req.query('status') || 'all').toLowerCase();
    const project = await projectStore.getProject(slug);
    let comments = [...(project.comments || [])];
    if (statusFilter === 'open') {
      comments = comments.filter((cm) => cm.status !== 'resolved');
    } else if (statusFilter === 'resolved') {
      comments = comments.filter((cm) => cm.status === 'resolved');
    }
    comments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return c.json({ ok: true, projectSlug: slug, comments });
  });

  app.post('/api/projects/:slug/comments', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const result = await createRegionComment({
      projectStore,
      sseHub,
      slug,
      rawBody: body,
      captureFrameFn,
    });
    return c.json(result, result.idempotent ? 200 : 201);
  });

  app.post('/api/projects/:slug/comments/:id/reply', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    const body = await readJsonBody(c);
    const result = await replyRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/projects/:slug/comments/:id/resolve', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const result = await resolveRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/projects/:slug/comments/:id/reopen', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    const result = await reopenRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
    });
    return c.json(result);
  });

  app.get('/api/projects/:slug/comments/:id/still', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    const kind = c.req.query('kind') === 'crop' ? 'crop' : 'frame';
    const project = await projectStore.getProject(slug);
    const comment = (project.comments || []).find((cm) => cm.id === commentId);
    if (!comment) {
      throw new HttpError(404, `Comment '${commentId}' not found`, 'comment_not_found');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const filePath = await resolveContainedPath(
      projectDir,
      'media',
      'feedback',
      commentId,
      kind === 'crop' ? 'crop.png' : 'frame.png',
    );
    return createRangeResponse(c.req.raw, filePath, { contentType: 'image/png' });
  });

  // Top-level aliases: POST /api/comments/:id/reply & /api/comments/:id/resolve
  app.post('/api/comments/:id/reply', async (c) => {
    const commentId = c.req.param('id');
    const body = await readJsonBody(c);
    const { slug } = await findCommentAcrossProjects(projectStore, commentId);
    const result = await replyRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/comments/:id/resolve', async (c) => {
    const commentId = c.req.param('id');
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const { slug } = await findCommentAcrossProjects(projectStore, commentId);
    const result = await resolveRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  // --------------------------------------------------------------------------
  // Clip Generation Inspection (with Absolute Ref Paths) & Camera Export
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/clips/:id/generation', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const clipId = c.req.param('id');
    const project = await projectStore.getProject(slug);
    const projectDir = await projectStore.getProjectDir(slug);
    const clip = project.timeline.clips.find((cl) => cl.id === clipId);
    if (!clip) {
      throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
    }
    const mergedRefs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
    const dedup = new Map();
    for (const r of mergedRefs) dedup.set(r.id, r);
    const resolvedRefs = [...dedup.values()].map((r) => ({
      ...r,
      relPath: r.path,
      path: resolveToAbsolutePath(r.path, projectDir, workspaceDir),
    }));

    const generation = clip.generation
      ? {
          ...clip.generation,
          refs: resolvedRefs,
          ...(clip.generation.thumbPath
            ? { thumbAbsPath: resolveToAbsolutePath(clip.generation.thumbPath, projectDir, workspaceDir) }
            : {}),
        }
      : {
          id: `gen_${clip.id}`,
          status: 'done',
          progress: 100,
          refs: resolvedRefs,
        };

    const takes = (clip.takes || []).map((t) => ({
      ...t,
      ...(t.sourceTransport || generation.sourceTransport
        ? { sourceTransport: t.sourceTransport || generation.sourceTransport }
        : {}),
    }));

    return c.json({
      ok: true,
      projectSlug: slug,
      clipId: clip.id,
      generation,
      takes,
      shotCard: clip.shotCard ?? null,
    });
  });

  app.get('/api/projects/:slug/clips/:id/compositing', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const clipId = c.req.param('id');
    const project = await projectStore.getProject(slug);
    const clip = project.timeline.clips.find((cl) => cl.id === clipId);
    if (!clip) {
      throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
    }
    const canvasWidth = project.metadata.canvas?.width || 1920;
    const canvasHeight = project.metadata.canvas?.height || 1080;
    const rawT = c.req.query('t');
    const localTimeSec = rawT !== undefined && rawT !== '' && Number.isFinite(Number(rawT)) ? Number(rawT) : 0;
    const transform = normalizeLayerTransform(clip.transform, clip, { canvasWidth, canvasHeight });
    const masks = (clip.masks || []).map((m, idx) => normalizeLayerMask(m, idx));
    const compositingKeyframes = clip.compositingKeyframes || [];
    const evaluated = evaluateClipCompositingAt(clip, localTimeSec, { canvasWidth, canvasHeight });
    return c.json({
      ok: true,
      projectSlug: slug,
      clipId: clip.id,
      transform,
      masks,
      compositingKeyframes,
      localTimeSec,
      evaluated,
    });
  });

  app.post('/api/projects/:slug/scenes/:id/export-camera', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const sceneId = c.req.param('id');
    const body = await readJsonBody(c);
    const tIn = Math.max(0, Number(body?.tIn ?? 0));
    const tOut = Number(body?.tOut ?? tIn + 1);
    const fps = Math.max(1, Math.min(120, Number(body?.fps ?? 24)));
    if (!Number.isFinite(tOut) || tOut <= tIn) {
      throw new HttpError(400, 'export-camera requires tOut > tIn', 'validation_error');
    }
    const project = await projectStore.getProject(slug);
    const sceneAsset = project.mediaBin.find(
      (a) => a.kind === 'html_scene' && (a.sceneId === sceneId || a.id === sceneId || a.id === `scene_${sceneId}`),
    );
    if (!sceneAsset) {
      throw new HttpError(404, `Scene '${sceneId}' not found in project '${slug}'`, 'scene_not_found');
    }

    const realSceneId = sceneAsset.sceneId || sceneAsset.id.replace(/^scene_/, '');
    const entryName = path.basename(sceneAsset.relPath || 'index.html');
    const origin = getLoopbackOrigin();
    let sceneUrl;
    if (origin) {
      sceneUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(realSceneId)}/${encodeURIComponent(entryName)}`;
    } else {
      const filePath = await resolveSceneAssetFile(projectStore, slug, realSceneId, entryName);
      sceneUrl = new URL(`file:///${filePath.replace(/\\/g, '/')}`).href;
    }

    const width = Number(body?.width || project.metadata.canvas?.width || 1920);
    const height = Number(body?.height || project.metadata.canvas?.height || 1080);
    const cameraData = await sampleSceneCamera({
      sceneUrl,
      tIn,
      tOut,
      fps,
      width,
      height,
      theme: project.metadata.theme || 'dark',
      props: sceneAsset.defaultProps || {},
      depth: Boolean(body?.depth),
      normals: Boolean(body?.normals),
      signal: c.req.raw.signal,
    });

    const projectDir = await projectStore.getProjectDir(slug);
    const fileName = `${realSceneId}-${Date.now().toString(36)}.camera.json`;
    const outAbs = await resolveContainedPath(projectDir, 'sources', 'camera', fileName);
    await atomicWriteJson(outAbs, {
      ...cameraData,
      projectSlug: slug,
      sceneId: realSceneId,
    });

    return c.json({
      ok: true,
      projectSlug: slug,
      sceneId: realSceneId,
      path: outAbs,
      relPath: `sources/camera/${fileName}`,
      camera: cameraData,
    });
  });

  // --------------------------------------------------------------------------
  // Self-Check APIs (C11): /lint, /frame, /render/preview
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/lint', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const preset = c.req.query('preset') || null;
    const studioConfig = await configStore.getConfig().catch(() => null);
    const report = await lintProject(projectStore, slug, { studioConfig, preset });
    return c.json(report);
  });

  app.get('/api/projects/:slug/frame', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const t = Number(c.req.query('t') ?? 0);
    const aspect = c.req.query('aspect') || null;
    const theme = c.req.query('theme') || null;
    const pngBytes = await exportManager.renderFramePng(slug, {
      timeSec: Number.isFinite(t) ? t : 0,
      aspect,
      theme,
      signal: c.req.raw.signal,
    });
    return new Response(pngBytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.byteLength),
        'Cache-Control': 'no-store',
      },
    });
  });

  app.post('/api/projects/:slug/render/preview', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const job = await exportManager.startExport(slug, {
      preset: 'preview_540p',
      startSec: body?.startSec,
      endSec: body?.endSec,
      width: body?.width,
      height: body?.height,
      fps: body?.fps ?? 24,
      theme: body?.theme,
    });
    if (body?.wait) {
      const reqSignal = c.req.raw.signal;
      const onClientAbort = () => {
        void exportManager.cancelJob(job.jobId).catch(() => {});
      };
      if (reqSignal) {
        if (reqSignal.aborted) {
          await exportManager.cancelJob(job.jobId).catch(() => {});
          throw new HttpError(499, 'Preview render aborted by client', 'preview_aborted');
        }
        reqSignal.addEventListener('abort', onClientAbort, { once: true });
      }
      try {
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          if (reqSignal?.aborted) {
            await exportManager.cancelJob(job.jobId).catch(() => {});
            throw new HttpError(499, 'Preview render aborted by client', 'preview_aborted');
          }
          const cur = exportManager.getJob(job.jobId);
          if (cur.status === 'completed') {
            return c.json({ ok: true, jobId: cur.jobId, status: cur.status, job: cur });
          }
          if (cur.status === 'failed' || cur.status === 'cancelled') {
            throw new HttpError(500, cur.error || 'Preview render failed', 'preview_failed');
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        // M11: Cancel orphan preview job on timeout
        await exportManager.cancelJob(job.jobId).catch(() => {});
        throw new HttpError(504, 'Preview render timed out', 'preview_timeout');
      } finally {
        if (reqSignal) reqSignal.removeEventListener('abort', onClientAbort);
      }
    }
    return c.json(
      {
        ok: true,
        jobId: job.jobId,
        status: 'queued',
        job,
      },
      202,
    );
  });

  // --------------------------------------------------------------------------
  // Visual Inspection APIs: contact-sheet (480px PNG), filmstrip, snapshot & thumbs
  // --------------------------------------------------------------------------

  async function resolveTileImageDataUrl(projectDir, relOrAbsPath) {
    if (!relOrAbsPath || typeof relOrAbsPath !== 'string') return null;
    let absPath = null;
    if (path.isAbsolute(relOrAbsPath)) {
      try {
        const st = await fsp.stat(relOrAbsPath);
        if (st.isFile()) absPath = relOrAbsPath;
      } catch {
        absPath = null;
      }
    } else {
      for (const root of [projectDir, workspaceDir]) {
        try {
          const cand = await resolveContainedPath(root, relOrAbsPath);
          const st = await fsp.stat(cand);
          if (st.isFile()) {
            absPath = cand;
            break;
          }
        } catch {
          // try next root
        }
      }
    }
    if (!absPath) return null;

    if (isImageFilename(absPath)) {
      const bytes = await fsp.readFile(absPath);
      const mime = guessMimeType(absPath, 'image/png');
      return `data:${mime};base64,${bytes.toString('base64')}`;
    }
    if (isVideoLibraryFile(absPath)) {
      const digest = crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 12);
      const thumbAbs = await resolveContainedPath(projectDir, 'thumbs', `cs_${digest}.jpg`);
      try {
        await fsp.access(thumbAbs);
      } catch {
        await generateThumbnail(absPath, thumbAbs, { kind: 'video', durationSec: 0 });
      }
      const bytes = await fsp.readFile(thumbAbs);
      return `data:image/jpeg;base64,${bytes.toString('base64')}`;
    }
    return null;
  }

  app.post('/api/projects/:slug/contact-sheet', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const project = await projectStore.getProject(slug);
    const projectDir = await projectStore.getProjectDir(slug);
    const thumbsDir = await resolveContainedPath(projectDir, 'thumbs');
    await fsp.mkdir(thumbsDir, { recursive: true });

    const hasActs = (project.timeline.clips || []).some((cl) => Boolean(cl.slot?.act));
    const per = body?.per === 'act' || body?.per === 'lane' ? body.per : hasActs ? 'act' : 'lane';
    const sheetWidth = Number(body?.width) || 480;

    const tracksById = new Map((project.timeline.tracks || []).map((tr) => [tr.id, tr]));
    const mediaById = new Map((project.mediaBin || []).map((a) => [a.id, a]));
    const visualClips = [...(project.timeline.clips || [])]
      .filter((cl) => {
        const tr = tracksById.get(cl.trackId);
        return !tr || tr.kind !== 'audio';
      })
      .sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));

    const groupMap = new Map();
    for (const clip of visualClips) {
      const track = tracksById.get(clip.trackId);
      const groupName =
        per === 'act'
          ? clip.slot?.act || 'Unassigned Act'
          : track?.name || clip.trackId || 'Lane';
      if (!groupMap.has(groupName)) groupMap.set(groupName, []);

      let imageDataUrl = null;
      let sourceKind = 'slate';

      // Priority: selected take -> first key (kf-f000) -> media poster/thumb -> slate card
      if (clip.slot) {
        if (clip.slot.status !== 'hold' && clip.slot.selectedTakeId) {
          const take = (clip.slot.takes || []).find((t) => t.id === clip.slot.selectedTakeId);
          if (take?.path) {
            imageDataUrl = await resolveTileImageDataUrl(projectDir, take.path).catch(() => null);
            if (imageDataUrl) sourceKind = 'take';
          }
        }
        if (!imageDataUrl && Array.isArray(clip.slot.keys) && clip.slot.keys.length > 0) {
          const firstKey =
            clip.slot.keys.find((k) => k.id === 'kf-f000' || k.frameIndex === 0) || clip.slot.keys[0];
          if (firstKey?.path) {
            imageDataUrl = await resolveTileImageDataUrl(projectDir, firstKey.path).catch(() => null);
            if (imageDataUrl) sourceKind = 'key';
          }
        }
        if (!imageDataUrl && Array.isArray(clip.slot.guidePasses) && clip.slot.guidePasses.length > 0) {
          const guide = clip.slot.guidePasses.find((g) => g?.path);
          if (guide?.path) {
            imageDataUrl = await resolveTileImageDataUrl(projectDir, guide.path).catch(() => null);
            if (imageDataUrl) sourceKind = 'poster';
          }
        }
      }

      if (!imageDataUrl) {
        const kfRef = [...(clip.refs || []), ...(clip.generation?.refs || [])].find(
          (r) => r.role === 'keyframe' || r.id === 'kf-f000',
        );
        if (kfRef?.path) {
          imageDataUrl = await resolveTileImageDataUrl(projectDir, kfRef.path).catch(() => null);
          if (imageDataUrl) sourceKind = 'key';
        }
      }

      if (!imageDataUrl && clip.mediaId && mediaById.has(clip.mediaId)) {
        const asset = mediaById.get(clip.mediaId);
        const candidatePath = asset.thumbRelPath || asset.relPath;
        if (candidatePath) {
          imageDataUrl = await resolveTileImageDataUrl(projectDir, candidatePath).catch(() => null);
          if (imageDataUrl) sourceKind = 'poster';
        }
      }

      const startStr = `${clip.startSec.toFixed(2)}s`;
      const endStr = `${(clip.startSec + clip.durationSec).toFixed(2)}s`;
      groupMap.get(groupName).push({
        id: clip.slot?.shotId || clip.id,
        clipId: clip.id,
        label: clip.name,
        timeRange: `${startStr} – ${endStr}`,
        status: clip.slot?.status || clip.status || clip.generation?.status || 'clip',
        imageDataUrl,
        sourceKind,
      });
    }

    const groups = [...groupMap.entries()].map(([name, tiles]) => ({ name, tiles }));
    const rendered = await renderContactSheetPng({
      title: project.metadata.title,
      projectSlug: slug,
      per,
      groups,
      width: sheetWidth,
      signal: c.req.raw.signal,
    });

    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const filename = `contact-sheet-${slug}-${per}-${runId}.png`;
    const absPath = path.join(thumbsDir, filename);
    await fsp.writeFile(absPath, rendered.pngBuffer);

    let copiedOutPath = absPath;
    if (typeof body?.outPath === 'string' && body.outPath.trim()) {
      const targetAbs = await resolveContainedPath(workspaceDir, body.outPath);
      await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
      await fsp.writeFile(targetAbs, rendered.pngBuffer);
      copiedOutPath = targetAbs;
    }

    if (c.req.query('raw') === '1') {
      return new Response(rendered.pngBuffer, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(rendered.pngBuffer.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }

    return c.json({
      ok: true,
      projectSlug: slug,
      per,
      width: rendered.width,
      height: rendered.height,
      tileCount: visualClips.length,
      groupCount: groups.length,
      filename,
      relPath: `thumbs/${filename}`,
      absPath,
      outPath: copiedOutPath,
      url: `./api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(filename)}`,
      sizeBytes: rendered.pngBuffer.byteLength,
    });
  });

  app.post('/api/projects/:slug/filmstrip', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }

    let startSec = body?.startSec !== undefined ? Number(body.startSec) : undefined;
    let endSec = body?.endSec !== undefined ? Number(body.endSec) : undefined;
    if (typeof body?.range === 'string' && body.range.trim()) {
      const m = body.range.trim().match(/^(\d+(?:\.\d+)?)\s*(?:-|\.\.|:)\s*(\d+(?:\.\d+)?)$/);
      if (!m) {
        throw new HttpError(400, "Flag range must use 'a-b' seconds format (e.g. '0-2').", 'validation_error');
      }
      startSec = Number(m[1]);
      endSec = Number(m[2]);
    }
    if (startSec === undefined) startSec = 0;
    if (endSec === undefined) endSec = startSec + 2;
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec < startSec) {
      throw new HttpError(400, 'Filmstrip range requires endSec >= startSec >= 0.', 'validation_error');
    }
    const every = body?.every !== undefined ? Number(body.every) : 0.5;
    if (!Number.isFinite(every) || every <= 0) {
      throw new HttpError(400, 'Filmstrip step --every must be a positive number of seconds.', 'validation_error');
    }

    const res = await exportManager.renderFilmstripPng(slug, {
      startSec,
      endSec,
      every,
      outPath: body?.outPath,
      signal: c.req.raw.signal,
    });

    if (c.req.query('raw') === '1') {
      const pngBytes = await fsp.readFile(res.absPath);
      return new Response(pngBytes, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(pngBytes.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }

    return c.json(res);
  });

  app.post('/api/projects/:slug/snapshot', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const width = Math.max(320, Math.min(3840, Math.round(Number(body?.width || 1440))));
    const height = Math.max(240, Math.min(2160, Math.round(Number(body?.height || 900))));
    const rawTheme = String(body?.theme || 'dark').toLowerCase();
    const theme = ['dark', 'light', 'emerald'].includes(rawTheme) ? rawTheme : 'dark';

    const origin = getLoopbackOrigin();
    let targetUrl;
    if (typeof body?.url === 'string' && body.url.trim()) {
      const parsedUrl = new URL(body.url.trim());
      if (!ALLOWED_LOOPBACK_HOSTS.has(parsedUrl.hostname)) {
        throw new HttpError(403, 'Snapshot url must target localhost/127.0.0.1 only.', 'forbidden_url');
      }
      targetUrl = parsedUrl.toString();
    } else if (origin) {
      targetUrl = `${origin}/?project=${encodeURIComponent(slug)}&theme=${encodeURIComponent(theme)}`;
    } else {
      targetUrl = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><body style="background:#0b0f17;color:#f8fafc;font-family:sans-serif;padding:24px"><h1>${slug}</h1><p>theme=${theme}</p></body></html>`)}`;
    }

    const captured = await captureEditorSnapshotPng({
      url: targetUrl,
      width,
      height,
      theme,
      signal: c.req.raw.signal,
    });

    const projectDir = await projectStore.getProjectDir(slug);
    const thumbsDir = await resolveContainedPath(projectDir, 'thumbs');
    await fsp.mkdir(thumbsDir, { recursive: true });
    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const filename = `snapshot-${slug}-${theme}-${runId}.png`;
    const absPath = path.join(thumbsDir, filename);
    await fsp.writeFile(absPath, captured.pngBuffer);

    let copiedOutPath = absPath;
    if (typeof body?.outPath === 'string' && body.outPath.trim()) {
      const targetAbs = await resolveContainedPath(workspaceDir, body.outPath);
      await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
      await fsp.writeFile(targetAbs, captured.pngBuffer);
      copiedOutPath = targetAbs;
    }

    if (c.req.query('raw') === '1') {
      return new Response(captured.pngBuffer, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(captured.pngBuffer.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }

    return c.json({
      ok: true,
      projectSlug: slug,
      theme,
      width: captured.width,
      height: captured.height,
      filename,
      relPath: `thumbs/${filename}`,
      absPath,
      outPath: copiedOutPath,
      url: `./api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(filename)}`,
      sizeBytes: captured.pngBuffer.byteLength,
    });
  });

  app.get('/api/projects/:slug/thumbs/:filename', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const filename = c.req.param('filename');
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new HttpError(403, 'Invalid thumbnail filename', 'path_traversal');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const filePath = await resolveContainedPath(projectDir, 'thumbs', filename);
    return createRangeResponse(c.req.raw, filePath);
  });

  // --------------------------------------------------------------------------
  // Media Import, Upload, Inbox Import, Probe, HTTP 206 Range Streaming, Thumbs & Waveforms
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/media/upload', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);

    const contentType = c.req.header('content-type') || '';
    const actor = extractActorFromHeaders(c, 'owner');
    let buffer;
    let filename = 'upload.bin';
    let fileMime = '';
    let kindHint;

    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData();
      let fileField = formData.get('file');
      if (!fileField || typeof fileField === 'string') {
        for (const [, value] of formData.entries()) {
          if (value && typeof value !== 'string') {
            fileField = value;
            break;
          }
        }
      }
      if (!fileField || typeof fileField === 'string') {
        throw new HttpError(400, 'Multipart upload missing file field', 'missing_file');
      }
      filename = String(formData.get('name') || fileField.name || 'upload.bin');
      fileMime = fileField.type || '';
      const rawKind = formData.get('kind');
      if (typeof rawKind === 'string' && rawKind.length > 0) kindHint = rawKind;
      buffer = Buffer.from(await fileField.arrayBuffer());
    } else {
      filename = c.req.header('x-filename') || 'upload.bin';
      fileMime = contentType.split(';')[0].trim();
      kindHint = c.req.header('x-media-kind') || undefined;
      buffer = Buffer.from(await c.req.arrayBuffer());
    }

    if (!buffer || buffer.byteLength === 0) {
      throw new HttpError(400, 'Uploaded file is empty', 'empty_file');
    }

    const result = await saveUploadedMedia({
      projectStore,
      sseHub,
      slug,
      buffer,
      filename,
      contentType: fileMime,
      kindHint,
      actor,
      maxImportBytes,
    });
    return c.json(result, result.duplicate ? 200 : 201);
  });

  app.post('/api/projects/:slug/media/import', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const body = await readJsonBody(c);
    const actor = ActorSchema.safeParse(body?.actor).success
      ? body.actor
      : extractActorFromHeaders(c, 'agent');
    const result = await importWorkspaceMedia({
      projectStore,
      sseHub,
      slug,
      sourcePath: body?.sourcePath,
      name: body?.name,
      kindHint: body?.kind,
      actor,
      maxImportBytes,
    });
    return c.json(result, result.duplicate ? 200 : 201);
  });

  app.post('/api/projects/:slug/media/import-inbox', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const body = await readJsonBody(c);
    const paths = Array.isArray(body?.paths)
      ? body.paths
      : Array.isArray(body?.files)
        ? body.files
        : typeof body?.path === 'string'
          ? [body.path]
          : [];
    const actor = ActorSchema.safeParse(body?.actor).success
      ? body.actor
      : extractActorFromHeaders(c, 'owner');
    const result = await importInboxMedia({
      projectStore,
      sseHub,
      slug,
      paths,
      actor,
      kindHint: body?.kind,
      maxImportBytes,
    });
    const status = result.imported.length > 0 ? 201 : 200;
    return c.json(result, status);
  });

  async function resolveProjectMediaAssetFile(slug, mediaId) {
    try {
      return await resolveMediaAssetFile(projectStore, slug, mediaId);
    } catch (err) {
      if (!(err instanceof HttpError) || err.code !== 'file_not_found') {
        throw err;
      }
      const project = await projectStore.getProject(slug);
      const asset = project.mediaBin.find((a) => a.id === mediaId);
      if (!asset) throw err;
      const cfg = await configStore.getConfig().catch(() => ({ libraries: [] }));
      const absPath = await resolveAppLinkedMediaFile({
        project,
        asset,
        libraries: cfg?.libraries || [],
        workspaceDir,
      });
      if (!absPath) throw err;
      const projectDir = await projectStore.getProjectDir(slug);
      return { project, asset, absPath, projectDir };
    }
  }

  app.get('/api/projects/:slug/media/:id/probe', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const { absPath } = await resolveProjectMediaAssetFile(slug, mediaId);
    const probed = await probeMediaFile(absPath, mediaId);
    return c.json({
      mediaId: probed.mediaId,
      durationSec: probed.durationSec,
      width: probed.width,
      height: probed.height,
      fps: probed.fps,
      hasAudio: probed.hasAudio,
      codecVideo: probed.codecVideo,
      codecAudio: probed.codecAudio,
      sampleRate: probed.sampleRate,
      channels: probed.channels,
      bitRate: probed.bitRate,
    });
  });

  const handleMediaStream = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const { asset, absPath } = await resolveProjectMediaAssetFile(slug, mediaId);
    return createRangeResponse(c.req.raw, absPath, { contentType: asset.mimeType });
  };
  app.get('/api/projects/:slug/media/:id/stream', handleMediaStream);
  app.on('HEAD', '/api/projects/:slug/media/:id/stream', handleMediaStream);

  app.get('/api/projects/:slug/media/:id/thumb', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const sprite = c.req.query('sprite') === '1' || c.req.query('sprite') === 'true';
    const { asset, absPath, projectDir } = await resolveProjectMediaAssetFile(slug, mediaId);

    const thumbRel = sprite
      ? `thumbs/${mediaId}.sprite.jpg`
      : asset.thumbRelPath || `thumbs/${mediaId}.jpg`;
    const thumbAbs = await resolveContainedPath(projectDir, thumbRel);

    try {
      await fsp.access(thumbAbs);
    } catch {
      if (asset.kind === 'audio' || asset.kind === 'html_scene') {
        throw new HttpError(404, `No thumbnail available for ${asset.kind} asset '${mediaId}'`, 'thumb_unavailable');
      }
      await generateThumbnail(absPath, thumbAbs, {
        kind: asset.kind,
        durationSec: asset.durationSec ?? 0,
        sprite,
      });
    }

    return createRangeResponse(c.req.raw, thumbAbs, { contentType: 'image/jpeg' });
  });

  app.get('/api/projects/:slug/media/:id/waveform', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const { asset, absPath, projectDir } = await resolveProjectMediaAssetFile(slug, mediaId);

    const waveRel = asset.waveformRelPath || `waveforms/${mediaId}.peaks.json`;
    const waveAbs = await resolveContainedPath(projectDir, waveRel);

    try {
      const raw = await fsp.readFile(waveAbs, 'utf8');
      return c.json(JSON.parse(raw));
    } catch {
      const payload = await generateWaveformPeaks(absPath, waveAbs, {
        mediaId,
        durationSec: asset.durationSec ?? 0,
      });
      return c.json(payload);
    }
  });

  // --------------------------------------------------------------------------
  // HTML / WebGL 3D Scene Registry & Asset Serving
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/scenes', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    const scenes = project.mediaBin.filter((a) => a.kind === 'html_scene');
    return c.json({ scenes });
  });

  app.post('/api/projects/:slug/scenes/register', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const result = await registerSceneAsset(projectStore, sseHub, slug, body);
    return c.json(result, 201);
  });

  const handleSceneAsset = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const sceneId = c.req.param('sceneId');
    const urlPath = new URL(c.req.url).pathname;
    const prefix = `/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}`;
    const rawPrefix = `/api/projects/${slug}/scenes/${sceneId}`;
    let subPath = 'index.html';
    try {
      if (urlPath.startsWith(prefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(prefix.length + 1));
      } else if (urlPath.startsWith(rawPrefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(rawPrefix.length + 1));
      }
    } catch {
      throw new HttpError(400, 'Malformed percent-encoding in scene asset path', 'invalid_uri');
    }
    const filePath = await resolveSceneAssetFile(projectStore, slug, sceneId, subPath);
    return createRangeResponse(c.req.raw, filePath);
  };
  app.get('/api/projects/:slug/scenes/:sceneId', handleSceneAsset);
  app.get('/api/projects/:slug/scenes/:sceneId/*', handleSceneAsset);
  app.on('HEAD', '/api/projects/:slug/scenes/:sceneId', handleSceneAsset);
  app.on('HEAD', '/api/projects/:slug/scenes/:sceneId/*', handleSceneAsset);

  // --------------------------------------------------------------------------
  // Captions (.srt export & .srt/.vtt import)
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/captions/:trackFile', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const trackFile = c.req.param('trackFile');
    const trackId = trackFile.replace(/\.srt$/i, '');
    const project = await projectStore.getProject(slug);
    const track =
      project.captions.tracks.find((t) => t.id === trackId) ??
      project.captions.tracks[0];
    if (!track) {
      throw new HttpError(404, `Caption track '${trackId}' not found`, 'caption_track_not_found');
    }
    const srt = cuesToSrt(track.cues);
    return new Response(srt, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `inline; filename="${track.id}.srt"`,
        'Cache-Control': 'no-store',
      },
    });
  });

  app.post('/api/projects/:slug/captions/import', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const parsed = ImportCaptionsRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid captions import payload', 'validation_error', parsed.error.flatten());
    }
    const { trackId, language, label, content, format } = parsed.data;
    const cues = parseCaptionsText(content, format);

    await projectStore.mutateProject(slug, (draft) => {
      const idx = draft.captions.tracks.findIndex((t) => t.id === trackId);
      if (idx >= 0) {
        draft.captions.tracks[idx] = {
          ...draft.captions.tracks[idx],
          language,
          label,
          cues,
        };
      } else {
        draft.captions.tracks.push({ id: trackId, language, label, cues });
      }
      draft.captions.activeTrackId = trackId;
    });

    return c.json({
      ok: true,
      trackId,
      cueCount: cues.length,
      cues,
    });
  });

  // --------------------------------------------------------------------------
  // HTML Overlay Layer (Starters, Fork/Create, Asset Serving & Validation)
  // --------------------------------------------------------------------------

  const repoRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const overlayStarterRoots = [...new Set([
    path.join(workspaceDir, 'starters', 'overlays'),
    path.join(repoRootDir, 'starters', 'overlays'),
  ])];

  const findBundledStarterDir = async (starterId) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(starterId || ''))) {
      throw new HttpError(400, `Invalid starter id '${starterId}'`, 'invalid_starter');
    }
    for (const root of overlayStarterRoots) {
      try {
        const candidate = await resolveContainedPath(root, starterId);
        const manifestPath = path.join(candidate, 'overlay.json');
        const htmlPath = path.join(candidate, 'overlay.html');
        await fsp.access(manifestPath);
        await fsp.access(htmlPath);
        return candidate;
      } catch {
        // try next root
      }
    }
    throw new HttpError(404, `Overlay starter '${starterId}' not found`, 'starter_not_found');
  };

  app.get('/api/overlays/starters', async (c) => {
    const byId = new Map();
    for (const root of overlayStarterRoots) {
      let entries;
      try {
        entries = await fsp.readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || byId.has(entry.name)) continue;
        try {
          const manifestPath = await resolveContainedPath(root, entry.name, 'overlay.json');
          const htmlPath = await resolveContainedPath(root, entry.name, 'overlay.html');
          await fsp.access(htmlPath);
          const raw = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
          const manifest = OverlayManifestSchema.parse(raw);
          byId.set(entry.name, {
            id: manifest.id,
            name: manifest.name,
            kind: manifest.kind,
            entry: manifest.entry,
            paramsCount: manifest.params.length,
            manifest,
          });
        } catch {
          // skip invalid starter folder
        }
      }
    }
    const starters = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    return c.json({ ok: true, starters });
  });

  app.post('/api/projects/:slug/overlays/create', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const body = await readJsonBody(c);
    const id = String(body?.id || '').trim();
    const starter = String(body?.starter || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
      throw new HttpError(
        400,
        `Overlay id '${id}' must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
        'validation_error',
      );
    }
    if (!starter) {
      throw new HttpError(400, 'overlays/create requires starter', 'validation_error');
    }

    const starterDir = await findBundledStarterDir(starter);
    const projectDir = await projectStore.getProjectDir(slug);
    const destDir = await resolveContainedPath(projectDir, 'overlays', id);

    if (!body?.overwrite) {
      try {
        await fsp.access(path.join(destDir, 'overlay.json'));
        throw new HttpError(409, `Overlay '${id}' already exists in project '${slug}'`, 'overlay_exists');
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err?.code !== 'ENOENT') throw err;
      }
    }

    await fsp.mkdir(destDir, { recursive: true });
    const rawManifest = JSON.parse(await fsp.readFile(path.join(starterDir, 'overlay.json'), 'utf8'));
    const nextManifest = OverlayManifestSchema.parse({
      ...rawManifest,
      id,
      name: body?.name ? String(body.name).trim() : rawManifest.name,
    });
    const htmlContent = await fsp.readFile(path.join(starterDir, 'overlay.html'), 'utf8');
    await fsp.writeFile(path.join(destDir, 'overlay.html'), htmlContent, 'utf8');
    await atomicWriteJson(path.join(destDir, 'overlay.json'), nextManifest);

    return c.json(
      {
        ok: true,
        projectSlug: slug,
        overlayId: id,
        starter,
        overlayDir: `overlays/${id}`,
        manifest: nextManifest,
      },
      201,
    );
  });

  app.post('/api/projects/:slug/overlays/validate', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    const projectDir = await projectStore.getProjectDir(slug);
    const body = await readJsonBody(c);

    let overlayId = body?.overlayId ? String(body.overlayId).trim() : null;
    let overlayDirRel = body?.overlayDir ? String(body.overlayDir).trim() : null;
    let paramsToValidate = body?.params && typeof body.params === 'object' ? body.params : {};
    let clip = null;

    if (body?.clipId) {
      clip = project.timeline.clips.find((cl) => cl.id === body.clipId);
      if (!clip || !clip.overlay) {
        throw new HttpError(404, `Overlay clip '${body.clipId}' not found`, 'overlay_not_found');
      }
      overlayId = clip.overlay.overlayId;
      overlayDirRel = clip.overlay.overlayDir;
      paramsToValidate = { ...(clip.overlay.params || {}), ...paramsToValidate };
    } else if (overlayId && !overlayDirRel) {
      // Allow validating by clipId passed as overlayId too
      const byClip = project.timeline.clips.find((cl) => cl.id === overlayId && cl.overlay);
      if (byClip) {
        clip = byClip;
        overlayId = byClip.overlay.overlayId;
        overlayDirRel = byClip.overlay.overlayDir;
        paramsToValidate = { ...(byClip.overlay.params || {}), ...paramsToValidate };
      } else {
        overlayDirRel = `overlays/${overlayId}`;
      }
    }

    if (!overlayDirRel) {
      throw new HttpError(400, 'overlays/validate requires overlayId, clipId, or overlayDir', 'validation_error');
    }

    let absDir = null;
    for (const root of [projectDir, workspaceDir, repoRootDir]) {
      try {
        const cand = await resolveContainedPath(root, overlayDirRel);
        await fsp.access(path.join(cand, 'overlay.json'));
        absDir = cand;
        break;
      } catch {
        // try next root
      }
    }
    if (!absDir && overlayId) {
      try {
        absDir = await findBundledStarterDir(overlayId);
      } catch {
        // not a starter
      }
    }
    if (!absDir) {
      throw new HttpError(404, `Overlay directory '${overlayDirRel}' not found`, 'overlay_not_found');
    }

    const errors = [];
    let rawManifest = null;
    try {
      rawManifest = JSON.parse(await fsp.readFile(path.join(absDir, 'overlay.json'), 'utf8'));
    } catch (err) {
      errors.push(`Invalid overlay.json: ${err.message}`);
    }

    const aspect = project.metadata.canvas?.aspectRatio || '16:9';
    const schemaCheck = rawManifest
      ? validateOverlayManifestAndParams(rawManifest, paramsToValidate, { aspect })
      : { valid: false, errors: ['Missing overlay.json'], manifest: null, resolvedParams: {} };

    if (!schemaCheck.valid) {
      errors.push(...schemaCheck.errors);
    }

    const entryFile = schemaCheck.manifest?.entry || 'overlay.html';
    const absHtml = await resolveContainedPath(absDir, entryFile);
    let htmlExists = true;
    try {
      await fsp.access(absHtml);
    } catch {
      htmlExists = false;
      errors.push(`Overlay entry file '${entryFile}' is missing.`);
    }

    let pwResult = {
      valid: false,
      errors: [],
      checks: { noExternalUrls: false, deterministic: false, zeroNetwork: false, safeAreas: {} },
    };

    if (htmlExists) {
      const origin = getLoopbackOrigin();
      const overlayUrl =
        origin && overlayId && overlayDirRel.startsWith('overlays/')
          ? `${origin}/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(overlayId)}/${encodeURIComponent(entryFile)}`
          : new URL(`file:///${absHtml.replace(/\\/g, '/')}`).href;

      const activeCapTrack =
        project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
        project.captions.tracks[0];

      pwResult = await validateOverlayInPlaywright({
        overlayHtmlPath: absHtml,
        overlayUrl,
        params: schemaCheck.resolvedParams,
        cues: activeCapTrack?.cues || [],
        formats: Array.isArray(body?.formats) ? body.formats : null,
        signal: c.req.raw.signal,
      });
      if (!pwResult.valid) {
        errors.push(...pwResult.errors);
      }
    }

    const valid = errors.length === 0;
    return c.json({
      ok: valid,
      valid,
      overlayId: overlayId || schemaCheck.manifest?.id || null,
      overlayDir: overlayDirRel,
      errors,
      checks: {
        schema: schemaCheck.valid,
        ...pwResult.checks,
      },
    });
  });

  const handleOverlayAsset = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const overlayId = c.req.param('overlayId');
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(overlayId)) {
      throw new HttpError(400, `Invalid overlayId '${overlayId}'`, 'invalid_overlay');
    }
    const urlPath = new URL(c.req.url).pathname;
    const prefix = `/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(overlayId)}`;
    const rawPrefix = `/api/projects/${slug}/overlays/${overlayId}`;
    let subPath = 'overlay.html';
    try {
      if (urlPath.startsWith(prefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(prefix.length + 1));
      } else if (urlPath.startsWith(rawPrefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(rawPrefix.length + 1));
      }
    } catch {
      throw new HttpError(400, 'Malformed percent-encoding in overlay asset path', 'invalid_uri');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const filePath = await resolveContainedPath(projectDir, 'overlays', overlayId, subPath);
    return createRangeResponse(c.req.raw, filePath);
  };
  app.get('/api/projects/:slug/overlays/:overlayId', handleOverlayAsset);
  app.get('/api/projects/:slug/overlays/:overlayId/*', handleOverlayAsset);
  app.on('HEAD', '/api/projects/:slug/overlays/:overlayId', handleOverlayAsset);
  app.on('HEAD', '/api/projects/:slug/overlays/:overlayId/*', handleOverlayAsset);

  // --------------------------------------------------------------------------
  // Generalized Shot Slots / Placeholders (EDL Import, Queue & Rough-Cut Proxy)
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/slots/import', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const shots = Array.isArray(body) ? body : body?.shots;
    const actor = ActorSchema.safeParse(body?.actor).success ? body.actor : { kind: 'agent' };
    const result = await importShotSlotsEdl({
      projectStore,
      sseHub,
      slug,
      shots,
      dryRun: Boolean(body?.dryRun),
      trackId: body?.trackId,
      fps: body?.fps,
      actor,
    });
    return c.json(result);
  });

  app.get('/api/projects/:slug/slots/queue', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const includeAll = c.req.query('includeAll') === '1' || c.req.query('includeAll') === 'true';
    const project = await projectStore.getProject(slug);
    const studioConfig = await configStore.getConfig().catch(() => null);
    const queue = computeShotSlotsQueue(project, studioConfig, { includeAll });
    return c.json({
      ok: true,
      projectSlug: slug,
      revision: project.metadata.revision,
      count: queue.length,
      queue,
    });
  });

  const handleRoughCutExport = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const opts = {
      width: body?.width,
      height: body?.height,
      fps: body?.fps,
      startSec: body?.startSec,
      endSec: body?.endSec,
      outPath: body?.outPath,
    };
    if (body?.async === true) {
      const started = await exportManager.startRoughCutExport(slug, opts);
      return c.json(started, 202);
    }
    const result = await exportManager.exportRoughCut(slug, {
      ...opts,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  };
  app.post('/api/projects/:slug/rough-cut/export', handleRoughCutExport);
  app.post('/api/projects/:slug/rough-cut', handleRoughCutExport);

  // --------------------------------------------------------------------------
  // Clip Status & Open Handle Ingestion
  // --------------------------------------------------------------------------

  app.patch('/api/projects/:slug/clips/:clipId/status', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const clipId = c.req.param('clipId');
    const body = await readJsonBody(c);
    const result = await setClipStatus(projectStore, sseHub, slug, clipId, body);
    return c.json(result);
  });

  app.post('/api/projects/:slug/handles', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (body && typeof body === 'object' && body.handle === 'generation') {
      if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
        throw new HttpError(400, 'Invalid generation handle payload', 'validation_error');
      }
      const pushed = await openHandleTransport.pushHandleEvent({
        slug,
        payload: body.payload,
        meta: body.meta,
      });
      return c.json({
        ok: true,
        handle: 'generation',
        sourceTransport: pushed.sourceTransport,
        pollingRequired: false,
        result: pushed.result,
      });
    }
    const result = await ingestOpenHandle(
      { projectStore, sseHub, exportManager, captureFrameFn },
      slug,
      body,
    );
    return c.json(result);
  });

  // --------------------------------------------------------------------------
  // Local FFmpeg Export Engine & Render Artifacts
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/exports', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (body?.all === true || Array.isArray(body?.presets)) {
      const batch = await exportManager.startBatchExport(slug, body);
      return c.json(
        {
          ok: true,
          batchId: batch.batchId,
          status: 'queued',
          jobs: batch.jobs,
        },
        202,
      );
    }
    const job = await exportManager.startExport(slug, body);
    return c.json(
      {
        ok: true,
        jobId: job.jobId,
        status: 'queued',
        job,
      },
      202,
    );
  });

  app.post('/api/projects/:slug/exports/batch', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const batch = await exportManager.startBatchExport(slug, body);
    return c.json(
      {
        ok: true,
        batchId: batch.batchId,
        status: 'queued',
        jobs: batch.jobs,
      },
      202,
    );
  });

  app.get('/api/projects/:slug/exports', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const jobs = await exportManager.loadProjectJobsFromDisk(slug);
    return c.json({ jobs });
  });

  app.get('/api/exports', (c) => {
    const slug = c.req.query('slug') || null;
    return c.json({ jobs: exportManager.listJobs(slug) });
  });

  const handleGetJob = (c) => {
    const jobId = c.req.param('jobId');
    return c.json(exportManager.getJob(jobId));
  };
  app.get('/api/exports/:jobId', handleGetJob);
  app.get('/api/jobs/:jobId', handleGetJob);

  const handleGetJobLogs = (c) => {
    const jobId = c.req.param('jobId');
    const job = exportManager.getJob(jobId);
    return c.json({ jobId: job.jobId, logs: job.logs });
  };
  app.get('/api/exports/:jobId/logs', handleGetJobLogs);
  app.get('/api/jobs/:jobId/logs', handleGetJobLogs);

  const handleCancelJob = async (c) => {
    const jobId = c.req.param('jobId');
    const job = await exportManager.cancelJob(jobId);
    return c.json({ ok: true, job });
  };
  app.post('/api/exports/:jobId/cancel', handleCancelJob);
  app.post('/api/jobs/:jobId/cancel', handleCancelJob);

  const handleRenderArtifact = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const filename = c.req.param('filename');
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new HttpError(403, 'Invalid render artifact filename', 'path_traversal');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const filePath = await resolveContainedPath(projectDir, 'renders', filename);
    return createRangeResponse(c.req.raw, filePath);
  };
  app.get('/api/projects/:slug/renders/:filename/thumb', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const filename = c.req.param('filename');
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new HttpError(403, 'Invalid render artifact filename', 'path_traversal');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const renderPath = await resolveContainedPath(projectDir, 'renders', filename);
    if (isImageFilename(filename)) {
      return createRangeResponse(c.req.raw, renderPath);
    }
    const thumbAbs = await resolveContainedPath(projectDir, renderPosterThumbRel(filename));
    try {
      await fsp.access(thumbAbs);
    } catch {
      await generateThumbnail(renderPath, thumbAbs, { kind: 'video', durationSec: 0 });
    }
    return createRangeResponse(c.req.raw, thumbAbs, { contentType: 'image/jpeg' });
  });

  app.get('/api/projects/:slug/renders/:filename', handleRenderArtifact);
  app.on('HEAD', '/api/projects/:slug/renders/:filename', handleRenderArtifact);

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

// ============================================================================
// HTTP Server Lifecycle & Graceful Shutdown
// ============================================================================

export async function startServer(options = {}) {
  const host = options.host ?? process.env.DOMIOS_APP_HOST ?? '127.0.0.1';
  const rawPort =
    options.port !== undefined
      ? options.port
      : Number(process.env.DOMIOS_APP_PORT || process.env.PORT || 0);
  assertSafeBindTarget(host, rawPort);

  const ctx = createStudioApp(options);
  const honoListener = getRequestListener(ctx.app.fetch);

  const server = http.createServer((req, res) => {
    if (hasRawPathTraversal(req.url)) {
      const payload = JSON.stringify({
        ok: false,
        error: 'Path traversal attempt rejected',
        code: 'path_traversal',
      });
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }
    return honoListener(req, res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(rawPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : rawPort;
  const origin = `http://${host === '::1' ? '[::1]' : host}:${actualPort}`;
  ctx.setLoopbackOrigin(origin);

  let closingPromise = null;
  const close = () => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      await ctx.exportManager.cancelAllActiveJobs();
      ctx.sseHub.closeAll();
      await Promise.allSettled([
        terminateAllChildProcesses(),
        closeAllBrowsers(),
      ]);
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    })();
    return closingPromise;
  };

  return {
    server,
    host,
    port: actualPort,
    origin,
    ...ctx,
    close,
  };
}

// ============================================================================
// Direct CLI Entrypoint (Managed App Backend: `node server/index.mjs`)
// ============================================================================

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

function parseCliArgs(argv) {
  const parsed = { workspaceDir: undefined, projectsDir: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      parsed.workspaceDir = argv[++i];
    } else if (arg.startsWith('--workspace=')) {
      parsed.workspaceDir = arg.slice('--workspace='.length);
    } else if (arg === '--projects-dir' && argv[i + 1]) {
      parsed.projectsDir = argv[++i];
    } else if (arg.startsWith('--projects-dir=')) {
      parsed.projectsDir = arg.slice('--projects-dir='.length);
    }
  }
  return parsed;
}

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const host = process.env.DOMIOS_APP_HOST || '127.0.0.1';
  const port = Number(process.env.DOMIOS_APP_PORT || process.env.PORT);
  if (!Number.isInteger(port) || port <= 0) {
    console.error('Missing or invalid DOMIOS_APP_PORT / PORT environment variable');
    process.exit(1);
  }

  startServer({
    host,
    port,
    workspaceDir: cli.workspaceDir,
    projectsDir: cli.projectsDir,
  })
    .then((handle) => {
      console.log(`[video-studio-backend] listening on ${handle.origin}`);
      let shuttingDown = false;
      const shutdown = (signalName) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[video-studio-backend] received ${signalName}, shutting down...`);
        handle
          .close()
          .then(() => process.exit(0))
          .catch((err) => {
            console.error('[video-studio-backend] shutdown error:', err);
            process.exit(1);
          });
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('[video-studio-backend] failed to start:', err);
      process.exit(1);
    });
}

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ActorSchema,
  AspectRatioSchema,
  CaptionCueSchema,
  ClipStatusSchema,
  CommentBboxSchema,
  ExportJobStatusSchema,
  ExportPresetSchema,
  GenerationGpuSchema,
  GenerationMachineSchema,
  GenerationStatusSchema,
  HttpError,
  OPEN_HANDLE_NAMES,
  ProjectSlugSchema,
  RegionCommentSchema,
  SceneRegistrationSchema,
  TimelineClipSchema,
  atomicWriteFile,
  generateUlid,
  resolveContainedPath,
} from './projects.mjs';
import { applyOpsBatch } from './ops.mjs';

// ============================================================================
// Zod Schemas for Clip Status, Comments & Open Handles
// ============================================================================

export const ClipStatusPatchSchema = z.object({
  status: ClipStatusSchema.nullable(),
});

export const RenderProgressHandleSchema = z.object({
  projectSlug: ProjectSlugSchema.optional(),
  jobId: z.string().min(1),
  preset: ExportPresetSchema,
  status: ExportJobStatusSchema,
  phase: z.string().optional(),
  frame: z.number().int().nonnegative().optional(),
  totalFrames: z.number().int().positive().optional(),
  progress: z.number().min(0).max(1).optional(),
  progressPct: z.number().min(0).max(100).optional(),
  fps: z.number().nonnegative().optional(),
  etaSec: z.number().nonnegative().optional(),
  etaSeconds: z.number().nonnegative().optional(),
  outputPath: z.string().optional(),
  outputBytes: z.number().int().nonnegative().optional(),
  srtPath: z.string().optional(),
  error: z.string().optional(),
});

export const SceneRegisterHandleSchema = z.object({
  projectSlug: ProjectSlugSchema.optional(),
  scene: SceneRegistrationSchema,
  autoInsertTrackId: z.string().optional(),
});

export const TimelineSyncHandleSchema = z.object({
  projectSlug: ProjectSlugSchema.optional(),
  op: z.enum([
    'seek',
    'add_clip',
    'update_clip',
    'remove_clip',
    'split_clip',
    'set_clip_status',
    'upsert_captions',
    'replace_cut_list',
  ]),
  timeSec: z.number().nonnegative().optional(),
  clip: TimelineClipSchema.optional(),
  clipId: z.string().optional(),
  status: ClipStatusSchema.nullable().optional(),
  splitAtSec: z.number().nonnegative().optional(),
  captions: z.array(CaptionCueSchema).optional(),
  clips: z.array(TimelineClipSchema).optional(),
  baseRevision: z.number().int().nonnegative().optional(),
});

export const RegionFeedbackHandleSchema = z.object({
  projectSlug: ProjectSlugSchema.optional(),
  action: z.enum(['create', 'reply', 'resolve', 'reopen']).default('create'),
  commentId: z.string().optional(),
  id: z.string().optional(),
  timeSec: z.number().nonnegative().optional(),
  aspectRatio: AspectRatioSchema.optional(),
  bbox: CommentBboxSchema.optional(),
  clipId: z.string().optional(),
  text: z.string().optional(),
  status: z.enum(['open', 'working', 'replied', 'resolved']).optional(),
  revision: z.number().int().nonnegative().optional(),
  author: ActorSchema.optional(),
  frameBase64: z.string().optional(),
  cropBase64: z.string().optional(),
});

export const GenerationHandleSchema = z.object({
  projectSlug: ProjectSlugSchema.optional(),
  action: z.enum(['add', 'update', 'complete', 'fail']).default('update'),
  clipId: z.string().optional(),
  generationId: z.string().optional(),
  name: z.string().optional(),
  trackId: z.string().optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().optional(),
  engineId: z.string().optional(),
  generator: z.string().optional(),
  model: z.string().optional(),
  workflow: z.string().optional(),
  status: GenerationStatusSchema.optional(),
  nodeId: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  gpuLabel: z.string().min(1).optional(),
  machine: GenerationMachineSchema.optional(),
  gpu: GenerationGpuSchema.optional(),
  queuePosition: z.number().int().nonnegative().optional(),
  progress: z.number().min(0).max(100).optional(),
  eta: z.union([z.number().nonnegative(), z.string()]).optional(),
  thumbPath: z.string().optional(),
  mediaId: z.string().optional(),
  mediaPath: z.string().optional(),
  reason: z.string().optional(),
});

export const HandleEnvelopeSchema = z.object({
  handle: z.enum(OPEN_HANDLE_NAMES),
  payload: z.unknown(),
  meta: z
    .object({
      senderTabId: z.string().optional(),
      senderTabTitle: z.string().optional(),
    })
    .optional(),
});

// ============================================================================
// Server-Sent Events (SSE) Hub (Full & Summary Scopes)
// ============================================================================

const SUMMARY_EVENT_TYPES = new Set([
  'project_saved',
  'project_summary',
  'ops_applied',
  'export_progress',
  'export_complete',
  'export_failed',
  'comment_updated',
  'generation_updated',
  'lease_updated',
  'media_imported',
]);

export class SseHub {
  constructor({ keepaliveMs = 15_000 } = {}) {
    this.keepaliveMs = keepaliveMs;
    this.clients = new Set();
    this.seq = 0;
  }

  get clientCount() {
    return this.clients.size;
  }

  subscribe(sendChunk, onClose, options = {}) {
    const scope = options.scope === 'summary' ? 'summary' : 'all';
    const client = { sendChunk, onClose, scope, closed: false };
    this.clients.add(client);

    const timer = setInterval(() => {
      if (client.closed) return;
      try {
        sendChunk(': keepalive\n\n');
      } catch {
        this.unsubscribe(client);
      }
    }, this.keepaliveMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    client.timer = timer;

    try {
      sendChunk(': connected\n\n');
    } catch {
      this.unsubscribe(client);
    }

    return () => this.unsubscribe(client);
  }

  unsubscribe(client) {
    if (client.closed) return;
    client.closed = true;
    if (client.timer) {
      clearInterval(client.timer);
      client.timer = null;
    }
    this.clients.delete(client);
    try {
      client.onClose?.();
    } catch {
      // ignore close errors
    }
  }

  broadcast(event) {
    this.seq += 1;
    const frame = `id: ${this.seq}\ndata: ${JSON.stringify(event)}\n\n`;
    let summaryFrame = null;
    for (const client of [...this.clients]) {
      if (client.closed) continue;
      try {
        if (client.scope === 'summary') {
          if (!SUMMARY_EVENT_TYPES.has(event?.type)) continue;
          if (!summaryFrame) {
            const compact =
              event.type === 'ops_applied'
                ? {
                    type: 'ops_applied',
                    projectSlug: event.projectSlug,
                    revision: event.revision,
                    actor: event.actor,
                    changedClipIds: event.changedClipIds,
                    summary: event.entry?.summary,
                  }
                : event;
            summaryFrame = `id: ${this.seq}\ndata: ${JSON.stringify(compact)}\n\n`;
          }
          client.sendChunk(summaryFrame);
        } else {
          client.sendChunk(frame);
        }
      } catch {
        this.unsubscribe(client);
      }
    }
  }

  closeAll() {
    for (const client of [...this.clients]) {
      this.unsubscribe(client);
    }
  }
}

// ============================================================================
// Region Feedback Comments Helpers (with Absolute Paths to Stills)
// ============================================================================

// Minimal 1x1 dark PNG placeholder used if no frame bytes are supplied and capture is skipped
const TINY_PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function decodeBase64Image(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
  try {
    const buf = Buffer.from(cleaned, 'base64');
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

export async function createRegionComment({
  projectStore,
  sseHub,
  slug,
  rawBody,
  captureFrameFn,
}) {
  const schema = z.object({
    id: z.string().min(1).optional(),
    timeSec: z.number().nonnegative().default(0),
    endSec: z.number().nonnegative().optional(),
    aspectRatio: AspectRatioSchema.optional(),
    bbox: CommentBboxSchema.optional(),
    clipId: z.string().optional(),
    trackId: z.string().optional(),
    text: z.string().min(1),
    author: ActorSchema.optional(),
    frameBase64: z.string().optional(),
    cropBase64: z.string().optional(),
  });
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid comment payload', 'validation_error', parsed.error.flatten());
  }
  const input = parsed.data;
  const project = await projectStore.getProject(slug);

  // Idempotent by ULID id if already exists
  if (input.id) {
    const existing = (project.comments || []).find((c) => c.id === input.id);
    if (existing) {
      return { ok: true, idempotent: true, comment: existing, revision: project.metadata.revision };
    }
  }

  const commentId = input.id || generateUlid();
  const projectDir = await projectStore.getProjectDir(slug);
  const feedbackDir = await resolveContainedPath(projectDir, 'media', 'feedback', commentId);
  await fs.mkdir(feedbackDir, { recursive: true });

  const frameAbsPath = path.resolve(feedbackDir, 'frame.png');
  const cropAbsPath = path.resolve(feedbackDir, 'crop.png');

  let frameBytes = decodeBase64Image(input.frameBase64);
  if (!frameBytes && typeof captureFrameFn === 'function') {
    try {
      frameBytes = await captureFrameFn({
        slug,
        timeSec: input.timeSec,
        aspect: input.aspectRatio || project.metadata.canvas.aspectRatio,
      });
    } catch {
      frameBytes = null;
    }
  }
  if (!frameBytes) frameBytes = TINY_PLACEHOLDER_PNG;
  await atomicWriteFile(frameAbsPath, frameBytes);

  const cropBytes = decodeBase64Image(input.cropBase64) || frameBytes;
  await atomicWriteFile(cropAbsPath, cropBytes);

  const nowIso = new Date().toISOString();
  const comment = RegionCommentSchema.parse({
    id: commentId,
    timeSec: input.timeSec,
    ...(input.endSec !== undefined ? { endSec: input.endSec } : {}),
    aspectRatio: input.aspectRatio ?? project.metadata.canvas.aspectRatio,
    bbox: input.bbox,
    clipId: input.clipId,
    ...(input.trackId ? { trackId: input.trackId } : {}),
    text: input.text,
    author: input.author ?? { kind: 'owner' },
    status: 'open',
    framePath: frameAbsPath,
    cropPath: cropAbsPath,
    replies: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const { project: saved } = await projectStore.mutateProject(slug, (draft) => {
    draft.comments = draft.comments || [];
    const idx = draft.comments.findIndex((c) => c.id === commentId);
    if (idx >= 0) {
      draft.comments[idx] = comment;
    } else {
      draft.comments.push(comment);
    }
  });

  sseHub.broadcast({
    type: 'comment_updated',
    projectSlug: slug,
    comment,
  });

  return { ok: true, comment, revision: saved.metadata.revision };
}

export async function replyRegionComment({ projectStore, sseHub, slug, commentId, rawBody }) {
  const schema = z.object({
    text: z.string().min(1),
    status: z.enum(['working', 'replied']).default('replied'),
    author: ActorSchema.optional(),
  });
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid comment reply payload', 'validation_error', parsed.error.flatten());
  }
  const { text, status, author } = parsed.data;
  const nowIso = new Date().toISOString();
  const reply = {
    id: generateUlid(),
    text,
    shortReply: text.slice(0, 140),
    status,
    author: author ?? { kind: 'agent' },
    at: nowIso,
  };

  let updatedComment = null;
  const { project } = await projectStore.mutateProject(slug, (draft) => {
    const comment = (draft.comments || []).find((c) => c.id === commentId);
    if (!comment) {
      throw new HttpError(404, `Comment '${commentId}' not found`, 'comment_not_found');
    }
    comment.replies = comment.replies || [];
    comment.replies.push(reply);
    comment.status = status;
    comment.updatedAt = nowIso;
    updatedComment = structuredClone(comment);
  });

  sseHub.broadcast({
    type: 'comment_updated',
    projectSlug: slug,
    comment: updatedComment,
  });

  return { ok: true, comment: updatedComment, reply, revision: project.metadata.revision };
}

export async function resolveRegionComment({ projectStore, sseHub, slug, commentId, rawBody = {} }) {
  const schema = z.object({
    text: z.string().optional(),
    revision: z.number().int().nonnegative().optional(),
    author: ActorSchema.optional(),
  });
  const parsed = schema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid comment resolve payload', 'validation_error', parsed.error.flatten());
  }
  const { text, revision, author } = parsed.data;
  const nowIso = new Date().toISOString();

  let updatedComment = null;
  const { project } = await projectStore.mutateProject(slug, (draft) => {
    const comment = (draft.comments || []).find((c) => c.id === commentId);
    if (!comment) {
      throw new HttpError(404, `Comment '${commentId}' not found`, 'comment_not_found');
    }
    if (text && text.trim()) {
      comment.replies = comment.replies || [];
      comment.replies.push({
        id: generateUlid(),
        text: text.trim(),
        shortReply: text.trim().slice(0, 140),
        status: 'resolved',
        author: author ?? { kind: 'agent' },
        at: nowIso,
      });
    }
    comment.status = 'resolved';
    comment.resolvedRevision = revision ?? draft.metadata.revision + 1;
    comment.resolvedAt = nowIso;
    comment.updatedAt = nowIso;
    updatedComment = structuredClone(comment);
  });

  sseHub.broadcast({
    type: 'comment_updated',
    projectSlug: slug,
    comment: updatedComment,
  });

  return { ok: true, comment: updatedComment, revision: project.metadata.revision };
}

export async function reopenRegionComment({ projectStore, sseHub, slug, commentId }) {
  const nowIso = new Date().toISOString();
  let updatedComment = null;
  const { project } = await projectStore.mutateProject(slug, (draft) => {
    const comment = (draft.comments || []).find((c) => c.id === commentId);
    if (!comment) {
      throw new HttpError(404, `Comment '${commentId}' not found`, 'comment_not_found');
    }
    comment.status = 'open';
    delete comment.resolvedAt;
    delete comment.resolvedRevision;
    comment.updatedAt = nowIso;
    updatedComment = structuredClone(comment);
  });

  sseHub.broadcast({
    type: 'comment_updated',
    projectSlug: slug,
    comment: updatedComment,
  });

  return { ok: true, comment: updatedComment, revision: project.metadata.revision };
}

export async function findCommentAcrossProjects(projectStore, commentId) {
  const projects = await projectStore.listProjects();
  for (const summary of projects) {
    try {
      const proj = await projectStore.getProject(summary.slug);
      const found = (proj.comments || []).find((c) => c.id === commentId);
      if (found) return { slug: summary.slug, comment: found };
    } catch {
      // continue
    }
  }
  throw new HttpError(404, `Comment '${commentId}' not found`, 'comment_not_found');
}

// ============================================================================
// Scene Registration, Clip Status & Open-Handle Operations
// ============================================================================

export async function registerSceneAsset(projectStore, sseHub, slug, rawPayload) {
  const parsed = SceneRegisterHandleSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid scene registration payload', 'validation_error', parsed.error.flatten());
  }
  const { scene, autoInsertTrackId } = parsed.data;
  const nowIso = new Date().toISOString();

  // M3: Strictly validate scene.entry and scene.json discovery paths via resolveContainedPath
  const projectDir = await projectStore.getProjectDir(slug);
  let validatedEntryRel;
  try {
    await resolveContainedPath(projectDir, scene.entry);
    await resolveContainedPath(projectStore.workspaceDir, scene.entry);
    validatedEntryRel = scene.entry.replace(/\\/g, '/');
  } catch (err) {
    throw new HttpError(403, 'Scene entry must be a safe contained relative path', 'path_outside_workspace');
  }

  // Attempt to load sibling scene.json params automatically if present
  let discoveredParams = scene.paramSchema;
  let discoveredDefaultProps = scene.defaultProps;
  try {
    const sceneDirRel = path.posix.dirname(validatedEntryRel);
    const candidateSpecs = [
      [projectDir, sceneDirRel, 'scene.json'],
      [projectStore.workspaceDir, sceneDirRel, 'scene.json'],
      [projectStore.workspaceDir, 'film', 'scenes', scene.id, 'scene.json'],
    ];
    for (const [root, ...segs] of candidateSpecs) {
      try {
        const candidate = await resolveContainedPath(root, ...segs);
        const raw = await fs.readFile(candidate, 'utf8');
        const sj = JSON.parse(raw);
        if (sj?.params && typeof sj.params === 'object') {
          discoveredParams = discoveredParams || sj.params;
          if (!discoveredDefaultProps) {
            const defs = {};
            for (const [k, def] of Object.entries(sj.params)) {
              if (def && 'default' in def) defs[k] = def.default;
            }
            if (Object.keys(defs).length > 0) discoveredDefaultProps = defs;
          }
          break;
        }
      } catch {
        // continue
      }
    }
  } catch {
    // ignore scene.json discovery error
  }

  let registeredAsset = null;
  const { project } = await projectStore.mutateProject(slug, (draft) => {
    const existingIdx = draft.mediaBin.findIndex(
      (a) => a.kind === 'html_scene' && (a.sceneId === scene.id || a.id === `scene_${scene.id}`),
    );
    const asset = {
      id: existingIdx >= 0 ? draft.mediaBin[existingIdx].id : `scene_${scene.id}`,
      kind: 'html_scene',
      name: scene.name,
      relPath: scene.entry.replace(/\\/g, '/'),
      mimeType: 'text/html',
      durationSec: scene.durationSec,
      fps: scene.fps,
      sceneId: scene.id,
      sceneKind: scene.kind,
      supportsAspectRatios: scene.supportsAspectRatios,
      supportsThemes: scene.supportsThemes,
      ...(scene.appBuildRef ? { appBuildRef: scene.appBuildRef } : {}),
      ...(discoveredDefaultProps ? { defaultProps: discoveredDefaultProps } : {}),
      ...(discoveredParams ? { paramSchema: discoveredParams } : {}),
      ...(scene.posterPath ? { thumbRelPath: scene.posterPath } : {}),
      addedAt: existingIdx >= 0 ? draft.mediaBin[existingIdx].addedAt : nowIso,
    };

    if (existingIdx >= 0) {
      draft.mediaBin[existingIdx] = asset;
    } else {
      draft.mediaBin.push(asset);
    }
    registeredAsset = asset;

    if (autoInsertTrackId) {
      const track = draft.timeline.tracks.find((t) => t.id === autoInsertTrackId);
      if (track) {
        const trackClips = draft.timeline.clips.filter((c) => c.trackId === autoInsertTrackId);
        const startSec = trackClips.reduce((max, c) => Math.max(max, c.startSec + c.durationSec), 0);
        draft.timeline.clips.push({
          id: `clip_${crypto.randomBytes(5).toString('hex')}`,
          trackId: autoInsertTrackId,
          mediaId: asset.id,
          name: scene.name,
          startSec,
          durationSec: scene.durationSec,
          inSec: 0,
          outSec: scene.durationSec,
          sourceDurationSec: scene.durationSec,
          playbackRate: 1,
          volume: 1,
          muted: false,
          sceneProps: discoveredDefaultProps,
        });
      }
    }
  });

  sseHub.broadcast({
    type: 'scene_registered',
    projectSlug: slug,
    asset: registeredAsset,
  });

  return { ok: true, asset: registeredAsset, revision: project.metadata.revision };
}

export async function setClipStatus(projectStore, sseHub, slug, clipId, rawBody) {
  if (!clipId || typeof clipId !== 'string') {
    throw new HttpError(400, 'Missing clipId parameter', 'validation_error');
  }
  const parsed = ClipStatusPatchSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid clip status payload', 'validation_error', parsed.error.flatten());
  }
  const { status } = parsed.data;

  let updatedClip = null;
  const { project } = await projectStore.mutateProject(slug, (draft) => {
    const idx = draft.timeline.clips.findIndex((c) => c.id === clipId);
    if (idx < 0) {
      throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
    }
    const next = { ...draft.timeline.clips[idx] };
    if (status === null) {
      delete next.status;
    } else {
      next.status = status;
    }
    draft.timeline.clips[idx] = next;
    updatedClip = next;
  });

  sseHub.broadcast({
    type: 'timeline_synced',
    projectSlug: slug,
    revision: project.metadata.revision,
    op: 'set_clip_status',
    clipId,
    status,
  });

  return {
    ok: true,
    projectSlug: slug,
    clipId,
    status,
    revision: project.metadata.revision,
    clip: updatedClip,
  };
}

export async function applyTimelineSync(projectStore, sseHub, slug, rawPayload) {
  const parsed = TimelineSyncHandleSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid timeline_sync payload', 'validation_error', parsed.error.flatten());
  }
  const sync = parsed.data;

  if (sync.op === 'seek') {
    const project = await projectStore.getProject(slug);
    sseHub.broadcast({
      type: 'timeline_synced',
      projectSlug: slug,
      revision: project.metadata.revision,
      op: 'seek',
      timeSec: sync.timeSec ?? 0,
    });
    return { ok: true, revision: project.metadata.revision, op: 'seek', timeSec: sync.timeSec ?? 0 };
  }

  const { project } = await projectStore.mutateProject(slug, (draft) => {
    if (sync.baseRevision !== undefined && draft.metadata.revision !== sync.baseRevision) {
      throw new HttpError(
        409,
        `Timeline revision conflict: expected ${sync.baseRevision}, current is ${draft.metadata.revision}`,
        'revision_conflict',
        {
          currentRevision: draft.metadata.revision,
          expectedRevision: sync.baseRevision,
        },
      );
    }

    switch (sync.op) {
      case 'add_clip': {
        if (!sync.clip) throw new HttpError(400, "timeline_sync 'add_clip' requires 'clip'", 'validation_error');
        draft.timeline.clips.push(sync.clip);
        break;
      }
      case 'update_clip': {
        if (!sync.clip) throw new HttpError(400, "timeline_sync 'update_clip' requires 'clip'", 'validation_error');
        const idx = draft.timeline.clips.findIndex((c) => c.id === sync.clip.id);
        if (idx < 0) throw new HttpError(404, `Clip '${sync.clip.id}' not found`, 'clip_not_found');
        const nextClip = { ...sync.clip };
        if (sync.status !== undefined) {
          if (sync.status === null) delete nextClip.status;
          else nextClip.status = sync.status;
        }
        draft.timeline.clips[idx] = nextClip;
        break;
      }
      case 'remove_clip': {
        const targetId = sync.clipId ?? sync.clip?.id;
        if (!targetId) throw new HttpError(400, "timeline_sync 'remove_clip' requires 'clipId'", 'validation_error');
        draft.timeline.clips = draft.timeline.clips.filter((c) => c.id !== targetId);
        break;
      }
      case 'split_clip': {
        if (!sync.clipId || sync.splitAtSec === undefined) {
          throw new HttpError(400, "timeline_sync 'split_clip' requires 'clipId' and 'splitAtSec'", 'validation_error');
        }
        const idx = draft.timeline.clips.findIndex((c) => c.id === sync.clipId);
        if (idx < 0) throw new HttpError(404, `Clip '${sync.clipId}' not found`, 'clip_not_found');
        const orig = draft.timeline.clips[idx];
        const offset = sync.splitAtSec - orig.startSec;
        if (offset <= 0.05 || offset >= orig.durationSec - 0.05) {
          throw new HttpError(400, 'splitAtSec must fall strictly inside clip bounds', 'invalid_split');
        }
        const sourceSplit = orig.inSec + offset * orig.playbackRate;
        const leftClip = { ...orig, durationSec: offset, outSec: sourceSplit };
        const rightClip = {
          ...structuredClone(orig),
          id: `${orig.id}_b_${crypto.randomBytes(3).toString('hex')}`,
          startSec: sync.splitAtSec,
          durationSec: orig.durationSec - offset,
          inSec: sourceSplit,
        };
        draft.timeline.clips.splice(idx, 1, leftClip, rightClip);
        break;
      }
      case 'set_clip_status': {
        if (!sync.clipId) throw new HttpError(400, "timeline_sync 'set_clip_status' requires 'clipId'", 'validation_error');
        if (sync.status === undefined) throw new HttpError(400, "timeline_sync 'set_clip_status' requires 'status'", 'validation_error');
        const idx = draft.timeline.clips.findIndex((c) => c.id === sync.clipId);
        if (idx < 0) throw new HttpError(404, `Clip '${sync.clipId}' not found`, 'clip_not_found');
        const nextClip = { ...draft.timeline.clips[idx] };
        if (sync.status === null) delete nextClip.status;
        else nextClip.status = sync.status;
        draft.timeline.clips[idx] = nextClip;
        break;
      }
      case 'upsert_captions': {
        if (!sync.captions) throw new HttpError(400, "timeline_sync 'upsert_captions' requires 'captions'", 'validation_error');
        let track = draft.captions.tracks.find((t) => t.id === draft.captions.activeTrackId) ?? draft.captions.tracks[0];
        if (!track) {
          track = { id: 'cap_en', language: 'en', label: 'English', cues: [] };
          draft.captions.tracks.push(track);
          draft.captions.activeTrackId = track.id;
        }
        track.cues = sync.captions;
        break;
      }
      case 'replace_cut_list': {
        if (!sync.clips) throw new HttpError(400, "timeline_sync 'replace_cut_list' requires 'clips'", 'validation_error');
        draft.timeline.clips = sync.clips;
        break;
      }
    }
  });

  const extra =
    sync.op === 'set_clip_status'
      ? { clipId: sync.clipId, status: sync.status }
      : {};

  sseHub.broadcast({
    type: 'timeline_synced',
    projectSlug: slug,
    revision: project.metadata.revision,
    op: sync.op,
    ...extra,
  });

  return { ok: true, revision: project.metadata.revision, op: sync.op, ...extra };
}

export async function ingestOpenHandle(
  { projectStore, sseHub, exportManager, captureFrameFn },
  slug,
  rawBody,
) {
  const parsed = HandleEnvelopeSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid handle envelope', 'validation_error', parsed.error.flatten());
  }
  const { handle, payload, meta } = parsed.data;

  switch (handle) {
    case 'render_progress': {
      const parsedProgress = RenderProgressHandleSchema.safeParse(payload);
      if (!parsedProgress.success) {
        throw new HttpError(400, 'Invalid render_progress payload', 'validation_error', parsedProgress.error.flatten());
      }
      const job = await exportManager.ingestExternalProgress(slug, parsedProgress.data);
      return { ok: true, handle, job };
    }
    case 'scene_register': {
      const result = await registerSceneAsset(projectStore, sseHub, slug, payload);
      return { ok: true, handle, result };
    }
    case 'timeline_sync': {
      const result = await applyTimelineSync(projectStore, sseHub, slug, payload);
      return { ok: true, handle, result };
    }
    case 'region_feedback': {
      const parsedFb = RegionFeedbackHandleSchema.safeParse(payload);
      if (!parsedFb.success) {
        throw new HttpError(400, 'Invalid region_feedback payload', 'validation_error', parsedFb.error.flatten());
      }
      const fb = parsedFb.data;
      if (fb.action === 'reply') {
        const cid = fb.commentId || fb.id;
        const result = await replyRegionComment({
          projectStore,
          sseHub,
          slug,
          commentId: cid,
          rawBody: { text: fb.text, status: fb.status === 'working' ? 'working' : 'replied', author: fb.author },
        });
        return { ok: true, handle, result };
      }
      if (fb.action === 'resolve') {
        const cid = fb.commentId || fb.id;
        const result = await resolveRegionComment({
          projectStore,
          sseHub,
          slug,
          commentId: cid,
          rawBody: { text: fb.text, revision: fb.revision, author: fb.author },
        });
        return { ok: true, handle, result };
      }
      if (fb.action === 'reopen') {
        const cid = fb.commentId || fb.id;
        const result = await reopenRegionComment({ projectStore, sseHub, slug, commentId: cid });
        return { ok: true, handle, result };
      }
      const result = await createRegionComment({
        projectStore,
        sseHub,
        slug,
        rawBody: fb,
        captureFrameFn,
      });
      return { ok: true, handle, result };
    }
    case 'generation': {
      const parsedGen = GenerationHandleSchema.safeParse(payload);
      if (!parsedGen.success) {
        throw new HttpError(400, 'Invalid generation handle payload', 'validation_error', parsedGen.error.flatten());
      }
      const g = parsedGen.data;
      const actor = {
        kind: 'agent',
        ...(meta?.senderTabId ? { tab: meta.senderTabId } : {}),
        ...(meta?.senderTabTitle ? { name: meta.senderTabTitle } : {}),
      };
      let op;
      if (g.action === 'add') {
        op = {
          op: 'add_generation',
          id: g.generationId,
          clipId: g.clipId,
          trackId: g.trackId,
          name: g.name,
          startSec: g.startSec,
          durationSec: g.durationSec ?? 5,
          engineId: g.engineId,
          generator: g.generator,
          model: g.model,
          workflow: g.workflow,
          status: g.status,
          nodeId: g.nodeId,
          nodeName: g.nodeName,
          gpuLabel: g.gpuLabel,
          machine: g.machine,
          gpu: g.gpu,
          queuePosition: g.queuePosition,
          eta: g.eta,
          thumbPath: g.thumbPath,
        };
      } else if (g.action === 'complete') {
        op = {
          op: 'complete_generation',
          clipId: g.clipId,
          generationId: g.generationId,
          mediaId: g.mediaId,
          mediaPath: g.mediaPath,
          thumbPath: g.thumbPath,
          durationSec: g.durationSec,
        };
      } else if (g.action === 'fail') {
        op = {
          op: 'fail_generation',
          clipId: g.clipId,
          generationId: g.generationId,
          reason: g.reason || 'generation failed',
        };
      } else {
        op = {
          op: 'update_generation',
          clipId: g.clipId,
          generationId: g.generationId,
          status: g.status,
          progress: g.progress,
          eta: g.eta,
          engineId: g.engineId,
          nodeId: g.nodeId,
          nodeName: g.nodeName,
          gpuLabel: g.gpuLabel,
          machine: g.machine,
          gpu: g.gpu,
          queuePosition: g.queuePosition,
          thumbPath: g.thumbPath,
        };
      }
      const result = await applyOpsBatch({
        projectStore,
        sseHub,
        slug,
        rawBody: { actor, ops: [op] },
      });
      return { ok: true, handle, result };
    }
  }
}

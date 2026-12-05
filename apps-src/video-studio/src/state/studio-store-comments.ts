import { API_ROUTES, type CreateExportRequest } from '../shared/api-contract';
import {
  type ClipStatus,
  type CommentBbox,
  type ExportJob,
  type RegionComment,
  type TimelineClip,
} from '../shared/schema';
import {
  buildGenerationSettingsJson,
  findAdapterForGeneration,
  formatRecipeShortName,
  resolveActiveRecipe,
  resolveAdapterCapabilities,
} from '../features/generation/generation-adapter';
import { clamp, roundTime } from '../shared/timeline-ops';
import { type DomiosControllerInfo } from '../bridge/domios-bridge';

import {
  generateUlid,
  normalizeCommentBbox,
  getCommentTimeRange,
  truncateReplyBubble,
  buildCommentContextLine,
  writeLocalJsonRecord,
  sentStorageKey,
  metaStorageKey,
  sortCommentsNewestFirst,
  upsertCommentInList,
} from './studio-store-helpers';
import type {
  ViewportMode,
  InspectorTab,
  BatchExportRequest,
  CommentLocalMeta,
  CommentDraftSelection,
  CommentBridgeDispatch,
} from './studio-store-helpers';
import type { StudioStoreState } from './studio-store-types';
import type { StudioStoreContext } from './studio-store-context';

export function createCommentsActions(
  { set, get, scheduleAutoSave, applyClipStatusLocally }: StudioStoreContext,
): Pick<StudioStoreState,
  | 'setClipStatus'
  | 'startExport'
  | 'startBatchExport'
  | 'cancelExport'
  | 'setInspectorTab'
  | 'setCommentBridge'
  | 'setControllerInfo'
  | 'setCommentMode'
  | 'toggleCommentMode'
  | 'setCommentDraft'
  | 'updateCommentDraft'
  | 'setSelectedCommentId'
  | 'setOpenThreadCommentId'
  | 'setHoveredCommentId'
  | 'loadComments'
  | 'flushQueuedComments'
  | 'createComment'
  | 'openRegenerateComment'
  | 'cancelGenerationBox'
  | 'replyToComment'
  | 'resolveComment'
  | 'reopenComment'
  | 'jumpToComment'
  | 'showChangeForComment'
> {
  return {
    async setClipStatus(clipId: string, status: ClipStatus | null) {
      const project = get().activeProject;
      if (!project) return;
      const exists = project.timeline.clips.some((c) => c.id === clipId);
      if (!exists) return;

      applyClipStatusLocally(clipId, status);

      if (!get().backendConnected) {
        scheduleAutoSave();
        return;
      }

      try {
        const res = await fetch(
          API_ROUTES.clipStatus(project.metadata.slug, clipId),
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status }),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as {
            revision?: number;
            status?: ClipStatus | null;
          };
          applyClipStatusLocally(
            clipId,
            data.status !== undefined ? data.status : status,
            data.revision,
          );
          set({ saveStatus: 'saved' });
        }
      } catch {
        // keep optimistic local state if offline
      }
    },

    async startExport(request: CreateExportRequest) {
      const project = get().activeProject;
      if (!project) return null;

      await get().saveProjectNow();
      set({ lastExportMusicLockError: null });

      try {
        const res = await fetch(
          API_ROUTES.projectExports(project.metadata.slug),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
          },
        );
        if (!res.ok) {
          if (res.status === 409) {
            const errBody = (await res.json().catch(() => null)) as {
              error?: string;
              code?: string;
              message?: string;
              expected?: unknown;
              actual?: unknown;
              details?: {
                expected?: unknown;
                actual?: unknown;
                expectedTrack?: string;
                actualAsset?: string;
                clipId?: string;
              };
            } | null;
            if (errBody?.error === 'music_lock_mismatch' || errBody?.code === 'music_lock_mismatch') {
              set({
                lastExportMusicLockError: {
                  message: errBody.message || 'Audio track differs from Music lock.',
                  expected: errBody.expected ?? errBody.details?.expected,
                  actual: errBody.actual ?? errBody.details?.actual,
                  expectedTrack: errBody.details?.expectedTrack,
                  actualAsset: errBody.details?.actualAsset,
                  clipId: errBody.details?.clipId,
                },
              });
              return null;
            }
          }
          return null;
        }
        const data = (await res.json()) as { job?: ExportJob; jobId?: string };
        if (data.job) {
          set((s) => ({
            exportJobs: [
              data.job!,
              ...s.exportJobs.filter((j) => j.jobId !== data.job!.jobId),
            ],
            activeExportJobId: data.job!.jobId,
          }));
          return data.job;
        }
      } catch {
        // Export sheet renders inline error state
      }
      return null;
    },

    async startBatchExport(request: BatchExportRequest) {
      const project = get().activeProject;
      if (!project) return [];

      await get().saveProjectNow();
      set({ lastExportMusicLockError: null });

      try {
        const res = await fetch(
          API_ROUTES.projectExportsBatch(project.metadata.slug),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
          },
        );
        if (!res.ok) {
          if (res.status === 409) {
            const errBody = (await res.json().catch(() => null)) as {
              error?: string;
              code?: string;
              message?: string;
              expected?: unknown;
              actual?: unknown;
              details?: {
                expected?: unknown;
                actual?: unknown;
                expectedTrack?: string;
                actualAsset?: string;
                clipId?: string;
              };
            } | null;
            if (errBody?.error === 'music_lock_mismatch' || errBody?.code === 'music_lock_mismatch') {
              set({
                lastExportMusicLockError: {
                  message: errBody.message || 'Audio track differs from Music lock.',
                  expected: errBody.expected ?? errBody.details?.expected,
                  actual: errBody.actual ?? errBody.details?.actual,
                  expectedTrack: errBody.details?.expectedTrack,
                  actualAsset: errBody.details?.actualAsset,
                  clipId: errBody.details?.clipId,
                },
              });
              return [];
            }
          }
          return [];
        }
        const data = (await res.json()) as { jobs?: ExportJob[] };
        const createdJobs = Array.isArray(data.jobs) ? data.jobs : [];
        if (createdJobs.length > 0) {
          set((s) => {
            const existingFiltered = s.exportJobs.filter(
              (j) => !createdJobs.some((cj) => cj.jobId === j.jobId),
            );
            return {
              exportJobs: [...createdJobs, ...existingFiltered],
              activeExportJobId: createdJobs[0].jobId,
            };
          });
        }
        return createdJobs;
      } catch {
        return [];
      }
    },

    async cancelExport(jobId: string) {
      try {
        await fetch(API_ROUTES.exportCancel(jobId), { method: 'POST' });
        set((s) => ({
          exportJobs: s.exportJobs.map((j) =>
            j.jobId === jobId ? { ...j, status: 'cancelled' } : j,
          ),
        }));
      } catch {
        // ignore
      }
    },

    setInspectorTab(tab: InspectorTab) {
      set({ inspectorTab: tab });
    },

    setCommentBridge(dispatch: CommentBridgeDispatch | null) {
      set({ commentBridgeDispatch: dispatch });
      if (dispatch && get().controllerTabId) {
        get().flushQueuedComments();
      }
    },

    setControllerInfo(info: DomiosControllerInfo) {
      const prevTabId = get().controllerTabId;
      set({
        controllerTabId: info.controllerTabId,
        controllerTabTitle: info.controllerTabTitle,
      });
      if (info.controllerTabId && info.controllerTabId !== prevTabId) {
        get().flushQueuedComments();
      }
    },

    setCommentMode(active: boolean) {
      if (active) {
        get().pause();
        set((s) => ({
          commentMode: true,
          ...(s.viewportMode === 'library' ? { viewportMode: 'preview' as ViewportMode } : {}),
          selectedCommentId: null,
          openThreadCommentId: null,
        }));
      } else {
        set({
          commentMode: false,
          commentDraft: null,
        });
      }
    },

    toggleCommentMode() {
      get().setCommentMode(!get().commentMode);
    },

    setCommentDraft(draft: CommentDraftSelection | null) {
      set({ commentDraft: draft });
    },

    updateCommentDraft(patch: Partial<CommentDraftSelection>) {
      set((s) => {
        if (!s.commentDraft) return s;
        return {
          commentDraft: { ...s.commentDraft, ...patch },
        };
      });
    },

    setSelectedCommentId(commentId: string | null) {
      set({ selectedCommentId: commentId });
    },

    setOpenThreadCommentId(commentId: string | null) {
      set({
        openThreadCommentId: commentId,
        ...(commentId ? { selectedCommentId: commentId } : {}),
      });
    },

    setHoveredCommentId(commentId: string | null) {
      set({ hoveredCommentId: commentId });
    },

    async loadComments(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectComments(targetSlug, 'all'));
        if (!res.ok) return;
        const data = (await res.json()) as { comments?: RegionComment[] };
        if (Array.isArray(data.comments)) {
          const sorted = sortCommentsNewestFirst(data.comments);
          set((s) => {
            if (s.activeProject?.metadata.slug !== targetSlug) return s;
            return {
              comments: sorted,
              activeProject: {
                ...s.activeProject,
                comments: sorted,
              },
            };
          });
          if (get().controllerTabId) {
            get().flushQueuedComments();
          }
        }
      } catch {
        // ignore network hiccups
      }
    },

    flushQueuedComments() {
      const state = get();
      const project = state.activeProject;
      const bridge = state.commentBridgeDispatch;
      if (!project || !state.controllerTabId || !bridge) return;

      const slug = project.metadata.slug;
      const fps = project.metadata.fps || 30;
      const canvasW = project.metadata.canvas.width || 1920;
      const canvasH = project.metadata.canvas.height || 1080;

      const queued = state.comments.filter(
        (c) => c.status === 'open' && !state.sentCommentIds[c.id],
      );
      if (queued.length === 0) return;

      const nextSent = { ...state.sentCommentIds };
      for (const comment of queued) {
        const meta = state.commentMetaById[comment.id];
        const range = getCommentTimeRange(comment, meta, project.timeline.clips);
        const normRect = normalizeCommentBbox(comment.bbox, canvasW, canvasH);
        const rectPx =
          meta?.rectPx ??
          (normRect
            ? {
                x: Math.round(normRect.x * canvasW),
                y: Math.round(normRect.y * canvasH),
                w: Math.max(1, Math.round(normRect.w * canvasW)),
                h: Math.max(1, Math.round(normRect.h * canvasH)),
              }
            : undefined);
        const clip = range.clipId
          ? project.timeline.clips.find((cl) => cl.id === range.clipId)
          : undefined;
        const asset = clip?.mediaId
          ? project.mediaBin.find((m) => m.id === clip.mediaId)
          : undefined;
        const contextLine = buildCommentContextLine(project, {
          tIn: range.tIn,
          tOut: range.tOut,
          trackId: range.trackId,
          clipId: range.clipId,
        });
        const payload = {
          action: 'create',
          id: comment.id,
          commentId: comment.id,
          projectSlug: slug,
          tIn: range.tIn,
          tOut: range.tOut,
          timeSec: range.tIn,
          frameIn: meta?.frameIn ?? Math.round(range.tIn * fps),
          frameOut: meta?.frameOut ?? Math.round(range.tOut * fps),
          fps,
          aspectRatio: comment.aspectRatio ?? project.metadata.canvas.aspectRatio,
          rect: normRect
            ? { x: normRect.x, y: normRect.y, w: normRect.w, h: normRect.h }
            : null,
          rectPx: rectPx ?? null,
          bbox: comment.bbox ?? null,
          isPoint: meta?.isPoint ?? normRect?.isPoint ?? false,
          trackId: range.trackId ?? null,
          clipId: range.clipId ?? null,
          scenePath: meta?.scenePath ?? asset?.relPath ?? null,
          sceneParams: meta?.sceneParams ?? clip?.sceneProps ?? null,
          taskRef: meta?.taskRef ?? null,
          framePath: comment.framePath ?? null,
          cropPath: comment.cropPath ?? null,
          text: comment.text,
        };
        const firstLine = `Comment [${contextLine}] (${comment.id}): ${comment.text}`;
        const agentText = `${firstLine}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        bridge.sendAction('region_feedback', payload);
        bridge.sendToAgent(agentText);
        nextSent[comment.id] = state.controllerTabId;
      }

      writeLocalJsonRecord(sentStorageKey(slug), nextSent);
      set({ sentCommentIds: nextSent });
    },

    async createComment(input) {
      const state = get();
      const project = state.activeProject;
      if (!project) return null;
      const trimmedText = input.text.trim();
      if (!trimmedText) return null;

      const draft = input.draft ?? state.commentDraft;
      const slug = project.metadata.slug;
      const fps = project.metadata.fps || 30;
      const canvasW = project.metadata.canvas.width || 1920;
      const canvasH = project.metadata.canvas.height || 1080;

      const tIn = roundTime(Math.max(0, draft ? Math.min(draft.tIn, draft.tOut) : state.playheadSec));
      const tOut = roundTime(Math.max(tIn, draft ? Math.max(draft.tIn, draft.tOut) : state.playheadSec));
      const frameIn = Math.round(tIn * fps);
      const frameOut = Math.round(tOut * fps);

      // Resolve clip/track/scene metadata
      let clipId = draft?.clipId ?? undefined;
      let trackId = draft?.trackId ?? undefined;
      let matchedClip: TimelineClip | undefined = clipId
        ? project.timeline.clips.find((c) => c.id === clipId)
        : undefined;
      if (!matchedClip) {
        matchedClip = project.timeline.clips.find((c) => {
          if (trackId && c.trackId !== trackId) return false;
          return tIn >= c.startSec - 0.001 && tIn <= c.startSec + c.durationSec + 0.001;
        });
        if (matchedClip) {
          clipId = matchedClip.id;
          if (!trackId) trackId = matchedClip.trackId;
        }
      } else if (!trackId) {
        trackId = matchedClip.trackId;
      }

      const matchedAsset = matchedClip?.mediaId
        ? project.mediaBin.find((m) => m.id === matchedClip!.mediaId)
        : undefined;

      const isPoint = Boolean(draft?.isPoint);
      let bbox: CommentBbox | undefined;
      let rectPx: { x: number; y: number; w: number; h: number } | undefined;
      if (draft?.rect) {
        const rx = clamp(draft.rect.x, 0, 1);
        const ry = clamp(draft.rect.y, 0, 1);
        const rw = isPoint
          ? 0.001
          : clamp(draft.rect.w, 0.005, Math.max(0.005, 1 - rx));
        const rh = isPoint
          ? 0.001
          : clamp(draft.rect.h, 0.005, Math.max(0.005, 1 - ry));
        bbox = {
          x: Number(rx.toFixed(4)),
          y: Number(ry.toFixed(4)),
          w: Number(rw.toFixed(4)),
          h: Number(rh.toFixed(4)),
        };
        rectPx = {
          x: Math.round(rx * canvasW),
          y: Math.round(ry * canvasH),
          w: Math.max(1, Math.round(rw * canvasW)),
          h: Math.max(1, Math.round(rh * canvasH)),
        };
      }

      const id = generateUlid();
      const nowIso = new Date().toISOString();
      const localMeta: CommentLocalMeta = {
        tIn,
        tOut,
        frameIn,
        frameOut,
        ...(trackId ? { trackId } : {}),
        ...(isPoint ? { isPoint: true } : {}),
        ...(matchedAsset?.relPath ? { scenePath: matchedAsset.relPath } : {}),
        ...(matchedClip?.sceneProps ? { sceneParams: matchedClip.sceneProps } : {}),
        ...(rectPx ? { rectPx } : {}),
      };

      const optimisticComment: RegionComment = {
        id,
        timeSec: tIn,
        aspectRatio: state.aspectRatio,
        ...(bbox ? { bbox } : {}),
        ...(clipId ? { clipId } : {}),
        text: trimmedText,
        author: { kind: 'owner' },
        status: 'open',
        replies: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const nextMetaById = { ...state.commentMetaById, [id]: localMeta };
      writeLocalJsonRecord(metaStorageKey(slug), nextMetaById);

      // Immediately close composer and show pin with zero toast
      set((s) => {
        const nextComments = upsertCommentInList(s.comments, optimisticComment);
        return {
          comments: nextComments,
          commentMetaById: nextMetaById,
          commentDraft: null,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });

      let persistedComment: RegionComment = optimisticComment;

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectComments(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id,
              timeSec: tIn,
              aspectRatio: state.aspectRatio,
              ...(bbox ? { bbox } : {}),
              ...(clipId ? { clipId } : {}),
              text: trimmedText,
              author: { kind: 'owner' },
              ...(input.frameBase64 ? { frameBase64: input.frameBase64 } : {}),
              ...(input.cropBase64 ? { cropBase64: input.cropBase64 } : {}),
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) {
              persistedComment = data.comment;
              set((s) => {
                const nextComments = upsertCommentInList(s.comments, persistedComment);
                return {
                  comments: nextComments,
                  activeProject: s.activeProject
                    ? { ...s.activeProject, comments: nextComments }
                    : null,
                };
              });
            }
          }
        } catch (err) {
          console.warn('[studio-store] Failed to persist comment:', err);
        }
      }

      // Deliver immediately if a controller tab is bound; otherwise keep Queued
      const latest = get();
      if (latest.controllerTabId && latest.commentBridgeDispatch) {
        const contextLine = buildCommentContextLine(project, {
          tIn,
          tOut,
          trackId,
          clipId,
        });
        const payload = {
          action: 'create',
          id: persistedComment.id,
          commentId: persistedComment.id,
          projectSlug: slug,
          tIn,
          tOut,
          timeSec: tIn,
          frameIn,
          frameOut,
          fps,
          aspectRatio: persistedComment.aspectRatio ?? state.aspectRatio,
          rect: bbox ?? null,
          rectPx: rectPx ?? null,
          bbox: bbox ?? null,
          isPoint,
          trackId: trackId ?? null,
          clipId: clipId ?? null,
          scenePath: localMeta.scenePath ?? null,
          sceneParams: localMeta.sceneParams ?? null,
          taskRef: localMeta.taskRef ?? null,
          framePath: persistedComment.framePath ?? null,
          cropPath: persistedComment.cropPath ?? null,
          text: trimmedText,
          ...(input.extraPayload ?? {}),
        };
        const firstLine = `Comment [${contextLine}] (${persistedComment.id}): ${trimmedText}`;
        const agentText = `${firstLine}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        latest.commentBridgeDispatch.sendAction('region_feedback', payload);
        latest.commentBridgeDispatch.sendToAgent(agentText);

        const nextSent = { ...latest.sentCommentIds, [persistedComment.id]: latest.controllerTabId };
        writeLocalJsonRecord(sentStorageKey(slug), nextSent);
        set({ sentCommentIds: nextSent });
      }

      return persistedComment;
    },

    openRegenerateComment(clipId, options) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const clip = project.timeline.clips.find((c) => c.id === clipId);
      if (!clip) return;

      const gen = clip.generation ?? null;
      const adapter = findAdapterForGeneration(gen, state.engines);
      const activeRecipe = resolveActiveRecipe(gen, adapter);
      const mergedRefs = [...(clip.refs ?? []), ...(gen?.refs ?? [])];
      const dedupRefs = Array.from(new Map(mergedRefs.map((r) => [r.id, r])).values());
      const settingsPayload = buildGenerationSettingsJson(clip, gen, adapter, dedupRefs);
      const isRetry = Boolean(options?.isRetry);

      state.pause();
      state.setPlayheadSec(clip.startSec);
      set({
        selectedClipId: clip.id,
        selectedLibraryItemIds: [],
        commentDraft: {
          tIn: roundTime(clip.startSec),
          tOut: roundTime(clip.startSec + clip.durationSec),
          trackId: clip.trackId,
          clipId: clip.id,
          rect: null,
          isPoint: false,
          anchorClient: options?.anchorClient ?? null,
          selectionClientRect: null,
          initialText: isRetry ? `Retry generation for "${clip.name}" with identical settings.` : '',
          composerOpen: true,
          mode: isRetry ? 'retry' : 'regenerate',
          regenerateMeta: {
            clipId: clip.id,
            engineId: adapter?.id ?? gen?.engineId ?? state.engines[0]?.id ?? '',
            recipeId: activeRecipe?.id ?? formatRecipeShortName(gen?.recipe) ?? '',
            newSeed: !isRetry,
            settingsPayload,
          },
        },
      });
    },

    async cancelGenerationBox(clipId) {
      const state = get();
      const project = state.activeProject;
      if (!project) return null;
      const clip = project.timeline.clips.find((c) => c.id === clipId);
      if (!clip || !clip.generation) return null;
      const adapter = findAdapterForGeneration(clip.generation, state.engines);
      const caps = resolveAdapterCapabilities(adapter);
      if (!caps.cancel) return null;

      return get().createComment({
        text: `Cancel generation for "${clip.name}" (${clip.generation.id}).`,
        draft: {
          tIn: roundTime(clip.startSec),
          tOut: roundTime(clip.startSec + clip.durationSec),
          trackId: clip.trackId,
          clipId: clip.id,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          composerOpen: false,
        },
        extraPayload: {
          intent: 'cancel_generation',
          generationId: clip.generation.id,
          engineId: clip.generation.engineId ?? adapter?.id ?? null,
        },
      });
    },

    async replyToComment(commentId, text, status = 'replied') {
      const project = get().activeProject;
      if (!project || !text.trim()) return null;
      const slug = project.metadata.slug;
      const nowIso = new Date().toISOString();

      let updated: RegionComment | null = null;
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectCommentReply(slug, commentId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: text.trim(),
              status,
              author: { kind: 'owner' },
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) updated = data.comment;
          }
        } catch {
          // fallback locally
        }
      }

      if (!updated) {
        const existing = get().comments.find((c) => c.id === commentId);
        if (!existing) return null;
        updated = {
          ...existing,
          status,
          updatedAt: nowIso,
          replies: [
            ...existing.replies,
            {
              id: generateUlid(),
              text: text.trim(),
              shortReply: truncateReplyBubble(text.trim(), 140),
              status,
              author: { kind: 'owner' },
              at: nowIso,
            },
          ],
        };
      }

      set((s) => {
        const nextComments = upsertCommentInList(s.comments, updated!);
        return {
          comments: nextComments,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });
      return updated;
    },

    async resolveComment(commentId, text, revision) {
      const project = get().activeProject;
      if (!project) return null;
      const slug = project.metadata.slug;
      const nowIso = new Date().toISOString();

      // Optimistic local resolve
      set((s) => {
        const nextComments = s.comments.map((c) =>
          c.id === commentId
            ? {
                ...c,
                status: 'resolved' as const,
                resolvedAt: nowIso,
                resolvedRevision: revision ?? c.resolvedRevision,
                updatedAt: nowIso,
              }
            : c,
        );
        return {
          comments: nextComments,
          selectedCommentId:
            s.selectedCommentId === commentId ? null : s.selectedCommentId,
          openThreadCommentId:
            s.openThreadCommentId === commentId ? null : s.openThreadCommentId,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectCommentResolve(slug, commentId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...(text ? { text } : {}),
              ...(revision !== undefined ? { revision } : {}),
              author: { kind: 'owner' },
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) {
              set((s) => {
                const nextComments = upsertCommentInList(s.comments, data.comment!);
                return {
                  comments: nextComments,
                  activeProject: s.activeProject
                    ? { ...s.activeProject, comments: nextComments }
                    : null,
                };
              });
              return data.comment;
            }
          }
        } catch {
          // keep optimistic state
        }
      }

      return get().comments.find((c) => c.id === commentId) ?? null;
    },

    async reopenComment(commentId) {
      const project = get().activeProject;
      if (!project) return null;
      const slug = project.metadata.slug;
      const nowIso = new Date().toISOString();

      set((s) => {
        const nextComments = s.comments.map((c) => {
          if (c.id !== commentId) return c;
          const next = { ...c, status: 'open' as const, updatedAt: nowIso };
          delete next.resolvedAt;
          delete next.resolvedRevision;
          return next;
        });
        const nextSent = { ...s.sentCommentIds };
        if (!s.controllerTabId) {
          delete nextSent[commentId];
          writeLocalJsonRecord(sentStorageKey(slug), nextSent);
        }
        return {
          comments: nextComments,
          sentCommentIds: nextSent,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectCommentReopen(slug, commentId), {
            method: 'POST',
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) {
              set((s) => {
                const nextComments = upsertCommentInList(s.comments, data.comment!);
                return {
                  comments: nextComments,
                  activeProject: s.activeProject
                    ? { ...s.activeProject, comments: nextComments }
                    : null,
                };
              });
              return data.comment;
            }
          }
        } catch {
          // keep optimistic state
        }
      }

      return get().comments.find((c) => c.id === commentId) ?? null;
    },

    jumpToComment(commentId) {
      const state = get();
      const project = state.activeProject;
      const comment = state.comments.find((c) => c.id === commentId);
      if (!comment || !project) return;

      const meta = state.commentMetaById[comment.id];
      const range = getCommentTimeRange(comment, meta, project.timeline.clips);
      state.pause();
      state.setPlayheadSec(range.tIn);
      if (range.clipId) {
        set({ selectedClipId: range.clipId, selectedCommentId: commentId });
      } else {
        set({ selectedCommentId: commentId });
      }
    },

    showChangeForComment(commentId) {
      const state = get();
      const project = state.activeProject;
      const comment = state.comments.find((c) => c.id === commentId);
      if (!comment || !project) return;

      state.pause();

      // Look up linked changeLog entry for resolvedRevision first
      let targetClipId: string | null = comment.clipId ?? null;
      if (comment.resolvedRevision !== undefined && project.changeLog?.length) {
        const entry = project.changeLog.find(
          (e) => e.revision === comment.resolvedRevision,
        );
        if (entry?.changedClipIds?.length) {
          targetClipId = entry.changedClipIds[0];
        }
      }

      const clip = targetClipId
        ? project.timeline.clips.find((c) => c.id === targetClipId)
        : undefined;

      if (clip) {
        const meta = state.commentMetaById[comment.id];
        const range = getCommentTimeRange(comment, meta, project.timeline.clips);
        const targetSec =
          range.tIn >= clip.startSec && range.tIn <= clip.startSec + clip.durationSec
            ? range.tIn
            : clip.startSec;
        state.setPlayheadSec(targetSec);
        set({
          selectedClipId: clip.id,
          inspectorTab: 'clip',
        });
      } else {
        state.setPlayheadSec(comment.timeSec);
      }
    },

  };
}

import { formatLinkedAppName, openLinkedApp } from '../bridge/domios-bridge';
import { API_ROUTES } from '../shared/api-contract';
import {
  safeParseProjectState,
  type ChangeLogEntry,
  type ExportJob,
  type StudioTheme,
} from '../shared/schema';
import { clamp, roundTime } from '../shared/timeline-ops';

import {
  formatCommentTime,
} from './studio-store-helpers';
import type {
  InspectorTab,
  PreviewCompareMode,
  MusicLockMismatchInfo,
} from './studio-store-helpers';
import type { StudioStoreState } from './studio-store-types';
import type { StudioStoreContext } from './studio-store-context';

export function createReviewActions(
  { set, get }: StudioStoreContext,
): Pick<StudioStoreState,
  | 'exportRoughCut'
  | 'exportContactSheetPng'
  | 'setSelectedBlendRegionId'
  | 'setSelectedEffectRegionId'
  | 'toggleTrackCurves'
  | 'setPreviewViewMode'
  | 'setPreviewCompareMode'
  | 'setPreviewComparePassId'
  | 'setPreviewWipePos'
  | 'setTakesCompareClipId'
  | 'clearExportMusicLockError'
  | 'undoOwnerOp'
  | 'askToRevertAgentOp'
  | 'askToRestoreMusicLock'
  | 'askToRestoreOriginalRef'
  | 'openLinkedAudioClip'
  | 'setTheme'
  | 'setExportDialogOpen'
  | 'setSelectedClipId'
  | 'setInspectorOpen'
  | 'closeInspectorAndClearSelection'
  | 'loadExportJobs'
  | 'updateContainerTags'
  | 'askAboutClip'
  | 'askToGenerate'
  | 'askToUseTake'
  | 'askAboutTransition'
  | 'askAboutTrackLock'
  | 'askAboutDropMarker'
> {
  return {
    async exportRoughCut() {
      const project = get().activeProject;
      if (!project) return { ok: false, error: 'No active project.' };
      const slug = project.metadata.slug;
      try {
        const res = await fetch(API_ROUTES.roughCutExport(slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          relPath?: string;
          filename?: string;
          libraryItemId?: string;
          job?: ExportJob;
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          const msg = data.error || `Rough cut failed (HTTP ${res.status}).`;
          return { ok: false, error: msg };
        }
        const label = data.relPath || data.filename || 'rough cut';
        if (data.job) {
          set((s) => ({
            exportJobs: [
              data.job!,
              ...s.exportJobs.filter((j) => j.jobId !== data.job!.jobId),
            ],
          }));
        } else {
          void get().loadExportJobs(slug);
        }
        await get().loadLibrary(slug);
        return {
          ok: true,
          path: label,
          libraryItemId:
            data.libraryItemId ||
            (data.filename ? `render_${slug}_${data.filename}` : undefined),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Rough cut export failed.';
        return { ok: false, error: msg };
      }
    },

    async exportContactSheetPng(per: 'act' | 'lane' = 'act') {
      const project = get().activeProject;
      if (!project) return { ok: false, error: 'No active project.' };
      const slug = project.metadata.slug;
      try {
        const res = await fetch(
          `${API_ROUTES.projectContactSheet(slug)}?per=${encodeURIComponent(per)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ per, width: 480 }),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          url?: string;
          filename?: string;
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          const msg = data.error || `Could not export contact sheet (HTTP ${res.status}).`;
          get().showToast(msg);
          return { ok: false, error: msg };
        }
        get().showToast(`Contact sheet PNG saved`);
        return { ok: true, url: data.url };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Contact sheet export failed.';
        get().showToast(msg);
        return { ok: false, error: msg };
      }
    },

    setSelectedBlendRegionId(regionId: string | null) {
      set((s) => ({
        selectedBlendRegionId: regionId,
        selectedEffectRegionId: regionId,
        ...(regionId
          ? {
              selectedClipId: null,
              selectedLibraryItemIds: [],
              inspectorOpen: true,
              inspectorTab: 'clip' as InspectorTab,
            }
          : { inspectorTab: s.inspectorTab }),
      }));
    },

    setSelectedEffectRegionId(regionId: string | null) {
      set((s) => ({
        selectedEffectRegionId: regionId,
        selectedBlendRegionId: regionId,
        ...(regionId
          ? {
              selectedClipId: null,
              selectedLibraryItemIds: [],
              inspectorOpen: true,
              inspectorTab: 'clip' as InspectorTab,
            }
          : { inspectorTab: s.inspectorTab }),
      }));
    },

    toggleTrackCurves(trackId: string) {
      set((s) => ({
        showOpacityCurvesByTrack: {
          ...s.showOpacityCurvesByTrack,
          [trackId]: !s.showOpacityCurvesByTrack[trackId],
        },
      }));
    },

    setPreviewViewMode(mode: string) {
      set({ previewViewMode: mode });
    },

    setPreviewCompareMode(mode: PreviewCompareMode | 'single' | 'wipe') {
      const normalized: PreviewCompareMode =
        mode === 'single' ? 'off' : mode === 'wipe' ? 'split' : mode;
      set({ previewCompareMode: normalized });
    },

    setPreviewComparePassId(passId: string | null) {
      set({ previewComparePassId: passId });
    },

    setPreviewWipePos(pos: number) {
      set({ previewWipePos: clamp(pos, 0.05, 0.95) });
    },

    setTakesCompareClipId(clipId: string | null) {
      set({ takesCompareClipId: clipId });
    },

    clearExportMusicLockError() {
      set({ lastExportMusicLockError: null });
    },

    async undoOwnerOp(entryId?: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;

      // Strictly undo ONLY owner ops (never silently undo agent ops)
      const target = entryId
        ? state.changeLog.find(
            (e) =>
              e.id === entryId &&
              e.actor.kind === 'owner' &&
              !e.undoneAt &&
              Array.isArray(e.inverseOps) &&
              e.inverseOps.length > 0,
          )
        : state.changeLog.find(
            (e) =>
              e.actor.kind === 'owner' &&
              !e.undoneAt &&
              !e.summary.startsWith('undo ') &&
              Array.isArray(e.inverseOps) &&
              e.inverseOps.length > 0,
          );

      if (!target) return false;

      if (state.backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOpsUndo(slug, target.id), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ actor: { kind: 'owner', name: 'Owner' } }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              project?: unknown;
              entry?: ChangeLogEntry;
            };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              const nowMs = Date.now();
              const fadeMap: Record<string, number> = {};
              for (const cid of data.entry?.changedClipIds ?? target.changedClipIds ?? []) {
                fadeMap[cid] = nowMs;
              }
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, ...fadeMap },
                selectedClipId:
                  s.selectedClipId &&
                  nextProject.timeline.clips.some((c) => c.id === s.selectedClipId)
                    ? s.selectedClipId
                    : nextProject.timeline.clips[0]?.id ?? null,
              }));
              void get().loadLibrary(slug);
              return true;
            }
          }
        } catch (err) {
          console.warn('[studio-store] undoOwnerOp failed:', err);
        }
      }

      return false;
    },

    askToRevertAgentOp(entry: ChangeLogEntry) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;

      const firstClipId = entry.changedClipIds[0] ?? null;
      const clip = firstClipId
        ? project.timeline.clips.find((c) => c.id === firstClipId) ?? null
        : null;
      const tIn = clip ? roundTime(clip.startSec) : state.playheadSec;
      const tOut = clip ? roundTime(clip.startSec + clip.durationSec) : tIn;
      const actorLabel = entry.actor.name || 'agent';
      const clipPart = clip ? ` on "${clip.name}"` : '';
      const prefill = `Please revert r${entry.revision} (${entry.summary}${clipPart} by ${actorLabel}).`;

      state.pause();
      if (clip) {
        state.setPlayheadSec(clip.startSec);
      }
      set({
        viewportMode: 'preview',
        ...(clip ? { selectedClipId: clip.id, selectedLibraryItemIds: [] } : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: clip?.trackId ?? null,
          clipId: clip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    askToRestoreMusicLock(mismatch?: MusicLockMismatchInfo | null) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const audioTrack = project.timeline.tracks.find((t) => t.kind === 'audio') ?? null;
      const targetClip = mismatch?.clipId
        ? project.timeline.clips.find((c) => c.id === mismatch.clipId) ?? null
        : audioTrack
          ? project.timeline.clips.find((c) => c.trackId === audioTrack.id) ?? null
          : null;
      const expectedTrack =
        mismatch?.expectedTrack ||
        (mismatch?.expected && typeof mismatch.expected === 'object' && 'track' in mismatch.expected
          ? String((mismatch.expected as { track?: unknown }).track ?? '')
          : '') ||
        project.musicLock?.track ||
        'the locked track';
      const tIn = targetClip ? roundTime(targetClip.startSec) : state.playheadSec;
      const tOut = targetClip ? roundTime(targetClip.startSec + targetClip.durationSec) : tIn;
      const prefill = `Please restore the Music lock audio track (${expectedTrack}) so exports can proceed.`;

      state.pause();
      if (targetClip) {
        state.setPlayheadSec(targetClip.startSec);
      }
      set({
        exportDialogOpen: false,
        viewportMode: 'preview',
        ...(targetClip ? { selectedClipId: targetClip.id, selectedLibraryItemIds: [] } : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: targetClip?.trackId ?? audioTrack?.id ?? null,
          clipId: targetClip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    askToRestoreOriginalRef(clipId: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const clip = project.timeline.clips.find((c) => c.id === clipId) ?? null;
      const tIn = clip ? roundTime(clip.startSec) : state.playheadSec;
      const tOut = clip ? roundTime(clip.startSec + clip.durationSec) : tIn;
      const clipLabel = clip ? `"${clip.name}"` : clipId;
      const prefill = `Please restore the pinned original reference on ${clipLabel} so exports are unblocked.`;

      state.pause();
      if (clip) {
        state.setPlayheadSec(clip.startSec);
      }
      set({
        viewportMode: 'preview',
        ...(clip ? { selectedClipId: clip.id, selectedLibraryItemIds: [] } : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: clip?.trackId ?? null,
          clipId: clip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    async openLinkedAudioClip(clipId: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return { opened: false };
      const clip = project.timeline.clips.find((c) => c.id === clipId) ?? null;
      if (!clip?.appLink) return { opened: false };

      const result = await openLinkedApp(clip.appLink.app, clip.appLink.project);
      if (result.opened) {
        state.showToast(`Opened ${formatLinkedAppName(clip.appLink.app)}`);
        return result;
      }

      const fallbackText =
        result.fallbackComment ?? `Owner wants to edit linked audio ${clip.appLink.project}`;
      const tIn = roundTime(clip.startSec);
      const tOut = roundTime(clip.startSec + clip.durationSec);

      state.pause();
      state.setPlayheadSec(clip.startSec);
      set({
        viewportMode: 'preview',
        selectedClipId: clip.id,
        selectedLibraryItemIds: [],
        commentDraft: {
          tIn,
          tOut,
          trackId: clip.trackId,
          clipId: clip.id,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: fallbackText,
          composerOpen: true,
        },
      });
      return { opened: false, fallbackComment: fallbackText };
    },

    setTheme(theme: StudioTheme) {
      // UI chrome theme is strictly independent of activeProject.metadata.theme (content).
      // Always increment themeRevision so Konva repaints on every onTheme vars push
      // even when mode stays the same (e.g. Emerald -> Dark).
      set((s) => ({
        theme,
        themeRevision: s.themeRevision + 1,
      }));
    },

    setExportDialogOpen(open: boolean) {
      set({ exportDialogOpen: open });
    },

    setSelectedClipId(clipId: string | null) {
      const state = get();
      const targetClip = clipId
        ? state.activeProject?.timeline.clips.find((c) => c.id === clipId) ?? null
        : null;
      const shouldMovePlayhead = Boolean(targetClip && !state.isPlaying);
      set((s) => ({
        selectedClipId: clipId,
        ...(clipId
          ? {
              selectedLibraryItemIds: [],
              selectedBlendRegionId: null,
              selectedEffectRegionId: null,
              inspectorOpen: true,
            }
          : {}),
        ...(shouldMovePlayhead && targetClip
          ? { playheadSec: roundTime(Math.max(0, targetClip.startSec)) }
          : {}),
        inspectorTab: s.inspectorTab,
      }));
    },

    setInspectorOpen(open: boolean) {
      set({ inspectorOpen: open });
    },

    closeInspectorAndClearSelection() {
      set({
        inspectorOpen: false,
        selectedClipId: null,
        selectedBlendRegionId: null,
        selectedEffectRegionId: null,
        selectedLibraryItemIds: [],
      });
    },

    async loadExportJobs(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectExports(targetSlug));
        if (!res.ok) return;
        const data = (await res.json()) as { jobs?: ExportJob[] };
        if (Array.isArray(data.jobs)) {
          // Guard against stale async fetch if user switched projects mid-flight
          if (get().activeProject?.metadata.slug === targetSlug) {
            set({
              exportJobs: data.jobs.filter((j) => j.projectSlug === targetSlug),
            });
          }
        }
      } catch {
        // ignore
      }
    },

    async updateContainerTags(tags: {
      title: string;
      creator: string;
      year: string;
      copyright: string;
    }) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const normalized = {
        title: tags.title,
        creator: tags.creator,
        year: tags.year,
        copyright: tags.copyright,
      };
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                containerTags: normalized,
              },
            }
          : null,
      }));
      if (!get().backendConnected) return true;
      try {
        const res = await fetch(API_ROUTES.projectMetadata(slug), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ containerTags: normalized }),
        });
        if (!res.ok) return false;
        const data = (await res.json().catch(() => null)) as { project?: unknown } | null;
        if (data?.project) {
          const parsed = safeParseProjectState(data.project);
          if (parsed.success) {
            set({ activeProject: parsed.data, saveStatus: 'saved' });
          }
        }
        return true;
      } catch {
        return false;
      }
    },

    askAboutClip(clipId: string, prefill: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const clip = project.timeline.clips.find((c) => c.id === clipId) ?? null;
      const tIn = clip ? roundTime(clip.startSec) : state.playheadSec;
      const tOut = clip ? roundTime(clip.startSec + clip.durationSec) : tIn;
      state.pause();
      if (clip) {
        state.setPlayheadSec(clip.startSec);
      }
      set({
        viewportMode: 'preview',
        ...(clip
          ? {
              selectedClipId: clip.id,
              selectedLibraryItemIds: [],
              selectedBlendRegionId: null,
              selectedEffectRegionId: null,
            }
          : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: clip?.trackId ?? null,
          clipId: clip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    askToGenerate(clipId: string) {
      const project = get().activeProject;
      const clip = project?.timeline.clips.find((c) => c.id === clipId);
      const label = clip ? (clip.slot ? `${clip.slot.shotId} · ${clip.name}` : clip.name) : clipId;
      get().askAboutClip(clipId, `Generate ${label}: `);
    },

    askToUseTake(clipId: string, _takeId: string, takeLabel: string) {
      const project = get().activeProject;
      const clip = project?.timeline.clips.find((c) => c.id === clipId);
      const label = clip ? (clip.slot ? `${clip.slot.shotId} · ${clip.name}` : clip.name) : clipId;
      set({ takesCompareClipId: null });
      get().askAboutClip(clipId, `Use ${takeLabel} on ${label}: `);
    },

    askAboutTransition(rightClipId: string, leftLabel: string, rightLabel: string) {
      get().askAboutClip(rightClipId, `Change transition at ${leftLabel} → ${rightLabel}: `);
    },

    askAboutTrackLock(trackId: string, trackLabel: string, currentlyLocked: boolean) {
      const state = get();
      const tIn = roundTime(state.playheadSec);
      const verb = currentlyLocked ? 'Unlock' : 'Lock';
      state.pause();
      set({
        viewportMode: 'preview',
        commentDraft: {
          tIn,
          tOut: tIn,
          trackId,
          clipId: null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: `${verb} ${trackLabel}: `,
          composerOpen: true,
        },
      });
    },

    askAboutDropMarker(dropFrame?: number | null) {
      const state = get();
      const project = state.activeProject;
      const fps = project?.metadata.fps ?? 30;
      const tIn =
        typeof dropFrame === 'number' && Number.isFinite(dropFrame)
          ? roundTime(dropFrame / fps)
          : roundTime(state.playheadSec);
      state.pause();
      set({
        viewportMode: 'preview',
        commentDraft: {
          tIn,
          tOut: tIn,
          trackId: null,
          clipId: null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: `Move Drop marker from ${formatCommentTime(tIn)}: `,
          composerOpen: true,
        },
      });
    },

  };
}

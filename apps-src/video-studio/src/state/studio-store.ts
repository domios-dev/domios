import { create } from 'zustand';
import { type ClipStatus, type TimelineClip, type TimelineState } from '../shared/schema';
import { createHistory, getTimelineDurationSec, pushHistory } from '../shared/timeline-ops';
import { detectInitialTheme } from '../bridge/domios-bridge';

import type { StudioStoreState } from './studio-store-types';
import { createProjectsActions } from './studio-store-projects';
import { createLibraryActions } from './studio-store-library';
import { createOperationsActions } from './studio-store-operations';
import { createReviewActions } from './studio-store-review';
import { createTimelineActions } from './studio-store-timeline';
import { createCommentsActions } from './studio-store-comments';
import { createEventsActions } from './studio-store-events';

export {
  getCompatibleTrackKinds,
  isLeaseActive,
  syncProjectSlugInUrl,
  generateUlid,
  getCommentDisplayState,
  getCommentDisplayLabel,
  normalizeCommentBbox,
  getCommentTimeRange,
  isPlayheadInCommentRange,
  formatCommentTime,
  formatCommentTimeRange,
  truncateReplyBubble,
  buildCommentContextLine,
  getMediaStreamUrl,
  getMediaThumbUrl,
} from './studio-store-helpers';
export type {
  SaveStatus,
  ViewportMode,
  InspectorTab,
  CommentDisplayState,
  PreviewCompareMode,
  ImportFeedbackItem,
  HostDragOverlayState,
  MusicLockMismatchInfo,
  BatchExportRequest,
  CommentLocalMeta,
  CommentDraftSelection,
  CommentBridgeDispatch,
} from './studio-store-helpers';
export type { PanelErrorState, StudioStoreState } from './studio-store-types';

let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;

const emptyTimeline: TimelineState = {
  snapEnabled: true,
  snapThresholdPx: 8,
  snapThresholdSec: 0.15,
  rippleEnabled: false,
  zoomPxPerSec: 80,
  tracks: [],
  clips: [],
};

export const useStudioStore = create<StudioStoreState>((set, get) => {
  const scheduleAutoSave = () => {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      autoSaveTimer = null;
      void get().saveProjectNow();
    }, 650);
  };

  const commitTimeline = (nextTimeline: TimelineState, recordHistory = true) => {
    const state = get();
    const project = state.activeProject;
    if (!project) return;

    const nextHistory = recordHistory
      ? pushHistory(state.timelineHistory, nextTimeline)
      : { ...state.timelineHistory, present: nextTimeline };

    const computedDuration = Math.max(
      10,
      getTimelineDurationSec(nextTimeline),
    );

    set({
      timelineHistory: nextHistory,
      activeProject: {
        ...project,
        metadata: {
          ...project.metadata,
          durationSec: Math.max(project.metadata.durationSec, computedDuration),
          updatedAt: new Date().toISOString(),
        },
        timeline: nextTimeline,
      },
    });
    scheduleAutoSave();
  };

  const applyClipStatusLocally = (
    clipId: string,
    status: ClipStatus | null,
    revision?: number,
  ) => {
    set((s) => {
      if (!s.activeProject) return s;
      const updateList = (clips: TimelineClip[]) =>
        clips.map((clip) => {
          if (clip.id !== clipId) return clip;
          const next = { ...clip };
          if (status === null) {
            delete next.status;
          } else {
            next.status = status;
          }
          return next;
        });

      const nextTimeline: TimelineState = {
        ...s.activeProject.timeline,
        clips: updateList(s.activeProject.timeline.clips),
      };

      return {
        timelineHistory: {
          ...s.timelineHistory,
          present: nextTimeline,
        },
        activeProject: {
          ...s.activeProject,
          metadata: {
            ...s.activeProject.metadata,
            revision:
              revision !== undefined
                ? Math.max(s.activeProject.metadata.revision, revision)
                : s.activeProject.metadata.revision,
            updatedAt: new Date().toISOString(),
          },
          timeline: nextTimeline,
        },
      };
    });
  };

  const context = { set, get, scheduleAutoSave, commitTimeline, applyClipStatusLocally };

  return {
    projects: [],
    activeProject: null,
    timelineHistory: createHistory(emptyTimeline),
    theme: detectInitialTheme(),
    themeRevision: 0,
    exportDialogOpen: false,

    selectedClipId: null,
    selectedBlendRegionId: null,
    selectedEffectRegionId: null,
    selectedTrackId: null,
    selectedCueId: null,
    inspectorOpen: false,
    inspectorTab: 'clip',

    showOpacityCurvesByTrack: {},
    previewViewMode: 'final',
    previewCompareMode: 'off',
    previewComparePassId: null,
    previewWipePos: 0.5,
    takesCompareClipId: null,
    lastExportMusicLockError: null,

    viewportMode: 'preview',
    settingsOpen: false,
    settingsInitialSection: 'project',
    libraryItems: [],
    libraryRenders: [],
    libraryRendersLoading: false,
    libraryLoading: false,
    libraryError: null,
    selectedLibraryItemIds: [],
    libraryFilterKind: 'all',
    librarySearchQuery: '',
    libraryScrollTop: 0,
    draggingLibraryItem: null,
    importFeedbackItems: [],
    hostDragState: null,

    projectAttentionBySlug: {},
    projectActivityBySlug: {},

    changeLog: [],
    activeLease: null,
    followChanges: false,
    recentChangedClipIds: {},

    engines: [],
    studioConfig: null,
    lintIssues: [],
    completingGenerationClips: {},
    generationThumbCache: {},

    comments: [],
    commentMetaById: {},
    sentCommentIds: {},
    commentMode: false,
    commentDraft: null,
    selectedCommentId: null,
    openThreadCommentId: null,
    hoveredCommentId: null,
    controllerTabId: null,
    controllerTabTitle: null,
    commentBridgeDispatch: null,

    playheadSec: 0,
    isPlaying: false,
    shuttleRate: 1,
    aspectRatio: '16:9',
    previewVolume: 1,
    previewMuted: false,
    showSafeGuides: false,

    exportJobs: [],
    activeExportJobId: null,
    mediaWaveforms: {},
    health: null,

    loading: true,
    saveStatus: 'idle',
    backendConnected: false,
    sseConnected: false,
    toastMessage: null,
    loadError: null,
    mediaError: null,

    ...createProjectsActions(context),
    ...createLibraryActions(context),
    ...createOperationsActions(context),
    ...createReviewActions(context),
    ...createTimelineActions(context),
    ...createCommentsActions(context),
    ...createEventsActions(context),
  };
});

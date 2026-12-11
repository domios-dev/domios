import {
  type CreateExportRequest,
  type CreateProjectRequest,
  type DomiosStudioStateSnapshot,
  type HealthResponse,
  type LintIssue,
  type ProjectSummary,
  type StudioSseEvent,
} from '../shared/api-contract';
import {
  type AspectRatio,
  type CaptionCue,
  type ChangeLogEntry,
  type ClayReveal,
  type ClipKeyframe,
  type ClipStatus,
  type ClipTransition,
  type EditLease,
  type ExportJob,
  type FrameRate,
  type Generation,
  type MediaAsset,
  type OpenHandlePayload,
  type ProjectState,
  type RegionComment,
  type SceneRegistration,
  type StudioConfig,
  type StudioTheme,
  type TimelineClip,
  type TimelineState,
} from '../shared/schema';
import { type GenerationEngineManifest } from '../features/generation/generation-adapter';
import type {
  LibraryDragPayload,
  LibraryFilterKind,
  LibraryViewItem,
} from '../features/library/LibraryView';
import type {
  ProjectAttention,
  ProjectLiveActivity,
} from '../features/projects/ProjectSwitcher';
import type { SettingsSectionId } from '../features/settings/SettingsView';
import { type HistoryState, type MoveClipOptions } from '../shared/timeline-ops';
import { type DomiosControllerInfo, type DomiosMessageMeta } from '../bridge/domios-bridge';

import type {
  SaveStatus,
  ViewportMode,
  InspectorTab,
  PreviewCompareMode,
  ImportFeedbackItem,
  HostDragOverlayState,
  MusicLockMismatchInfo,
  BatchExportRequest,
  CommentLocalMeta,
  CommentDraftSelection,
  CommentBridgeDispatch,
} from './studio-store-helpers';

export interface PanelErrorState {
  message: string;
  detail: string;
  retrySlug?: string | null;
}

export interface StudioStoreState {
  projects: ProjectSummary[];
  activeProject: ProjectState | null;
  timelineHistory: HistoryState<TimelineState>;
  theme: StudioTheme;
  themeRevision: number;
  exportDialogOpen: boolean;

  selectedClipId: string | null;
  selectedBlendRegionId: string | null;
  selectedEffectRegionId: string | null;
  selectedTrackId: string | null;
  selectedCueId: string | null;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;

  // M8 Blends, Curves, Compare & Takes Viewer
  showOpacityCurvesByTrack: Record<string, boolean>;
  previewViewMode: string;
  previewCompareMode: PreviewCompareMode;
  previewComparePassId: string | null;
  previewWipePos: number;
  takesCompareClipId: string | null;
  lastExportMusicLockError: MusicLockMismatchInfo | null;

  // Viewport, Library & Settings
  viewportMode: ViewportMode;
  settingsOpen: boolean;
  settingsInitialSection: SettingsSectionId;
  libraryItems: LibraryViewItem[];
  libraryRenders: LibraryViewItem[];
  libraryRendersLoading: boolean;
  libraryLoading: boolean;
  libraryError: string | null;
  selectedLibraryItemIds: string[];
  libraryFilterKind: LibraryFilterKind;
  librarySearchQuery: string;
  libraryScrollTop: number;
  draggingLibraryItem: LibraryDragPayload | null;
  importFeedbackItems: ImportFeedbackItem[];
  hostDragState: HostDragOverlayState | null;

  // Multi-Project Summary & Live Activity
  projectAttentionBySlug: Record<string, ProjectAttention>;
  projectActivityBySlug: Record<string, ProjectLiveActivity>;

  // C12 Changes, Lease & Clip Outline Fade
  changeLog: ChangeLogEntry[];
  activeLease: EditLease | null;
  followChanges: boolean;
  recentChangedClipIds: Record<string, number>;

  // M5 Model-Agnostic Engines, Studio Config, Lint & Live Generation State
  engines: GenerationEngineManifest[];
  studioConfig: StudioConfig | null;
  lintIssues: LintIssue[];
  completingGenerationClips: Record<string, number>;
  generationThumbCache: Record<string, { url: string; updatedAtMs: number }>;

  // Region Feedback Comments
  comments: RegionComment[];
  commentMetaById: Record<string, CommentLocalMeta>;
  sentCommentIds: Record<string, string>;
  commentMode: boolean;
  commentDraft: CommentDraftSelection | null;
  selectedCommentId: string | null;
  openThreadCommentId: string | null;
  hoveredCommentId: string | null;
  controllerTabId: string | null;
  controllerTabTitle: string | null;
  commentBridgeDispatch: CommentBridgeDispatch | null;

  playheadSec: number;
  isPlaying: boolean;
  shuttleRate: number;
  aspectRatio: AspectRatio;
  previewVolume: number;
  previewMuted: boolean;
  showSafeGuides: boolean;

  exportJobs: ExportJob[];
  activeExportJobId: string | null;
  mediaWaveforms: Record<string, number[]>;
  health: HealthResponse | null;

  loading: boolean;
  saveStatus: SaveStatus;
  backendConnected: boolean;
  sseConnected: boolean;
  toastMessage: string | null;
  loadError: PanelErrorState | null;
  mediaError: PanelErrorState | null;

  // Lifecycle & Networking
  initializeStudio: (initialSlug?: string | null) => Promise<void>;
  refreshProjects: () => Promise<void>;
  /** Settings moved the projects folder: list it again and leave a project that is no longer there. */
  reopenProjectsFolder: () => Promise<void>;
  loadProject: (slug: string) => Promise<void>;
  refreshActiveProjectSilently: (slug?: string, followClipIds?: string[]) => Promise<void>;
  createProject: (req: CreateProjectRequest) => Promise<ProjectState | null>;
  duplicateProject: (slug: string) => Promise<ProjectState | null>;
  renameProject: (slug: string, newTitle: string) => Promise<ProjectState | null>;
  deleteProject: (slug: string) => Promise<boolean>;
  clearProjectAttention: (slugs: string[]) => void;
  saveProjectNow: () => Promise<void>;
  connectSse: () => () => void;

  // Viewport, Library & Settings
  setViewportMode: (mode: ViewportMode) => void;
  toggleLibraryView: () => void;
  setSettingsOpen: (open: boolean, section?: SettingsSectionId) => void;
  loadLibrary: (slug?: string) => Promise<void>;
  loadRenders: (opts?: { project?: string; destination?: string }) => Promise<void>;
  setSelectedLibraryItemIds: (ids: string[]) => void;
  setLibraryFilterKind: (kind: LibraryFilterKind) => void;
  setLibrarySearchQuery: (query: string) => void;
  setLibraryScrollTop: (scrollTop: number) => void;
  setDraggingLibraryItem: (item: LibraryDragPayload | null) => void;
  setHostDragState: (state: HostDragOverlayState | null) => void;
  dismissImportFeedback: (id?: string) => void;
  openInLibrary: (itemId: string) => void;
  askAgentUseOnTimeline: (item: { id: string; name: string; relPath?: string | null }) => void;
  uploadMediaFilesWithFeedback: (
    files: FileList | File[],
    placeOnTimeline?: { trackId: string; startSec: number },
  ) => Promise<MediaAsset[]>;
  importInboxFilesWithFeedback: (
    paths: string[],
    placeOnTimeline?: { trackId: string; startSec: number },
  ) => Promise<MediaAsset[]>;

  // C12 Ops, Changes & Owner-Only Undo
  loadChangeLog: (slug?: string) => Promise<void>;
  setFollowChanges: (follow: boolean) => void;
  dropLibraryItemToTimeline: (
    payload: LibraryDragPayload,
    options: { trackId: string; startSec: number },
  ) => Promise<TimelineClip | null>;
  setCutTransition: (
    clipId: string,
    edge: 'in' | 'out',
    transition: ClipTransition | null,
  ) => Promise<boolean>;
  setOverlayParam: (clipId: string, key: string, value: unknown) => Promise<boolean>;
  setEffectParam: (effectId: string, key: string, value: unknown) => Promise<boolean>;
  setSlotOwnerNote: (clipId: string, ownerNote: string) => Promise<boolean>;
  holdSlot: (clipId: string, reason: string) => Promise<boolean>;
  releaseSlotHold: (clipId: string) => Promise<boolean>;
  selectSlotTake: (clipId: string, takeId: string) => Promise<boolean>;
  exportRoughCut: () => Promise<{ ok: boolean; path?: string; libraryItemId?: string; error?: string }>;
  exportContactSheetPng: (per?: 'act' | 'lane') => Promise<{ ok: boolean; url?: string; error?: string }>;
  setActiveTake: (clipId: string, takeId: string) => Promise<boolean>;
  setMusicDrop: (dropFrame: number, fps?: number) => Promise<boolean>;
  setRevealConfig: (reveal: ClayReveal | null, clipId?: string) => Promise<boolean>;
  undoOwnerOp: (entryId?: string) => Promise<boolean>;
  askToRevertAgentOp: (entry: ChangeLogEntry) => void;
  askToRestoreMusicLock: (mismatch?: MusicLockMismatchInfo | null) => void;
  askToRestoreOriginalRef: (clipId: string) => void;
  askToGenerate: (clipId: string) => void;
  askToUseTake: (clipId: string, takeId: string, takeLabel: string) => void;
  askAboutTransition: (rightClipId: string, leftLabel: string, rightLabel: string) => void;
  askAboutClip: (clipId: string, prefill: string) => void;
  askAboutTrackLock: (trackId: string, trackLabel: string, currentlyLocked: boolean) => void;
  askAboutDropMarker: (dropFrame?: number | null) => void;
  updateContainerTags: (tags: {
    title: string;
    creator: string;
    year: string;
    copyright: string;
  }) => Promise<boolean>;
  loadExportJobs: (slug?: string) => Promise<void>;
  setInspectorOpen: (open: boolean) => void;
  closeInspectorAndClearSelection: () => void;
  openLinkedAudioClip: (
    clipId: string,
  ) => Promise<{ opened: boolean; fallbackComment?: string }>;

  // M8 Blends, Curves, Compare & Takes Actions
  setSelectedBlendRegionId: (regionId: string | null) => void;
  setSelectedEffectRegionId: (regionId: string | null) => void;
  toggleTrackCurves: (trackId: string) => void;
  setPreviewViewMode: (mode: string) => void;
  setPreviewCompareMode: (mode: PreviewCompareMode) => void;
  setPreviewComparePassId: (passId: string | null) => void;
  setPreviewWipePos: (pos: number) => void;
  setTakesCompareClipId: (clipId: string | null) => void;
  clearExportMusicLockError: () => void;

  // UI & Theme
  setTheme: (theme: StudioTheme) => void;
  setExportDialogOpen: (open: boolean) => void;
  setSelectedClipId: (clipId: string | null) => void;
  setSelectedTrackId: (trackId: string | null) => void;
  setSelectedCueId: (cueId: string | null) => void;
  setAspectRatio: (ratio: AspectRatio) => void;
  setPreviewVolume: (vol: number) => void;
  togglePreviewMuted: () => void;
  toggleSafeGuides: () => void;
  showToast: (msg: string) => void;
  clearToast: () => void;
  clearLoadError: () => void;
  clearMediaError: () => void;
  updateProjectSettings: (patch: {
    title?: string;
    fps?: FrameRate;
    aspectRatio?: AspectRatio;
    backgroundColor?: string;
  }) => void;

  // Transport & NLE Shuttle
  setPlayheadSec: (sec: number) => void;
  stepFrames: (frames: number) => void;
  play: () => void;
  pause: () => void;
  togglePlay: () => void;
  shuttleReverse: () => void;
  shuttlePause: () => void;
  shuttleForward: () => void;

  // Timeline Mutations (all routed through src/shared/timeline-ops.ts)
  addClipToTimeline: (clip: TimelineClip) => void;
  insertMediaAssetToTimeline: (
    asset: MediaAsset,
    options?: { trackId?: string; startSec?: number },
  ) => void;
  addTitleOverlayClip: (text?: string, startSec?: number) => void;
  moveClipOnTimeline: (
    clipId: string,
    newStartSec: number,
    options?: MoveClipOptions,
  ) => void;
  trimClipStartOnTimeline: (clipId: string, newStartSec: number) => void;
  trimClipEndOnTimeline: (clipId: string, newEndSec: number) => void;
  splitClipAtCurrentPlayhead: (clipId?: string | null) => boolean;
  deleteSelectedClip: (clipId?: string | null) => void;
  updateClipProperties: (
    clipId: string,
    updater: (clip: TimelineClip) => TimelineClip,
  ) => void;
  upsertClipKeyframe: (clipId: string, keyframe: ClipKeyframe) => void;
  removeClipKeyframe: (clipId: string, keyframeId: string) => void;
  undo: () => void;
  redo: () => void;
  canUndoTimeline: () => boolean;
  canRedoTimeline: () => boolean;
  toggleSnap: () => void;
  toggleRipple: () => void;
  setZoomPxPerSec: (zoom: number) => void;
  toggleTrackMute: (trackId: string) => void;
  toggleTrackVisible: (trackId: string) => void;
  toggleTrackLocked: (trackId: string) => void;

  // Captions
  addCaptionCue: (text?: string, startSec?: number, durationSec?: number) => void;
  updateCaptionCue: (cueId: string, patch: Partial<Omit<CaptionCue, 'id'>>) => void;
  deleteCaptionCue: (cueId: string) => void;
  importCaptionsText: (content: string, format: 'srt' | 'vtt') => Promise<void>;

  // Media & Scenes
  uploadMediaFiles: (files: FileList | File[]) => Promise<MediaAsset[]>;
  importWorkspaceMedia: (
    sourcePath: string,
    kind?: 'video' | 'image' | 'audio' | 'generated',
    name?: string,
  ) => Promise<MediaAsset | null>;
  registerScene: (
    scene: SceneRegistration,
    autoInsertTrackId?: string,
  ) => Promise<MediaAsset | null>;
  fetchWaveform: (mediaId: string) => Promise<number[] | null>;

  // Clip Status & Exports
  setClipStatus: (clipId: string, status: ClipStatus | null) => Promise<void>;
  startExport: (request: CreateExportRequest) => Promise<ExportJob | null>;
  startBatchExport: (request: BatchExportRequest) => Promise<ExportJob[]>;
  cancelExport: (jobId: string) => Promise<void>;

  // Region Feedback Comments & Controller Routing
  setInspectorTab: (tab: InspectorTab) => void;
  setCommentBridge: (dispatch: CommentBridgeDispatch | null) => void;
  setControllerInfo: (info: DomiosControllerInfo) => void;
  setCommentMode: (active: boolean) => void;
  toggleCommentMode: () => void;
  setCommentDraft: (draft: CommentDraftSelection | null) => void;
  updateCommentDraft: (patch: Partial<CommentDraftSelection>) => void;
  setSelectedCommentId: (commentId: string | null) => void;
  setOpenThreadCommentId: (commentId: string | null) => void;
  setHoveredCommentId: (commentId: string | null) => void;
  loadComments: (slug?: string) => Promise<void>;
  createComment: (input: {
    text: string;
    frameBase64?: string;
    cropBase64?: string;
    draft?: CommentDraftSelection;
    extraPayload?: Record<string, unknown>;
  }) => Promise<RegionComment | null>;
  loadStudioEnginesAndConfig: () => Promise<void>;
  loadProjectLint: (slug?: string) => Promise<void>;
  openRegenerateComment: (
    clipId: string,
    options?: {
      isRetry?: boolean;
      anchorClient?: { x: number; y: number } | null;
    },
  ) => void;
  cancelGenerationBox: (clipId: string) => Promise<RegionComment | null>;
  flushQueuedComments: () => void;
  replyToComment: (
    commentId: string,
    text: string,
    status?: 'working' | 'replied',
  ) => Promise<RegionComment | null>;
  resolveComment: (
    commentId: string,
    text?: string,
    revision?: number,
  ) => Promise<RegionComment | null>;
  reopenComment: (commentId: string) => Promise<RegionComment | null>;
  jumpToComment: (commentId: string) => void;
  showChangeForComment: (commentId: string) => void;

  // Live Updates (Domios Open Handles & SSE)
  applyOpenHandle: (event: OpenHandlePayload, meta?: DomiosMessageMeta) => void;
  applySseEvent: (event: StudioSseEvent) => void;
  getStudioStateSnapshot: () => DomiosStudioStateSnapshot;
}

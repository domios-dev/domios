import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type Konva from 'konva';
import {
  Circle as KonvaCircle,
  Group as KonvaGroup,
  Layer as KonvaLayer,
  Line as KonvaLine,
  Rect as KonvaRect,
  RegularPolygon as KonvaPolygon,
  Stage as KonvaStage,
  Text as KonvaText,
} from 'react-konva';
import type { KonvaEventObject } from 'konva/lib/Node';
import {
  IconActivity,
  IconArrowBackUp,
  IconCube,
  IconDots,
  IconEye,
  IconEyeOff,
  IconLink,
  IconLock,
  IconLockOpen,
  IconMessagePlus,
  IconMinus,
  IconMovie,
  IconMusic,
  IconPlayerStop,
  IconPlus,
  IconSubtitles,
  IconTypography,
  IconVolume,
  IconVolumeOff,
  IconX,
  IconZoomIn,
  IconZoomOut,
} from '@tabler/icons-react';
import type {
  BlendMode,
  BlendRegion,
  ClipStatus,
  ClipTransition,
  EffectRegion,
  TimelineClip,
  TimelineTrack,
  TimelineTrackKind,
  TransitionDirection,
  TransitionType,
} from '../shared/schema';
import {
  computeMagneticSnap,
  extractBeatTimesSec,
  getTimelineDurationSec,
  roundTime,
} from '../shared/timeline-ops';
import {
  LIBRARY_DRAG_MIME,
  type LibraryDragPayload,
} from '../features/library/LibraryView';
import {
  MediaContextMenu,
  type MediaContextTarget,
} from '../features/library/MediaContextMenu';
import { formatLinkedAppName } from '../bridge/domios-bridge';
import {
  buildGenerationBoxDisplay,
  isClipGenerationActive,
  resolveClipReferences,
  resolveGenerationThumbUrl,
  resolveShotCardDisplay,
  type GenerationBoxDisplay,
  type ResolvedClipRefItem,
  type ResolvedShotCardDisplay,
} from '../features/generation/generation-adapter';
import { RefPreviewPopover } from '../features/generation/RefPreviewPopover';
import { SlotHoverTriptych } from '../features/slots/SlotHoverTriptych';
import {
  getFirstSlotKey,
  resolveSlotAssetThumbUrl,
} from '../features/slots/SlotInspectorSection';
import {
  getCommentDisplayLabel,
  getCommentDisplayState,
  getCommentTimeRange,
  getCompatibleTrackKinds,
  truncateReplyBubble,
  useStudioStore,
} from '../state/studio-store';
import { getCommentDotClass } from '../features/comments/CommentOverlay';
import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

const RULER_HEIGHT = 34;
const EFFECT_RULER_BAND_HEIGHT = 22;
const TRACK_HEADER_WIDTH = 260;
const OPS_FADE_DURATION_MS = 1200;
const ADJACENT_CUT_TOLERANCE_SEC = 0.15;
const MIN_ZOOM_PX_PER_SEC = 15;
const MAX_ZOOM_PX_PER_SEC = 300;

type CutTransitionChoice = 'none' | TransitionType;

const CUT_TRANSITION_CHOICES: ReadonlyArray<{ id: CutTransitionChoice; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'fade', label: 'Fade' },
  { id: 'crossfade', label: 'Crossfade' },
  { id: 'wipe', label: 'Wipe' },
  { id: 'slide', label: 'Slide' },
];

const CUT_DIRECTIONS: ReadonlyArray<{ id: TransitionDirection; label: string }> = [
  { id: 'left', label: 'Left' },
  { id: 'right', label: 'Right' },
  { id: 'up', label: 'Up' },
  { id: 'down', label: 'Down' },
];

interface TimelinePalette {
  bg: string;
  surfaceHover: string;
  laneA: string;
  laneB: string;
  rulerBg: string;
  grid: string;
  border: string;
  borderDefault: string;
  fg: string;
  muted: string;
  accent: string;
  playhead: string;
  snapGuide: string;
  clipFg: string;
  clipSub: string;
  clipStatus: Record<ClipStatus, string>;
  tracks: Record<
    TimelineTrackKind,
    { stroke: string; fill: string; selectedFill: string }
  >;
}

let colorProbeEl: HTMLSpanElement | null = null;

function getColorProbe(): HTMLSpanElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  if (!colorProbeEl || !colorProbeEl.isConnected) {
    colorProbeEl = document.createElement('span');
    colorProbeEl.setAttribute('aria-hidden', 'true');
    colorProbeEl.style.position = 'fixed';
    colorProbeEl.style.left = '-9999px';
    colorProbeEl.style.top = '-9999px';
    colorProbeEl.style.width = '0';
    colorProbeEl.style.height = '0';
    colorProbeEl.style.visibility = 'hidden';
    colorProbeEl.style.pointerEvents = 'none';
    document.body.appendChild(colorProbeEl);
  }
  return colorProbeEl;
}

function linearToSrgbByte(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  const v =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, v)) * 255);
}

function normalizeResolvedColor(raw: string): string {
  if (!raw) return 'transparent';
  const srgbMatch = raw.match(
    /^color\(srgb\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)(?:\s*\/\s*([0-9.eE+-]+))?\)$/,
  );
  if (srgbMatch) {
    const r = Math.round(Math.max(0, Math.min(1, Number(srgbMatch[1]))) * 255);
    const g = Math.round(Math.max(0, Math.min(1, Number(srgbMatch[2]))) * 255);
    const b = Math.round(Math.max(0, Math.min(1, Number(srgbMatch[3]))) * 255);
    if (srgbMatch[4] !== undefined) {
      const a = Math.max(0, Math.min(1, Number(srgbMatch[4])));
      return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(4))})`;
    }
    return `rgb(${r}, ${g}, ${b})`;
  }
  const oklabMatch = raw.match(
    /^oklab\(\s*([0-9.eE+-]+%?)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)(?:\s*\/\s*([0-9.eE+-]+%?))?\s*\)$/,
  );
  if (oklabMatch) {
    const rawL = oklabMatch[1];
    const L = rawL.endsWith('%') ? Number(rawL.slice(0, -1)) / 100 : Number(rawL);
    const a = Number(oklabMatch[2]);
    const b = Number(oklabMatch[3]);
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    const r = linearToSrgbByte(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
    const g = linearToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
    const bl = linearToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
    if (oklabMatch[4] !== undefined) {
      const rawA = oklabMatch[4];
      const alpha = Math.max(
        0,
        Math.min(1, rawA.endsWith('%') ? Number(rawA.slice(0, -1)) / 100 : Number(rawA)),
      );
      return `rgba(${r}, ${g}, ${bl}, ${Number(alpha.toFixed(4))})`;
    }
    return `rgb(${r}, ${g}, ${bl})`;
  }
  return raw;
}

function resolveCssColorVar(varName: string): string {
  const probe = getColorProbe();
  if (!probe) return 'transparent';
  probe.style.color = '';
  probe.style.color = `var(${varName})`;
  return normalizeResolvedColor(getComputedStyle(probe).color);
}

function readTimelinePalette(): TimelinePalette {
  return {
    bg: resolveCssColorVar('--vs-timeline-bg'),
    surfaceHover: resolveCssColorVar('--vs-surface-hover'),
    laneA: resolveCssColorVar('--vs-timeline-lane-a'),
    laneB: resolveCssColorVar('--vs-timeline-lane-b'),
    rulerBg: resolveCssColorVar('--vs-timeline-ruler-bg'),
    grid: resolveCssColorVar('--vs-timeline-grid'),
    border: resolveCssColorVar('--vs-border-subtle'),
    borderDefault: resolveCssColorVar('--vs-border-default'),
    fg: resolveCssColorVar('--vs-fg'),
    muted: resolveCssColorVar('--vs-muted-fg'),
    accent: resolveCssColorVar('--vs-accent'),
    playhead: resolveCssColorVar('--vs-accent'),
    snapGuide: resolveCssColorVar('--vs-snap-guide'),
    clipFg: resolveCssColorVar('--vs-clip-fg'),
    clipSub: resolveCssColorVar('--vs-clip-sub'),
    clipStatus: {
      in_progress: resolveCssColorVar('--vs-accent'),
      in_review: resolveCssColorVar('--vs-warning'),
      done: resolveCssColorVar('--vs-success'),
    },
    tracks: {
      scene3d: {
        stroke: resolveCssColorVar('--vs-track-scene3d'),
        fill: resolveCssColorVar('--vs-track-scene3d-fill'),
        selectedFill: resolveCssColorVar('--vs-track-scene3d-selected-fill'),
      },
      video: {
        stroke: resolveCssColorVar('--vs-track-video'),
        fill: resolveCssColorVar('--vs-track-video-fill'),
        selectedFill: resolveCssColorVar('--vs-track-video-selected-fill'),
      },
      overlay: {
        stroke: resolveCssColorVar('--vs-track-overlay'),
        fill: resolveCssColorVar('--vs-track-overlay-fill'),
        selectedFill: resolveCssColorVar('--vs-track-overlay-selected-fill'),
      },
      caption: {
        stroke: resolveCssColorVar('--vs-track-caption'),
        fill: resolveCssColorVar('--vs-track-caption-fill'),
        selectedFill: resolveCssColorVar('--vs-track-caption-selected-fill'),
      },
      audio: {
        stroke: resolveCssColorVar('--vs-track-audio'),
        fill: resolveCssColorVar('--vs-track-audio-fill'),
        selectedFill: resolveCssColorVar('--vs-track-audio-selected-fill'),
      },
    },
  };
}

function formatTimecode(sec: number, fps = 30): string {
  const safe = Math.max(0, sec);
  const safeFps = Math.max(1, Math.round(fps));
  const totalFrames = Math.floor(safe * safeFps + 1e-6);
  const frames = totalFrames % safeFps;
  const totalSecs = Math.floor(totalFrames / safeFps);
  const secs = totalSecs % 60;
  const totalMins = Math.floor(totalSecs / 60);
  const mins = totalMins % 60;
  const hours = Math.floor(totalMins / 60);
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
}

function formatRulerLabel(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function getTrackKindLabel(kind: TimelineTrackKind): string {
  switch (kind) {
    case 'scene3d':
      return 'Composite';
    case 'video':
      return 'Video';
    case 'overlay':
      return 'Overlay';
    case 'caption':
      return 'Captions';
    case 'audio':
      return 'Audio';
  }
}

function formatClipSecondLine(
  clip: TimelineClip,
  shotDisplay: ResolvedShotCardDisplay | null,
): string {
  const raw = shotDisplay?.barSecondLine?.trim();
  if (!raw) return `${clip.durationSec.toFixed(1)}s`;
  if (/^compositing(?:\s*·\s*(?:pass|passed|ok|done))?$/i.test(raw)) {
    return 'Composite';
  }
  if (/^compositing\s*·/i.test(raw)) {
    return raw.replace(/^compositing\b/i, 'Composite');
  }
  return raw;
}

function getTrackIcon(kind: TimelineTrackKind) {
  switch (kind) {
    case 'scene3d':
      return <IconCube size={14} stroke={1.75} />;
    case 'video':
      return <IconMovie size={14} stroke={1.75} />;
    case 'overlay':
      return <IconTypography size={14} stroke={1.75} />;
    case 'caption':
      return <IconSubtitles size={14} stroke={1.75} />;
    case 'audio':
      return <IconMusic size={14} stroke={1.75} />;
  }
}

interface CommentRangeDragState {
  startSec: number;
  curSec: number;
  trackId: string | null;
  startClientX: number;
  startClientY: number;
  movedPx: number;
}

interface CutPointItem {
  id: string;
  trackId: string;
  trackKind: TimelineTrackKind;
  leftClip: TimelineClip;
  rightClip: TimelineClip;
  timeSec: number;
  vx: number;
  vy: number;
  transition: ClipTransition | null;
}

interface OpenCutPopoverState {
  rightClipId: string;
  leftClipName: string;
  rightClipName: string;
  leftShort: string;
  rightShort: string;
  clientX: number;
  clientY: number;
  type: CutTransitionChoice;
  durationSec: number;
  direction: TransitionDirection;
}

interface DropHoverState {
  trackId: string | null;
  timeSec: number;
  compatible: boolean;
}

interface GenContextMenuState {
  clipId: string;
  clipName: string;
  canCancel: boolean;
  clientX: number;
  clientY: number;
}

interface ShotHoverCardState {
  clipId: string;
  clipName: string;
  display: ResolvedShotCardDisplay;
  clientX: number;
  clientY: number;
}

function getTrackCssHueVar(kind: TimelineTrackKind): string {
  switch (kind) {
    case 'scene3d':
      return 'var(--vs-track-scene3d)';
    case 'video':
      return 'var(--vs-track-video)';
    case 'overlay':
      return 'var(--vs-track-overlay)';
    case 'caption':
      return 'var(--vs-track-caption)';
    case 'audio':
      return 'var(--vs-track-audio)';
  }
}

function getTrackFillCssVar(kind: TimelineTrackKind): string {
  switch (kind) {
    case 'scene3d':
      return 'var(--vs-track-scene3d-fill)';
    case 'video':
      return 'var(--vs-track-video-fill)';
    case 'overlay':
      return 'var(--vs-track-overlay-fill)';
    case 'caption':
      return 'var(--vs-track-caption-fill)';
    case 'audio':
      return 'var(--vs-track-audio-fill)';
  }
}

function formatShotSlotTitleLine(shotId: string | undefined, clipName: string): string {
  const id = (shotId ?? '').trim();
  const rawName = (clipName ?? '').trim();
  if (!id) return rawName;
  if (!rawName || rawName.toLowerCase() === id.toLowerCase()) return id;
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripped = rawName
    .replace(new RegExp(`^${escapedId}\\s*(?:[:·\\-–—|]+|\\s+)\\s*`, 'i'), '')
    .trim();
  if (!stripped) return id;
  return `${id} · ${stripped}`;
}

function formatCompactTakeBadge(take: { id: string; label?: string }): string {
  const rawId = take.id.trim();
  const matchShort = rawId.match(/^t(\d+)$/i);
  if (matchShort) return `t${matchShort[1]}`;
  const matchTake = rawId.match(/^take[_\-\s]?(\d+)$/i);
  if (matchTake) return `t${matchTake[1]}`;
  const rawLabel = (take.label ?? '').trim();
  const matchLabel = rawLabel.match(/(?:^|\b)t(?:ake)?\s*#?(\d+)\b/i);
  if (matchLabel) return `t${matchLabel[1]}`;
  return rawId.length <= 6 ? rawId : rawId.slice(0, 6);
}

function formatTimelineSlotStatus(
  slot: NonNullable<TimelineClip['slot']>,
  clip: TimelineClip,
): { label: string; compactLabel: string; dotClass: string; progressPct: number | null } {
  const rawPct =
    typeof clip.generation?.progress === 'number' && Number.isFinite(clip.generation.progress)
      ? Math.max(0, Math.min(100, Math.round(clip.generation.progress)))
      : null;

  if (slot.status === 'hold' || slot.status === 'rejected') {
    return {
      label: 'Hold',
      compactLabel: 'Hold',
      dotClass: 'vs-status-dot-warn',
      progressPct: null,
    };
  }

  if (slot.status === 'rendering' || clip.generation?.status === 'running') {
    const pct = rawPct !== null && rawPct > 0 ? rawPct : null;
    return {
      label: pct !== null ? `Generating ${pct}%` : 'Generating',
      compactLabel: pct !== null ? `${pct}%` : 'Generating',
      dotClass: 'vs-status-dot-accent vs-status-dot-breathing',
      progressPct: pct,
    };
  }

  if (slot.status === 'selected' || Boolean(slot.selectedTakeId)) {
    return {
      label: 'Done',
      compactLabel: 'Done',
      dotClass: 'vs-status-dot-ok',
      progressPct: null,
    };
  }

  if (
    slot.status === 'ready' ||
    slot.status === 'keys_ok' ||
    slot.status === 'take_qa' ||
    slot.status === 'provisional'
  ) {
    return {
      label: 'Ready',
      compactLabel: 'Ready',
      dotClass: 'vs-status-dot-accent',
      progressPct: null,
    };
  }

  return {
    label: 'Planned',
    compactLabel: 'Planned',
    dotClass: 'vs-status-dot-muted',
    progressPct: null,
  };
}

interface TimelineGateChipInfo {
  kind: 'pass' | 'fail' | 'pending';
  symbol: string;
  verdictLabel: string;
}

function classifyTimelineGateChip(verdict: string): TimelineGateChipInfo {
  const trimmed = verdict.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'pass' || lower === 'passed' || lower === 'ok' || lower === 'approved' || lower === 'yes') {
    return { kind: 'pass', symbol: '✓', verdictLabel: trimmed || 'pass' };
  }
  if (
    lower === 'fail' ||
    lower === 'failed' ||
    lower === 'reject' ||
    lower === 'rejected' ||
    lower === 'hold' ||
    lower === 'error'
  ) {
    return { kind: 'fail', symbol: '✕', verdictLabel: trimmed || 'fail' };
  }
  return { kind: 'pending', symbol: '●', verdictLabel: trimmed || 'pending' };
}

function getGenToneDotClass(tone: GenerationBoxDisplay['statusTone']): string {
  switch (tone) {
    case 'accent':
      return 'vs-status-dot-accent';
    case 'warn':
      return 'vs-status-dot-warn';
    case 'err':
      return 'vs-status-dot-err';
    case 'ok':
      return 'vs-status-dot-ok';
    default:
      return 'vs-status-dot-muted';
  }
}

function formatBlendModeTitleWord(mode?: BlendMode | null): string {
  switch (mode) {
    case 'screen':
      return 'Screen';
    case 'multiply':
      return 'Multiply';
    case 'overlay':
      return 'Overlay';
    case 'add':
      return 'Add';
    case 'lighten':
      return 'Lighten';
    case 'darken':
      return 'Darken';
    case 'difference':
      return 'Difference';
    case 'normal':
    default:
      return 'Crossfade';
  }
}

function isVisualBlendTrackKind(kind: TimelineTrackKind): boolean {
  return kind === 'video' || kind === 'scene3d' || kind === 'overlay';
}

function formatEffectRegionLabel(region: EffectRegion): string {
  const durSec = Math.max(0, region.endSec - region.startSec);
  const durText = `${durSec.toFixed(1)}s`;
  if (region.label && region.label.trim().length > 0) {
    const trimmed = region.label.trim();
    const normalized = /^diagonal\s+reveal$/i.test(trimmed) ? 'Pass split' : trimmed;
    return `${normalized} · ${durText}`;
  }
  const params = region.params ?? {};
  if (region.kind === 'reveal') {
    const mode = String(params.mode ?? params.shape ?? 'diagonal').toLowerCase();
    const prefix =
      mode === 'vertical'
        ? 'Vertical pass split'
        : mode === 'horizontal'
          ? 'Horizontal pass split'
          : mode === 'radial' || mode === 'circle'
            ? 'Radial pass split'
            : 'Pass split';
    return `${prefix} · ${durText}`;
  }
  if (region.kind === 'pip') {
    return `Picture-in-picture · ${durText}`;
  }
  const modeVal = typeof params.mode === 'string' ? (params.mode as BlendMode) : undefined;
  return `${formatBlendModeTitleWord(modeVal)} · ${durText}`;
}

export const TimelinePanel: React.FC = () => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const theme = useStudioStore((s) => s.theme);
  const themeRevision = useStudioStore((s) => s.themeRevision);
  const playheadSec = useStudioStore((s) => s.playheadSec);
  const selectedClipId = useStudioStore((s) => s.selectedClipId);
  const selectedBlendRegionId = useStudioStore((s) => s.selectedBlendRegionId);
  const selectedEffectRegionId = useStudioStore((s) => s.selectedEffectRegionId);
  const showOpacityCurvesByTrack = useStudioStore((s) => s.showOpacityCurvesByTrack);
  const mediaWaveforms = useStudioStore((s) => s.mediaWaveforms);
  const changeLog = useStudioStore((s) => s.changeLog);
  const recentChangedClipIds = useStudioStore((s) => s.recentChangedClipIds);
  const draggingLibraryItem = useStudioStore((s) => s.draggingLibraryItem);
  const hostDragState = useStudioStore((s) => s.hostDragState);
  const libraryItems = useStudioStore((s) => s.libraryItems);
  const comments = useStudioStore((s) => s.comments);
  const commentMetaById = useStudioStore((s) => s.commentMetaById);
  const sentCommentIds = useStudioStore((s) => s.sentCommentIds);
  const commentMode = useStudioStore((s) => s.commentMode);
  const commentDraft = useStudioStore((s) => s.commentDraft);
  const hoveredCommentId = useStudioStore((s) => s.hoveredCommentId);
  const selectedCommentId = useStudioStore((s) => s.selectedCommentId);
  const openThreadCommentId = useStudioStore((s) => s.openThreadCommentId);
  const engines = useStudioStore((s) => s.engines);
  const studioConfig = useStudioStore((s) => s.studioConfig);
  const lintIssues = useStudioStore((s) => s.lintIssues);
  const completingGenerationClips = useStudioStore((s) => s.completingGenerationClips);
  const generationThumbCache = useStudioStore((s) => s.generationThumbCache);

  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const setSelectedClipId = useStudioStore((s) => s.setSelectedClipId);
  const setSelectedBlendRegionId = useStudioStore((s) => s.setSelectedBlendRegionId);
  const setSelectedEffectRegionId = useStudioStore((s) => s.setSelectedEffectRegionId);
  const toggleTrackCurves = useStudioStore((s) => s.toggleTrackCurves);
  const dropLibraryItemToTimeline = useStudioStore((s) => s.dropLibraryItemToTimeline);
  const uploadMediaFilesWithFeedback = useStudioStore((s) => s.uploadMediaFilesWithFeedback);
  const setDraggingLibraryItem = useStudioStore((s) => s.setDraggingLibraryItem);
  const openInLibrary = useStudioStore((s) => s.openInLibrary);
  const showToast = useStudioStore((s) => s.showToast);
  const askAboutTransition = useStudioStore((s) => s.askAboutTransition);
  const askAboutTrackLock = useStudioStore((s) => s.askAboutTrackLock);
  const askAboutDropMarker = useStudioStore((s) => s.askAboutDropMarker);
  const undoOwnerOp = useStudioStore((s) => s.undoOwnerOp);
  const setZoomPxPerSec = useStudioStore((s) => s.setZoomPxPerSec);
  const toggleTrackMute = useStudioStore((s) => s.toggleTrackMute);
  const toggleTrackVisible = useStudioStore((s) => s.toggleTrackVisible);
  const fetchWaveform = useStudioStore((s) => s.fetchWaveform);
  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);
  const setHoveredCommentId = useStudioStore((s) => s.setHoveredCommentId);
  const setOpenThreadCommentId = useStudioStore((s) => s.setOpenThreadCommentId);
  const jumpToComment = useStudioStore((s) => s.jumpToComment);
  const cancelGenerationBox = useStudioStore((s) => s.cancelGenerationBox);
  const openLinkedAudioClip = useStudioStore((s) => s.openLinkedAudioClip);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const headerListRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<Konva.Stage | null>(null);
  const cutPopoverRef = useRef<HTMLDivElement | null>(null);
  const genMenuRef = useRef<HTMLDivElement | null>(null);
  const shotHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const slotHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dropMarkerCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dropMarkerCleanupRef.current?.();
      dropMarkerCleanupRef.current = null;
      if (slotHoverTimerRef.current) {
        clearTimeout(slotHoverTimerRef.current);
        slotHoverTimerRef.current = null;
      }
    };
  }, []);

  const [viewportSize, setViewportSize] = useState({ width: 800, height: 260 });
  const [scrollLeft, setScrollLeft] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [commentRangeDrag, setCommentRangeDrag] = useState<CommentRangeDragState | null>(null);
  const [dropHover, setDropHover] = useState<DropHoverState | null>(null);
  const [externalDragActive, setExternalDragActive] = useState(false);
  const [osFileDragActive, setOsFileDragActive] = useState(false);
  const [openCutPopover, setOpenCutPopover] = useState<OpenCutPopoverState | null>(null);
  const [genContextMenu, setGenContextMenu] = useState<GenContextMenuState | null>(null);
  const [shotHoverCard, setShotHoverCard] = useState<ShotHoverCardState | null>(null);
  const [slotTriptychHover, setSlotTriptychHover] = useState<{
    clip: TimelineClip;
    clientX: number;
    clientY: number;
  } | null>(null);
  const [clipContextMenu, setClipContextMenu] = useState<{
    target: MediaContextTarget;
    clientX: number;
    clientY: number;
  } | null>(null);
  const [activeRangeRef, setActiveRangeRef] = useState<ResolvedClipRefItem | null>(null);
  const [dropDragFrame, setDropDragFrame] = useState<number | null>(null);
  const [hoveredClipId, setHoveredClipId] = useState<string | null>(null);
  const [paletteTick, setPaletteTick] = useState(0);
  const [fadeNowMs, setFadeNowMs] = useState<number>(() => Date.now());

  // 1.2s --ct-accent outline fade loop ONLY while any clip is inside the 1200ms fade window
  const hasActiveOpsFade = useMemo(() => {
    const now = Date.now();
    return Object.values(recentChangedClipIds).some(
      (ts) => now - ts < OPS_FADE_DURATION_MS,
    );
  }, [recentChangedClipIds]);

  useEffect(() => {
    if (!hasActiveOpsFade) return;
    let rafId = 0;
    const tick = () => {
      const now = Date.now();
      setFadeNowMs(now);
      const stillActive = Object.values(
        useStudioStore.getState().recentChangedClipIds,
      ).some((ts) => now - ts < OPS_FADE_DURATION_MS);
      if (stillActive) {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [hasActiveOpsFade, recentChangedClipIds]);

  // Re-read computed CSS variables via DOM probe on every theme or --ct-* vars push
  useEffect(() => {
    const id = requestAnimationFrame(() => setPaletteTick((n) => n + 1));
    return () => cancelAnimationFrame(id);
  }, [theme, themeRevision]);

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const observer = new MutationObserver(() => {
      setPaletteTick((n) => n + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'data-theme', 'data-ct-theme'],
    });
    return () => observer.disconnect();
  }, []);

  const palette = useMemo(() => {
    void theme;
    void themeRevision;
    void paletteTick;
    return readTimelinePalette();
  }, [theme, themeRevision, paletteTick]);

  useEffect(() => {
    stageRef.current?.batchDraw();
  }, [palette]);

  // Observe container dimensions for crisp responsive Konva Stage
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setViewportSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Close generation box action menu on Esc or outside click
  useEffect(() => {
    if (!genContextMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setGenContextMenu(null);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (genMenuRef.current && !genMenuRef.current.contains(e.target as Node)) {
        setGenContextMenu(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [genContextMenu]);

  useEffect(() => {
    return () => {
      if (shotHoverTimerRef.current) clearTimeout(shotHoverTimerRef.current);
    };
  }, []);

  const clearShotHover = useCallback(() => {
    if (shotHoverTimerRef.current) {
      clearTimeout(shotHoverTimerRef.current);
      shotHoverTimerRef.current = null;
    }
    setShotHoverCard(null);
  }, []);

  const scheduleShotHover = useCallback(
    (clip: TimelineClip, display: ResolvedShotCardDisplay, clientX: number, clientY: number) => {
      if (shotHoverTimerRef.current) clearTimeout(shotHoverTimerRef.current);
      shotHoverTimerRef.current = setTimeout(() => {
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
        const cardW = 268;
        const cardH = 148;
        const left = Math.max(12, Math.min(vw - cardW - 12, clientX - cardW / 2));
        const top =
          clientY - cardH - 14 >= 12
            ? clientY - cardH - 14
            : Math.min(vh - cardH - 12, clientY + 18);
        setShotHoverCard({
          clipId: clip.id,
          clipName: clip.name,
          display,
          clientX: Math.round(left),
          clientY: Math.round(top),
        });
      }, 300);
    },
    [],
  );

  // Close cut transition popover on Esc or outside click
  useEffect(() => {
    if (!openCutPopover) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpenCutPopover(null);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (
        cutPopoverRef.current &&
        !cutPopoverRef.current.contains(e.target as Node)
      ) {
        setOpenCutPopover(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [openCutPopover]);

  const timeline = activeProject?.timeline;
  const tracks = useMemo(
    () => [...(timeline?.tracks ?? [])].sort((a, b) => a.order - b.order),
    [timeline?.tracks],
  );
  const clips = timeline?.clips ?? [];
  const zoomPxPerSec = timeline?.zoomPxPerSec ?? 80;
  const fps = activeProject?.metadata.fps ?? 30;

  // Trigger waveform fetches for audio/video assets on the timeline
  useEffect(() => {
    if (!activeProject) return;
    for (const clip of clips) {
      if (!clip.mediaId || mediaWaveforms[clip.mediaId]) continue;
      const asset = activeProject.mediaBin.find((m) => m.id === clip.mediaId);
      if (asset && (asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio))) {
        void fetchWaveform(asset.id);
      }
    }
  }, [activeProject, clips, mediaWaveforms, fetchWaveform]);

  const totalTimelineSec = useMemo(() => {
    if (!timeline) return 60;
    return Math.max(
      activeProject?.metadata.durationSec ?? 60,
      getTimelineDurationSec(timeline) + 15,
      60,
    );
  }, [timeline, activeProject?.metadata.durationSec]);

  const contentWidthPx = Math.max(
    viewportSize.width,
    Math.ceil(totalTimelineSec * zoomPxPerSec) + 160,
  );

  const trackHasCurvesSet = useMemo(() => {
    const set = new Set<string>();
    for (const clip of clips) {
      if (
        clip.keyframes.some((k) => k.property === 'opacity') ||
        Boolean(clip.blendRegion)
      ) {
        set.add(clip.trackId);
      }
    }
    return set;
  }, [clips]);

  const trackHasGuideSubLaneSet = useMemo(() => {
    const set = new Set<string>();
    const guideRoles = new Set(['depth', 'clay', 'structure_pass', 'structure_video', 'normals']);
    for (const clip of clips) {
      const allRefs = [...(clip.refs ?? []), ...(clip.generation?.refs ?? [])];
      if (allRefs.some((r) => guideRoles.has(r.role.toLowerCase()))) {
        set.add(clip.trackId);
      }
    }
    return set;
  }, [clips]);

  const dropFps = activeProject?.musicLock?.fps ?? fps;
  const effectiveDropFrame = dropDragFrame ?? activeProject?.musicLock?.dropFrame ?? null;

  const hasEffectOrBlendRegions = useMemo(() => {
    if ((timeline?.effectRegions?.length ?? 0) > 0) return true;
    if ((activeProject?.blendRegions?.length ?? 0) > 0) return true;
    return clips.some((c) => Boolean(c.blendRegion));
  }, [timeline?.effectRegions, activeProject?.blendRegions, clips]);

  const hasRulerEffectBand = hasEffectOrBlendRegions || effectiveDropFrame !== null;

  const rulerHeight = hasRulerEffectBand
    ? RULER_HEIGHT + EFFECT_RULER_BAND_HEIGHT
    : RULER_HEIGHT;

  const trackLayout = useMemo(() => {
    let y = rulerHeight;
    const items: Array<{ track: TimelineTrack; y: number; height: number; index: number }> = [];
    const compactHeightByKind: Record<TimelineTrackKind, number> = {
      scene3d: 54,
      video: 54,
      overlay: 46,
      caption: 34,
      audio: 54,
    };
    for (let idx = 0; idx < tracks.length; idx += 1) {
      const track = tracks[idx];
      const baseH = compactHeightByKind[track.kind] ?? 50;
      const requested = track.heightPx || baseH;
      const extraGuide = trackHasGuideSubLaneSet.has(track.id) ? 10 : 0;
      const h = Math.min(requested, baseH) + extraGuide;
      items.push({ track, y, height: h, index: idx });
      y += h;
    }
    return { items, totalHeight: Math.max(viewportSize.height, y + 8) };
  }, [tracks, viewportSize.height, trackHasGuideSubLaneSet, rulerHeight]);

  const trackLayoutById = useMemo(() => {
    const map = new Map<
      string,
      { track: TimelineTrack; y: number; height: number; index: number }
    >();
    for (const item of trackLayout.items) {
      map.set(item.track.id, item);
    }
    return map;
  }, [trackLayout.items]);

  const visibleStartSec = Math.max(0, (scrollLeft - 80) / zoomPxPerSec);
  const visibleEndSec = (scrollLeft + viewportSize.width + 80) / zoomPxPerSec;

  const visibleClips = useMemo(() => {
    return clips.filter((clip) => {
      const clipEnd = clip.startSec + clip.durationSec;
      return clipEnd >= visibleStartSec && clip.startSec <= visibleEndSec;
    });
  }, [clips, visibleStartSec, visibleEndSec]);

  const activeCaptionCues = useMemo(() => {
    if (!activeProject) return [];
    const activeId = activeProject.captions.activeTrackId;
    const track =
      activeProject.captions.tracks.find((t) => t.id === activeId) ??
      activeProject.captions.tracks[0];
    if (!track) return [];
    return track.cues.filter(
      (cue) => cue.endSec >= visibleStartSec && cue.startSec <= visibleEndSec,
    );
  }, [activeProject, visibleStartSec, visibleEndSec]);

  const captionLane = useMemo(
    () => trackLayout.items.find((t) => t.track.kind === 'caption') ?? null,
    [trackLayout.items],
  );

  const tickStepSec = useMemo(() => {
    if (zoomPxPerSec >= 180) return 0.5;
    if (zoomPxPerSec >= 90) return 1;
    if (zoomPxPerSec >= 45) return 2;
    if (zoomPxPerSec >= 24) return 5;
    return 10;
  }, [zoomPxPerSec]);

  const visibleTicks = useMemo(() => {
    const first = Math.floor(visibleStartSec / tickStepSec) * tickStepSec;
    const ticks: number[] = [];
    for (
      let s = Math.max(0, first);
      s <= Math.min(totalTimelineSec, visibleEndSec);
      s += tickStepSec
    ) {
      ticks.push(roundTime(s));
    }
    return ticks;
  }, [visibleStartSec, visibleEndSec, tickStepSec, totalTimelineSec]);

  const beatTimesSec = useMemo(() => {
    const grid = activeProject?.beatGrid;
    if (!grid) return [];
    const extracted = extractBeatTimesSec(grid);
    const extractedSpan = extracted.length > 0 ? extracted[extracted.length - 1] : 0;
    const coversTimeline =
      extracted.length > 0 && extractedSpan >= totalTimelineSec * 0.5;
    if (coversTimeline) return extracted;
    if (grid.bpm && grid.bpm > 0) {
      const step = 60 / grid.bpm;
      const offset =
        typeof grid.offsetSec === 'number' && Number.isFinite(grid.offsetSec)
          ? Math.max(0, grid.offsetSec)
          : 0;
      const out: number[] = [];
      for (let t = offset; t <= totalTimelineSec + 0.001; t += step) {
        out.push(roundTime(t));
      }
      return out;
    }
    return extracted;
  }, [activeProject?.beatGrid, totalTimelineSec]);

  const visibleBeatMarkers = useMemo(() => {
    if (beatTimesSec.length === 0) return [];
    const beatsPerBar =
      activeProject?.beatGrid?.beatsPerBar && activeProject.beatGrid.beatsPerBar > 0
        ? activeProject.beatGrid.beatsPerBar
        : 4;
    const out: Array<{ sec: number; isBar: boolean }> = [];
    for (let i = 0; i < beatTimesSec.length; i += 1) {
      const sec = beatTimesSec[i];
      if (sec >= visibleStartSec && sec <= visibleEndSec) {
        out.push({ sec, isBar: i % beatsPerBar === 0 });
      }
    }
    return out;
  }, [beatTimesSec, activeProject?.beatGrid?.beatsPerBar, visibleStartSec, visibleEndSec]);

  const visibleBeatTicks = useMemo(
    () => visibleBeatMarkers.map((b) => b.sec),
    [visibleBeatMarkers],
  );

  const barRulerLayout = useMemo(() => {
    if (beatTimesSec.length === 0) {
      return { markers: [] as Array<{ barNumber: number; sec: number }>, barStep: 1, beatWidthPx: 0 };
    }
    const beatsPerBar =
      activeProject?.beatGrid?.beatsPerBar && activeProject.beatGrid.beatsPerBar > 0
        ? activeProject.beatGrid.beatsPerBar
        : 4;
    const barStarts: Array<{ barNumber: number; sec: number }> = [];
    for (let i = 0; i < beatTimesSec.length; i += beatsPerBar) {
      barStarts.push({ barNumber: Math.floor(i / beatsPerBar) + 1, sec: beatTimesSec[i] });
    }
    if (barStarts.length === 0) {
      return { markers: [] as Array<{ barNumber: number; sec: number }>, barStep: 1, beatWidthPx: 0 };
    }
    const barDurationSec =
      barStarts.length >= 2
        ? Math.max(0.05, barStarts[1].sec - barStarts[0].sec)
        : activeProject?.beatGrid?.bpm && activeProject.beatGrid.bpm > 0
          ? (60 / activeProject.beatGrid.bpm) * beatsPerBar
          : 2;
    const barWidthPx = barDurationSec * zoomPxPerSec;
    const beatWidthPx = barWidthPx / beatsPerBar;
    const minLabelGapPx = 76;
    const steps = [1, 2, 4, 8, 16, 32, 64];
    const barStep =
      steps.find((step) => step * barWidthPx >= minLabelGapPx) ?? steps[steps.length - 1];
    const markers: Array<{ barNumber: number; sec: number }> = [];
    for (const bar of barStarts) {
      if ((bar.barNumber - 1) % barStep !== 0) continue;
      if (bar.sec >= visibleStartSec - barDurationSec * barStep && bar.sec <= visibleEndSec + 2) {
        markers.push(bar);
      }
    }
    return { markers, barStep, beatWidthPx };
  }, [
    beatTimesSec,
    activeProject?.beatGrid?.beatsPerBar,
    activeProject?.beatGrid?.bpm,
    visibleStartSec,
    visibleEndSec,
    zoomPxPerSec,
  ]);

  const visibleBarMarkers = barRulerLayout.markers;
  const visibleBarSecSet = useMemo(
    () => new Set(visibleBarMarkers.map((b) => b.sec)),
    [visibleBarMarkers],
  );

  const musicLockIndicator = useMemo(() => {
    const lock = activeProject?.musicLock;
    if (!lock) {
      return {
        state: 'unlocked' as const,
        dotClass: 'vs-status-dot-muted',
        label: 'Music unlocked',
      };
    }
    const audioTrackIds = new Set(
      tracks.filter((t) => t.kind === 'audio').map((t) => t.id),
    );
    const audioClips = clips.filter((c) => audioTrackIds.has(c.trackId));
    const expectedName = (lock.trackPath || lock.track || '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
    const hasMatch =
      audioClips.length === 0 ||
      audioClips.some((c) => {
        const asset = c.mediaId
          ? activeProject?.mediaBin.find((m) => m.id === c.mediaId)
          : null;
        const candidates = [c.name, asset?.name, asset?.relPath]
          .filter(Boolean)
          .map((s) => s!.split(/[\\/]/).pop()!.toLowerCase());
        const nameOk = !expectedName || candidates.some((cand) => cand === expectedName || cand.includes(expectedName));
        const startOk = Math.abs((c.startSec ?? 0) - (lock.startS ?? 0)) <= 0.15;
        return nameOk && startOk;
      });
    if (hasMatch) {
      return {
        state: 'locked' as const,
        dotClass: 'vs-status-dot-ok',
        label: 'Music locked',
      };
    }
    return {
      state: 'changed' as const,
      dotClass: 'vs-status-dot-err',
      label: 'Music changed',
    };
  }, [activeProject, tracks, clips]);

  const crossTrackOverlaps = useMemo(() => {
    if (!activeProject) return [];
    const regionList: BlendRegion[] = [];
    const seenRegionIds = new Set<string>();
    for (const r of activeProject.blendRegions ?? []) {
      if (!seenRegionIds.has(r.id)) {
        seenRegionIds.add(r.id);
        regionList.push(r);
      }
    }
    for (const c of clips) {
      if (c.blendRegion && !seenRegionIds.has(c.blendRegion.id)) {
        seenRegionIds.add(c.blendRegion.id);
        regionList.push(c.blendRegion);
      }
    }

    const visualClips = clips.filter((c) => {
      const lane = trackLayoutById.get(c.trackId);
      return lane && isVisualBlendTrackKind(lane.track.kind);
    });

    const overlaps: Array<{
      id: string;
      overlapStart: number;
      overlapEnd: number;
      bx: number;
      bw: number;
      yTop: number;
      yBot: number;
      topCapY: number;
      botCapY: number;
      gapSeams: number[];
      region: BlendRegion | null;
      label: string | null;
      upperClip: TimelineClip;
      lowerClip: TimelineClip;
    }> = [];

    for (let i = 0; i < visualClips.length; i++) {
      const a = visualClips[i];
      const laneA = trackLayoutById.get(a.trackId);
      if (!laneA) continue;
      for (let j = i + 1; j < visualClips.length; j++) {
        const b = visualClips[j];
        if (a.trackId === b.trackId) continue;
        const laneB = trackLayoutById.get(b.trackId);
        if (!laneB) continue;

        const overlapStart = Math.max(a.startSec, b.startSec);
        const overlapEnd = Math.min(a.startSec + a.durationSec, b.startSec + b.durationSec);
        if (overlapEnd - overlapStart <= 0.02) continue;
        if (overlapEnd < visibleStartSec || overlapStart > visibleEndSec) continue;

        const matchedRegion =
          regionList.find(
            (r) =>
              (r.upperClipId === a.id && r.lowerClipId === b.id) ||
              (r.upperClipId === b.id && r.lowerClipId === a.id),
          ) ?? null;

        if (!matchedRegion && (isClipGenerationActive(a) || isClipGenerationActive(b))) {
          continue;
        }

        const upperClip = matchedRegion
          ? matchedRegion.upperClipId === a.id
            ? a
            : b
          : laneA.track.order >= laneB.track.order
            ? a
            : b;
        const lowerClip = upperClip.id === a.id ? b : a;

        const bx = overlapStart * zoomPxPerSec - scrollLeft;
        const bw = (overlapEnd - overlapStart) * zoomPxPerSec;
        const topCapY = Math.min(laneA.y, laneB.y) - scrollTop;
        const botCapY = Math.max(laneA.y + laneA.height, laneB.y + laneB.height) - scrollTop;
        const yTop = topCapY + 3;
        const yBot = botCapY - 3;
        const minIdx = Math.min(laneA.index, laneB.index);
        const maxIdx = Math.max(laneA.index, laneB.index);
        const gapSeams: number[] = [];
        for (let k = minIdx; k < maxIdx; k += 1) {
          const spanLane = trackLayout.items[k];
          if (spanLane) {
            gapSeams.push(spanLane.y + spanLane.height - scrollTop);
          }
        }

        const modeWord = formatBlendModeTitleWord(upperClip.blendMode);
        const label = matchedRegion
          ? `${modeWord} · ${matchedRegion.duration.toFixed(1)}s`
          : null;

        overlaps.push({
          id: matchedRegion?.id ?? `overlap_${upperClip.id}_${lowerClip.id}`,
          overlapStart,
          overlapEnd,
          bx,
          bw,
          yTop,
          yBot,
          topCapY,
          botCapY,
          gapSeams,
          region: matchedRegion,
          label,
          upperClip,
          lowerClip,
        });
      }
    }

    return overlaps;
  }, [activeProject, clips, trackLayout.items, trackLayoutById, visibleStartSec, visibleEndSec, zoomPxPerSec, scrollLeft, scrollTop]);

  // Unified Between-Lanes Effect Regions (timeline.effectRegions[]: blend | reveal | pip)
  const visibleEffectRegions = useMemo(() => {
    const regions = timeline?.effectRegions ?? [];
    if (regions.length === 0) return [];
    const clipById = new Map(clips.map((c) => [c.id, c]));
    const out: Array<{
      region: EffectRegion;
      bx: number;
      bw: number;
      yTop: number;
      yBot: number;
      topCapY: number;
      botCapY: number;
      gapSeams: number[];
      label: string;
    }> = [];
    for (const region of regions) {
      if (region.endSec < visibleStartSec || region.startSec > visibleEndSec) continue;
      const upperClip = clipById.get(region.upperClipId);
      const lowerClip = clipById.get(region.lowerClipId);
      const upperLane = upperClip ? trackLayoutById.get(upperClip.trackId) : undefined;
      const lowerLane = lowerClip ? trackLayoutById.get(lowerClip.trackId) : undefined;
      if (!upperLane || !lowerLane) continue;
      const bx = region.startSec * zoomPxPerSec - scrollLeft;
      const bw = Math.max(8, (region.endSec - region.startSec) * zoomPxPerSec);
      const topCapY = Math.min(upperLane.y, lowerLane.y) - scrollTop;
      const botCapY =
        Math.max(upperLane.y + upperLane.height, lowerLane.y + lowerLane.height) - scrollTop;
      const yTop = topCapY + 3;
      const yBot = botCapY - 3;
      const minIdx = Math.min(upperLane.index, lowerLane.index);
      const maxIdx = Math.max(upperLane.index, lowerLane.index);
      const gapSeams: number[] = [];
      for (let k = minIdx; k < maxIdx; k += 1) {
        const spanLane = trackLayout.items[k];
        if (spanLane) {
          gapSeams.push(spanLane.y + spanLane.height - scrollTop);
        }
      }
      out.push({
        region,
        bx,
        bw,
        yTop,
        yBot,
        topCapY,
        botCapY,
        gapSeams,
        label: formatEffectRegionLabel(region),
      });
    }
    return out;
  }, [timeline?.effectRegions, clips, trackLayout.items, trackLayoutById, visibleStartSec, visibleEndSec, zoomPxPerSec, scrollLeft, scrollTop]);

  const effectRegionIdSet = useMemo(
    () => new Set((timeline?.effectRegions ?? []).map((r) => r.id)),
    [timeline?.effectRegions],
  );

  // Auto-width non-overlapping chips anchored in the Effects band below the time ruler
  // (includes effect regions, blend regions, and the draggable Drop marker so they never collide)
  const { rulerEffectChips, dropPillLeft } = useMemo(() => {
    type EffectChipRaw = {
      id: string;
      kind: 'effect' | 'blend';
      effectKind?: EffectRegion['kind'];
      label: string;
      bx: number;
      bw: number;
      isSelected: boolean;
      testId: string;
      ariaLabel: string;
    };
    type DropChipRaw = {
      id: '__music_drop__';
      kind: 'drop';
      label: string;
      bx: number;
    };
    const raw: Array<EffectChipRaw | DropChipRaw> = [];

    for (const item of visibleEffectRegions) {
      if (item.bx + item.bw < 0 || item.bx > viewportSize.width) continue;
      raw.push({
        id: item.region.id,
        kind: 'effect',
        effectKind: item.region.kind,
        label: item.label,
        bx: item.bx,
        bw: item.bw,
        isSelected: selectedEffectRegionId === item.region.id,
        testId: `effect-bracket-${item.region.id}`,
        ariaLabel: `Select effect region ${item.label}`,
      });
    }

    for (const ov of crossTrackOverlaps) {
      if (!ov.region || effectRegionIdSet.has(ov.region.id)) continue;
      if (ov.bx + ov.bw < 0 || ov.bx > viewportSize.width) continue;
      const label = ov.label || 'Cross-track blend';
      raw.push({
        id: ov.region.id,
        kind: 'blend',
        label,
        bx: ov.bx,
        bw: ov.bw,
        isSelected: selectedBlendRegionId === ov.region.id,
        testId: `blend-bracket-${ov.region.id}`,
        ariaLabel: `Select blend region ${label}`,
      });
    }

    if (effectiveDropFrame !== null && !commentMode) {
      const dropSec = effectiveDropFrame / Math.max(1, dropFps);
      const dropVx = dropSec * zoomPxPerSec - scrollLeft;
      if (dropVx >= -24 && dropVx <= viewportSize.width + 24) {
        raw.push({
          id: '__music_drop__',
          kind: 'drop',
          label: `Drop · f${effectiveDropFrame}`,
          bx: dropVx,
        });
      }
    }

    raw.sort((a, b) => a.bx - b.bx);
    let minNextLeft = 4;
    const effectOut: Array<EffectChipRaw & { chipLeft: number }> = [];
    let resolvedDropLeft: number | null = null;

    for (const chip of raw) {
      const estW = Math.ceil(chip.label.length * 6.8) + 18;
      const desiredLeft =
        chip.kind === 'drop'
          ? Math.max(4, chip.bx - Math.round(estW / 2))
          : Math.max(4, chip.bx);
      const clampedLeft = Math.max(
        minNextLeft,
        Math.min(desiredLeft, Math.max(4, viewportSize.width - estW - 4)),
      );
      minNextLeft = clampedLeft + estW + 6;
      if (chip.kind === 'drop') {
        resolvedDropLeft = clampedLeft;
      } else {
        effectOut.push({ ...chip, chipLeft: clampedLeft });
      }
    }

    return { rulerEffectChips: effectOut, dropPillLeft: resolvedDropLeft };
  }, [
    visibleEffectRegions,
    crossTrackOverlaps,
    effectRegionIdSet,
    selectedEffectRegionId,
    selectedBlendRegionId,
    effectiveDropFrame,
    commentMode,
    dropFps,
    zoomPxPerSec,
    scrollLeft,
    viewportSize.width,
  ]);

  // Visible Shot Slots (clips with clip.slot): distinct unrendered sockets vs rendered take clips
  const visibleShotSlots = useMemo(() => {
    if (!activeProject) return [];
    const slug = activeProject.metadata.slug;
    const out: Array<{
      clip: TimelineClip;
      trackKind: TimelineTrackKind;
      x: number;
      y: number;
      w: number;
      h: number;
      titleLine: string;
      keyThumbUrl: string | null;
      statusInfo: { label: string; compactLabel: string; dotClass: string; progressPct: number | null };
      gateEntries: Array<{ key: string; chip: TimelineGateChipInfo }>;
      beatText: string | null;
      isReadyTake: boolean;
      isUnrenderedSocket: boolean;
      takeBadge: string | null;
      isHold: boolean;
    }> = [];

    for (const clip of visibleClips) {
      if (!clip.slot) continue;
      const lane = trackLayoutById.get(clip.trackId);
      if (!lane) continue;
      const x = clip.startSec * zoomPxPerSec - scrollLeft;
      const y = lane.y - scrollTop + 5;
      const w = Math.max(24, clip.durationSec * zoomPxPerSec);
      const h = lane.height - 10;
      if (y + h < rulerHeight || y > viewportSize.height) continue;

      const slot = clip.slot;
      const firstKey = getFirstSlotKey(slot);
      const keyThumbUrl = firstKey
        ? resolveSlotAssetThumbUrl(slug, firstKey.path, activeProject.mediaBin)
        : null;
      const statusInfo = formatTimelineSlotStatus(slot, clip);
      const gateEntries = Object.entries(slot.gateVerdicts ?? {}).map(([k, v]) => ({
        key: k,
        chip: classifyTimelineGateChip(v),
      }));
      const beatText =
        typeof slot.beatBar === 'number'
          ? `Bar ${slot.beatBar}`
          : typeof slot.beatSec === 'number'
            ? `${slot.beatSec.toFixed(1)}s`
            : null;
      const isHold = slot.status === 'hold';
      const selectedTake = slot.selectedTakeId
        ? (slot.takes ?? []).find((t) => t.id === slot.selectedTakeId) ?? null
        : null;
      const isReadyTake = Boolean(selectedTake);
      const isUnrenderedSocket = !isReadyTake;
      const takeBadge = selectedTake ? formatCompactTakeBadge(selectedTake) : null;

      out.push({
        clip,
        trackKind: lane.track.kind,
        x,
        y,
        w,
        h,
        titleLine: formatShotSlotTitleLine(slot.shotId, clip.name),
        keyThumbUrl,
        statusInfo,
        gateEntries,
        beatText,
        isReadyTake,
        isUnrenderedSocket,
        takeBadge,
        isHold,
      });
    }
    return out;
  }, [activeProject, visibleClips, trackLayoutById, zoomPxPerSec, scrollLeft, scrollTop, rulerHeight, viewportSize.height]);

  const clearSlotTriptychHover = useCallback(() => {
    if (slotHoverTimerRef.current) {
      clearTimeout(slotHoverTimerRef.current);
      slotHoverTimerRef.current = null;
    }
    setSlotTriptychHover(null);
  }, []);

  const scheduleSlotTriptychHover = useCallback(
    (clip: TimelineClip, clientX: number, clientY: number) => {
      if (slotHoverTimerRef.current) clearTimeout(slotHoverTimerRef.current);
      slotHoverTimerRef.current = setTimeout(() => {
        setSlotTriptychHover({ clip, clientX, clientY });
      }, 220);
    },
    [],
  );

  const openClipMediaContextMenu = useCallback(
    (clip: TimelineClip, clientX: number, clientY: number) => {
      const asset = clip.mediaId
        ? activeProject?.mediaBin.find((m) => m.id === clip.mediaId) ?? null
        : null;
      const libMatch = clip.mediaId
        ? libraryItems.find((i) => i.id === clip.mediaId) ?? null
        : null;
      const slotSelectedTake = clip.slot?.selectedTakeId
        ? (clip.slot.takes ?? []).find((t) => t.id === clip.slot?.selectedTakeId) ?? null
        : null;
      const relPath =
        libMatch?.relPath ??
        asset?.relPath ??
        slotSelectedTake?.path ??
        clip.slot?.guidePasses?.[0]?.path ??
        clip.overlay?.overlayDir ??
        null;
      const absPath = libMatch?.absPath ?? null;
      setClipContextMenu({
        clientX,
        clientY,
        target: {
          id: clip.id,
          name: clip.name,
          source: 'timeline',
          relPath,
          absPath,
          libraryDisplayPath: relPath,
          libraryItemId: libMatch?.id ?? asset?.id ?? null,
          appLink: clip.appLink ?? null,
        },
      });
    },
    [activeProject?.mediaBin, libraryItems],
  );

  const audioLane = useMemo(
    () => trackLayout.items.find((t) => t.track.kind === 'audio') ?? null,
    [trackLayout.items],
  );

  const snapSecToBeat = useCallback(
    (rawSec: number): number => {
      const clamped = Math.max(0, rawSec);
      if (beatTimesSec.length === 0) {
        return roundTime(Math.round(clamped * dropFps) / dropFps);
      }
      let best = beatTimesSec[0];
      let bestDist = Math.abs(clamped - best);
      for (const bt of beatTimesSec) {
        const d = Math.abs(clamped - bt);
        if (d < bestDist) {
          bestDist = d;
          best = bt;
        }
      }
      return best;
    },
    [beatTimesSec, dropFps],
  );

  const xToTime = useCallback(
    (stageX: number) => roundTime(Math.max(0, (stageX + scrollLeft) / zoomPxPerSec)),
    [scrollLeft, zoomPxPerSec],
  );

  const timeToViewportX = useCallback(
    (sec: number) => sec * zoomPxPerSec - scrollLeft,
    [scrollLeft, zoomPxPerSec],
  );

  const findTrackAtStageY = useCallback(
    (stageY: number): TimelineTrack | null => {
      const worldY = stageY + scrollTop;
      for (const item of trackLayout.items) {
        if (worldY >= item.y && worldY <= item.y + item.height) {
          return item.track;
        }
      }
      return null;
    },
    [scrollTop, trackLayout.items],
  );

  const scrubToPointer = useCallback(
    (stageX: number) => {
      setPlayheadSec(xToTime(stageX));
    },
    [setPlayheadSec, xToTime],
  );

  useEffect(() => {
    if (!isScrubbing) return;
    const handleUp = () => setIsScrubbing(false);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };
  }, [isScrubbing]);

  // Comment-mode ruler / track range drag tracking on window
  useEffect(() => {
    if (!commentRangeDrag) return;

    const handleMove = (ev: PointerEvent) => {
      const vp = viewportRef.current;
      if (!vp) return;
      const rect = vp.getBoundingClientRect();
      const localX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const curSec = xToTime(localX);
      const movedPx = Math.hypot(
        ev.clientX - commentRangeDrag.startClientX,
        ev.clientY - commentRangeDrag.startClientY,
      );
      setCommentRangeDrag((prev) =>
        prev
          ? {
              ...prev,
              curSec,
              movedPx: Math.max(prev.movedPx, movedPx),
            }
          : null,
      );
    };

    const handleUp = (ev: PointerEvent) => {
      const vp = viewportRef.current;
      const vpRect = vp?.getBoundingClientRect();
      const tIn = roundTime(Math.min(commentRangeDrag.startSec, commentRangeDrag.curSec));
      const tOut = roundTime(Math.max(commentRangeDrag.startSec, commentRangeDrag.curSec));
      const movedEnough = commentRangeDrag.movedPx >= 5 && tOut - tIn >= 0.05;

      if (movedEnough) {
        const existing = useStudioStore.getState().commentDraft;
        const lane = commentRangeDrag.trackId
          ? trackLayoutById.get(commentRangeDrag.trackId)
          : null;
        const leftPx = vpRect
          ? vpRect.left + Math.max(0, timeToViewportX(tIn))
          : ev.clientX;
        const rightPx = vpRect
          ? vpRect.left +
            Math.min(vpRect.width, Math.max(timeToViewportX(tIn) + 8, timeToViewportX(tOut)))
          : ev.clientX + 8;
        const topPx = vpRect
          ? vpRect.top + (lane ? Math.max(rulerHeight, lane.y - scrollTop) : 0)
          : ev.clientY;
        const bottomPx = vpRect
          ? vpRect.top +
            (lane ? Math.min(vpRect.height, lane.y - scrollTop + lane.height) : rulerHeight)
          : ev.clientY + rulerHeight;

        setPlayheadSec(tIn);
        setCommentDraft({
          tIn,
          tOut,
          trackId: commentRangeDrag.trackId,
          clipId: null,
          rect: existing?.rect ?? null,
          isPoint: existing?.isPoint ?? false,
          anchorClient: { x: rightPx, y: topPx },
          selectionClientRect: {
            left: leftPx,
            top: topPx,
            right: rightPx,
            bottom: bottomPx,
            width: Math.max(8, rightPx - leftPx),
            height: Math.max(16, bottomPx - topPx),
          },
          composerOpen: true,
        });
      } else {
        setPlayheadSec(commentRangeDrag.startSec);
      }
      setCommentRangeDrag(null);
    };

    const handleCancel = () => setCommentRangeDrag(null);
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
    };
  }, [
    commentRangeDrag,
    xToTime,
    timeToViewportX,
    trackLayoutById,
    scrollTop,
    rulerHeight,
    setPlayheadSec,
    setCommentDraft,
  ]);

  const fitDurationSec = useMemo(() => {
    if (!timeline) return 4;
    return Math.max(
      activeProject?.metadata.durationSec ?? 0,
      getTimelineDurationSec(timeline),
      4,
    );
  }, [timeline, activeProject?.metadata.durationSec]);

  const handleFitTimeline = useCallback(() => {
    const vpWidth = viewportRef.current?.clientWidth || viewportSize.width;
    const rawZoom = (Math.max(120, vpWidth) - 48) / Math.max(4, fitDurationSec);
    const clampedZoom = Math.max(
      MIN_ZOOM_PX_PER_SEC,
      Math.min(MAX_ZOOM_PX_PER_SEC, Math.round(rawZoom)),
    );
    setZoomPxPerSec(clampedZoom);
    setScrollLeft(0);
  }, [viewportSize.width, fitDurationSec, setZoomPxPerSec]);

  useEffect(() => {
    const onFitRequest = () => handleFitTimeline();
    window.addEventListener('vs:timeline-fit', onFitRequest);
    return () => window.removeEventListener('vs:timeline-fit', onFitRequest);
  }, [handleFitTimeline]);

  // Wheel scroll / Ctrl+Wheel zoom
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      setZoomPxPerSec(zoomPxPerSec * factor);
      return;
    }
    const maxScrollX = Math.max(0, contentWidthPx - viewportSize.width);
    const maxScrollY = Math.max(0, trackLayout.totalHeight - viewportSize.height);
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const delta = Math.abs(e.deltaX) > 0 ? e.deltaX : e.deltaY;
      setScrollLeft((prev) => Math.max(0, Math.min(maxScrollX, prev + delta)));
    } else {
      setScrollTop((prev) => {
        const next = Math.max(0, Math.min(maxScrollY, prev + e.deltaY));
        if (headerListRef.current) headerListRef.current.scrollTop = next;
        return next;
      });
    }
  };

  // Compatible tracks for active Library drag, OS file drag, or COD-3385 host drag
  const isHostDragOverTimeline = Boolean(hostDragState?.active);
  const compatibleTrackKinds = useMemo<Set<TimelineTrackKind>>(() => {
    if (draggingLibraryItem) {
      return new Set(getCompatibleTrackKinds(draggingLibraryItem));
    }
    if (externalDragActive || osFileDragActive || isHostDragOverTimeline) {
      return new Set<TimelineTrackKind>(['video', 'scene3d', 'overlay', 'audio']);
    }
    return new Set<TimelineTrackKind>();
  }, [draggingLibraryItem, externalDragActive, osFileDragActive, isHostDragOverTimeline]);

  const isLibraryDragActive = Boolean(
    draggingLibraryItem || externalDragActive || osFileDragActive || isHostDragOverTimeline,
  );

  const isTrackCompatibleForDrop = useCallback(
    (track: TimelineTrack): boolean => {
      if (track.locked || track.kind === 'caption') return false;
      if (compatibleTrackKinds.size === 0) return false;
      return compatibleTrackKinds.has(track.kind);
    },
    [compatibleTrackKinds],
  );

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    const types = Array.from(e.dataTransfer.types ?? []);
    const isOsFiles = types.includes('Files');
    const isLibDrag =
      types.includes(LIBRARY_DRAG_MIME) ||
      types.includes('application/x-studio-media-id') ||
      Boolean(draggingLibraryItem);
    if (!isLibDrag && !isOsFiles) return;

    if (isOsFiles) {
      if (!osFileDragActive) setOsFileDragActive(true);
    } else if (!externalDragActive) {
      setExternalDragActive(true);
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const rawSec = xToTime(localX);
    const snapped = timeline
      ? computeMagneticSnap(timeline, rawSec, draggingLibraryItem?.durationSec ?? 5, {
          playheadSec,
          enabled: true,
        }).snappedSec
      : rawSec;

    const hoveredTrack = findTrackAtStageY(localY);
    const compatible = Boolean(hoveredTrack && !hoveredTrack.locked && hoveredTrack.kind !== 'caption' && (isOsFiles || isTrackCompatibleForDrop(hoveredTrack)));

    e.preventDefault();
    e.dataTransfer.dropEffect = compatible ? 'copy' : 'none';

    setDropHover({
      trackId: hoveredTrack?.id ?? null,
      timeSec: roundTime(snapped),
      compatible,
    });
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const inside =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    if (!inside) {
      setDropHover(null);
      setExternalDragActive(false);
      setOsFileDragActive(false);
    }
  };

  const handleDropAsset = (e: React.DragEvent<HTMLDivElement>) => {
    const rawJson = e.dataTransfer.getData(LIBRARY_DRAG_MIME);
    const fallbackId = e.dataTransfer.getData('application/x-studio-media-id');
    const droppedFiles = e.dataTransfer.files;

    // Handle direct OS file drop onto timeline lane
    if (!rawJson && !fallbackId && !draggingLibraryItem && droppedFiles && droppedFiles.length > 0 && activeProject) {
      e.preventDefault();
      setDropHover(null);
      setExternalDragActive(false);
      setOsFileDragActive(false);
      const rect = e.currentTarget.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;
      const rawSec = xToTime(localX);
      const snappedSec = timeline
        ? computeMagneticSnap(timeline, rawSec, 5, {
            playheadSec,
            enabled: true,
          }).snappedSec
        : rawSec;
      const hoveredTrack = findTrackAtStageY(localY);
      const targetTrack =
        hoveredTrack && !hoveredTrack.locked && hoveredTrack.kind !== 'caption'
          ? hoveredTrack
          : tracks.find((t) => !t.locked && (t.kind === 'video' || t.kind === 'audio' || t.kind === 'overlay')) ?? null;
      void uploadMediaFilesWithFeedback(
        droppedFiles,
        targetTrack ? { trackId: targetTrack.id, startSec: roundTime(snappedSec) } : undefined,
      );
      return;
    }

    let payload: LibraryDragPayload | null = null;
    if (rawJson) {
      try {
        payload = JSON.parse(rawJson) as LibraryDragPayload;
      } catch {
        payload = null;
      }
    }
    if (!payload && draggingLibraryItem) {
      payload = draggingLibraryItem;
    }
    if (!payload && fallbackId) {
      const libMatch = libraryItems.find((i) => i.id === fallbackId);
      if (libMatch) {
        payload = {
          id: libMatch.id,
          kind: libMatch.kind,
          name: libMatch.name,
          relPath: libMatch.relPath,
          durationSec: libMatch.durationSec,
          width: libMatch.width,
          height: libMatch.height,
          sceneId: libMatch.sceneId,
          role: libMatch.role,
          mimeType: libMatch.mimeType,
        };
      } else {
        const asset = activeProject?.mediaBin.find((m) => m.id === fallbackId);
        if (asset) {
          payload = {
            id: asset.id,
            kind: asset.kind === 'html_scene' ? 'scene' : asset.kind,
            name: asset.name,
            relPath: asset.relPath,
            durationSec: asset.durationSec,
            width: asset.width,
            height: asset.height,
            sceneId: asset.sceneId,
            mimeType: asset.mimeType,
          };
        }
      }
    }

    setDropHover(null);
    setExternalDragActive(false);
    setOsFileDragActive(false);
    setDraggingLibraryItem(null);

    if (!payload || !activeProject) return;
    e.preventDefault();

    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const rawSec = xToTime(localX);
    const snappedSec = timeline
      ? computeMagneticSnap(timeline, rawSec, payload.durationSec ?? 5, {
          playheadSec,
          enabled: true,
        }).snappedSec
      : rawSec;

    const allowedKinds = new Set(getCompatibleTrackKinds(payload));
    const hoveredTrack = findTrackAtStageY(localY);
    const targetTrack =
      hoveredTrack && !hoveredTrack.locked && allowedKinds.has(hoveredTrack.kind)
        ? hoveredTrack
        : tracks.find((t) => !t.locked && allowedKinds.has(t.kind)) ?? null;

    if (!targetTrack) return;

    void dropLibraryItemToTimeline(payload, {
      trackId: targetTrack.id,
      startSec: roundTime(snappedSec),
    });
  };

  // Owner-only undo availability (never undoes agent ops)
  const canUndoOwnerOp = useMemo(
    () =>
      changeLog.some(
        (e) =>
          e.actor.kind === 'owner' &&
          !e.undoneAt &&
          !e.summary.startsWith('undo ') &&
          Array.isArray(e.inverseOps) &&
          e.inverseOps.length > 0,
      ),
    [changeLog],
  );

  const maxScrollX = Math.max(0, contentWidthPx - viewportSize.width);
  const playheadViewportX = timeToViewportX(playheadSec);

  // Adjacent cuts on same track (for 12px hover handle + active transition diamond; virtualized)
  const visibleCutPoints = useMemo<CutPointItem[]>(() => {
    const byTrack = new Map<string, TimelineClip[]>();
    for (const clip of visibleClips) {
      if (isClipGenerationActive(clip)) continue;
      const list = byTrack.get(clip.trackId) ?? [];
      list.push(clip);
      byTrack.set(clip.trackId, list);
    }

    const cuts: CutPointItem[] = [];
    for (const [trackId, trackClips] of byTrack.entries()) {
      const lane = trackLayoutById.get(trackId);
      if (!lane || lane.track.kind === 'caption') continue;
      const sorted = [...trackClips].sort((a, b) => a.startSec - b.startSec);
      for (let i = 0; i < sorted.length - 1; i += 1) {
        const left = sorted[i];
        const right = sorted[i + 1];
        const leftEnd = left.startSec + left.durationSec;
        if (Math.abs(right.startSec - leftEnd) > ADJACENT_CUT_TOLERANCE_SEC) continue;

        const vx = timeToViewportX(right.startSec);
        const vy = lane.y - scrollTop + lane.height / 2;
        if (
          vx < 4 ||
          vx > viewportSize.width - 4 ||
          vy < rulerHeight + 4 ||
          vy > viewportSize.height - 4
        ) {
          continue;
        }

        const tr = right.transitionIn ?? null;
        cuts.push({
          id: `${left.id}__${right.id}`,
          trackId,
          trackKind: lane.track.kind,
          leftClip: left,
          rightClip: right,
          timeSec: right.startSec,
          vx,
          vy,
          transition: tr && tr.durationSec > 0 ? tr : null,
        });
      }
    }
    return cuts;
  }, [visibleClips, trackLayoutById, timeToViewportX, scrollTop, rulerHeight, viewportSize.width, viewportSize.height]);

  const openReadOnlyCutPopover = useCallback(
    (cut: CutPointItem, anchorRect: { left: number; top: number; bottom: number; width: number }) => {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
      const popW = 240;
      const popH = 160;
      const left = Math.max(12, Math.min(vw - popW - 12, anchorRect.left + anchorRect.width / 2 - popW / 2));
      const top =
        anchorRect.top - popH - 8 >= 12
          ? anchorRect.top - popH - 8
          : Math.min(vh - popH - 12, anchorRect.bottom + 8);
      const existing = cut.transition;
      const shortLabel = (c: TimelineClip) =>
        c.slot?.shotId || c.name.match(/^(S\d{2,3})\b/i)?.[1]?.toUpperCase() || c.name;
      const leftShort = shortLabel(cut.leftClip);
      const rightShort = shortLabel(cut.rightClip);
      setOpenCutPopover({
        rightClipId: cut.rightClip.id,
        leftClipName: cut.leftClip.name,
        rightClipName: cut.rightClip.name,
        leftShort,
        rightShort,
        clientX: Math.round(left),
        clientY: Math.round(top),
        type: existing?.type ?? 'none',
        durationSec: existing ? Math.max(0.2, Math.min(2.0, Number(existing.durationSec.toFixed(1)))) : 0.5,
        direction: existing?.direction ?? 'left',
      });
    },
    [],
  );

  const handleOpenCutPopover = (
    cut: CutPointItem,
    e: React.MouseEvent<HTMLButtonElement>,
  ) => {
    e.stopPropagation();
    openReadOnlyCutPopover(cut, e.currentTarget.getBoundingClientRect());
  };

  // Allow Inspector "Transition in / out" rows to open the exact same read-only cut popover
  useEffect(() => {
    const onExternalOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<{ leftClipId?: string; rightClipId?: string }>).detail;
      if (!detail?.rightClipId) return;
      const cut = visibleCutPoints.find(
        (c) =>
          c.rightClip.id === detail.rightClipId &&
          (!detail.leftClipId || c.leftClip.id === detail.leftClipId),
      );
      if (cut) {
        const stageEl = viewportRef.current;
        const sr = stageEl?.getBoundingClientRect();
        const ax = (sr?.left ?? 400) + cut.vx;
        const ay = (sr?.top ?? 520) + cut.vy;
        openReadOnlyCutPopover(cut, { left: ax, top: ay - 14, bottom: ay + 14, width: 18 });
        return;
      }
      const rightClip = activeProject?.timeline.clips.find((c) => c.id === detail.rightClipId);
      const leftClip = detail.leftClipId
        ? activeProject?.timeline.clips.find((c) => c.id === detail.leftClipId)
        : null;
      if (rightClip) {
        askAboutTransition(
          rightClip.id,
          leftClip?.slot?.shotId || leftClip?.name || 'Start',
          rightClip.slot?.shotId || rightClip.name,
        );
      }
    };
    window.addEventListener('vs:open-cut-transition', onExternalOpen);
    return () => window.removeEventListener('vs:open-cut-transition', onExternalOpen);
  }, [visibleCutPoints, openReadOnlyCutPopover, activeProject, askAboutTransition]);

  // Active 12% accent comment selection band
  const activeCommentBand = useMemo(() => {
    if (commentRangeDrag && commentRangeDrag.movedPx >= 5) {
      const tIn = Math.min(commentRangeDrag.startSec, commentRangeDrag.curSec);
      const tOut = Math.max(commentRangeDrag.startSec, commentRangeDrag.curSec);
      return { tIn, tOut, trackId: commentRangeDrag.trackId };
    }
    if (
      commentDraft &&
      (commentDraft.tOut - commentDraft.tIn > 0.02 || commentDraft.clipId || commentDraft.trackId)
    ) {
      return {
        tIn: commentDraft.tIn,
        tOut: Math.max(commentDraft.tIn, commentDraft.tOut),
        trackId: commentDraft.trackId ?? null,
      };
    }
    return null;
  }, [commentRangeDrag, commentDraft]);

  // Hovered ruler/frame comment 8% accent range band
  const hoveredCommentBand = useMemo(() => {
    const targetId = hoveredCommentId ?? openThreadCommentId;
    if (!targetId) return null;
    const comment = comments.find((c) => c.id === targetId);
    if (!comment || comment.status === 'resolved') return null;
    const range = getCommentTimeRange(comment, commentMetaById[comment.id], clips);
    return {
      tIn: range.tIn,
      tOut: range.tOut,
      trackId: range.trackId ?? null,
    };
  }, [hoveredCommentId, openThreadCommentId, comments, commentMetaById, clips]);

  // Visible Live Generation Boxes (active non-done boxes + 240ms completing crossfade)
  const visibleGenerationBoxes = useMemo(() => {
    if (!activeProject) return [];
    const renderNodes = studioConfig?.renderNodes ?? [];
    const slug = activeProject.metadata.slug;
    const out: Array<{
      clip: TimelineClip;
      trackKind: TimelineTrackKind;
      x: number;
      y: number;
      w: number;
      h: number;
      display: GenerationBoxDisplay;
      liveThumbUrl: string | null;
      isCompleting: boolean;
    }> = [];

    for (const clip of visibleClips) {
      if (clip.slot) continue;
      const isCompleting = Boolean(completingGenerationClips[clip.id]);
      if (!isClipGenerationActive(clip) && !isCompleting) continue;
      const lane = trackLayoutById.get(clip.trackId);
      if (!lane) continue;
      const display = buildGenerationBoxDisplay(clip, engines, renderNodes);
      if (!display) continue;

      const x = timeToViewportX(clip.startSec);
      const y = lane.y - scrollTop + 5;
      const w = Math.max(18, clip.durationSec * zoomPxPerSec);
      const h = lane.height - 10;
      if (y + h < rulerHeight || y > viewportSize.height) continue;

      const cachedThumb = generationThumbCache[clip.id]?.url ?? null;
      const resolvedThumb =
        cachedThumb ?? resolveGenerationThumbUrl(slug, clip, activeProject.mediaBin);

      out.push({
        clip,
        trackKind: lane.track.kind,
        x,
        y,
        w,
        h,
        display,
        liveThumbUrl: display.canShowLiveThumb ? resolvedThumb : null,
        isCompleting,
      });
    }
    return out;
  }, [
    activeProject,
    visibleClips,
    completingGenerationClips,
    trackLayoutById,
    engines,
    studioConfig?.renderNodes,
    timeToViewportX,
    scrollTop,
    rulerHeight,
    zoomPxPerSec,
    viewportSize.height,
    generationThumbCache,
  ]);

  // Range-only refs as 6px square markers on Timeline ruler
  const rulerRangeRefMarkers = useMemo(() => {
    if (!activeProject) return [];
    const slug = activeProject.metadata.slug;
    const frameIndexing =
      activeProject.metadata.frameIndexing ?? studioConfig?.project ?? null;
    const markers: Array<{ item: ResolvedClipRefItem; vx: number; clipId: string }> = [];
    const seen = new Set<string>();
    for (const clip of clips) {
      const rawRefs = [...(clip.refs ?? []), ...(clip.generation?.refs ?? [])];
      if (rawRefs.length === 0) continue;
      const resolved = resolveClipReferences({
        projectSlug: slug,
        clip,
        refs: rawRefs,
        mediaBin: activeProject.mediaBin,
        frameIndexing,
        lintIssues,
      });
      for (const item of resolved) {
        if (!item.isRangeOnly || item.rangeTIn === undefined) continue;
        if (seen.has(item.ref.id)) continue;
        seen.add(item.ref.id);
        const vx = timeToViewportX(item.rangeTIn);
        if (vx < -12 || vx > viewportSize.width + 12) continue;
        markers.push({ item, vx, clipId: clip.id });
      }
    }
    return markers;
  }, [
    activeProject,
    clips,
    studioConfig?.project,
    lintIssues,
    timeToViewportX,
    viewportSize.width,
  ]);

  // Visible 6px ruler pins (hidden for Resolved comments)
  const rulerCommentPins = useMemo(() => {
    const items: Array<{
      id: string;
      vx: number;
      displayState: ReturnType<typeof getCommentDisplayState>;
      label: string;
    }> = [];
    for (const comment of comments) {
      if (comment.status === 'resolved') continue;
      const range = getCommentTimeRange(comment, commentMetaById[comment.id], clips);
      const vx = timeToViewportX(range.tIn);
      if (vx < -12 || vx > viewportSize.width + 12) continue;
      const displayState = getCommentDisplayState(comment, sentCommentIds);
      items.push({
        id: comment.id,
        vx,
        displayState,
        label: `Comment (${getCommentDisplayLabel(displayState)}): ${truncateReplyBubble(comment.text, 80)}`,
      });
    }
    return items;
  }, [
    comments,
    commentMetaById,
    clips,
    timeToViewportX,
    viewportSize.width,
    sentCommentIds,
  ]);

  return (
    <section
      tabIndex={0}
      data-agent-id="timeline"
      className="vs-panel vs-timeline-focusable flex h-full flex-col overflow-hidden select-none"
      aria-label="Multi-track timeline"
    >
      {/* Top Timeline Toolbar (Read-Only: Split / Delete / Snap / Ripple removed) */}
      <div
        data-agent-id="timeline-toolbar"
        className="flex flex-wrap items-center justify-between gap-2 px-3 py-1"
        style={{
          borderBottom: '1px solid var(--vs-border-subtle)',
          background: 'var(--vs-titlebar-bg)',
        }}
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            disabled={!canUndoOwnerOp}
            data-testid="timeline-owner-undo"
            aria-label="Undo your last edit (Ctrl/Cmd+Z)"
            title="Undo your last edit (Ctrl/Cmd+Z)"
            onClick={() => void undoOwnerOp()}
          >
            <IconArrowBackUp size={14} stroke={1.75} />
          </button>
          <span
            className="vs-mono rounded px-2 py-0.5 text-[12px]"
            style={{
              background: 'var(--vs-bg)',
              border: '1px solid var(--vs-border-subtle)',
            }}
          >
            {formatTimecode(playheadSec, fps)}
          </span>
          <span
            className="vs-status pl-2 text-[11px]"
            data-testid="timeline-music-lock-status"
            data-music-lock-state={musicLockIndicator.state}
          >
            <span
              className={`vs-status-dot ${musicLockIndicator.dotClass}`}
              aria-hidden="true"
            />
            <span className="vs-muted">{musicLockIndicator.label}</span>
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Zoom out timeline"
            title="Zoom out"
            onClick={() => setZoomPxPerSec(zoomPxPerSec / 1.25)}
          >
            <IconZoomOut size={14} stroke={1.75} />
          </button>
          <input
            type="range"
            min={MIN_ZOOM_PX_PER_SEC}
            max={MAX_ZOOM_PX_PER_SEC}
            step={5}
            value={zoomPxPerSec}
            aria-label="Timeline zoom"
            className="w-20 cursor-pointer"
            onChange={(e) => setZoomPxPerSec(Number(e.target.value))}
          />
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Zoom in timeline"
            title="Zoom in"
            onClick={() => setZoomPxPerSec(zoomPxPerSec * 1.25)}
          >
            <IconZoomIn size={14} stroke={1.75} />
          </button>
          <button
            type="button"
            data-testid="timeline-zoom-fit"
            className="vs-btn vs-btn-ghost"
            style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
            aria-label="Fit timeline to view (Shift+Z)"
            title="Fit timeline to view (Shift+Z)"
            onClick={handleFitTimeline}
          >
            Fit
          </button>
        </div>
      </div>

      {/* Main Split: Track Headers (left) + Konva 60fps Canvas Stage (right) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Track Header Column */}
        <div
          data-agent-id="timeline-tracks"
          className="flex shrink-0 flex-col overflow-hidden"
          style={{
            width: `${TRACK_HEADER_WIDTH}px`,
            borderRight: '1px solid var(--vs-border-subtle)',
            background: 'var(--vs-bg)',
          }}
        >
          {/* Ruler corner */}
          <div
            className="vs-muted flex shrink-0 flex-col justify-between text-[11px] font-medium"
            style={{
              height: `${rulerHeight}px`,
              borderBottom: '1px solid var(--vs-border-subtle)',
              background: 'var(--vs-timeline-ruler-bg)',
            }}
          >
            <div
              className="flex items-center justify-between px-2.5"
              style={{ height: `${RULER_HEIGHT}px` }}
            >
              <span>Tracks ({tracks.length})</span>
              <span className="vs-mono">{fps} fps</span>
            </div>
            {hasRulerEffectBand && (
              <div
                className="flex items-center px-2.5 text-[11px]"
                style={{
                  height: `${EFFECT_RULER_BAND_HEIGHT}px`,
                  borderTop: '1px solid var(--vs-border-subtle)',
                }}
              >
                <span>{hasEffectOrBlendRegions ? 'Effects' : 'Markers'}</span>
              </div>
            )}
          </div>

          {/* Synchronized Track List */}
          <div ref={headerListRef} className="flex-1 overflow-hidden">
            {trackLayout.items.map(({ track, height }) => {
              const colors = palette.tracks[track.kind];
              const compatible = isLibraryDragActive && isTrackCompatibleForDrop(track);
              const isOver = compatible && dropHover?.trackId === track.id;
              const dropState = isOver ? 'over' : compatible ? 'ready' : undefined;

              return (
                <div
                  key={track.id}
                  data-track-id={track.id}
                  data-agent-id={`track:${track.id}`}
                  data-track-kind={track.kind}
                  data-track-drop-state={dropState}
                  className="vs-track-header-row flex items-center justify-between gap-1 px-2"
                  style={{
                    height: `${height}px`,
                    borderBottom: '1px solid var(--vs-border-subtle)',
                    borderLeft: `3px solid ${isOver ? 'var(--vs-accent)' : colors.stroke}`,
                    opacity: track.visible ? 1 : 0.55,
                  }}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span style={{ color: colors.stroke }}>
                      {getTrackIcon(track.kind)}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-[12px] font-medium" title={track.name}>
                        {track.name}
                      </div>
                      <div className="vs-muted text-[11px]">
                        {getTrackKindLabel(track.kind)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {isVisualBlendTrackKind(track.kind) &&
                      (trackHasCurvesSet.has(track.id) ||
                        Boolean(showOpacityCurvesByTrack[track.id])) && (
                        <button
                          type="button"
                          data-testid={`track-curves-toggle-${track.id}`}
                          className={`vs-curves-btn${showOpacityCurvesByTrack[track.id] ? ' is-active' : ''}`}
                          aria-pressed={Boolean(showOpacityCurvesByTrack[track.id])}
                          aria-label={`Toggle opacity curves for ${track.name}`}
                          title="Opacity curves"
                          onClick={() => toggleTrackCurves(track.id)}
                        >
                          <IconActivity size={14} stroke={1.75} />
                        </button>
                      )}
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-icon"
                      style={{
                        height: '24px',
                        width: '24px',
                        minWidth: '24px',
                        color: track.visible ? 'inherit' : 'var(--vs-warning)',
                      }}
                      aria-pressed={!track.visible}
                      aria-label={track.visible ? `Hide ${track.name}` : `Show ${track.name}`}
                      title={track.visible ? `Hide ${track.name}` : `Show ${track.name}`}
                      onClick={() => toggleTrackVisible(track.id)}
                    >
                      {track.visible ? (
                        <IconEye size={14} stroke={1.75} />
                      ) : (
                        <IconEyeOff size={14} stroke={1.75} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-icon"
                      style={{
                        height: '24px',
                        width: '24px',
                        minWidth: '24px',
                        color: track.muted ? 'var(--vs-danger)' : 'inherit',
                      }}
                      aria-pressed={track.muted}
                      aria-label={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
                      title={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
                      onClick={() => toggleTrackMute(track.id)}
                    >
                      {track.muted ? (
                        <IconVolumeOff size={14} stroke={1.75} />
                      ) : (
                        <IconVolume size={14} stroke={1.75} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-icon"
                      style={{
                        height: '24px',
                        width: '24px',
                        minWidth: '24px',
                        color: track.locked ? 'var(--vs-accent)' : 'inherit',
                      }}
                      aria-pressed={track.locked}
                      aria-label={
                        track.locked
                          ? `Unlock ${track.name}: allow agent changes`
                          : `Lock ${track.name}: the agent won't change it`
                      }
                      title={
                        track.locked
                          ? `Unlock ${track.name}: allow agent changes`
                          : `Lock ${track.name}: the agent won't change it`
                      }
                      onClick={() => askAboutTrackLock(track.id, track.name, track.locked)}
                    >
                      {track.locked ? (
                        <IconLock size={14} stroke={1.75} />
                      ) : (
                        <IconLockOpen size={14} stroke={1.75} />
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Konva Canvas Stage Container */}
        <div
          ref={viewportRef}
          data-testid="timeline-stage-viewport"
          data-agent-id="timeline-stage"
          data-drop-active={isLibraryDragActive ? 'true' : undefined}
          data-drop-track-id={dropHover?.compatible ? dropHover.trackId ?? undefined : undefined}
          data-curves-active={
            Object.values(showOpacityCurvesByTrack).some(Boolean) ? 'true' : 'false'
          }
          className="relative min-w-0 flex-1 overflow-hidden"
          style={{
            background: palette.bg,
            cursor: commentMode ? 'crosshair' : undefined,
          }}
          onWheel={handleWheel}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDropAsset}
        >
          <KonvaStage
            ref={stageRef}
            width={viewportSize.width}
            height={viewportSize.height}
            onMouseDown={(e: KonvaEventObject<MouseEvent>) => {
              const stage = e.target.getStage();
              const pos = stage?.getPointerPosition();
              if (!pos) return;

              if (commentMode) {
                if (pos.y <= rulerHeight) {
                  const startSec = xToTime(pos.x);
                  setCommentRangeDrag({
                    startSec,
                    curSec: startSec,
                    trackId: null,
                    startClientX: e.evt.clientX,
                    startClientY: e.evt.clientY,
                    movedPx: 0,
                  });
                  return;
                }
                if (e.target === stage || e.target.name() === 'lane-bg') {
                  const startSec = xToTime(pos.x);
                  const laneTrack = findTrackAtStageY(pos.y);
                  setCommentRangeDrag({
                    startSec,
                    curSec: startSec,
                    trackId: laneTrack?.id ?? null,
                    startClientX: e.evt.clientX,
                    startClientY: e.evt.clientY,
                    movedPx: 0,
                  });
                  return;
                }
              }

              // Clicking on ruler or empty background starts playhead scrub
              if (pos.y <= rulerHeight || e.target === stage || e.target.name() === 'lane-bg') {
                setIsScrubbing(true);
                scrubToPointer(pos.x);
                if (e.target.name() === 'lane-bg') {
                  setSelectedClipId(null);
                }
              }
            }}
            onMouseMove={(e: KonvaEventObject<MouseEvent>) => {
              if (!isScrubbing) return;
              const pos = e.target.getStage()?.getPointerPosition();
              if (pos) scrubToPointer(pos.x);
            }}
            onMouseUp={() => {
              if (isScrubbing) setIsScrubbing(false);
            }}
          >
            {/* Layer 1: Track Lanes, Library Drop Highlights (ready/over) & Gridlines */}
            <KonvaLayer listening>
              {trackLayout.items.map(({ track, y, height }, idx) => {
                const compatible = isLibraryDragActive && isTrackCompatibleForDrop(track);
                const isOver = compatible && dropHover?.trackId === track.id;
                return (
                  <KonvaGroup key={track.id} y={y - scrollTop}>
                    <KonvaRect
                      name="lane-bg"
                      x={0}
                      y={0}
                      width={viewportSize.width}
                      height={height}
                      fill={idx % 2 === 0 ? palette.laneA : palette.laneB}
                      opacity={track.visible ? 1 : 0.5}
                    />
                    {compatible && (
                      <>
                        <KonvaRect
                          x={0}
                          y={1}
                          width={viewportSize.width}
                          height={Math.max(1, height - 2)}
                          fill={palette.surfaceHover}
                          opacity={isOver ? 0.9 : 0.4}
                          listening={false}
                        />
                        <KonvaRect
                          x={1}
                          y={1}
                          width={Math.max(1, viewportSize.width - 2)}
                          height={Math.max(1, height - 2)}
                          fill="transparent"
                          stroke={isOver ? palette.accent : palette.borderDefault}
                          strokeWidth={1}
                          opacity={isOver ? 0.85 : 0.65}
                          dash={isOver ? undefined : [6, 4]}
                          listening={false}
                        />
                      </>
                    )}
                    <KonvaLine
                      points={[0, height, viewportSize.width, height]}
                      stroke={palette.border}
                      strokeWidth={1}
                      listening={false}
                    />
                  </KonvaGroup>
                );
              })}

              {/* Gridlines */}
              {visibleTicks.map((sec) => {
                const vx = timeToViewportX(sec);
                return (
                  <KonvaLine
                    key={`grid-${sec}`}
                    points={[vx, rulerHeight, vx, viewportSize.height]}
                    stroke={palette.grid}
                    strokeWidth={1}
                    listening={false}
                  />
                );
              })}

              {/* Subtle Beat-Grid Ticks on Audio Track */}
              {audioLane &&
                visibleBeatTicks.map((beatSec, idx) => {
                  const bx = timeToViewportX(beatSec);
                  const by = audioLane.y - scrollTop;
                  return (
                    <KonvaLine
                      key={`beat-${idx}-${beatSec}`}
                      points={[bx, by + 2, bx, by + audioLane.height - 2]}
                      stroke={palette.tracks.audio.stroke}
                      strokeWidth={1}
                      opacity={0.28}
                      listening={false}
                    />
                  );
                })}

              {/* Non-Colliding Between-Lanes Effect & Blend Brackets (strictly in lane gaps, behind clip bodies) */}
              {!commentMode &&
                visibleEffectRegions.map((item) => {
                  const isSelected = selectedEffectRegionId === item.region.id;
                  const bx1 = Math.max(-2, item.bx);
                  const bx2 = Math.min(viewportSize.width + 2, item.bx + item.bw);
                  if (bx2 <= bx1) return null;
                  const strokeColor = palette.accent;
                  const strokeWidth = isSelected ? 2 : 1.5;
                  const opacity = isSelected ? 0.95 : 0.78;
                  const topY = item.topCapY;
                  const botY = item.botCapY;
                  return (
                    <KonvaGroup key={`fx-gap-${item.region.id}`} listening={false}>
                      {/* Top lane-gap cap */}
                      {topY >= rulerHeight - 2 && topY <= viewportSize.height && (
                        <>
                          <KonvaLine
                            points={[bx1, topY + 1, bx2, topY + 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx1, topY + 1, bx1, topY + 4.5]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx2, topY + 1, bx2, topY + 4.5]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                        </>
                      )}
                      {/* Inter-lane gap seams + gap-only vertical ticks (never crossing clip bodies/text) */}
                      {item.gapSeams.map((seamY, idx) =>
                        seamY >= rulerHeight && seamY <= viewportSize.height ? (
                          <React.Fragment key={`fx-seam-${item.region.id}-${idx}`}>
                            <KonvaLine
                              points={[bx1, seamY, bx2, seamY]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx1, seamY - 4, bx1, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx2, seamY - 4, bx2, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                          </React.Fragment>
                        ) : null,
                      )}
                      {/* Bottom lane-gap cap */}
                      {botY >= rulerHeight && botY <= viewportSize.height + 2 && (
                        <>
                          <KonvaLine
                            points={[bx1, botY - 1, bx2, botY - 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx1, botY - 4.5, bx1, botY - 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx2, botY - 4.5, bx2, botY - 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                        </>
                      )}
                    </KonvaGroup>
                  );
                })}

              {!commentMode &&
                crossTrackOverlaps.map((ov) => {
                  if (ov.region && effectRegionIdSet.has(ov.region.id)) return null;
                  const bx1 = Math.max(-2, ov.bx);
                  const bx2 = Math.min(viewportSize.width + 2, ov.bx + ov.bw);
                  if (bx2 <= bx1) return null;
                  const hasRegion = Boolean(ov.region);
                  const isSelected = Boolean(ov.region && selectedBlendRegionId === ov.region.id);
                  const strokeColor = hasRegion ? palette.accent : palette.borderDefault;
                  const strokeWidth = isSelected ? 2 : hasRegion ? 1.5 : 1;
                  const opacity = isSelected ? 0.95 : hasRegion ? 0.72 : 0.45;
                  return (
                    <KonvaGroup key={`ov-gap-${ov.id}`} listening={false}>
                      {ov.gapSeams.map((seamY, idx) =>
                        seamY >= rulerHeight && seamY <= viewportSize.height ? (
                          <React.Fragment key={`ov-seam-${ov.id}-${idx}`}>
                            <KonvaLine
                              points={[bx1, seamY, bx2, seamY]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx1, seamY - 4, bx1, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx2, seamY - 4, bx2, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                          </React.Fragment>
                        ) : null,
                      )}
                    </KonvaGroup>
                  );
                })}
            </KonvaLayer>

            {/* Layer 2: Read-Only Virtualized Clips, Waveforms, Transitions & 1.2s Ops Fade */}
            <KonvaLayer>
              {/* Caption Cue Blocks on Caption Lane */}
              {captionLane &&
                activeCaptionCues.map((cue) => {
                  const x = timeToViewportX(cue.startSec);
                  const w = Math.max(12, (cue.endSec - cue.startSec) * zoomPxPerSec);
                  const y = captionLane.y - scrollTop + 6;
                  const h = captionLane.height - 12;
                  const colors = palette.tracks.caption;
                  return (
                    <KonvaGroup
                      key={cue.id}
                      x={x}
                      y={y}
                      onClick={() => setPlayheadSec(cue.startSec + 0.05)}
                    >
                      <KonvaRect
                        width={w}
                        height={h}
                        cornerRadius={5}
                        fill={colors.fill}
                        stroke={colors.stroke}
                        strokeWidth={1}
                      />
                      <KonvaText
                        x={6}
                        y={Math.max(4, (h - 12) / 2)}
                        width={Math.max(8, w - 12)}
                        text={cue.text}
                        fontSize={11}
                        fill={palette.clipFg}
                        ellipsis
                        wrap="none"
                        listening={false}
                      />
                    </KonvaGroup>
                  );
                })}

              {/* Strictly Read-Only Timeline Clips (no drag, no edge trim, no keyframe drag; selected rendered last for crisp outer ring) */}
              {[
                ...visibleClips.filter((c) => c.id !== selectedClipId),
                ...visibleClips.filter((c) => c.id === selectedClipId),
              ].map((clip: TimelineClip) => {
                // Active generation boxes & Shot Slots render as calm DOM overlays
                if (isClipGenerationActive(clip) || clip.slot) return null;
                const lane = trackLayoutById.get(clip.trackId);
                if (!lane) return null;

                const x = timeToViewportX(clip.startSec);
                const y = lane.y - scrollTop + 5;
                const w = Math.max(18, clip.durationSec * zoomPxPerSec);
                const h = lane.height - 10;
                const isSelected = clip.id === selectedClipId;
                const colors = palette.tracks[lane.track.kind];
                const peaks = clip.mediaId ? mediaWaveforms[clip.mediaId] : undefined;
                const shotDisplay = resolveShotCardDisplay(
                  clip.shotCard,
                  clip.generation,
                  studioConfig?.gates ?? [],
                );

                const changedAt = recentChangedClipIds[clip.id];
                const fadeElapsed = changedAt !== undefined ? fadeNowMs - changedAt : Infinity;
                const opsFadeAlpha =
                  fadeElapsed >= 0 && fadeElapsed < OPS_FADE_DURATION_MS
                    ? Math.max(0, 1 - fadeElapsed / OPS_FADE_DURATION_MS)
                    : 0;

                return (
                  <KonvaGroup
                    key={clip.id}
                    x={x}
                    y={y}
                    draggable={false}
                    onMouseEnter={(e: KonvaEventObject<MouseEvent>) => {
                      if (shotDisplay) {
                        scheduleShotHover(clip, shotDisplay, e.evt.clientX, e.evt.clientY);
                      }
                    }}
                    onMouseLeave={() => {
                      if (shotDisplay) clearShotHover();
                    }}
                    onContextMenu={(e: KonvaEventObject<PointerEvent>) => {
                      e.evt.preventDefault();
                      e.cancelBubble = true;
                      setSelectedClipId(clip.id);
                      openClipMediaContextMenu(clip, e.evt.clientX, e.evt.clientY);
                    }}
                    onDblClick={(e: KonvaEventObject<MouseEvent>) => {
                      e.cancelBubble = true;
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (clip.appLink) {
                        void openLinkedAudioClip(clip.id);
                        return;
                      }
                      setPlayheadSec(clip.startSec);
                    }}
                    onMouseDown={(e: KonvaEventObject<MouseEvent>) => {
                      clearShotHover();
                      e.cancelBubble = true;
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const existing = useStudioStore.getState().commentDraft;
                        const vpRect = viewportRef.current?.getBoundingClientRect();
                        const leftPx = vpRect
                          ? vpRect.left + Math.max(0, x)
                          : e.evt.clientX;
                        const rightPx = vpRect
                          ? vpRect.left + Math.min(vpRect.width, x + w)
                          : e.evt.clientX + 16;
                        const topPx = vpRect
                          ? vpRect.top + Math.max(rulerHeight, y)
                          : e.evt.clientY;
                        const bottomPx = vpRect
                          ? vpRect.top + Math.min(vpRect.height, y + h)
                          : e.evt.clientY + h;

                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: existing?.rect ?? null,
                          isPoint: existing?.isPoint ?? false,
                          anchorClient: { x: rightPx, y: topPx },
                          selectionClientRect: {
                            left: leftPx,
                            top: topPx,
                            right: rightPx,
                            bottom: bottomPx,
                            width: Math.max(16, rightPx - leftPx),
                            height: Math.max(16, bottomPx - topPx),
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                  >
                    {/* Clip Body */}
                    <KonvaRect
                      width={w}
                      height={h}
                      cornerRadius={6}
                      fill={isSelected ? colors.selectedFill : colors.fill}
                      stroke={colors.stroke}
                      strokeWidth={1}
                      opacity={lane.track.muted || clip.muted ? 0.55 : 1}
                    />

                    {/* Selected Clip Ring: 2px --ct-bg gap + 2px --ct-accent outer stroke (pops on every track hue) */}
                    {isSelected && (
                      <>
                        <KonvaRect
                          x={-1}
                          y={-1}
                          width={w + 2}
                          height={h + 2}
                          cornerRadius={7}
                          stroke={palette.bg}
                          strokeWidth={2}
                          listening={false}
                        />
                        <KonvaRect
                          x={-3}
                          y={-3}
                          width={w + 6}
                          height={h + 6}
                          cornerRadius={9}
                          stroke={palette.accent}
                          strokeWidth={2}
                          listening={false}
                        />
                      </>
                    )}

                    {/* 1.2s --ct-accent outline fade on ops_applied SSE */}
                    {opsFadeAlpha > 0 && (
                      <KonvaRect
                        x={-1}
                        y={-1}
                        width={w + 2}
                        height={h + 2}
                        cornerRadius={7}
                        stroke={palette.accent}
                        strokeWidth={2}
                        opacity={opsFadeAlpha}
                        listening={false}
                      />
                    )}

                    {/* Top color accent bar */}
                    {w > 4 && (
                      <KonvaRect
                        x={1}
                        y={1}
                        width={Math.max(1, w - 2)}
                        height={3}
                        cornerRadius={[5, 5, 0, 0]}
                        fill={colors.stroke}
                        listening={false}
                      />
                    )}

                    {/* Transition In Wedge */}
                    {clip.transitionIn && clip.transitionIn.durationSec > 0 && (
                      <KonvaLine
                        points={[
                          0,
                          h,
                          Math.min(w * 0.45, clip.transitionIn.durationSec * zoomPxPerSec),
                          4,
                          0,
                          4,
                        ]}
                        closed
                        fill={colors.stroke}
                        opacity={0.35}
                        listening={false}
                      />
                    )}

                    {/* Transition Out Wedge */}
                    {clip.transitionOut && clip.transitionOut.durationSec > 0 && (
                      <KonvaLine
                        points={[
                          w,
                          h,
                          Math.max(
                            w * 0.55,
                            w - clip.transitionOut.durationSec * zoomPxPerSec,
                          ),
                          4,
                          w,
                          4,
                        ]}
                        closed
                        fill={colors.stroke}
                        opacity={0.35}
                        listening={false}
                      />
                    )}

                    {/* Audio Waveform Mini-Bars (strictly below top header strip on audio tracks) */}
                    {(lane.track.kind === 'audio' || peaks) &&
                      w > 28 &&
                      (() => {
                        const isAudio = lane.track.kind === 'audio';
                        const waveTop = isAudio ? Math.min(22, Math.floor(h * 0.5)) : h - 18;
                        const waveAreaH = isAudio ? Math.max(8, h - waveTop - 3) : 14;
                        return (
                          <KonvaGroup y={waveTop} listening={false}>
                            {Array.from({ length: Math.min(48, Math.floor((w - 14) / 4)) }).map(
                              (_, barIdx, arr) => {
                                const ratio = barIdx / Math.max(1, arr.length - 1);
                                const amp =
                                  peaks && peaks.length > 0
                                    ? peaks[
                                        Math.min(peaks.length - 1, Math.floor(ratio * peaks.length))
                                      ]
                                    : 0.25 + 0.55 * Math.abs(Math.sin(barIdx * 0.9 + clip.startSec));
                                const barH = Math.max(2, amp * waveAreaH);
                                return (
                                  <KonvaRect
                                    key={barIdx}
                                    x={7 + barIdx * 4}
                                    y={waveAreaH - barH}
                                    width={2}
                                    height={barH}
                                    fill={colors.stroke}
                                    opacity={0.58}
                                  />
                                );
                              },
                            )}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Audio Ducking Volume Keyframe Curve (strictly inside lower waveform region below top header strip) */}
                    {lane.track.kind === 'audio' &&
                      (() => {
                        const volKfs = clip.keyframes
                          .filter(
                            (k): k is Extract<TimelineClip['keyframes'][number], { property: 'volume' }> =>
                              k.property === 'volume',
                          )
                          .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
                        const hasDuck = Boolean(clip.ducking?.enabled);
                        if (volKfs.length === 0 && !hasDuck) return null;
                        if (w < 24) return null;

                        const headerBottom = Math.min(20, Math.floor(h * 0.46));
                        const topPad = headerBottom + 4;
                        const botPad = 4;
                        const curveH = Math.max(6, h - topPad - botPad);
                        const yForVol = (val: number) =>
                          topPad + (1 - Math.max(0, Math.min(1.5, val)) / 1.5) * curveH;
                        const pts: number[] = [];
                        if (volKfs.length > 0) {
                          pts.push(4, yForVol(volKfs[0].value));
                          for (const kf of volKfs) {
                            const kx = Math.max(4, Math.min(w - 4, kf.timeOffsetSec * zoomPxPerSec));
                            pts.push(kx, yForVol(kf.value));
                          }
                          pts.push(Math.max(4, w - 4), yForVol(volKfs[volKfs.length - 1].value));
                        } else {
                          const duckedVal = Math.max(
                            0.15,
                            Math.min(0.8, Math.pow(10, (clip.ducking?.targetDb ?? -14) / 20)),
                          );
                          const normalY = yForVol(clip.volume ?? 1);
                          const duckY = yForVol(duckedVal);
                          pts.push(4, normalY, w * 0.2, normalY, w * 0.25, duckY, w * 0.75, duckY, w * 0.8, normalY, w - 4, normalY);
                        }
                        return (
                          <KonvaGroup listening={false}>
                            <KonvaLine
                              points={pts}
                              stroke={palette.tracks.audio.stroke}
                              strokeWidth={1.35}
                              opacity={0.95}
                              listening={false}
                            />
                            {volKfs.map((kf) => {
                              const kx = Math.max(6, Math.min(w - 6, kf.timeOffsetSec * zoomPxPerSec));
                              return (
                                <KonvaPolygon
                                  key={`vol-kf-${kf.id}`}
                                  x={kx}
                                  y={yForVol(kf.value)}
                                  sides={4}
                                  radius={3}
                                  fill={palette.tracks.audio.stroke}
                                  stroke={palette.bg}
                                  strokeWidth={1}
                                  listening={false}
                                />
                              );
                            })}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Audio Clip Top Header Strip Backplate (keeps label completely clear of lower waveform & envelope) */}
                    {lane.track.kind === 'audio' && w > 8 && (
                      <KonvaGroup listening={false}>
                        <KonvaRect
                          x={1}
                          y={4}
                          width={Math.max(2, w - 2)}
                          height={Math.min(16, Math.max(12, Math.floor(h * 0.44)))}
                          fill={palette.bg}
                          opacity={0.62}
                        />
                        <KonvaLine
                          points={[
                            1,
                            4 + Math.min(16, Math.max(12, Math.floor(h * 0.44))),
                            Math.max(2, w - 1),
                            4 + Math.min(16, Math.max(12, Math.floor(h * 0.44))),
                          ]}
                          stroke={colors.stroke}
                          strokeWidth={0.75}
                          opacity={0.28}
                        />
                      </KonvaGroup>
                    )}

                    {/* Linked Depth / Guide-Pass Sub-Lane Strip & Source Frame Key Markers */}
                    {isVisualBlendTrackKind(lane.track.kind) &&
                      (() => {
                        const allRefs = [...(clip.refs ?? []), ...(clip.generation?.refs ?? [])];
                        const guideRef = allRefs.find((r) =>
                          ['depth', 'clay', 'structure_pass', 'structure_video', 'normals'].includes(
                            r.role.toLowerCase(),
                          ),
                        );
                        if (!guideRef || w < 44) return null;
                        const kfRefs = allRefs.filter((r) => r.keyframeIndex !== undefined);
                        const subH = 11;
                        const subY = Math.max(24, h - subH);
                        const subLabel =
                          guideRef.role.toLowerCase() === 'depth'
                            ? 'Depth pass'
                            : guideRef.label || 'Guide pass';
                        return (
                          <KonvaGroup y={subY} listening={false}>
                            <KonvaRect
                              x={1}
                              y={0}
                              width={Math.max(2, w - 2)}
                              height={subH - 1}
                              cornerRadius={[0, 0, 5, 5]}
                              fill={palette.bg}
                              opacity={0.62}
                            />
                            <KonvaLine
                              points={[1, 0, Math.max(2, w - 1), 0]}
                              stroke={colors.stroke}
                              strokeWidth={0.75}
                              opacity={0.55}
                            />
                            <KonvaText
                              x={8}
                              y={1}
                              width={Math.max(8, w - 16)}
                              text={subLabel}
                              fontSize={9}
                              fill={palette.clipSub}
                              ellipsis
                              wrap="none"
                            />
                            {kfRefs.map((kr) => {
                              const kfSec = (kr.keyframeIndex ?? 0) / Math.max(1, fps);
                              const kx = Math.max(10, Math.min(w - 10, kfSec * zoomPxPerSec));
                              return (
                                <KonvaPolygon
                                  key={`guide-kf-${kr.id}`}
                                  x={kx}
                                  y={subH / 2}
                                  sides={4}
                                  radius={3}
                                  fill={palette.accent}
                                  stroke={palette.bg}
                                  strokeWidth={0.75}
                                />
                              );
                            })}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Clip Name & Duration (audio clips render name + duration in top header strip; linked audio clips render DOM header) */}
                    {!clip.appLink &&
                      (() => {
                        const isAudio = lane.track.kind === 'audio';
                        const titleText =
                          clip.blendMode && clip.blendMode !== 'normal'
                            ? `${clip.name} · ${formatBlendModeTitleWord(clip.blendMode)}`
                            : clip.name;
                        const secondLineText = formatClipSecondLine(clip, shotDisplay);
                        const line1Y = isAudio ? 6 : h <= 36 ? 6 : 7;
                        const line2Y = h <= 36 ? 18 : 20;
                        const showAudioHeaderDur = isAudio && w >= 116;
                        const audioRightPad = (w >= 54 ? 22 : 8) + (clip.status ? 12 : 0);
                        const audioDurW = 40;
                        return (
                          <>
                            <KonvaText
                              x={isAudio ? 8 : 10}
                              y={line1Y}
                              width={Math.max(
                                8,
                                w -
                                  (isAudio
                                    ? audioRightPad + (showAudioHeaderDur ? audioDurW + 14 : 10)
                                    : clip.status
                                      ? 30
                                      : 20),
                              )}
                              text={titleText}
                              fontSize={11}
                              fontStyle="bold"
                              fill={palette.clipFg}
                              ellipsis
                              wrap="none"
                              listening={false}
                            />
                            {showAudioHeaderDur && (
                              <KonvaText
                                x={Math.max(8, w - audioRightPad - audioDurW)}
                                y={line1Y}
                                width={audioDurW}
                                align="right"
                                text={`${clip.durationSec.toFixed(1)}s`}
                                fontSize={11}
                                fill={palette.clipSub}
                                wrap="none"
                                listening={false}
                              />
                            )}
                            {clip.status && w >= 22 && (
                              <KonvaCircle
                                name={`clip-status-dot-${clip.status}`}
                                x={w - 12}
                                y={line1Y + 5}
                                radius={3}
                                fill={palette.clipStatus[clip.status]}
                                listening={false}
                              />
                            )}
                            {!isAudio && w > 56 && (
                              <KonvaText
                                x={10}
                                y={line2Y}
                                width={Math.max(8, w - 20)}
                                text={secondLineText}
                                fontSize={11}
                                fill={palette.clipSub}
                                ellipsis
                                wrap="none"
                                listening={false}
                              />
                            )}
                          </>
                        );
                      })()}

                    {/* Read-Only Opacity Curve Line & Keyframe Diamonds (clear of title & duration text) */}
                    {isVisualBlendTrackKind(lane.track.kind) &&
                      (isSelected || Boolean(showOpacityCurvesByTrack[clip.trackId])) &&
                      (() => {
                        const opacityKfs = clip.keyframes
                          .filter(
                            (k): k is Extract<TimelineClip['keyframes'][number], { property: 'opacity' }> =>
                              k.property === 'opacity',
                          )
                          .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
                        const showCurve =
                          opacityKfs.length > 0 || Boolean(showOpacityCurvesByTrack[clip.trackId]);
                        if (!showCurve || w < 16) return null;

                        const line2Y = h <= 36 ? 18 : 20;
                        const secondLineText = formatClipSecondLine(clip, shotDisplay);
                        const durReserveRight =
                          !clip.appLink && w > 56
                            ? Math.min(w - 14, 10 + Math.ceil(secondLineText.length * 6.8) + 8)
                            : 0;
                        const topPad = h <= 36 ? 18 : 20;
                        const botPad = 5;
                        const curveH = Math.max(6, h - topPad - botPad);
                        const yForOpacity = (val: number) =>
                          topPad + (1 - Math.max(0, Math.min(1, val))) * curveH;
                        const pts: number[] = [];

                        if (opacityKfs.length === 0) {
                          const flatY = yForOpacity(clip.transform.opacity ?? 1);
                          pts.push(4, flatY, Math.max(4, w - 4), flatY);
                        } else {
                          const firstY = yForOpacity(opacityKfs[0].value);
                          pts.push(4, firstY);
                          for (const kf of opacityKfs) {
                            const kx = Math.max(4, Math.min(w - 4, kf.timeOffsetSec * zoomPxPerSec));
                            pts.push(kx, yForOpacity(kf.value));
                          }
                          const lastY = yForOpacity(opacityKfs[opacityKfs.length - 1].value);
                          pts.push(Math.max(4, w - 4), lastY);
                        }

                        return (
                          <KonvaGroup listening={false}>
                            <KonvaLine
                              points={pts}
                              stroke={isSelected ? palette.accent : colors.stroke}
                              strokeWidth={1}
                              opacity={0.92}
                              listening={false}
                            />
                            {opacityKfs.map((kf) => {
                              let kx = Math.max(6, Math.min(w - 6, kf.timeOffsetSec * zoomPxPerSec));
                              let ky = yForOpacity(kf.value);
                              if (
                                durReserveRight > 0 &&
                                kx < durReserveRight + 4 &&
                                ky >= line2Y - 3 &&
                                ky <= line2Y + 13
                              ) {
                                if (h - 4 > line2Y + 13) {
                                  ky = h - 4;
                                } else {
                                  kx = Math.min(w - 6, durReserveRight + 4);
                                }
                              }
                              return (
                                <KonvaPolygon
                                  key={`op-kf-${kf.id}`}
                                  x={kx}
                                  y={ky}
                                  sides={4}
                                  radius={3}
                                  fill={isSelected ? palette.accent : palette.snapGuide}
                                  stroke={palette.bg}
                                  strokeWidth={1}
                                  listening={false}
                                />
                              );
                            })}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Read-only Non-Opacity/Non-Volume Keyframe Diamonds (positioned clear of duration text on short lanes) */}
                    {(() => {
                      const otherKfs = clip.keyframes.filter(
                        (kf) => kf.property !== 'opacity' && kf.property !== 'volume',
                      );
                      if (otherKfs.length === 0) return null;
                      const isAudio = lane.track.kind === 'audio';
                      const line2Y = h <= 36 ? 18 : 20;
                      const secondLineText = formatClipSecondLine(clip, shotDisplay);
                      const durReserveRight =
                        !isAudio && !clip.appLink && w > 56
                          ? Math.min(w - 14, 10 + Math.ceil(secondLineText.length * 6.8) + 8)
                          : 0;
                      const diamondY = h - 5;
                      const collidesVertically = !isAudio && diamondY - 3 < line2Y + 12;
                      const minDiamondX =
                        collidesVertically && durReserveRight > 0
                          ? Math.min(w - 6, durReserveRight + 4)
                          : 6;
                      return otherKfs.map((kf) => {
                        const rawX = Math.max(6, Math.min(w - 6, kf.timeOffsetSec * zoomPxPerSec));
                        const kx = Math.max(minDiamondX, rawX);
                        return (
                          <KonvaPolygon
                            key={kf.id}
                            x={kx}
                            y={diamondY}
                            sides={4}
                            radius={3}
                            fill={palette.snapGuide}
                            stroke={palette.bg}
                            strokeWidth={1}
                            listening={false}
                          />
                        );
                      });
                    })()}
                  </KonvaGroup>
                );
              })}
            </KonvaLayer>

            {/* Layer 3: Comment Range Bands, Time Ruler, Library Drop Line & Playhead */}
            <KonvaLayer>
              {/* Hovered Comment Range Band (8% accent) */}
              {hoveredCommentBand &&
                (() => {
                  const bx = timeToViewportX(hoveredCommentBand.tIn);
                  const bw = Math.max(
                    4,
                    (hoveredCommentBand.tOut - hoveredCommentBand.tIn) * zoomPxPerSec,
                  );
                  const lane = hoveredCommentBand.trackId
                    ? trackLayoutById.get(hoveredCommentBand.trackId)
                    : null;
                  const by = lane ? lane.y - scrollTop : rulerHeight;
                  const bh = lane ? lane.height : Math.max(0, viewportSize.height - rulerHeight);
                  return (
                    <KonvaRect
                      x={bx}
                      y={by}
                      width={bw}
                      height={bh}
                      fill={palette.accent}
                      opacity={0.08}
                      listening={false}
                    />
                  );
                })()}

              {/* Active Comment Selection Band (12% accent) */}
              {activeCommentBand &&
                (() => {
                  const bx = timeToViewportX(activeCommentBand.tIn);
                  const bw = Math.max(
                    4,
                    (activeCommentBand.tOut - activeCommentBand.tIn) * zoomPxPerSec,
                  );
                  const lane = activeCommentBand.trackId
                    ? trackLayoutById.get(activeCommentBand.trackId)
                    : null;
                  const by = lane ? lane.y - scrollTop : rulerHeight;
                  const bh = lane ? lane.height : Math.max(0, viewportSize.height - rulerHeight);
                  return (
                    <KonvaGroup listening={false}>
                      <KonvaRect
                        x={bx}
                        y={by}
                        width={bw}
                        height={bh}
                        fill={palette.accent}
                        opacity={0.12}
                      />
                      <KonvaLine
                        points={[bx, by, bx, by + bh]}
                        stroke={palette.accent}
                        strokeWidth={1.5}
                        opacity={0.85}
                      />
                      <KonvaLine
                        points={[bx + bw, by, bx + bw, by + bh]}
                        stroke={palette.accent}
                        strokeWidth={1.5}
                        opacity={0.85}
                      />
                    </KonvaGroup>
                  );
                })()}

              {/* Library Drop Ghost Clip Rectangle + Insertion Line (on compatible hovered track) */}
              {dropHover && dropHover.compatible && dropHover.trackId && (() => {
                const lane = trackLayoutById.get(dropHover.trackId);
                if (!lane) return null;
                const dx = timeToViewportX(dropHover.timeSec);
                const dy = lane.y - scrollTop;
                const ghostDur = Math.max(1, draggingLibraryItem?.durationSec ?? 5);
                const ghostW = Math.max(36, ghostDur * zoomPxPerSec);
                const laneStroke = palette.tracks[lane.track.kind].stroke;
                return (
                  <KonvaGroup listening={false}>
                    <KonvaRect
                      x={dx}
                      y={dy + 5}
                      width={ghostW}
                      height={Math.max(16, lane.height - 10)}
                      cornerRadius={6}
                      fill={palette.surfaceHover}
                      opacity={0.72}
                      stroke={palette.accent}
                      strokeWidth={1.5}
                      dash={[5, 4]}
                    />
                    <KonvaLine
                      points={[dx, dy, dx, dy + lane.height]}
                      stroke={palette.accent}
                      strokeWidth={2}
                    />
                    {draggingLibraryItem?.name && (
                      <KonvaText
                        x={dx + 8}
                        y={dy + 11}
                        width={Math.max(16, ghostW - 16)}
                        text={draggingLibraryItem.name}
                        fontSize={11}
                        fill={laneStroke}
                        ellipsis
                        wrap="none"
                      />
                    )}
                  </KonvaGroup>
                );
              })()}

              {/* Ruler Bar (+ dedicated Effect Region Ruler Band when effect/blend regions exist) */}
              <KonvaRect
                x={0}
                y={0}
                width={viewportSize.width}
                height={rulerHeight}
                fill={palette.rulerBg}
              />
              <KonvaLine
                points={[0, RULER_HEIGHT, viewportSize.width, RULER_HEIGHT]}
                stroke={palette.border}
                strokeWidth={1}
                listening={false}
              />
              {hasRulerEffectBand && (
                <KonvaLine
                  points={[0, rulerHeight, viewportSize.width, rulerHeight]}
                  stroke={palette.border}
                  strokeWidth={1}
                  listening={false}
                />
              )}

              {/* Neutral Bar & Beat Ticks in Ruler (strictly --ct-muted-fg; never cross Bar N text) */}
              {visibleBeatMarkers.map(({ sec, isBar }, idx) => {
                const isLabeledBar = isBar && visibleBarSecSet.has(sec);
                if (!isLabeledBar && !isBar && barRulerLayout.beatWidthPx < 8) return null;
                const vx = timeToViewportX(sec);
                const points = isLabeledBar
                  ? [vx, 0, vx, 11]
                  : isBar
                    ? [vx, RULER_HEIGHT - 7, vx, RULER_HEIGHT]
                    : [vx, RULER_HEIGHT - 4, vx, RULER_HEIGHT];
                return (
                  <KonvaLine
                    key={`ruler-beat-${idx}-${sec}`}
                    points={points}
                    stroke={palette.muted}
                    strokeWidth={isLabeledBar ? 1.5 : 1}
                    opacity={isLabeledBar ? 0.78 : isBar ? 0.45 : 0.28}
                    listening={false}
                  />
                );
              })}

              {/* Bars Ruler Labels (fixed power-of-2 step, neutral --ct-muted-fg, clear of all ticks) */}
              {visibleBarMarkers.map(({ barNumber, sec }) => {
                const vx = timeToViewportX(sec);
                return (
                  <KonvaGroup key={`bar-${barNumber}`} x={vx} listening={false}>
                    <KonvaText
                      x={5}
                      y={2}
                      text={`Bar ${barNumber}`}
                      fontSize={10}
                      fill={palette.muted}
                      opacity={0.85}
                    />
                  </KonvaGroup>
                );
              })}

              {/* Virtualized Ruler Ticks & Labels (m:ss clear above bottom seam playhead cap) */}
              {visibleTicks.map((sec) => {
                const vx = timeToViewportX(sec);
                const hasBars = visibleBarMarkers.length > 0;
                return (
                  <KonvaGroup key={`tick-${sec}`} x={vx} listening={false}>
                    <KonvaLine
                      points={[0, RULER_HEIGHT - 5, 0, RULER_HEIGHT]}
                      stroke={palette.muted}
                      strokeWidth={1}
                      opacity={0.65}
                    />
                    <KonvaText
                      x={4}
                      y={hasBars ? 15 : 10}
                      text={formatRulerLabel(sec)}
                      fontSize={11}
                      fill={palette.muted}
                    />
                  </KonvaGroup>
                );
              })}

              {/* Accent Playhead Needle + Compact Seam Cap (anchored at bottom ruler seam, never covers time text) */}
              {playheadViewportX >= -12 &&
                playheadViewportX <= viewportSize.width + 12 && (
                  <KonvaGroup x={playheadViewportX} listening={false}>
                    <KonvaLine
                      points={[0, RULER_HEIGHT, 0, viewportSize.height]}
                      stroke={palette.playhead}
                      strokeWidth={2}
                    />
                    <KonvaLine
                      points={[-5, RULER_HEIGHT - 6, 5, RULER_HEIGHT - 6, 0, RULER_HEIGHT]}
                      closed
                      fill={palette.playhead}
                    />
                  </KonvaGroup>
                )}
            </KonvaLayer>
          </KonvaStage>

          {/* Library Drag-Over Ghost Timecode Chip */}
          {dropHover && dropHover.compatible && dropHover.trackId && (() => {
            const lane = trackLayoutById.get(dropHover.trackId);
            if (!lane) return null;
            const dx = Math.max(36, Math.min(viewportSize.width - 36, timeToViewportX(dropHover.timeSec)));
            const dy = Math.max(rulerHeight + 2, lane.y - scrollTop + 2);
            return (
              <div
                data-testid="timeline-drop-ghost-timecode"
                className="vs-drop-ghost-chip"
                style={{ left: `${dx}px`, top: `${dy}px` }}
              >
                {formatTimecode(dropHover.timeSec, fps)}
              </div>
            );
          })()}

          {/* Accessible Synchronized Clip & Overlay DOM Layer (COD-3387 data-agent-id + right-click / "⋯" menu) */}
          {visibleClips.some((c) => !c.slot && !isClipGenerationActive(c)) && (
            <div
              className="vs-slot-overlays-layer"
              style={{ zIndex: 4 }}
              aria-label="Timeline clips"
            >
              {visibleClips.map((clip) => {
                if (clip.slot || isClipGenerationActive(clip)) return null;
                const lane = trackLayoutById.get(clip.trackId);
                if (!lane) return null;
                const x = timeToViewportX(clip.startSec);
                const y = lane.y - scrollTop + 5;
                const w = Math.max(18, clip.durationSec * zoomPxPerSec);
                const h = lane.height - 10;
                if (y + h < rulerHeight || y > viewportSize.height) return null;
                const isSelected = clip.id === selectedClipId;
                const isHovered = hoveredClipId === clip.id;
                const appLink = clip.appLink ?? null;
                const linkedTitle = appLink
                  ? appLink.title?.trim() || clip.name || appLink.project
                  : null;
                const linkedHeader = appLink ? `${linkedTitle} · rev ${appLink.revision}` : null;
                const hasNewerLinkedRev = Boolean(
                  appLink && appLink.follow === 'pinned' && appLink.newerRevisionAvailable,
                );
                return (
                  <div
                    key={`probe-${clip.id}`}
                    role="button"
                    tabIndex={0}
                    data-agent-id={`clip:${clip.id}`}
                    data-clip-id={clip.id}
                    data-clip-kind={clip.overlay ? 'overlay' : lane.track.kind}
                    data-app-link-project={appLink?.project}
                    data-app-link-newer={hasNewerLinkedRev ? 'true' : undefined}
                    aria-label={
                      appLink && linkedHeader
                        ? `${linkedHeader} (${clip.durationSec.toFixed(1)}s)${hasNewerLinkedRev ? ', Newer rev available' : ''}`
                        : `${clip.name} (${clip.durationSec.toFixed(1)}s)`
                    }
                    title={
                      appLink
                        ? `Double-click to open in ${formatLinkedAppName(appLink.app)}`
                        : undefined
                    }
                    aria-pressed={isSelected}
                    className="group"
                    style={{
                      position: 'absolute',
                      left: `${x}px`,
                      top: `${y}px`,
                      width: `${w}px`,
                      height: `${h}px`,
                      pointerEvents: 'auto',
                      background: 'transparent',
                      borderRadius: '6px',
                      cursor: commentMode ? 'crosshair' : 'pointer',
                      ...(isSelected
                        ? {
                            outline: '2px solid var(--ct-accent, var(--vs-accent))',
                            outlineOffset: '2px',
                            boxShadow: '0 0 0 2px var(--ct-bg, var(--vs-bg))',
                            zIndex: 2,
                          }
                        : {}),
                    }}
                    onMouseEnter={() => {
                      setHoveredClipId(clip.id);
                    }}
                    onMouseLeave={() => {
                      setHoveredClipId((prev) => (prev === clip.id ? null : prev));
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: { x: rect.right, y: rect.top },
                          selectionClientRect: {
                            left: rect.left,
                            top: rect.top,
                            right: rect.right,
                            bottom: rect.bottom,
                            width: rect.width,
                            height: rect.height,
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (appLink) {
                        void openLinkedAudioClip(clip.id);
                        return;
                      }
                      setPlayheadSec(clip.startSec);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setSelectedClipId(clip.id);
                      openClipMediaContextMenu(clip, e.clientX, e.clientY);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedClipId(clip.id);
                      }
                    }}
                  >
                    {appLink && linkedHeader && (
                      <div
                        className={`vs-linked-audio-content${
                          lane.track.kind === 'audio' ? ' is-audio-header' : ''
                        }`}
                      >
                        <div className="vs-linked-audio-head">
                          <IconLink size={11} stroke={1.9} className="shrink-0" aria-hidden="true" />
                          <span className="vs-linked-audio-title" data-testid="linked-audio-label">
                            {linkedHeader}
                          </span>
                        </div>
                        {hasNewerLinkedRev ? (
                          <span
                            className="vs-linked-audio-newer"
                            data-testid="linked-audio-newer-badge"
                            title="Newer rev available"
                            aria-label="Newer rev available"
                          >
                            <span className="vs-status-dot vs-status-dot-warn" aria-hidden="true" />
                            {w >= 195 ? (
                              <span>Newer rev available</span>
                            ) : w >= 130 ? (
                              <span>Newer</span>
                            ) : null}
                          </span>
                        ) : w > 56 ? (
                          <span className="vs-linked-audio-sub">
                            {clip.durationSec.toFixed(1)}s
                          </span>
                        ) : null}
                      </div>
                    )}
                    {w >= 54 && (isHovered || isSelected) && (
                      <button
                        type="button"
                        aria-label={`More actions for ${clip.name}`}
                        className="vs-gen-box-menu-btn"
                        style={{ opacity: 1 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setSelectedClipId(clip.id);
                          openClipMediaContextMenu(clip, r.left, r.bottom + 4);
                        }}
                      >
                        <IconDots size={12} stroke={1.75} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Generalized Shot Slots Layer (hatched unrendered sockets vs track-hued rendered takes + compact take badge) */}
          {visibleShotSlots.length > 0 && (
            <div className="vs-slot-overlays-layer" aria-label="Shot slots">
              {visibleShotSlots.map((entry) => {
                const {
                  clip,
                  trackKind,
                  x,
                  y,
                  w,
                  h,
                  titleLine,
                  keyThumbUrl,
                  statusInfo,
                  gateEntries,
                  beatText,
                  isReadyTake,
                  isUnrenderedSocket,
                  takeBadge,
                  isHold,
                } = entry;
                const slot = clip.slot!;
                const isSelected = clip.id === selectedClipId;
                const isHovered = hoveredClipId === clip.id;
                const isNarrowSlot = w < 175;
                const showThumb = w >= 72;
                const thumbWidthPx = !showThumb ? 0 : isNarrowSlot ? 28 : 40;
                const displayStatusLabel =
                  w < 115 ? statusInfo.compactLabel : statusInfo.label;
                const availableTextWidthPx = w - (showThumb ? thumbWidthPx + 18 : 14);
                const neededStatusWidthPx = 12 + displayStatusLabel.length * 7;
                const showStatusWord = availableTextWidthPx >= neededStatusWidthPx;
                return (
                  <div
                    key={clip.id}
                    role="button"
                    tabIndex={0}
                    data-testid={`shot-slot-${clip.id}`}
                    data-agent-id={slot.shotId ? `shot:${slot.shotId}` : `clip:${clip.id}`}
                    data-clip-id={clip.id}
                    data-slot-status={slot.status}
                    data-slot-socket={isUnrenderedSocket ? 'unrendered' : 'rendered'}
                    aria-label={`${titleLine}, ${statusInfo.label}${slot.beatBar !== undefined ? `, bar ${slot.beatBar}` : ''}${takeBadge ? `, ${takeBadge}` : ''}`}
                    aria-pressed={isSelected}
                    className={[
                      'vs-slot-card',
                      isReadyTake ? 'is-ready-take' : '',
                      isUnrenderedSocket ? 'is-unrendered-socket' : '',
                      isHold ? 'is-hold' : '',
                      isSelected ? 'is-selected' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={
                      {
                        left: `${x}px`,
                        top: `${y}px`,
                        width: `${w}px`,
                        height: `${h}px`,
                        padding: isNarrowSlot ? '3px 5px' : undefined,
                        gap: isNarrowSlot ? '5px' : undefined,
                        '--slot-track-fill': getTrackFillCssVar(trackKind),
                        '--slot-track-stroke': getTrackCssHueVar(trackKind),
                      } as React.CSSProperties
                    }
                    onMouseEnter={(e) => {
                      setHoveredClipId(clip.id);
                      scheduleSlotTriptychHover(clip, e.clientX, e.clientY);
                    }}
                    onMouseLeave={() => {
                      setHoveredClipId((prev) => (prev === clip.id ? null : prev));
                      clearSlotTriptychHover();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      clearSlotTriptychHover();
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: { x: rect.right, y: rect.top },
                          selectionClientRect: {
                            left: rect.left,
                            top: rect.top,
                            right: rect.right,
                            bottom: rect.bottom,
                            width: rect.width,
                            height: rect.height,
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      clearSlotTriptychHover();
                      setSelectedClipId(clip.id);
                      if (clip.appLink) {
                        void openLinkedAudioClip(clip.id);
                        return;
                      }
                      setPlayheadSec(clip.startSec);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      clearSlotTriptychHover();
                      setSelectedClipId(clip.id);
                      openClipMediaContextMenu(clip, e.clientX, e.clientY);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedClipId(clip.id);
                      }
                    }}
                  >
                    {showThumb && (
                      <div
                        className="vs-slot-thumb"
                        style={{
                          width: `${thumbWidthPx}px`,
                          borderRadius: isNarrowSlot ? '3px' : '4px',
                        }}
                      >
                        {keyThumbUrl ? (
                          <img src={keyThumbUrl} alt={`${slot.shotId} key`} />
                        ) : (
                          <span className="vs-mono vs-muted-xs">{slot.shotId}</span>
                        )}
                      </div>
                    )}
                    <div className="vs-slot-main">
                      <div className="vs-slot-row-top">
                        <span className="vs-slot-id" title={titleLine}>
                          {titleLine}
                        </span>
                        {takeBadge && w >= 120 && (
                          <span
                            className="vs-slot-take-badge"
                            data-testid={`shot-slot-take-badge-${clip.id}`}
                            title={`Selected take ${takeBadge}`}
                          >
                            {takeBadge}
                          </span>
                        )}
                      </div>
                      <div
                        className="vs-slot-row-bottom"
                        style={isNarrowSlot ? { gap: '4px' } : undefined}
                      >
                        <span
                          className="vs-status shrink-0"
                          style={{ fontSize: '11px' }}
                          title={statusInfo.label}
                        >
                          <span
                            className={`vs-status-dot ${statusInfo.dotClass}`}
                            aria-hidden="true"
                          />
                          {showStatusWord && <span>{displayStatusLabel}</span>}
                        </span>
                        {beatText && w >= 125 && (
                          <>
                            <span className="vs-slot-meta-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="vs-slot-beat">{beatText}</span>
                          </>
                        )}
                        {w >= 195 && gateEntries.length > 0 && (
                          <span className="vs-slot-gates">
                            {gateEntries.slice(0, 2).map(({ key, chip }) => (
                              <span
                                key={key}
                                title={`${key}: ${chip.verdictLabel}`}
                                data-gate-state={chip.kind}
                                className={`vs-slot-gate-chip ${
                                  chip.kind === 'pass'
                                    ? 'is-pass'
                                    : chip.kind === 'fail'
                                      ? 'is-fail'
                                      : 'is-pending'
                                }`}
                              >
                                <span>{key}</span>
                                {chip.kind === 'pending' ? (
                                  <span className="vs-slot-gate-dot" aria-hidden="true" />
                                ) : (
                                  <span aria-hidden="true">{chip.symbol}</span>
                                )}
                              </span>
                            ))}
                          </span>
                        )}
                      </div>
                    </div>
                    {w >= 68 && (isHovered || isSelected) && (
                      <button
                        type="button"
                        aria-label={`Actions for ${titleLine}`}
                        className="vs-gen-box-menu-btn"
                        style={{ opacity: 1 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          clearSlotTriptychHover();
                          const r = e.currentTarget.getBoundingClientRect();
                          setSelectedClipId(clip.id);
                          openClipMediaContextMenu(clip, r.left, r.bottom + 4);
                        }}
                      >
                        <IconDots size={12} stroke={1.75} />
                      </button>
                    )}
                    {isUnrenderedSocket && statusInfo.progressPct !== null && (
                      <div
                        className="vs-gen-box-progress"
                        role="progressbar"
                        aria-valuenow={statusInfo.progressPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${titleLine} render progress`}
                      >
                        <div
                          className="vs-gen-box-progress-fill"
                          style={{ width: `${statusInfo.progressPct}%` }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Ruler-Band Auto-Width Effect & Blend Region Chips (above top lane, never truncated, never overlapping clips) */}
          {hasRulerEffectBand && rulerEffectChips.length > 0 && !commentMode && (
            <div
              className="vs-effect-ruler-band"
              style={{
                top: `${RULER_HEIGHT}px`,
                height: `${EFFECT_RULER_BAND_HEIGHT}px`,
              }}
              aria-label="Between-tracks effect regions"
            >
              {rulerEffectChips.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  data-testid={chip.testId}
                  data-agent-id={`effect:${chip.id}`}
                  data-effect-kind={chip.effectKind}
                  data-has-blend-region={chip.kind === 'blend' ? 'true' : undefined}
                  data-selected={chip.isSelected ? 'true' : 'false'}
                  className={`vs-effect-ruler-chip${chip.isSelected ? ' is-selected' : ''}`}
                  style={{ left: `${chip.chipLeft}px` }}
                  title={chip.label}
                  aria-label={chip.ariaLabel}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (chip.kind === 'effect') {
                      setSelectedEffectRegionId(chip.id);
                    } else {
                      setSelectedBlendRegionId(chip.id);
                    }
                  }}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          )}

          {/* Inter-Lane Gap Seam Hit Targets for Effect & Blend Regions (strictly in 8px lane gaps, never over clip text) */}
          {(visibleEffectRegions.length > 0 || crossTrackOverlaps.some((o) => Boolean(o.region))) &&
            !commentMode && (
              <div className="vs-blend-brackets-layer" aria-hidden="true">
                {visibleEffectRegions.map((item) => {
                  const left = Math.max(0, item.bx);
                  const right = Math.min(viewportSize.width, item.bx + item.bw);
                  const width = Math.max(4, right - left);
                  return item.gapSeams.map((seamY, idx) =>
                    seamY >= rulerHeight && seamY <= viewportSize.height ? (
                      <button
                        key={`fx-hit-${item.region.id}-${idx}`}
                        type="button"
                        tabIndex={-1}
                        className="vs-effect-seam-hit"
                        aria-label={item.label || 'Inspect effect region'}
                        style={{
                          left: `${left}px`,
                          top: `${seamY - 4}px`,
                          width: `${width}px`,
                        }}
                        title={item.label}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedEffectRegionId(item.region.id);
                        }}
                      />
                    ) : null,
                  );
                })}
                {crossTrackOverlaps.map((ov) => {
                  if (!ov.region || effectRegionIdSet.has(ov.region.id)) return null;
                  const left = Math.max(0, ov.bx);
                  const right = Math.min(viewportSize.width, ov.bx + ov.bw);
                  const width = Math.max(4, right - left);
                  return ov.gapSeams.map((seamY, idx) =>
                    seamY >= rulerHeight && seamY <= viewportSize.height ? (
                      <button
                        key={`ov-hit-${ov.id}-${idx}`}
                        type="button"
                        tabIndex={-1}
                        className="vs-effect-seam-hit"
                        aria-label={ov.label || 'Inspect cross-track blend'}
                        style={{
                          left: `${left}px`,
                          top: `${seamY - 4}px`,
                          width: `${width}px`,
                        }}
                        title={ov.label || 'Cross-track blend'}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedBlendRegionId(ov.region!.id);
                        }}
                      />
                    ) : null,
                  );
                })}
              </div>
            )}

          {/* Beat-Snapped Draggable Music Drop Marker (tucked cleanly onto the Effects row, never covering Bar 2 or effect chips) */}
          {audioLane && effectiveDropFrame !== null && !commentMode && (() => {
            const dropSec = effectiveDropFrame / Math.max(1, dropFps);
            const vx = timeToViewportX(dropSec);
            if (vx < -24 || vx > viewportSize.width + 24) return null;
            const pillLeft =
              dropPillLeft !== null
                ? dropPillLeft
                : Math.max(4, Math.min(Math.max(4, viewportSize.width - 88), vx - 40));
            const audioTop = Math.max(rulerHeight, audioLane.y - scrollTop);
            const audioBottom = Math.min(viewportSize.height, audioLane.y - scrollTop + audioLane.height);
            const audioStemH = Math.max(0, audioBottom - audioTop);
            const guideTop = rulerHeight;
            const guideH = Math.max(0, audioTop - guideTop);
            const leaderLeft = Math.min(vx, pillLeft + 4);
            const leaderWidth = Math.max(0, Math.abs(pillLeft + 4 - vx));
            return (
              <div className="vs-drop-marker-layer" aria-label="Music drop marker">
                {leaderWidth > 6 && (
                  <span
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: `${leaderLeft}px`,
                      top: `${rulerHeight - 1}px`,
                      width: `${leaderWidth}px`,
                      height: '1px',
                      background: 'var(--ct-accent, var(--vs-accent))',
                      opacity: 0.45,
                      pointerEvents: 'none',
                    }}
                  />
                )}
                {guideH > 0 && (
                  <span
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: `${vx}px`,
                      top: `${guideTop}px`,
                      width: '1px',
                      height: `${guideH}px`,
                      borderLeft: '1px dashed var(--ct-accent, var(--vs-accent))',
                      opacity: 0.3,
                      pointerEvents: 'none',
                    }}
                  />
                )}
                {audioStemH > 0 && (
                  <span
                    className="vs-drop-marker-stem"
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: `${vx}px`,
                      top: `${audioTop}px`,
                      height: `${audioStemH}px`,
                      width: '1.5px',
                      pointerEvents: 'none',
                    }}
                  />
                )}
                <button
                  type="button"
                  data-testid="music-drop-marker"
                  data-drop-frame={effectiveDropFrame}
                  className="vs-drop-marker-btn"
                  style={{
                    left: `${pillLeft}px`,
                    top: `${RULER_HEIGHT + 2}px`,
                    height: '18px',
                  }}
                  title={`Drop at ${Math.floor(dropSec / 60)}:${String(Math.floor(dropSec % 60)).padStart(2, '0')}. Click to ask to change.`}
                  aria-label={`Music drop at ${Math.floor(dropSec / 60)}:${String(Math.floor(dropSec % 60)).padStart(2, '0')}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    askAboutDropMarker(effectiveDropFrame);
                  }}
                >
                  <span className="vs-drop-marker-pill vs-mono">
                    Drop · {Math.floor(dropSec / 60)}:{String(Math.floor(dropSec % 60)).padStart(2, '0')}
                  </span>
                </button>
              </div>
            );
          })()}

          {/* Live Generation Boxes Layer (1px dashed track-hue, 10% fill, NO shimmer, non-movable, 240ms done crossfade) */}
          {visibleGenerationBoxes.length > 0 && (
            <div className="vs-gen-boxes-layer" aria-label="Live generation boxes">
              {visibleGenerationBoxes.map((box) => {
                const { clip, trackKind, x, y, w, h, display, liveThumbUrl, isCompleting } = box;
                const isSelected = clip.id === selectedClipId;
                const dotClass = getGenToneDotClass(display.statusTone);
                const showLine3 = h >= 38 && display.line3.length > 0 && w >= 68;
                const shotDisplay = resolveShotCardDisplay(
                  clip.shotCard,
                  clip.generation,
                  studioConfig?.gates ?? [],
                );

                return (
                  <div
                    key={clip.id}
                    role="button"
                    tabIndex={0}
                    draggable={false}
                    data-testid={`gen-box-${clip.id}`}
                    data-agent-id={`clip:${clip.id}`}
                    aria-label={`${display.line1} — ${display.statusWord}${display.line3 ? `, ${display.line3}` : ''}`}
                    data-gen-status={display.status}
                    data-supports-progress={display.capabilities.progress ? 'true' : 'false'}
                    data-supports-cancel={display.canCancel ? 'true' : 'false'}
                    className={`vs-gen-box${isSelected ? ' is-selected' : ''}${
                      isCompleting ? ' is-completing' : ''
                    }`}
                    style={
                      {
                        left: `${x}px`,
                        top: `${y}px`,
                        width: `${w}px`,
                        height: `${h}px`,
                        '--gen-track-hue': getTrackCssHueVar(trackKind),
                      } as React.CSSProperties
                    }
                    title={
                      [display.line1, display.statusWord, display.line3]
                        .filter(Boolean)
                        .join(' — ')
                    }
                    onMouseEnter={(e) => {
                      if (shotDisplay) {
                        scheduleShotHover(clip, shotDisplay, e.clientX, e.clientY);
                      }
                    }}
                    onMouseLeave={() => {
                      if (shotDisplay) clearShotHover();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: { x: rect.right, y: rect.top },
                          selectionClientRect: {
                            left: rect.left,
                            top: rect.top,
                            right: rect.right,
                            bottom: rect.bottom,
                            width: rect.width,
                            height: rect.height,
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      setPlayheadSec(clip.startSec);
                    }}
                    onContextMenu={(e) => {
                      if (!display.canCancel) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setSelectedClipId(clip.id);
                      setGenContextMenu({
                        clipId: clip.id,
                        clipName: clip.name,
                        canCancel: display.canCancel,
                        clientX: e.clientX,
                        clientY: e.clientY,
                      });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedClipId(clip.id);
                      }
                    }}
                  >
                    {liveThumbUrl && (
                      <>
                        <img
                          src={liveThumbUrl}
                          alt=""
                          aria-hidden="true"
                          className="vs-gen-box-thumb"
                          data-testid={`gen-box-thumb-${clip.id}`}
                        />
                        <span className="vs-gen-box-scrim" aria-hidden="true" />
                      </>
                    )}

                    <div className="vs-gen-box-content">
                      <span className="vs-gen-box-line1">{display.line1}</span>
                      <span className="vs-gen-box-line2" data-testid={`gen-box-status-${clip.id}`}>
                        <span
                          className={`vs-status-dot ${dotClass}${
                            display.breathing ? ' vs-status-dot-breathing' : ''
                          }`}
                          aria-hidden="true"
                        />
                        <span className="truncate">{display.statusWord}</span>
                      </span>
                      {showLine3 && (
                        <span
                          className="vs-gen-box-line3"
                          data-testid={`gen-box-meta-${clip.id}`}
                        >
                          {display.line3}
                        </span>
                      )}
                    </div>

                    {display.canCancel && w >= 48 && (
                      <button
                        type="button"
                        data-testid={`gen-box-menu-${clip.id}`}
                        className="vs-gen-box-menu-btn"
                        aria-label={`Generation actions for ${clip.name}`}
                        title="Actions"
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setSelectedClipId(clip.id);
                          setGenContextMenu({
                            clipId: clip.id,
                            clipName: clip.name,
                            canCancel: display.canCancel,
                            clientX: Math.round(r.right - 160),
                            clientY: Math.round(r.bottom + 4),
                          });
                        }}
                      >
                        <IconDots size={12} stroke={1.75} />
                      </button>
                    )}

                    {display.showProgressBar && display.progressPct !== null && (
                      <div
                        className="vs-gen-box-progress"
                        role="progressbar"
                        aria-valuenow={display.progressPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${clip.name} generation progress`}
                        data-testid={`gen-box-progress-${clip.id}`}
                      >
                        <div
                          className="vs-gen-box-progress-fill"
                          style={{ width: `${display.progressPct}%` }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Quiet V1 Seam Marks & Active Transition Diamonds */}
          {visibleCutPoints.length > 0 && !commentMode && (
            <div className="vs-cut-handles-layer" aria-label="Clip cut transitions">
              {visibleCutPoints.map((cut) => {
                const hasTransition = Boolean(cut.transition);
                const isOpen = openCutPopover?.rightClipId === cut.rightClip.id;
                const isPrimaryVideo = cut.trackKind === 'video';
                const shortLabel = (c: TimelineClip) =>
                  c.slot?.shotId || c.name.match(/^(S\d{2,3})\b/i)?.[1]?.toUpperCase() || c.name;
                const leftShort = shortLabel(cut.leftClip);
                const rightShort = shortLabel(cut.rightClip);
                const label = hasTransition
                  ? `Inspect ${cut.transition!.type} transition (${cut.transition!.durationSec.toFixed(1)}s) between ${leftShort} and ${rightShort}`
                  : `Inspect cut between ${leftShort} and ${rightShort}`;
                return (
                  <button
                    key={cut.id}
                    type="button"
                    data-testid={`cut-handle-${cut.rightClip.id}`}
                    data-has-transition={hasTransition ? 'true' : 'false'}
                    data-transition-type={cut.transition?.type ?? 'none'}
                    className={`vs-cut-handle-btn${isPrimaryVideo ? ' is-primary-video' : ''}${
                      hasTransition ? ' has-transition' : ''
                    }${isOpen ? ' is-open' : ''}`}
                    style={{ left: `${cut.vx}px`, top: `${cut.vy}px` }}
                    aria-label={label}
                    title={label}
                    onClick={(e) => handleOpenCutPopover(cut, e)}
                  >
                    <span className="vs-cut-handle-glyph" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}

          {/* Range-only Ref 6px Square Markers on Timeline Ruler */}
          {rulerRangeRefMarkers.length > 0 && (
            <div
              className="vs-ref-ruler-markers"
              style={{ height: `${RULER_HEIGHT}px` }}
              aria-label="Reference range markers"
            >
              {rulerRangeRefMarkers.map(({ item, vx, clipId }) => (
                <button
                  key={`ref-marker-${item.ref.id}`}
                  type="button"
                  data-testid={`ref-ruler-marker-${item.ref.id}`}
                  className="vs-ref-ruler-marker"
                  style={{ left: `${vx}px` }}
                  aria-label={`${item.roleLabel}: ${item.displayName}`}
                  title={`${item.roleLabel} · ${item.displayName}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (item.rangeTIn !== undefined) {
                      setPlayheadSec(item.rangeTIn);
                    }
                    setSelectedClipId(clipId);
                    setActiveRangeRef(item);
                  }}
                >
                  <span className="vs-ref-ruler-square" aria-hidden="true" />
                </button>
              ))}
            </div>
          )}

          {/* 6px Ruler Comment Pins (hidden for Resolved comments) */}
          {rulerCommentPins.length > 0 && (
            <div
              className="vs-comment-ruler-pins"
              style={{ height: `${RULER_HEIGHT}px` }}
              aria-label="Timeline comment pins"
            >
              {rulerCommentPins.map((pin) => {
                const isActive =
                  hoveredCommentId === pin.id ||
                  selectedCommentId === pin.id ||
                  openThreadCommentId === pin.id;
                return (
                  <button
                    key={pin.id}
                    type="button"
                    data-testid={`ruler-pin-${pin.id}`}
                    data-agent-id={`comment:${pin.id}`}
                    data-comment-state={pin.displayState}
                    className={`vs-comment-ruler-pin ${isActive ? 'is-active' : ''}`}
                    style={{ left: `${pin.vx}px` }}
                    aria-label={pin.label}
                    title={pin.label}
                    onMouseEnter={() => setHoveredCommentId(pin.id)}
                    onMouseLeave={() => {
                      if (useStudioStore.getState().hoveredCommentId === pin.id) {
                        setHoveredCommentId(null);
                      }
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      jumpToComment(pin.id);
                      setOpenThreadCommentId(
                        openThreadCommentId === pin.id ? null : pin.id,
                      );
                    }}
                  >
                    <span
                      className={`vs-comment-ruler-pin-dot ${getCommentDotClass(pin.displayState)}`}
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Generation Box Context / Action Menu (Cancel generation ONLY when capabilities.cancel !== false) */}
      {genContextMenu && genContextMenu.canCancel && (
        <div
          ref={genMenuRef}
          role="menu"
          aria-label="Generation box actions"
          data-testid="gen-box-context-menu"
          data-agent-id="timeline-gen-menu"
          className="vs-gen-context-menu"
          style={{
            left: `${Math.max(12, Math.min((typeof window !== 'undefined' ? window.innerWidth : 1440) - 196, genContextMenu.clientX))}px`,
            top: `${Math.max(12, Math.min((typeof window !== 'undefined' ? window.innerHeight : 900) - 56, genContextMenu.clientY))}px`,
          }}
        >
          <button
            type="button"
            role="menuitem"
            data-testid="gen-box-cancel-action"
            className="vs-gen-context-item is-danger"
            onClick={() => {
              const targetId = genContextMenu.clipId;
              setGenContextMenu(null);
              void cancelGenerationBox(targetId);
            }}
          >
            <IconPlayerStop size={14} stroke={1.75} />
            <span>Cancel generation</span>
          </button>
        </div>
      )}

      {/* Shot Card 300ms Hover Summary Card */}
      {shotHoverCard && (
        <div
          role="tooltip"
          data-testid={`shot-hover-card-${shotHoverCard.clipId}`}
          className="vs-shot-hover-card"
          style={{
            left: `${shotHoverCard.clientX}px`,
            top: `${shotHoverCard.clientY}px`,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-semibold">{shotHoverCard.clipName}</span>
            {shotHoverCard.display.taskKey && (
              <span className="vs-mono vs-muted shrink-0 text-[11px]">
                {shotHoverCard.display.taskKey}
              </span>
            )}
          </div>
          {(shotHoverCard.display.stage || shotHoverCard.display.verdict) && (
            <div className="flex items-center justify-between gap-2 text-[11px]">
              {shotHoverCard.display.stage && (
                <span className="vs-muted">{shotHoverCard.display.stage}</span>
              )}
              {shotHoverCard.display.verdict && (
                <span className="vs-status" style={{ fontSize: '11px' }}>
                  <span
                    className={`vs-status-dot ${
                      shotHoverCard.display.verdictTone === 'ok'
                        ? 'vs-status-dot-ok'
                        : shotHoverCard.display.verdictTone === 'err'
                          ? 'vs-status-dot-err'
                          : shotHoverCard.display.verdictTone === 'warn'
                            ? 'vs-status-dot-warn'
                            : 'vs-status-dot-muted'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{shotHoverCard.display.verdict}</span>
                </span>
              )}
            </div>
          )}
          {shotHoverCard.display.summary && (
            <p className="vs-muted m-0 text-[11px] leading-snug">
              {shotHoverCard.display.summary}
            </p>
          )}
          {shotHoverCard.display.gates.length > 0 && (
            <div
              className="flex flex-col gap-1 pt-1"
              style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
            >
              {shotHoverCard.display.gates.slice(0, 3).map((g) => (
                <div key={g.key} className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="vs-muted truncate">{g.name}</span>
                  <span className="vs-status shrink-0" style={{ fontSize: '11px' }}>
                    <span
                      className={`vs-status-dot ${
                        g.tone === 'ok'
                          ? 'vs-status-dot-ok'
                          : g.tone === 'err'
                            ? 'vs-status-dot-err'
                            : g.tone === 'warn'
                              ? 'vs-status-dot-warn'
                              : 'vs-status-dot-muted'
                      }`}
                      aria-hidden="true"
                    />
                    <span>{g.verdict}</span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Shot Slot Hover Triptych (guide | key | selected take) */}
      {slotTriptychHover && slotTriptychHover.clip.slot && activeProject && (() => {
        const vpRect = viewportRef.current?.getBoundingClientRect();
        return (
          <SlotHoverTriptych
            projectSlug={activeProject.metadata.slug}
            clip={slotTriptychHover.clip}
            slot={slotTriptychHover.clip.slot}
            mediaBin={activeProject.mediaBin}
            clientX={slotTriptychHover.clientX}
            clientY={slotTriptychHover.clientY}
            containerRect={
              vpRect
                ? {
                    left: vpRect.left,
                    right: vpRect.right,
                    top: vpRect.top,
                    bottom: vpRect.bottom,
                  }
                : null
            }
          />
        );
      })()}

      {/* Shared Non-Destructive Media Context Menu for Timeline Clips & Slots */}
      <MediaContextMenu
        open={Boolean(clipContextMenu)}
        clientX={clipContextMenu?.clientX ?? 0}
        clientY={clipContextMenu?.clientY ?? 0}
        target={clipContextMenu?.target ?? null}
        onClose={() => setClipContextMenu(null)}
        onOpenInLibrary={(itemId) => {
          openInLibrary(itemId);
          setClipContextMenu(null);
        }}
        onOpenLinkedApp={(target) => {
          setClipContextMenu(null);
          void openLinkedAudioClip(target.id);
        }}
        onNotify={(msg) => showToast(msg)}
      />

      {/* Range-only Reference Preview Popover */}
      {activeRangeRef && (
        <RefPreviewPopover
          item={activeRangeRef}
          onClose={() => setActiveRangeRef(null)}
        />
      )}

      {/* 240px Read-Only Cut Transition Popover (shows current transition + Ask to change) */}
      {openCutPopover && (
        <div
          ref={cutPopoverRef}
          role="dialog"
          aria-label="Cut transition"
          data-testid="cut-transition-popover"
          data-agent-id="cut-transition-popover"
          className="vs-cut-popover"
          style={{
            left: `${openCutPopover.clientX}px`,
            top: `${openCutPopover.clientY}px`,
          }}
        >
          <div className="vs-cut-popover-head">
            <div className="flex min-w-0 flex-col">
              <span className="vs-cut-popover-title">Cut transition</span>
              <span
                className="vs-muted truncate text-[11px]"
                data-testid="cut-transition-subtitle"
              >
                {openCutPopover.leftShort} → {openCutPopover.rightShort}
              </span>
            </div>
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              style={{ width: '22px', height: '22px', minWidth: '22px' }}
              aria-label="Close cut transition popover"
              onClick={() => setOpenCutPopover(null)}
            >
              <IconX size={13} stroke={1.75} />
            </button>
          </div>

          <div className="vs-ro-kv-list text-[12px]">
            <div className="vs-ro-kv-row">
              <span className="vs-ro-kv-key">Type</span>
              <span className="vs-ro-kv-val" data-testid="cut-transition-type">
                {CUT_TRANSITION_CHOICES.find((o) => o.id === openCutPopover.type)?.label ?? 'Cut'}
              </span>
            </div>
            {openCutPopover.type !== 'none' && (
              <div className="vs-ro-kv-row">
                <span className="vs-ro-kv-key">Duration</span>
                <span
                  className="vs-ro-kv-val vs-mono"
                  data-testid="cut-transition-duration"
                >
                  {openCutPopover.durationSec.toFixed(1)}s
                </span>
              </div>
            )}
            {(openCutPopover.type === 'wipe' || openCutPopover.type === 'slide') && (
              <div className="vs-ro-kv-row" data-testid="cut-transition-direction-group">
                <span className="vs-ro-kv-key">Direction</span>
                <span className="vs-ro-kv-val">
                  {CUT_DIRECTIONS.find((d) => d.id === openCutPopover.direction)?.label ??
                    openCutPopover.direction}
                </span>
              </div>
            )}
          </div>

          <div className="pt-1">
            <button
              type="button"
              className="vs-btn w-full justify-center"
              data-testid="cut-transition-ask-change"
              onClick={() => {
                const { rightClipId, leftShort, rightShort } = openCutPopover;
                setOpenCutPopover(null);
                askAboutTransition(rightClipId, leftShort, rightShort);
              }}
            >
              <IconMessagePlus size={13} stroke={1.75} />
              <span>Ask to change</span>
            </button>
          </div>
        </div>
      )}

      {/* Dedicated 16px Horizontal Scrollbar Footer Row */}
      {maxScrollX > 0 && (
        <div
          className="flex shrink-0 items-center overflow-hidden"
          style={{
            height: '16px',
            borderTop: '1px solid var(--vs-border-subtle)',
            background: 'var(--vs-bg)',
          }}
        >
          <div
            className="h-full shrink-0"
            style={{
              width: `${TRACK_HEADER_WIDTH}px`,
              borderRight: '1px solid var(--vs-border-subtle)',
            }}
          />
          <div className="flex h-full min-w-0 flex-1 items-center px-2">
            <input
              type="range"
              min={0}
              max={maxScrollX}
              value={Math.min(scrollLeft, maxScrollX)}
              aria-label="Timeline horizontal scroll"
              className="m-0 block h-1.5 w-full cursor-pointer"
              onChange={(e) => setScrollLeft(Number(e.target.value))}
            />
          </div>
        </div>
      )}
    </section>
  );
};

export default TimelinePanel;

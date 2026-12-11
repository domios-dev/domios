


import {
  IconCube,
  IconMovie,
  IconMusic,
  IconSubtitles,
  IconTypography,
} from '@tabler/icons-react';
import type {
  BlendMode,
  ClipStatus,
  ClipTransition,
  EffectRegion,
  TimelineClip,
  TimelineTrackKind,
  TransitionDirection,
  TransitionType,
} from '../shared/schema';


import { type GenerationBoxDisplay, type ResolvedShotCardDisplay } from '../features/generation/generation-adapter';


import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

export const RULER_HEIGHT = 34;
export const EFFECT_RULER_BAND_HEIGHT = 22;
export const TRACK_HEADER_WIDTH = 260;
export const OPS_FADE_DURATION_MS = 1200;
export const ADJACENT_CUT_TOLERANCE_SEC = 0.15;
export const MIN_ZOOM_PX_PER_SEC = 15;
export const MAX_ZOOM_PX_PER_SEC = 300;

export type CutTransitionChoice = 'none' | TransitionType;

export const CUT_TRANSITION_CHOICES: ReadonlyArray<{ id: CutTransitionChoice; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'fade', label: 'Fade' },
  { id: 'crossfade', label: 'Crossfade' },
  { id: 'wipe', label: 'Wipe' },
  { id: 'slide', label: 'Slide' },
];

export const CUT_DIRECTIONS: ReadonlyArray<{ id: TransitionDirection; label: string }> = [
  { id: 'left', label: 'Left' },
  { id: 'right', label: 'Right' },
  { id: 'up', label: 'Up' },
  { id: 'down', label: 'Down' },
];

export interface TimelinePalette {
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

export let colorProbeEl: HTMLSpanElement | null = null;

export function getColorProbe(): HTMLSpanElement | null {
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

export function linearToSrgbByte(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  const v =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, v)) * 255);
}

export function normalizeResolvedColor(raw: string): string {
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

export function resolveCssColorVar(varName: string): string {
  const probe = getColorProbe();
  if (!probe) return 'transparent';
  probe.style.color = '';
  probe.style.color = `var(${varName})`;
  return normalizeResolvedColor(getComputedStyle(probe).color);
}

export function readTimelinePalette(): TimelinePalette {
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

export function formatTimecode(sec: number, fps = 30): string {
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

export function formatRulerLabel(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function getTrackKindLabel(kind: TimelineTrackKind): string {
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

export function formatClipSecondLine(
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

export function getTrackIcon(kind: TimelineTrackKind) {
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

export interface CommentRangeDragState {
  startSec: number;
  curSec: number;
  trackId: string | null;
  startClientX: number;
  startClientY: number;
  movedPx: number;
}

export interface CutPointItem {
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

export interface OpenCutPopoverState {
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

export interface DropHoverState {
  trackId: string | null;
  timeSec: number;
  compatible: boolean;
}

export interface GenContextMenuState {
  clipId: string;
  clipName: string;
  canCancel: boolean;
  clientX: number;
  clientY: number;
}

export interface ShotHoverCardState {
  clipId: string;
  clipName: string;
  display: ResolvedShotCardDisplay;
  clientX: number;
  clientY: number;
}

export function getTrackCssHueVar(kind: TimelineTrackKind): string {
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

export function getTrackFillCssVar(kind: TimelineTrackKind): string {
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

export function formatShotSlotTitleLine(shotId: string | undefined, clipName: string): string {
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

export function formatCompactTakeBadge(take: { id: string; label?: string }): string {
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

export function formatTimelineSlotStatus(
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

export interface TimelineGateChipInfo {
  kind: 'pass' | 'fail' | 'pending';
  symbol: string;
  verdictLabel: string;
}

export function classifyTimelineGateChip(verdict: string): TimelineGateChipInfo {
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

export function getGenToneDotClass(tone: GenerationBoxDisplay['statusTone']): string {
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

export function formatBlendModeTitleWord(mode?: BlendMode | null): string {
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

export function isVisualBlendTrackKind(kind: TimelineTrackKind): boolean {
  return kind === 'video' || kind === 'scene3d' || kind === 'overlay';
}

export function formatEffectRegionLabel(region: EffectRegion): string {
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

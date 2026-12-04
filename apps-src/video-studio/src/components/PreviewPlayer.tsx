import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconDots,
  IconFrame,
  IconMovie,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlayerSkipBack,
  IconPlayerSkipForward,
  IconVolume,
  IconVolumeOff,
} from '@tabler/icons-react';
import {
  ASPECT_RATIO_DIMENSIONS,
  CanvasConfigSchema,
  CaptionBurnInStyleSchema,
  DESTINATION_SAFE_ZONES,
  resolveShotSlotPlayback,
  type AspectRatio,
  type BeatGrid,
  type BlendMode,
  type ClayReveal,
  type ClipTransition,
  type MediaAsset,
  type MusicLock,
  type RevealDirection,
  type StudioTheme,
  type TimelineClip,
} from '../shared/schema';
import {
  clamp,
  evaluateClipAtTimelineTime,
  evaluateEasing,
  getTimelineDurationSec,
} from '../shared/timeline-ops';
import { getMediaStreamUrl, useStudioStore } from '../state/studio-store';
import { CommentOverlay } from '../features/comments/CommentOverlay';
import '../features/blends/blends.css';
import {
  buildGenerationBoxDisplay,
  isClipGenerationActive,
  resolveGenerationThumbUrl,
} from '../features/generation/generation-adapter';
import '../features/generation/generation.css';
import { OverlayClipHost } from '../features/overlays/OverlayClipHost';
import {
  formatShotSlotStatus,
  getFirstSlotKey,
  resolveSlotAssetPlaybackUrl,
} from '../features/slots/SlotInspectorSection';
import '../features/slots/slots.css';
import {
  MediaContextMenu,
  type MediaContextTarget,
} from '../features/library/MediaContextMenu';
import {
  CompositingPreviewCanvas,
  clipHasCompositing,
  type CompositingLayerInput,
} from '../features/compositing/CompositingPreviewCanvas';
import { MaskOverlayHandles } from '../features/compositing/MaskOverlayHandles';
import { evaluateClipCompositingAt } from '../shared/compositing';
import { SceneClipHost } from './SceneClipHost';

const PREVIEW_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;

function isPreviewAssetVideo(asset: MediaAsset | null | undefined): boolean {
  if (!asset) return false;
  if (asset.kind === 'video') return true;
  if (asset.kind === 'generated') {
    if (asset.mimeType?.startsWith('video/')) return true;
    if (asset.mimeType?.startsWith('image/')) return false;
    return PREVIEW_VIDEO_EXT_RE.test(asset.relPath || asset.name || '');
  }
  return false;
}

function isPreviewAssetImage(asset: MediaAsset | null | undefined): boolean {
  if (!asset) return false;
  if (asset.kind === 'image') return true;
  if (asset.kind === 'generated') {
    return !isPreviewAssetVideo(asset);
  }
  return false;
}

const DEFAULT_CANVAS_BG = CanvasConfigSchema.parse({}).backgroundColor;
const DEFAULT_CAPTION_STYLE = CaptionBurnInStyleSchema.parse({});

/**
 * Converts ASS/SSA `&HAABBGGRR` colors (used in project `burnInStyle`) into CSS `rgba(...)`.
 * Standard CSS colors are returned unchanged.
 */
function assColorToCss(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^&H([0-9a-fA-F]{6}|[0-9a-fA-F]{8})&?$/);
  if (!match) return trimmed;
  const hex = match[1].padStart(8, '0');
  const aa = parseInt(hex.slice(0, 2), 16);
  const bb = parseInt(hex.slice(2, 4), 16);
  const gg = parseInt(hex.slice(4, 6), 16);
  const rr = parseInt(hex.slice(6, 8), 16);
  const alpha = Number((1 - aa / 255).toFixed(3));
  return `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
}

function getCaptureQueryTheme(): StudioTheme | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const t = params.get('theme');
  return t === 'light' || t === 'dark' ? t : null;
}

export interface PreviewPlayerProps {
  captureMode?: boolean;
  captureWidth?: number;
  captureHeight?: number;
}

function formatSmpteTimecode(sec: number, fps = 30): string {
  const safeFps = Math.max(1, Math.round(fps || 30));
  const totalFrames = Math.max(0, Math.floor(Math.max(0, sec) * safeFps + 1e-6));
  const frames = totalFrames % safeFps;
  const totalSecs = Math.floor(totalFrames / safeFps);
  const secs = totalSecs % 60;
  const mins = Math.floor(totalSecs / 60) % 60;
  const hours = Math.floor(totalSecs / 3600);
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
}

function formatTransportTime(sec: number): string {
  const safe = Math.max(0, Math.floor(Math.max(0, sec) + 1e-4));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

interface TransitionStyleResult {
  opacityMultiplier: number;
  translateXPercent: number;
  translateYPercent: number;
  clipPath?: string;
}

function evaluateSingleTransition(
  tr: ClipTransition | null | undefined,
  progress01: number,
  isOutgoing: boolean,
): TransitionStyleResult {
  if (!tr || tr.durationSec <= 0) {
    return { opacityMultiplier: 1, translateXPercent: 0, translateYPercent: 0 };
  }

  const eased = evaluateEasing(clamp(progress01, 0, 1), tr.easing);
  // For incoming: eased goes 0 -> 1 (fully visible at 1)
  // For outgoing: eased goes 0 -> 1 (fully gone at 1), so visibility factor = 1 - eased
  const vis = isOutgoing ? 1 - eased : eased;
  const hidden = 1 - vis;
  const dir = tr.direction ?? 'left';

  switch (tr.type) {
    case 'fade':
    case 'crossfade':
      return {
        opacityMultiplier: vis,
        translateXPercent: 0,
        translateYPercent: 0,
      };
    case 'slide': {
      const sign = isOutgoing ? -1 : 1;
      if (dir === 'left') {
        return { opacityMultiplier: 1, translateXPercent: hidden * 100 * sign, translateYPercent: 0 };
      }
      if (dir === 'right') {
        return { opacityMultiplier: 1, translateXPercent: -hidden * 100 * sign, translateYPercent: 0 };
      }
      if (dir === 'up') {
        return { opacityMultiplier: 1, translateXPercent: 0, translateYPercent: hidden * 100 * sign };
      }
      return { opacityMultiplier: 1, translateXPercent: 0, translateYPercent: -hidden * 100 * sign };
    }
    case 'wipe': {
      const pct = Math.round(hidden * 1000) / 10;
      if (dir === 'left') {
        return { opacityMultiplier: 1, translateXPercent: 0, translateYPercent: 0, clipPath: `inset(0 0 0 ${pct}%)` };
      }
      if (dir === 'right') {
        return { opacityMultiplier: 1, translateXPercent: 0, translateYPercent: 0, clipPath: `inset(0 ${pct}% 0 0)` };
      }
      if (dir === 'up') {
        return { opacityMultiplier: 1, translateXPercent: 0, translateYPercent: 0, clipPath: `inset(${pct}% 0 0 0)` };
      }
      return { opacityMultiplier: 1, translateXPercent: 0, translateYPercent: 0, clipPath: `inset(0 0 ${pct}% 0)` };
    }
  }
}

function evaluateClipTransitions(
  clip: TimelineClip,
  localOffsetSec: number,
): TransitionStyleResult {
  let opacityMultiplier = 1;
  let translateXPercent = 0;
  let translateYPercent = 0;
  let clipPath: string | undefined;

  if (
    clip.transitionIn &&
    clip.transitionIn.durationSec > 0 &&
    localOffsetSec < clip.transitionIn.durationSec
  ) {
    const res = evaluateSingleTransition(
      clip.transitionIn,
      localOffsetSec / clip.transitionIn.durationSec,
      false,
    );
    opacityMultiplier *= res.opacityMultiplier;
    translateXPercent += res.translateXPercent;
    translateYPercent += res.translateYPercent;
    if (res.clipPath) clipPath = res.clipPath;
  }

  const remaining = clip.durationSec - localOffsetSec;
  if (
    clip.transitionOut &&
    clip.transitionOut.durationSec > 0 &&
    remaining < clip.transitionOut.durationSec
  ) {
    const progress = 1 - remaining / clip.transitionOut.durationSec;
    const res = evaluateSingleTransition(clip.transitionOut, progress, true);
    opacityMultiplier *= res.opacityMultiplier;
    translateXPercent += res.translateXPercent;
    translateYPercent += res.translateYPercent;
    if (res.clipPath) clipPath = res.clipPath;
  }

  return { opacityMultiplier, translateXPercent, translateYPercent, clipPath };
}

interface VideoClipLayerProps {
  src: string;
  sourceTimeSec: number;
  isPlaying: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
}

const VideoClipLayer: React.FC<VideoClipLayerProps> = ({
  src,
  sourceTimeSec,
  isPlaying,
  playbackRate,
  volume,
  muted,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = muted;
    el.volume = clamp(volume, 0, 1);
    el.playbackRate = clamp(Math.abs(playbackRate), 0.25, 4);

    if (isPlaying && playbackRate > 0) {
      if (Math.abs(el.currentTime - sourceTimeSec) > 0.22) {
        try {
          el.currentTime = Math.max(0, sourceTimeSec);
        } catch {
          // ignore before metadata
        }
      }
      if (el.paused) {
        void el.play().catch(() => {});
      }
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - sourceTimeSec) > 0.03) {
        try {
          el.currentTime = Math.max(0, sourceTimeSec);
        } catch {
          // ignore before metadata
        }
      }
    }
  }, [sourceTimeSec, isPlaying, playbackRate, volume, muted]);

  useEffect(() => {
    const el = videoRef.current;
    return () => {
      if (el && !el.paused) el.pause();
    };
  }, []);

  return (
    <video
      ref={videoRef}
      src={src}
      playsInline
      preload="auto"
      style={{
        width: '100%',
        height: '100%',
        objectFit: 'contain',
        display: 'block',
      }}
    />
  );
};

interface AudioClipSinkProps {
  src: string;
  sourceTimeSec: number;
  isPlaying: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
}

const AudioClipSink: React.FC<AudioClipSinkProps> = ({
  src,
  sourceTimeSec,
  isPlaying,
  playbackRate,
  volume,
  muted,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.muted = muted;
    el.volume = clamp(volume, 0, 1);
    el.playbackRate = clamp(Math.abs(playbackRate), 0.25, 4);

    if (isPlaying && playbackRate > 0) {
      if (Math.abs(el.currentTime - sourceTimeSec) > 0.25) {
        try {
          el.currentTime = Math.max(0, sourceTimeSec);
        } catch {
          // ignore
        }
      }
      if (el.paused) {
        void el.play().catch(() => {});
      }
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - sourceTimeSec) > 0.05) {
        try {
          el.currentTime = Math.max(0, sourceTimeSec);
        } catch {
          // ignore
        }
      }
    }
  }, [sourceTimeSec, isPlaying, playbackRate, volume, muted]);

  useEffect(() => {
    const el = audioRef.current;
    return () => {
      if (el && !el.paused) el.pause();
    };
  }, []);

  return <audio ref={audioRef} src={src} preload="auto" />;
};

export function mapBlendModeToCanvasOp(mode?: BlendMode | null): GlobalCompositeOperation {
  switch (mode) {
    case 'screen':
      return 'screen';
    case 'multiply':
      return 'multiply';
    case 'overlay':
      return 'overlay';
    case 'add':
      return 'lighter';
    case 'lighten':
      return 'lighten';
    case 'darken':
      return 'darken';
    case 'difference':
      return 'difference';
    case 'normal':
    default:
      return 'source-over';
  }
}

export function buildDiagonalRevealClipPath(
  direction: RevealDirection,
  progress01: number,
): { clipPath: string; seamLine: { x1: number; y1: number; x2: number; y2: number } | null } {
  const s = clamp(progress01, 0, 1) * 2;
  if (s <= 0.0001) {
    return { clipPath: 'polygon(0% 0%, 0% 0%, 0% 0%)', seamLine: null };
  }
  if (s >= 1.9999) {
    return { clipPath: 'polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%)', seamLine: null };
  }
  const pct = (v: number) => `${(clamp(v, 0, 1) * 100).toFixed(2)}%`;

  if (direction === 'sw') {
    if (s <= 1) {
      return {
        clipPath: `polygon(100% 0%, 100% ${pct(s)}, ${pct(1 - s)} 0%)`,
        seamLine: { x1: (1 - s) * 100, y1: 0, x2: 100, y2: s * 100 },
      };
    }
    const r = s - 1;
    return {
      clipPath: `polygon(100% 0%, 100% 100%, ${pct(1 - r)} 100%, 0% ${pct(r)}, 0% 0%)`,
      seamLine: { x1: 0, y1: r * 100, x2: (1 - r) * 100, y2: 100 },
    };
  }

  // direction === 'se' (top-left -> bottom-right)
  if (s <= 1) {
    return {
      clipPath: `polygon(0% 0%, ${pct(s)} 0%, 0% ${pct(s)})`,
      seamLine: { x1: s * 100, y1: 0, x2: 0, y2: s * 100 },
    };
  }
  const r = s - 1;
  return {
    clipPath: `polygon(0% 0%, 100% 0%, 100% ${pct(r)}, ${pct(r)} 100%, 0% 100%)`,
    seamLine: { x1: 100, y1: r * 100, x2: r * 100, y2: 100 },
  };
}

interface MetricRulerStep {
  majorSec: number;
  minorDivisions: number;
}

const RULER_STEPS: readonly MetricRulerStep[] = [
  { majorSec: 0.25, minorDivisions: 5 },
  { majorSec: 0.5, minorDivisions: 5 },
  { majorSec: 1, minorDivisions: 5 },
  { majorSec: 2, minorDivisions: 4 },
  { majorSec: 5, minorDivisions: 5 },
  { majorSec: 10, minorDivisions: 5 },
  { majorSec: 15, minorDivisions: 3 },
  { majorSec: 30, minorDivisions: 6 },
  { majorSec: 60, minorDivisions: 6 },
  { majorSec: 120, minorDivisions: 4 },
];

function chooseMetricRulerStep(durationSec: number, widthPx: number): MetricRulerStep {
  const safeDur = Math.max(0.1, durationSec);
  const safeW = Math.max(160, widthPx);
  const pxPerSec = safeW / safeDur;
  for (const step of RULER_STEPS) {
    if (step.majorSec * pxPerSec >= 76) {
      return step;
    }
  }
  return RULER_STEPS[RULER_STEPS.length - 1];
}

function formatMetricTickLabel(sec: number, majorSec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  if (majorSec < 1) {
    return `${mins}:${rem.toFixed(2).padStart(5, '0')}`;
  }
  return `${mins}:${String(Math.round(rem)).padStart(2, '0')}`;
}

interface PreviewMetricRulerProps {
  playheadSec: number;
  totalDurationSec: number;
  fps: number;
  musicLock?: MusicLock | null;
  beatGrid?: BeatGrid | null;
  onScrub: (nextSec: number) => void;
  onStepFrames: (delta: number) => void;
}

const PreviewMetricRuler: React.FC<PreviewMetricRulerProps> = ({
  playheadSec,
  totalDurationSec,
  fps,
  musicLock = null,
  beatGrid = null,
  onScrub,
  onStepFrames,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [rulerWidth, setRulerWidth] = useState(640);
  const [dragging, setDragging] = useState(false);
  const [hoverInfo, setHoverInfo] = useState<{ pct: number; sec: number; xPx: number } | null>(
    null,
  );

  useEffect(() => {
    const el = trackRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setRulerWidth(Math.floor(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const safeDuration = Math.max(0.1, totalDurationSec);
  const playheadPct = clamp((playheadSec / safeDuration) * 100, 0, 100);

  const { majorTicks, minorTicks, frameTicks, beatTicks } = useMemo(() => {
    const step = chooseMetricRulerStep(safeDuration, rulerWidth);
    const majors: Array<{ pct: number; label: string; sec: number }> = [];
    const minors: number[] = [];
    const frames: number[] = [];
    const beats: Array<{ pct: number; isBar: boolean; barIndex?: number }> = [];

    const minorStep = step.majorSec / step.minorDivisions;
    const totalMinor = Math.floor(safeDuration / minorStep + 1e-6);
    const maxMinorCount = 600;
    const effectiveMinorDivisions = totalMinor <= maxMinorCount ? step.minorDivisions : 1;

    for (let i = 0; i <= Math.floor(safeDuration / step.majorSec + 1e-6); i += 1) {
      const sec = Number((i * step.majorSec).toFixed(4));
      if (sec > safeDuration + 1e-6) break;
      majors.push({
        pct: clamp((sec / safeDuration) * 100, 0, 100),
        label: formatMetricTickLabel(sec, step.majorSec),
        sec,
      });

      if (effectiveMinorDivisions > 1) {
        for (let m = 1; m < effectiveMinorDivisions; m += 1) {
          const mSec = sec + m * minorStep;
          if (mSec >= safeDuration - 1e-6) break;
          minors.push((mSec / safeDuration) * 100);
        }
      }
    }

    // Precision frame micro-ticks when zoomed into short durations (>= 4px per frame)
    const totalFrames = Math.floor(safeDuration * fps);
    const pxPerFrame = rulerWidth / Math.max(1, safeDuration * fps);
    if (pxPerFrame >= 4 && totalFrames <= 480) {
      for (let f = 1; f < totalFrames; f += 1) {
        frames.push((f / (safeDuration * fps)) * 100);
      }
    }

    // Beat / bar ticks whenever music is locked or beatGrid is declared
    const isMusicLocked = Boolean(musicLock && musicLock.state !== 'unlocked');
    if (isMusicLocked || (beatGrid && (beatGrid.beats.length > 0 || beatGrid.bpm))) {
      const gridFps = beatGrid?.fps ?? musicLock?.fps ?? fps;
      if (beatGrid && beatGrid.beats.length > 0) {
        beatGrid.beats.forEach((pt, idx) => {
          const sec =
            typeof pt === 'number'
              ? pt
              : typeof pt.timeSec === 'number'
                ? pt.timeSec
                : typeof pt.frame === 'number'
                  ? pt.frame / gridFps
                  : -1;
          if (sec < 0 || sec > safeDuration) return;
          const label = typeof pt === 'object' ? pt.label : undefined;
          const isBar = idx % 4 === 0 || Boolean(label && /bar|downbeat/i.test(label));
          beats.push({
            pct: clamp((sec / safeDuration) * 100, 0, 100),
            isBar,
            barIndex: isBar ? Math.floor(idx / 4) + 1 : undefined,
          });
        });
      } else if (beatGrid?.bpm && beatGrid.bpm > 0) {
        const beatInterval = 60 / beatGrid.bpm;
        const startOffset =
          (musicLock?.startS ?? 0) + ((musicLock?.dropFrame ?? 0) / gridFps);
        const firstBeat = startOffset >= 0 ? startOffset % beatInterval : 0;
        let idx = 0;
        for (let t = firstBeat; t <= safeDuration + 1e-6 && idx < 400; t += beatInterval, idx += 1) {
          const isBar = idx % 4 === 0;
          beats.push({
            pct: clamp((t / safeDuration) * 100, 0, 100),
            isBar,
            barIndex: isBar ? Math.floor(idx / 4) + 1 : undefined,
          });
        }
      }
    }

    return {
      majorTicks: majors,
      minorTicks: minors,
      frameTicks: frames,
      beatTicks: beats,
    };
  }, [safeDuration, rulerWidth, fps, musicLock, beatGrid]);

  const resolveTimeFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const xPx = clamp(clientX - rect.left, 0, rect.width);
      const ratio = xPx / rect.width;
      const sec = clamp(ratio * safeDuration, 0, safeDuration);
      return { pct: ratio * 100, sec, xPx };
    },
    [safeDuration],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const resolved = resolveTimeFromClientX(e.clientX);
    if (!resolved) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    setHoverInfo(resolved);
    onScrub(resolved.sec);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const resolved = resolveTimeFromClientX(e.clientX);
    if (!resolved) return;
    setHoverInfo(resolved);
    if (dragging) {
      onScrub(resolved.sec);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragging) {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setDragging(false);
    }
  };

  const tooltipLeftPx = hoverInfo
    ? clamp(hoverInfo.xPx, 42, Math.max(42, rulerWidth - 42))
    : 0;

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label="Preview timeline ruler"
      aria-valuemin={0}
      aria-valuemax={Number(safeDuration.toFixed(3))}
      aria-valuenow={Number(playheadSec.toFixed(3))}
      aria-valuetext={formatSmpteTimecode(playheadSec, fps)}
      data-testid="preview-metric-ruler"
      data-agent-id="player-scrubber"
      className={`vs-metric-ruler${dragging ? ' is-dragging' : ''}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onPointerLeave={() => {
        if (!dragging) setHoverInfo(null);
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          onStepFrames(e.shiftKey ? -fps : -1);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          onStepFrames(e.shiftKey ? fps : 1);
        } else if (e.key === 'Home') {
          e.preventDefault();
          onScrub(0);
        } else if (e.key === 'End') {
          e.preventDefault();
          onScrub(safeDuration);
        }
      }}
    >
      {/* Subtle played progress baseline */}
      <div
        className="vs-metric-ruler-played"
        style={{ width: `${playheadPct.toFixed(3)}%` }}
        aria-hidden="true"
      />

      {/* Precision frame micro-ticks (when zoomed into short durations) */}
      {frameTicks.map((pct, idx) => (
        <span
          key={`f-${idx}`}
          className="vs-metric-tick-frame"
          style={{ left: `${pct.toFixed(3)}%` }}
          aria-hidden="true"
        />
      ))}

      {/* Beat & bar ticks (when music is locked / beat grid present) */}
      {beatTicks.map((bt, idx) => (
        <span
          key={`b-${idx}`}
          className={bt.isBar ? 'vs-metric-tick-bar' : 'vs-metric-tick-beat'}
          style={{ left: `${bt.pct.toFixed(3)}%` }}
          aria-hidden="true"
        />
      ))}

      {/* Minor sub-ticks */}
      {minorTicks.map((pct, idx) => (
        <span
          key={`m-${idx}`}
          className="vs-metric-tick-minor"
          style={{ left: `${pct.toFixed(3)}%` }}
          aria-hidden="true"
        />
      ))}

      {/* Labelled major ticks */}
      {majorTicks.map((tick, idx) => {
        const alignClass =
          idx === 0
            ? ' is-start'
            : tick.pct >= 96
              ? ' is-end'
              : '';
        return (
          <span
            key={`M-${idx}`}
            className="vs-metric-tick-major"
            style={{ left: `${tick.pct.toFixed(3)}%` }}
            aria-hidden="true"
          >
            <span className={`vs-metric-tick-label${alignClass}`}>{tick.label}</span>
          </span>
        );
      })}

      {/* Hover hairline & floating timecode tooltip */}
      {hoverInfo && (
        <>
          <span
            className="vs-metric-hover-line"
            style={{ left: `${hoverInfo.pct.toFixed(3)}%` }}
            aria-hidden="true"
          />
          <span
            className="vs-metric-hover-tooltip vs-mono"
            data-testid="preview-ruler-tooltip"
            style={{ left: `${Math.round(tooltipLeftPx)}px` }}
            aria-hidden="true"
          >
            {formatSmpteTimecode(hoverInfo.sec, fps)}
          </span>
        </>
      )}

      {/* Crisp vertical playhead needle */}
      <span
        className="vs-metric-playhead"
        data-testid="preview-ruler-playhead"
        style={{ left: `${playheadPct.toFixed(3)}%` }}
        aria-hidden="true"
      >
        <span className="vs-metric-playhead-cap" />
      </span>
    </div>
  );
};

interface RasterLayerSpec {
  clip: TimelineClip;
  asset: MediaAsset;
  src: string;
  sourceTimeSec: number;
  opacity: number;
  blendMode?: BlendMode;
  txPx: number;
  tyPx: number;
  scaleX: number;
  scaleY: number;
  rotationDeg: number;
  playbackRate: number;
  muted: boolean;
  volume: number;
}

interface Canvas2DBlendCompositorProps {
  layers: RasterLayerSpec[];
  width: number;
  height: number;
  stageBg: string;
  isPlaying: boolean;
  playheadSec: number;
}

const Canvas2DBlendCompositor: React.FC<Canvas2DBlendCompositorProps> = ({
  layers,
  width,
  height,
  stageBg,
  isPlaying,
  playheadSec,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mediaElsRef = useRef<Map<string, HTMLVideoElement | HTMLImageElement>>(new Map());
  const layersRef = useRef<RasterLayerSpec[]>(layers);
  layersRef.current = layers;

  const drawComposite = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, width, height);
    if (stageBg && stageBg !== 'transparent') {
      ctx.fillStyle = stageBg;
      ctx.fillRect(0, 0, width, height);
    }

    for (const layer of layersRef.current) {
      const el = mediaElsRef.current.get(layer.clip.id);
      if (!el) continue;
      const ready =
        el instanceof HTMLVideoElement
          ? el.readyState >= 2 && el.videoWidth > 0
          : el.complete && el.naturalWidth > 0;
      if (!ready) continue;

      const srcW = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
      const srcH = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
      const fitScale = Math.min(width / Math.max(1, srcW), height / Math.max(1, srcH));
      const drawW = srcW * fitScale;
      const drawH = srcH * fitScale;

      ctx.save();
      ctx.globalCompositeOperation = mapBlendModeToCanvasOp(layer.blendMode);
      ctx.globalAlpha = clamp(layer.opacity, 0, 1);
      ctx.translate(width / 2 + layer.txPx, height / 2 + layer.tyPx);
      if (layer.rotationDeg) {
        ctx.rotate((layer.rotationDeg * Math.PI) / 180);
      }
      ctx.scale(layer.scaleX, layer.scaleY);
      ctx.drawImage(el, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();
    }

    ctx.restore();
  }, [width, height, stageBg]);

  useEffect(() => {
    for (const layer of layers) {
      const el = mediaElsRef.current.get(layer.clip.id);
      if (el instanceof HTMLVideoElement) {
        el.muted = layer.muted;
        el.volume = clamp(layer.volume, 0, 1);
        el.playbackRate = clamp(Math.abs(layer.playbackRate), 0.25, 4);
        if (isPlaying && layer.playbackRate > 0) {
          if (Math.abs(el.currentTime - layer.sourceTimeSec) > 0.22) {
            try {
              el.currentTime = Math.max(0, layer.sourceTimeSec);
            } catch {
              // ignore before metadata
            }
          }
          if (el.paused) {
            void el.play().catch(() => {});
          }
        } else {
          if (!el.paused) el.pause();
          if (Math.abs(el.currentTime - layer.sourceTimeSec) > 0.03) {
            try {
              el.currentTime = Math.max(0, layer.sourceTimeSec);
            } catch {
              // ignore
            }
          }
        }
      }
    }
    drawComposite();
  }, [layers, isPlaying, playheadSec, drawComposite]);

  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const loop = () => {
      drawComposite();
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, drawComposite]);

  return (
    <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      <canvas
        ref={canvasRef}
        data-testid="preview-blend-canvas"
        width={width}
        height={height}
        style={{ width: '100%', height: '100%', display: 'block' }}
      />
      <div className="hidden" aria-hidden="true">
        {layers.map((layer) =>
          isPreviewAssetVideo(layer.asset) ? (
            <video
              key={layer.clip.id}
              ref={(node) => {
                if (node) mediaElsRef.current.set(layer.clip.id, node);
                else mediaElsRef.current.delete(layer.clip.id);
              }}
              src={layer.src}
              playsInline
              preload="auto"
              onLoadedData={drawComposite}
              onSeeked={drawComposite}
            />
          ) : (
            <img
              key={layer.clip.id}
              ref={(node) => {
                if (node) mediaElsRef.current.set(layer.clip.id, node);
                else mediaElsRef.current.delete(layer.clip.id);
              }}
              src={layer.src}
              alt=""
              onLoad={drawComposite}
            />
          ),
        )}
      </div>
    </div>
  );
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

export const PreviewPlayer: React.FC<PreviewPlayerProps> = ({
  captureMode = false,
  captureWidth,
  captureHeight,
}) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const selectedClipId = useStudioStore((s) => s.selectedClipId);
  const playheadSec = useStudioStore((s) => s.playheadSec);
  const isPlaying = useStudioStore((s) => s.isPlaying);
  const shuttleRate = useStudioStore((s) => s.shuttleRate);
  const aspectRatio = useStudioStore((s) => s.aspectRatio);
  const previewVolume = useStudioStore((s) => s.previewVolume);
  const previewMuted = useStudioStore((s) => s.previewMuted);
  const showSafeGuides = useStudioStore((s) => s.showSafeGuides);
  const engines = useStudioStore((s) => s.engines);
  const studioConfig = useStudioStore((s) => s.studioConfig);
  const generationThumbCache = useStudioStore((s) => s.generationThumbCache);

  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const stepFrames = useStudioStore((s) => s.stepFrames);
  const togglePlay = useStudioStore((s) => s.togglePlay);
  const pause = useStudioStore((s) => s.pause);
  const shuttleReverse = useStudioStore((s) => s.shuttleReverse);
  const shuttlePause = useStudioStore((s) => s.shuttlePause);
  const shuttleForward = useStudioStore((s) => s.shuttleForward);
  const setAspectRatio = useStudioStore((s) => s.setAspectRatio);
  const togglePreviewMuted = useStudioStore((s) => s.togglePreviewMuted);
  const toggleSafeGuides = useStudioStore((s) => s.toggleSafeGuides);
  const undoOwnerOp = useStudioStore((s) => s.undoOwnerOp);
  const setViewportMode = useStudioStore((s) => s.setViewportMode);
  const toggleCommentMode = useStudioStore((s) => s.toggleCommentMode);
  const setCommentMode = useStudioStore((s) => s.setCommentMode);
  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);
  const setSelectedCommentId = useStudioStore((s) => s.setSelectedCommentId);
  const openInLibrary = useStudioStore((s) => s.openInLibrary);
  const showToast = useStudioStore((s) => s.showToast);
  const exportRoughCut = useStudioStore((s) => s.exportRoughCut);
  const libraryItems = useStudioStore((s) => s.libraryItems);

  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const stageRootRef = useRef<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState({ width: 640, height: 360 });
  const [roughCutBusy, setRoughCutBusy] = useState(false);
  const [threadsGuidePreset, setThreadsGuidePreset] = useState(false);
  const [mediaMenu, setMediaMenu] = useState<{
    clientX: number;
    clientY: number;
    target: MediaContextTarget;
  } | null>(null);

  useEffect(() => {
    if (aspectRatio !== '9:16' && threadsGuidePreset) {
      setThreadsGuidePreset(false);
    }
  }, [aspectRatio, threadsGuidePreset]);

  // Content theme strictly follows project data (never the host UI chrome theme)
  const contentTheme: StudioTheme =
    (captureMode ? getCaptureQueryTheme() : null) ??
    activeProject?.metadata.theme ??
    'dark';

  // Measure preview area for responsive 16:9 / 9:16 / 1:1 framing
  useEffect(() => {
    if (captureMode) return;
    const el = stageContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setContainerSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [captureMode]);

  const fps = activeProject?.metadata.fps ?? 30;
  const totalDurationSec = useMemo(() => {
    if (!activeProject) return 60;
    return Math.max(
      activeProject.metadata.durationSec,
      getTimelineDurationSec(activeProject.timeline),
      1,
    );
  }, [activeProject]);

  // 60 fps requestAnimationFrame playback loop
  useEffect(() => {
    if (captureMode || !isPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      const store = useStudioStore.getState();
      const nextTime = store.playheadSec + dt * store.shuttleRate;

      if (nextTime >= totalDurationSec && store.shuttleRate > 0) {
        store.setPlayheadSec(totalDurationSec);
        store.pause();
        return;
      }
      if (nextTime <= 0 && store.shuttleRate < 0) {
        store.setPlayheadSec(0);
        store.pause();
        return;
      }

      store.setPlayheadSec(nextTime);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [captureMode, isPlaying, totalDurationSec]);

  // Global Read-Only Playback & Comment Shortcuts: Space, J/K/L, C, Esc, Arrows, Owner-Only Ctrl/Cmd+Z
  // (S and Delete/Backspace manual edit shortcuts removed per M4 Read-Only Timeline spec)
  useEffect(() => {
    if (captureMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const st = useStudioStore.getState();
      if (st.settingsOpen) return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (mod && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        void undoOwnerOp();
        return;
      }
      if (mod || e.altKey) return;

      if (e.key === 'Escape') {
        if (st.commentDraft) {
          e.preventDefault();
          setCommentDraft(null);
        } else if (st.openThreadCommentId) {
          e.preventDefault();
          st.setOpenThreadCommentId(null);
        } else if (st.commentMode) {
          e.preventDefault();
          setCommentMode(false);
        } else if (st.selectedCommentId) {
          e.preventDefault();
          setSelectedCommentId(null);
        }
        return;
      }

      // Transport shortcuts apply only in Preview mode (Library grid uses Space/Arrows)
      if (st.viewportMode !== 'preview') return;

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (key === 'j') {
        e.preventDefault();
        shuttleReverse();
      } else if (key === 'k') {
        e.preventDefault();
        shuttlePause();
      } else if (key === 'l') {
        e.preventDefault();
        shuttleForward();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        pause();
        stepFrames(e.shiftKey ? -fps : -1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        pause();
        stepFrames(e.shiftKey ? fps : 1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setPlayheadSec(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setPlayheadSec(totalDurationSec);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    captureMode,
    togglePlay,
    shuttleReverse,
    shuttlePause,
    shuttleForward,
    undoOwnerOp,
    pause,
    stepFrames,
    fps,
    setPlayheadSec,
    totalDurationSec,
    toggleCommentMode,
    setCommentMode,
    setCommentDraft,
    setSelectedCommentId,
  ]);

  // Deterministic Playwright capture hook (ADR Section 5.2)
  useEffect(() => {
    window.__STUDIO_RENDER__ = async (tSec: number) => {
      const store = useStudioStore.getState();
      store.pause();
      store.setPlayheadSec(tSec);

      // Wait two animation frames so React + Three.js SceneClipHost commit synchronously
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );

      const root = stageRootRef.current;
      const missingAssets: string[] = [];
      if (root) {
        root.querySelectorAll('[data-missing-asset="true"]').forEach((el) => {
          missingAssets.push(el.getAttribute('data-asset-id') || 'unknown');
        });
        root.querySelectorAll('img').forEach((img) => {
          if (!img.complete || img.naturalWidth === 0) {
            missingAssets.push(img.getAttribute('src') || 'broken-img');
          }
        });
      }

      const project = useStudioStore.getState().activeProject;
      const activeClipIds =
        project?.timeline.clips
          .filter((c) => tSec >= c.startSec && tSec < c.startSec + c.durationSec)
          .map((c) => c.id) ?? [];

      return {
        ok: missingAssets.length === 0,
        timeSec: tSec,
        activeClipIds,
        missingAssets,
      };
    };

    return () => {
      delete window.__STUDIO_RENDER__;
    };
  }, []);

  // Compute fitted stage dimensions (16:9, 9:16, 4:5, 1:1)
  const designDims = ASPECT_RATIO_DIMENSIONS[aspectRatio];
  const stageDims = useMemo(() => {
    if (captureMode && captureWidth && captureHeight) {
      return { width: captureWidth, height: captureHeight };
    }
    const targetRatio = designDims.width / designDims.height;
    const availW = Math.max(160, containerSize.width - 28);
    const availH = Math.max(120, containerSize.height - 28);

    if (availW / availH > targetRatio) {
      const h = availH;
      return { width: Math.round(h * targetRatio), height: Math.round(h) };
    }
    const w = availW;
    return { width: Math.round(w), height: Math.round(w / targetRatio) };
  }, [captureMode, captureWidth, captureHeight, designDims, containerSize]);

  // Design space coordinates (1920x1080, 1080x1920, 1080x1350, or 1080x1080) -> stage CSS scale
  const stageScale = stageDims.width / designDims.width;

  const projectSlug = activeProject?.metadata.slug ?? 'domios-demo';
  const assetById = useMemo(() => {
    const map = new Map<string, MediaAsset>();
    for (const asset of activeProject?.mediaBin ?? []) {
      map.set(asset.id, asset);
    }
    return map;
  }, [activeProject?.mediaBin]);

  // Evaluate active visual & audio clips at playheadSec
  const { visualLayers, audioLayers } = useMemo(() => {
    if (!activeProject) return { visualLayers: [], audioLayers: [] };

    const tracksById = new Map(
      activeProject.timeline.tracks.map((t) => [t.id, t]),
    );

    const visual: Array<{
      clip: TimelineClip;
      trackOrder: number;
      trackKind: string;
      trackMuted: boolean;
      asset: MediaAsset | null;
      localOffsetSec: number;
      sourceTimeSec: number;
      evaluated: NonNullable<ReturnType<typeof evaluateClipAtTimelineTime>>;
      transition: TransitionStyleResult;
    }> = [];

    const audio: Array<{
      clip: TimelineClip;
      asset: MediaAsset;
      sourceTimeSec: number;
      volume: number;
      muted: boolean;
    }> = [];

    for (const clip of activeProject.timeline.clips) {
      const track = tracksById.get(clip.trackId);
      if (!track || !track.visible) continue;

      const evaluated = evaluateClipAtTimelineTime(clip, playheadSec);
      if (!evaluated) continue;

      const localOffsetSec = Math.max(0, playheadSec - clip.startSec);
      const sourceTimeSec = clip.inSec + localOffsetSec * (clip.playbackRate || 1);
      const asset = clip.mediaId ? assetById.get(clip.mediaId) ?? null : null;

      if (track.kind === 'audio') {
        if (asset) {
          audio.push({
            clip,
            asset,
            sourceTimeSec,
            volume: evaluated.volume * previewVolume,
            muted: previewMuted || track.muted || clip.muted,
          });
        }
        continue;
      }

      const transition = evaluateClipTransitions(clip, localOffsetSec);
      visual.push({
        clip,
        trackOrder: track.order,
        trackKind: track.kind,
        trackMuted: track.muted,
        asset,
        localOffsetSec,
        sourceTimeSec,
        evaluated,
        transition,
      });
    }

    // Visual Z-order: scene3d & video bottom, overlay & caption above
    const kindWeight: Record<string, number> = {
      scene3d: 10,
      video: 20,
      overlay: 30,
      caption: 40,
    };
    visual.sort(
      (a, b) =>
        (kindWeight[a.trackKind] ?? 20) - (kindWeight[b.trackKind] ?? 20) ||
        a.trackOrder - b.trackOrder,
    );

    return { visualLayers: visual, audioLayers: audio };
  }, [activeProject, playheadSec, assetById, previewVolume, previewMuted]);

  // Synchronized captions & project burn-in style (strictly from project data, not UI theme)
  const { activeCaptions, allCaptionCues, captionStyle } = useMemo(() => {
    if (!activeProject) {
      return { activeCaptions: [], allCaptionCues: [], captionStyle: DEFAULT_CAPTION_STYLE };
    }
    const captionTrackVisible =
      activeProject.timeline.tracks.find((t) => t.kind === 'caption')?.visible ??
      true;

    const activeId = activeProject.captions.activeTrackId;
    const track =
      activeProject.captions.tracks.find((t) => t.id === activeId) ??
      activeProject.captions.tracks[0];
    if (!track) {
      return { activeCaptions: [], allCaptionCues: [], captionStyle: DEFAULT_CAPTION_STYLE };
    }
    const active = track.cues.filter(
      (cue) => playheadSec >= cue.startSec && playheadSec <= cue.endSec,
    );
    return {
      activeCaptions: captionTrackVisible ? active : [],
      allCaptionCues: track.cues,
      captionStyle: track.burnInStyle ?? DEFAULT_CAPTION_STYLE,
    };
  }, [activeProject, playheadSec]);

  // Suppress duplicate built-in caption overlay when an active HTML caption overlay clip renders captions
  const hasActiveCaptionOverlayClip = useMemo(
    () =>
      visualLayers.some(
        (l) => Boolean(l.clip.overlay && l.clip.overlay.manifest.kind === 'caption'),
      ),
    [visualLayers],
  );

  // Canvas background is strictly project content — never swapped for light UI theme
  const stageBg =
    activeProject?.metadata.canvas.backgroundColor || DEFAULT_CANVAS_BG;
  const isTransparentStage =
    stageBg === 'transparent' ||
    stageBg.startsWith('rgba(') ||
    stageBg.startsWith('hsla(');

  const isEmptyProject = Boolean(
    !captureMode &&
      activeProject &&
      activeProject.timeline.clips.length === 0 &&
      activeProject.mediaBin.length === 0,
  );

  const hasShotSlots = useMemo(
    () => Boolean(activeProject?.timeline.clips.some((c) => Boolean(c.slot))),
    [activeProject?.timeline.clips],
  );

  const captionPrimaryCss = assColorToCss(captionStyle.primaryColor);
  const captionBackCss = assColorToCss(captionStyle.backColor);
  const captionOutlineCss = assColorToCss(captionStyle.outlineColor);
  const captionMarginBottomPx = Math.max(
    8,
    Math.round(
      (aspectRatio === '9:16'
        ? captionStyle.marginV9x16
        : aspectRatio === '4:5'
          ? captionStyle.marginV4x5
          : captionStyle.marginV16x9) * stageScale,
    ),
  );
  const captionFontPx = Math.max(
    12,
    Math.round(captionStyle.fontSize * 1.45 * stageScale),
  );

  const activeRevealEffectRegion = useMemo(() => {
    const regions = activeProject?.timeline.effectRegions ?? [];
    return (
      regions.find(
        (r) =>
          r.kind === 'reveal' &&
          playheadSec >= r.startSec - 0.001 &&
          playheadSec <= r.endSec + 0.001,
      ) ?? null
    );
  }, [activeProject?.timeline.effectRegions, playheadSec]);

  const activeReveal: ClayReveal | null = useMemo(() => {
    if (activeProject?.reveal?.enabled) return activeProject.reveal;
    const clipReveal = visualLayers.find((l) => l.clip.reveal?.enabled)?.clip.reveal;
    return clipReveal ?? null;
  }, [activeProject?.reveal, visualLayers]);

  const revealComputed = useMemo(() => {
    if (activeRevealEffectRegion) {
      const span = Math.max(0.05, activeRevealEffectRegion.endSec - activeRevealEffectRegion.startSec);
      const progress = clamp((playheadSec - activeRevealEffectRegion.startSec) / span, 0, 1);
      const rawDir = String(activeRevealEffectRegion.params?.direction ?? 'se').toLowerCase();
      const direction: RevealDirection = rawDir === 'sw' ? 'sw' : 'se';
      const { clipPath, seamLine } = buildDiagonalRevealClipPath(direction, progress);
      const clayId =
        typeof activeRevealEffectRegion.params?.clayMediaId === 'string'
          ? activeRevealEffectRegion.params.clayMediaId
          : undefined;
      const clayAsset = clayId ? assetById.get(clayId) ?? null : null;
      return {
        progress,
        direction,
        clipPath,
        seamLine,
        clayAsset,
        startFrame: Math.floor(activeRevealEffectRegion.startSec * fps),
        lengthFrames: Math.max(1, Math.round(span * fps)),
      };
    }
    if (!activeReveal || !activeReveal.enabled) return null;
    const curFrame = Math.floor(playheadSec * fps);
    const sf = Math.max(0, Math.floor(activeReveal.startFrame || 0));
    const len = Math.max(
      1,
      Math.floor(
        activeReveal.lengthFrames !== undefined
          ? activeReveal.lengthFrames
          : activeReveal.endFrame !== undefined
            ? activeReveal.endFrame - sf
            : 24,
      ),
    );
    const progress = clamp((curFrame - sf) / len, 0, 1);
    const direction: RevealDirection = activeReveal.direction === 'sw' ? 'sw' : 'se';
    const { clipPath, seamLine } = buildDiagonalRevealClipPath(direction, progress);
    const clayAsset = activeReveal.clayMediaId ? assetById.get(activeReveal.clayMediaId) ?? null : null;
    return {
      progress,
      direction,
      clipPath,
      seamLine,
      clayAsset,
      startFrame: sf,
      lengthFrames: len,
    };
  }, [activeRevealEffectRegion, activeReveal, playheadSec, fps, assetById]);

  const activeSafeZone = useMemo(() => {
    if (aspectRatio === '9:16') {
      return threadsGuidePreset
        ? DESTINATION_SAFE_ZONES.threads_9x16
        : DESTINATION_SAFE_ZONES.short_9x16_cut;
    }
    if (aspectRatio === '4:5') return DESTINATION_SAFE_ZONES.instagram_4x5_feed;
    if (aspectRatio === '1:1') return DESTINATION_SAFE_ZONES.square_1x1;
    return DESTINATION_SAFE_ZONES.hero_16x9_master;
  }, [aspectRatio, threadsGuidePreset]);

  const safeGuidePresetLabel =
    aspectRatio === '9:16' && threadsGuidePreset ? 'Threads' : aspectRatio;

  // Generalized After-Effects-style layer compositing (matching shared compositing-core.mjs & FFmpeg export)
  const { compositingLayers, useGeneralizedCompositing } = useMemo(() => {
    const anyCompositing = visualLayers.some((layer) =>
      clipHasCompositing(layer.clip, {
        canvasWidth: designDims.width,
        canvasHeight: designDims.height,
      }),
    );
    if (!anyCompositing) {
      return { compositingLayers: [] as CompositingLayerInput[], useGeneralizedCompositing: false };
    }

    const layers: CompositingLayerInput[] = [];
    for (const layer of visualLayers) {
      const { clip, asset, trackOrder, localOffsetSec, sourceTimeSec, evaluated, transition, trackMuted } =
        layer;
      if (isClipGenerationActive(clip) || clip.overlay || clip.slot) continue;
      if (!asset) continue;
      if (
        asset.kind !== 'video' &&
        asset.kind !== 'image' &&
        asset.kind !== 'generated' &&
        asset.kind !== 'reference'
      ) {
        continue;
      }
      layers.push({
        clip,
        asset,
        src: getMediaStreamUrl(projectSlug, asset),
        trackOrder,
        localOffsetSec,
        sourceTimeSec,
        transitionOpacityMultiplier: transition.opacityMultiplier,
        playbackRate: (clip.playbackRate || 1) * shuttleRate,
        muted: captureMode || previewMuted || trackMuted || clip.muted,
        volume: evaluated.volume * previewVolume,
      });
    }

    // Match server/compositing-export.mjs z-order: lowest trackOrder bottom -> highest top
    layers.sort((a, b) => {
      const orderDiff = a.trackOrder - b.trackOrder;
      if (orderDiff !== 0) return orderDiff;
      if (a.clip.trackId !== b.clip.trackId) {
        return String(a.clip.trackId).localeCompare(String(b.clip.trackId));
      }
      return a.clip.startSec - b.clip.startSec;
    });

    return {
      compositingLayers: layers,
      useGeneralizedCompositing: layers.length > 0,
    };
  }, [
    visualLayers,
    designDims.width,
    designDims.height,
    projectSlug,
    shuttleRate,
    captureMode,
    previewMuted,
    previewVolume,
  ]);

  const compositingClipIds = useMemo(
    () => new Set(useGeneralizedCompositing ? compositingLayers.map((l) => l.clip.id) : []),
    [useGeneralizedCompositing, compositingLayers],
  );

  // Selected-only evaluated masks for clean read-only SVG handle overlay (never rendered in captureMode)
  const selectedMaskedLayer = useMemo(() => {
    if (captureMode || !selectedClipId) return null;
    const layer = visualLayers.find((l) => l.clip.id === selectedClipId);
    if (!layer) return null;
    const evaluated = evaluateClipCompositingAt(layer.clip, layer.localOffsetSec, {
      canvasWidth: designDims.width,
      canvasHeight: designDims.height,
    });
    if (evaluated.masks.length === 0) return null;
    return {
      clipId: layer.clip.id,
      masks: evaluated.masks,
    };
  }, [captureMode, selectedClipId, visualLayers, designDims.width, designDims.height]);

  // Separate raster layers (video/image/generated) that need Canvas2D RGB blend parity
  const { rasterBlendLayers, useCanvas2DBlend } = useMemo(() => {
    if (useGeneralizedCompositing) {
      return { rasterBlendLayers: [] as RasterLayerSpec[], useCanvas2DBlend: false };
    }
    const raster: RasterLayerSpec[] = [];
    for (const layer of visualLayers) {
      const { clip, asset, sourceTimeSec, evaluated, transition, trackMuted } = layer;
      if (isClipGenerationActive(clip) || clip.overlay || clip.slot) continue;
      if (!asset) continue;
      if (asset.kind !== 'video' && asset.kind !== 'image' && asset.kind !== 'generated') continue;
      raster.push({
        clip,
        asset,
        src: getMediaStreamUrl(projectSlug, asset),
        sourceTimeSec,
        opacity: clamp(evaluated.opacity * transition.opacityMultiplier, 0, 1),
        blendMode: clip.blendMode,
        txPx: evaluated.position.x * stageScale,
        tyPx: evaluated.position.y * stageScale,
        scaleX: evaluated.scale.x,
        scaleY: evaluated.scale.y,
        rotationDeg: evaluated.rotation,
        playbackRate: (clip.playbackRate || 1) * shuttleRate,
        muted: captureMode || previewMuted || trackMuted || clip.muted,
        volume: evaluated.volume * previewVolume,
      });
    }
    const needsBlend =
      raster.length >= 2 ||
      raster.some((r) => Boolean(r.blendMode && r.blendMode !== 'normal') || Boolean(r.clip.blendRegion));
    return { rasterBlendLayers: raster, useCanvas2DBlend: needsBlend };
  }, [useGeneralizedCompositing, visualLayers, projectSlug, stageScale, shuttleRate, captureMode, previewMuted, previewVolume]);

  const rasterClipIds = useMemo(
    () => new Set(useCanvas2DBlend ? rasterBlendLayers.map((r) => r.clip.id) : []),
    [useCanvas2DBlend, rasterBlendLayers],
  );

  const renderVisualLayersStack = (
    targetDims: { width: number; height: number },
    keyPrefix: string,
  ) => {
    const localScale = targetDims.width / designDims.width;
    const showGeneralizedCanvas = useGeneralizedCompositing && compositingLayers.length > 0;
    const showCanvasComposite = !showGeneralizedCanvas && useCanvas2DBlend && rasterBlendLayers.length > 0;

    return (
      <>
        {showGeneralizedCanvas && (
          <CompositingPreviewCanvas
            layers={compositingLayers}
            width={targetDims.width}
            height={targetDims.height}
            designWidth={designDims.width}
            designHeight={designDims.height}
            stageBg={stageBg}
            isPlaying={isPlaying && !captureMode}
            playheadSec={playheadSec}
          />
        )}

        {showCanvasComposite && (
          <Canvas2DBlendCompositor
            layers={rasterBlendLayers}
            width={targetDims.width}
            height={targetDims.height}
            stageBg={stageBg}
            isPlaying={isPlaying && !captureMode}
            playheadSec={playheadSec}
          />
        )}

        {visualLayers.map((layer) => {
          const { clip, asset, sourceTimeSec, evaluated, transition, trackKind, trackMuted } = layer;
          const genActive = isClipGenerationActive(clip);
          if (genActive && captureMode) return null;
          if (showGeneralizedCanvas && compositingClipIds.has(clip.id)) return null;
          if (showCanvasComposite && rasterClipIds.has(clip.id)) return null;

          const opacity = clamp(evaluated.opacity * transition.opacityMultiplier, 0, 1);
          const txPx = evaluated.position.x * localScale;
          const tyPx = evaluated.position.y * localScale;
          const transformStr = `translate(${txPx}px, ${tyPx}px) translate(${transition.translateXPercent}%, ${transition.translateYPercent}%) scale(${evaluated.scale.x}, ${evaluated.scale.y}) rotate(${evaluated.rotation}deg)`;
          const cssBlendMode =
            clip.blendMode && clip.blendMode !== 'normal'
              ? clip.blendMode === 'add'
                ? 'plus-lighter'
                : clip.blendMode
              : undefined;

          const genDisplay = genActive
            ? buildGenerationBoxDisplay(clip, engines, studioConfig?.renderNodes ?? [])
            : null;
          const genThumbUrl =
            genActive && genDisplay?.canShowLiveThumb
              ? generationThumbCache[clip.id]?.url ??
                resolveGenerationThumbUrl(projectSlug, clip, activeProject?.mediaBin ?? [])
              : null;
          const trackHueVar =
            trackKind === 'scene3d'
              ? 'var(--vs-track-scene3d)'
              : trackKind === 'overlay'
                ? 'var(--vs-track-overlay)'
                : trackKind === 'caption'
                  ? 'var(--vs-track-caption)'
                  : trackKind === 'audio'
                    ? 'var(--vs-track-audio)'
                    : 'var(--vs-track-video)';

          const pipInset = (clip.transform as { insetPx?: number }).insetPx;
          const pipRadius = (clip.transform as { borderRadius?: number }).borderRadius;
          const isPip = pipInset !== undefined || pipRadius !== undefined;
          const pipRadiusPx = isPip
            ? Math.max(4, Math.round((pipRadius ?? 10) * localScale))
            : undefined;
          const isLandscapeInVertical =
            aspectRatio === '9:16' &&
            !isPip &&
            asset &&
            ((asset.width && asset.height && asset.width > asset.height) ||
              asset.kind === 'html_scene');

          return (
            <div
              key={`${keyPrefix}-${clip.id}`}
              data-clip-layer={clip.id}
              data-pip-clip={isPip ? 'true' : undefined}
              data-blurred-fill={isLandscapeInVertical ? 'true' : undefined}
              style={{
                position: 'absolute',
                inset: 0,
                opacity,
                transform: transformStr,
                transformOrigin: `${clip.transform.anchorX * 100}% ${clip.transform.anchorY * 100}%`,
                clipPath: transition.clipPath,
                mixBlendMode: cssBlendMode as React.CSSProperties['mixBlendMode'],
                borderRadius: pipRadiusPx !== undefined ? `${pipRadiusPx}px` : undefined,
                overflow: isPip ? 'hidden' : undefined,
                boxShadow: isPip ? '0 6px 20px rgba(0, 0, 0, 0.38)' : undefined,
                willChange: 'transform, opacity',
              }}
            >
              {genActive && genDisplay ? (
                <div
                  data-testid={`preview-gen-frame-${clip.id}`}
                  data-gen-status={genDisplay.status}
                  className="vs-preview-gen-frame"
                  style={{ '--gen-track-hue': trackHueVar } as React.CSSProperties}
                >
                  {genThumbUrl ? (
                    <>
                      <img
                        src={genThumbUrl}
                        alt={clip.name}
                        className="vs-preview-gen-thumb"
                        data-testid={`preview-gen-thumb-${clip.id}`}
                      />
                      <div
                        className="vs-preview-gen-label"
                        style={{ position: 'absolute', bottom: '14px', left: '14px' }}
                      >
                        <span
                          className={`vs-status-dot ${
                            genDisplay.statusTone === 'accent'
                              ? 'vs-status-dot-accent vs-status-dot-breathing'
                              : genDisplay.statusTone === 'warn'
                                ? 'vs-status-dot-warn'
                                : genDisplay.statusTone === 'err'
                                  ? 'vs-status-dot-err'
                                  : 'vs-status-dot-muted'
                          }`}
                          aria-hidden="true"
                        />
                        <span>{genDisplay.previewCenteredLabel}</span>
                      </div>
                    </>
                  ) : (
                    <div className="vs-preview-gen-label" data-testid={`preview-gen-label-${clip.id}`}>
                      <span
                        className={`vs-status-dot ${
                          genDisplay.statusTone === 'accent'
                            ? 'vs-status-dot-accent vs-status-dot-breathing'
                            : genDisplay.statusTone === 'warn'
                              ? 'vs-status-dot-warn'
                              : genDisplay.statusTone === 'err'
                                ? 'vs-status-dot-err'
                                : 'vs-status-dot-muted'
                        }`}
                        aria-hidden="true"
                      />
                      <span>{genDisplay.previewCenteredLabel}</span>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {isLandscapeInVertical && asset && (isPreviewAssetVideo(asset) || isPreviewAssetImage(asset)) && (
                    <div
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        inset: '-8%',
                        filter: 'blur(22px) brightness(0.62)',
                        transform: 'scale(1.16)',
                        pointerEvents: 'none',
                        overflow: 'hidden',
                      }}
                    >
                      {isPreviewAssetVideo(asset) ? (
                        <VideoClipLayer
                          src={getMediaStreamUrl(projectSlug, asset)}
                          sourceTimeSec={sourceTimeSec}
                          isPlaying={isPlaying && !captureMode}
                          playbackRate={(clip.playbackRate || 1) * shuttleRate}
                          volume={0}
                          muted
                        />
                      ) : (
                        <img
                          src={getMediaStreamUrl(projectSlug, asset)}
                          alt=""
                          style={{
                            width: '100%',
                            height: '100%',
                            objectFit: 'cover',
                            display: 'block',
                          }}
                        />
                      )}
                    </div>
                  )}

                  {clip.overlay && (
                    <OverlayClipHost
                      clipId={clip.id}
                      projectSlug={projectSlug}
                      overlay={clip.overlay}
                      timeSec={playheadSec}
                      width={targetDims.width}
                      height={targetDims.height}
                      aspect={aspectRatio}
                      theme={contentTheme}
                      fps={fps}
                      cues={allCaptionCues}
                      activeCues={activeCaptions}
                      captureMode={captureMode}
                    />
                  )}

                  {clip.slot &&
                    !clip.overlay &&
                    (() => {
                      const resolved = resolveShotSlotPlayback(
                        clip,
                        activeProject?.mediaBin ?? [],
                      );
                      const slotStatus = formatShotSlotStatus(
                        clip.slot.status,
                        clip.generation?.progress,
                      );
                      const primaryStream = resolved.path
                        ? resolveSlotAssetPlaybackUrl(
                            projectSlug,
                            resolved.path,
                            activeProject?.mediaBin ?? [],
                          )
                        : null;
                      const firstKey =
                        resolved.mode === 'slate' ? getFirstSlotKey(clip.slot) : null;
                      const keyStream =
                        resolved.mode === 'slate' && firstKey?.path
                          ? resolveSlotAssetPlaybackUrl(
                              projectSlug,
                              firstKey.path,
                              activeProject?.mediaBin ?? [],
                            )
                          : null;
                      const mediaStream = primaryStream ?? keyStream;
                      const effectiveMode = primaryStream
                        ? resolved.mode
                        : keyStream
                          ? 'key'
                          : 'slate';
                      const applyGrey = Boolean(primaryStream && resolved.isGrey);
                      return (
                        <div
                          data-testid={`preview-slot-layer-${clip.id}`}
                          data-agent-id={`shot:${clip.slot.shotId}`}
                          data-slot-playback-mode={effectiveMode}
                          style={{ position: 'relative', width: '100%', height: '100%' }}
                        >
                          {mediaStream && effectiveMode !== 'slate' ? (
                            mediaStream.isVideo ? (
                              <div
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  filter: applyGrey ? 'grayscale(1)' : undefined,
                                }}
                              >
                                <VideoClipLayer
                                  src={mediaStream.url}
                                  sourceTimeSec={sourceTimeSec}
                                  isPlaying={isPlaying && !captureMode}
                                  playbackRate={(clip.playbackRate || 1) * shuttleRate}
                                  volume={evaluated.volume * previewVolume}
                                  muted={
                                    captureMode ||
                                    previewMuted ||
                                    trackMuted ||
                                    clip.muted ||
                                    keyPrefix !== 'main'
                                  }
                                />
                              </div>
                            ) : (
                              <img
                                src={mediaStream.url}
                                alt={resolved.label}
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  objectFit: 'contain',
                                  display: 'block',
                                  filter: applyGrey ? 'grayscale(1)' : undefined,
                                }}
                              />
                            )
                          ) : (
                            <div className="vs-slot-preview-slate">
                              <span className="vs-mono text-[15px] font-semibold">
                                {clip.slot.shotId}
                              </span>
                              {clip.name && clip.name !== clip.slot.shotId && (
                                <span className="text-[13px] font-medium">
                                  {clip.name}
                                </span>
                              )}
                              <span className="vs-status">
                                <span
                                  className={`vs-status-dot ${slotStatus.dotClass}`}
                                  aria-hidden="true"
                                />
                                <span>{slotStatus.label}</span>
                              </span>
                              {clip.slot.prompt && (
                                <p
                                  className="vs-muted m-0 max-w-[420px] text-[12px] leading-snug"
                                >
                                  {clip.slot.prompt.length > 140
                                    ? `${clip.slot.prompt.slice(0, 139)}…`
                                    : clip.slot.prompt}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                  {!clip.overlay && !clip.slot && asset?.kind === 'html_scene' && (
                    <SceneClipHost
                      clipId={clip.id}
                      projectSlug={projectSlug}
                      asset={asset}
                      localTime={sourceTimeSec}
                      durationSec={clip.durationSec}
                      width={targetDims.width}
                      height={targetDims.height}
                      theme={contentTheme}
                      sceneProps={clip.sceneProps}
                    />
                  )}

                  {!clip.overlay && !clip.slot && isPreviewAssetVideo(asset) && asset && (
                    <VideoClipLayer
                      src={getMediaStreamUrl(projectSlug, asset)}
                      sourceTimeSec={sourceTimeSec}
                      isPlaying={isPlaying && !captureMode}
                      playbackRate={(clip.playbackRate || 1) * shuttleRate}
                      volume={evaluated.volume * previewVolume}
                      muted={captureMode || previewMuted || trackMuted || clip.muted || keyPrefix !== 'main'}
                    />
                  )}

                  {!clip.overlay && !clip.slot && isPreviewAssetImage(asset) && asset && (
                    <img
                      src={getMediaStreamUrl(projectSlug, asset)}
                      alt={asset.name}
                      style={{
                        position: 'relative',
                        width: '100%',
                        height: '100%',
                        objectFit: 'contain',
                        display: 'block',
                      }}
                    />
                  )}

                  {!clip.overlay && !clip.slot && clip.textContent && (
                    <div
                      style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent:
                          clip.textContent.align === 'left'
                            ? 'flex-start'
                            : clip.textContent.align === 'right'
                              ? 'flex-end'
                              : 'center',
                        padding: `${Math.round(48 * localScale)}px`,
                        pointerEvents: 'none',
                      }}
                    >
                      <div
                        style={{
                          padding: `${Math.round(14 * localScale)}px ${Math.round(28 * localScale)}px`,
                          borderRadius: `${Math.round(10 * localScale)}px`,
                          background:
                            contentTheme === 'light'
                              ? clip.textContent.backgroundLight
                              : clip.textContent.backgroundDark,
                          color:
                            contentTheme === 'light'
                              ? clip.textContent.colorLight
                              : clip.textContent.colorDark,
                          fontFamily: clip.textContent.fontFamily,
                          fontSize: `${Math.max(12, Math.round(clip.textContent.fontSizePx * localScale))}px`,
                          fontWeight: clip.textContent.fontWeight,
                          textAlign: clip.textContent.align,
                          border:
                            contentTheme === 'light'
                              ? '1px solid rgba(15, 23, 42, 0.16)'
                              : '1px solid rgba(248, 250, 252, 0.18)',
                          maxWidth: '90%',
                          whiteSpace: 'pre-wrap',
                        }}
                      >
                        {clip.textContent.text}
                      </div>
                    </div>
                  )}

                  {!clip.overlay && !clip.slot && !asset && !clip.textContent && trackKind !== 'caption' && (
                    <div
                      style={{
                        width: '100%',
                        height: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color:
                          contentTheme === 'light'
                            ? 'rgba(15, 23, 42, 0.92)'
                            : 'rgba(248, 250, 252, 0.92)',
                        fontSize: '14px',
                        fontWeight: 600,
                      }}
                    >
                      {clip.name}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </>
    );
  };

  const renderFinalWithOptionalReveal = (
    targetDims: { width: number; height: number },
    keyPrefix: string,
  ) => {
    if (!revealComputed) {
      return renderVisualLayersStack(targetDims, keyPrefix);
    }

    const clayLayer = revealComputed.clayAsset ? (
      isPreviewAssetVideo(revealComputed.clayAsset) ? (
        <VideoClipLayer
          src={getMediaStreamUrl(projectSlug, revealComputed.clayAsset)}
          sourceTimeSec={playheadSec}
          isPlaying={isPlaying && !captureMode}
          playbackRate={shuttleRate}
          volume={0}
          muted
        />
      ) : (
        <img
          src={getMediaStreamUrl(projectSlug, revealComputed.clayAsset)}
          alt={revealComputed.clayAsset.name}
          style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
        />
      )
    ) : (
      <div
        style={{
          position: 'absolute',
          inset: 0,
          filter: 'grayscale(1) contrast(0.92) brightness(1.04)',
        }}
      >
        {renderVisualLayersStack(targetDims, `${keyPrefix}-clay`)}
      </div>
    );

    return (
      <div
        data-testid="preview-reveal-overlay"
        data-reveal-direction={revealComputed.direction}
        data-reveal-progress={revealComputed.progress.toFixed(3)}
        style={{ position: 'absolute', inset: 0 }}
      >
        {/* Underlying structure / clay pass */}
        <div style={{ position: 'absolute', inset: 0 }}>{clayLayer}</div>

        {/* Revealed Final composite clipped along exact diagonal band */}
        <div
          style={{
            position: 'absolute',
            inset: 0,
            clipPath: revealComputed.clipPath,
          }}
        >
          {renderVisualLayersStack(targetDims, keyPrefix)}
        </div>

        {/* Subtle 1px diagonal seam guide (strictly shown only when Guides is ON; hidden in captureMode) */}
        {!captureMode && showSafeGuides && revealComputed.seamLine && (
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              pointerEvents: 'none',
              zIndex: 22,
            }}
          >
            <line
              x1={revealComputed.seamLine.x1}
              y1={revealComputed.seamLine.y1}
              x2={revealComputed.seamLine.x2}
              y2={revealComputed.seamLine.y2}
              stroke="var(--vs-accent)"
              strokeWidth="0.4"
              strokeOpacity="0.85"
            />
          </svg>
        )}
      </div>
    );
  };

  const topClipUnderPlayhead = useMemo(() => {
    for (let i = visualLayers.length - 1; i >= 0; i -= 1) {
      const layer = visualLayers[i];
      if (!layer.clip.overlay && layer.trackKind !== 'caption') {
        return layer;
      }
    }
    return visualLayers[visualLayers.length - 1] ?? null;
  }, [visualLayers]);

  const handleExportRoughCut = useCallback(async () => {
    if (roughCutBusy) return;
    setRoughCutBusy(true);
    try {
      await exportRoughCut();
    } finally {
      setRoughCutBusy(false);
    }
  }, [roughCutBusy, exportRoughCut]);

  const openPreviewMediaMenu = (clientX: number, clientY: number) => {
    const targetLayer = topClipUnderPlayhead;
    if (!targetLayer) {
      if (!activeProject) return;
      setMediaMenu({
        clientX,
        clientY,
        target: {
          id: activeProject.metadata.slug,
          name: activeProject.metadata.title || 'Preview',
          source: 'preview',
        },
      });
      return;
    }
    const { clip, asset } = targetLayer;
    const libMatch = clip.mediaId
      ? libraryItems.find((i) => i.id === clip.mediaId) ?? null
      : null;
    const relPath =
      asset?.relPath ??
      libMatch?.relPath ??
      clip.slot?.takes?.find((t) => t.id === clip.slot?.selectedTakeId)?.path ??
      clip.slot?.keys?.[0]?.path ??
      clip.overlay?.overlayDir ??
      null;
    setMediaMenu({
      clientX,
      clientY,
      target: {
        id: clip.id,
        name: clip.name,
        source: 'preview',
        absPath: libMatch?.absPath ?? null,
        relPath,
        libraryItemId: libMatch?.id ?? asset?.id ?? null,
      },
    });
  };

  const safeTopPct = (activeSafeZone.topPx / activeSafeZone.height) * 100;
  const safeBottomPct = (activeSafeZone.bottomPx / activeSafeZone.height) * 100;
  const safeLeftPct = (activeSafeZone.leftPx / activeSafeZone.width) * 100;
  const safeRightPct = (activeSafeZone.rightPx / activeSafeZone.width) * 100;

  // Broadcast action-safe (outer) & title-safe (inner) insets across 16:9, 9:16, 4:5, 1:1 & Threads
  const isVerticalSafe = aspectRatio === '9:16';
  const actionSafeRect = isVerticalSafe
    ? {
        top: safeTopPct,
        bottom: safeBottomPct,
        left: safeLeftPct,
        right: safeRightPct,
      }
    : {
        top: Math.min(5, safeTopPct),
        bottom: Math.min(5, safeBottomPct),
        left: Math.min(5, safeLeftPct),
        right: Math.min(5, safeRightPct),
      };
  const titleSafeRect = isVerticalSafe
    ? {
        top: safeTopPct + 2.5,
        bottom: safeBottomPct + 2.5,
        left: safeLeftPct + 4,
        right: safeRightPct + 4,
      }
    : {
        top: Math.max(10, safeTopPct),
        bottom: Math.max(10, safeBottomPct),
        left: Math.max(10, safeLeftPct),
        right: Math.max(10, safeRightPct),
      };

  const stageElement = (
    <div
      ref={stageRootRef}
      data-testid="preview-stage"
      data-agent-id="player-stage"
      data-aspect-ratio={aspectRatio}
      data-content-theme={contentTheme}
      data-view-mode="final"
      className={isTransparentStage && !captureMode ? 'vs-stage-checker' : undefined}
      onContextMenu={(e) => {
        if (captureMode || !topClipUnderPlayhead) return;
        e.preventDefault();
        openPreviewMediaMenu(e.clientX, e.clientY);
      }}
      style={{
        position: 'relative',
        width: `${stageDims.width}px`,
        height: `${stageDims.height}px`,
        backgroundColor: stageBg,
        overflow: 'hidden',
        borderRadius: captureMode ? 0 : '2px',
        boxShadow: captureMode ? 'none' : '0 0 0 1px var(--vs-border-subtle)',
      }}
    >
      {/* Final Cut Visual Stack (always renders final cut; take/guide compare lives in TakesCompareModal) */}
      {renderFinalWithOptionalReveal(stageDims, 'main')}

      {/* Selected-Only Read-Only SVG Mask Outlines & Handles (zero banners; NEVER rendered in captureMode) */}
      {selectedMaskedLayer && !captureMode && (
        <MaskOverlayHandles
          clipId={selectedMaskedLayer.clipId}
          masks={selectedMaskedLayer.masks}
          width={stageDims.width}
          height={stageDims.height}
        />
      )}

      {/* Synchronized Captions Overlay (skipped when an HTML caption overlay clip renders captions) */}
      {activeCaptions.length > 0 && !hasActiveCaptionOverlayClip && (
        <div
          data-testid="caption-overlay"
          style={{
            position: 'absolute',
            left: '6%',
            right: '6%',
            bottom: `${captionMarginBottomPx}px`,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '4px',
            pointerEvents: 'none',
            zIndex: 30,
          }}
        >
          {activeCaptions.map((cue) => (
            <div
              key={cue.id}
              style={{
                padding: `${Math.max(4, Math.round(8 * stageScale))}px ${Math.max(10, Math.round(18 * stageScale))}px`,
                borderRadius: `${Math.max(4, Math.round(6 * stageScale))}px`,
                background: captionBackCss,
                color: captionPrimaryCss,
                fontFamily: captionStyle.fontName,
                fontSize: `${captionFontPx}px`,
                fontWeight: 600,
                lineHeight: 1.35,
                textAlign: 'center',
                maxWidth: '92%',
                textShadow:
                  captionStyle.outline > 0 || captionStyle.shadow > 0
                    ? `0 ${Math.max(1, Math.round(captionStyle.shadow * stageScale))}px ${Math.max(2, Math.round(captionStyle.outline * 2 * stageScale))}px ${captionOutlineCss}`
                    : 'none',
              }}
            >
              {cue.text}
            </div>
          ))}
        </div>
      )}

      {/* Aspect-Accurate Safe-Area Framing Guides (not drawn in captureMode) */}
      {showSafeGuides && !captureMode && (
        <div
          data-testid="preview-safe-guides"
          data-safe-zone={safeGuidePresetLabel}
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            zIndex: 40,
          }}
        >
          {/* Outer Action-Safe Guide Rectangle */}
          <div
            data-testid="preview-safe-action"
            style={{
              position: 'absolute',
              top: `${actionSafeRect.top.toFixed(2)}%`,
              bottom: `${actionSafeRect.bottom.toFixed(2)}%`,
              left: `${actionSafeRect.left.toFixed(2)}%`,
              right: `${actionSafeRect.right.toFixed(2)}%`,
              border: '1.5px dashed var(--vs-yellow)',
              boxShadow:
                '0 0 0 1px rgba(0, 0, 0, 0.58), inset 0 0 0 1px rgba(0, 0, 0, 0.42)',
            }}
          >
            <span
              style={{
                position: 'absolute',
                top: '5px',
                left: '6px',
                padding: '1px 5px',
                borderRadius: '3px',
                background: 'var(--vs-media-scrim)',
                color: 'white',
                fontSize: '11px',
                lineHeight: 1.25,
                whiteSpace: 'nowrap',
              }}
            >
              Action safe ({safeGuidePresetLabel})
            </span>
          </div>

          {/* Inner Title-Safe Guide Rectangle */}
          <div
            data-testid="preview-safe-title"
            style={{
              position: 'absolute',
              top: `${titleSafeRect.top.toFixed(2)}%`,
              bottom: `${titleSafeRect.bottom.toFixed(2)}%`,
              left: `${titleSafeRect.left.toFixed(2)}%`,
              right: `${titleSafeRect.right.toFixed(2)}%`,
              border: '1.5px dashed var(--vs-accent)',
              boxShadow:
                '0 0 0 1px rgba(0, 0, 0, 0.55), inset 0 0 0 1px rgba(0, 0, 0, 0.38)',
            }}
          >
            <span
              style={{
                position: 'absolute',
                bottom: '5px',
                left: '6px',
                padding: '1px 5px',
                borderRadius: '3px',
                background: 'var(--vs-media-scrim)',
                color: 'white',
                fontSize: '11px',
                lineHeight: 1.25,
                whiteSpace: 'nowrap',
              }}
            >
              Title safe
            </span>
          </div>

          {activeSafeZone.innerRect && (
            <div
              data-testid="preview-safe-zone-4x5"
              style={{
                position: 'absolute',
                left: `${((activeSafeZone.innerRect.x / activeSafeZone.width) * 100).toFixed(2)}%`,
                top: `${((activeSafeZone.innerRect.y / activeSafeZone.height) * 100).toFixed(2)}%`,
                width: `${((activeSafeZone.innerRect.width / activeSafeZone.width) * 100).toFixed(2)}%`,
                height: `${((activeSafeZone.innerRect.height / activeSafeZone.height) * 100).toFixed(2)}%`,
                border: '1.5px solid color-mix(in srgb, var(--vs-accent) 88%, white)',
                boxShadow:
                  '0 0 0 1px rgba(0, 0, 0, 0.55), inset 0 0 0 1px rgba(0, 0, 0, 0.35)',
              }}
            >
              <span
                style={{
                  position: 'absolute',
                  bottom: '5px',
                  right: '6px',
                  padding: '1px 5px',
                  borderRadius: '3px',
                  background: 'var(--vs-media-scrim)',
                  color: 'white',
                  fontSize: '11px',
                  lineHeight: 1.25,
                  whiteSpace: 'nowrap',
                }}
              >
                {threadsGuidePreset
                  ? 'Threads 4:5 safe'
                  : activeSafeZone.innerRect.label || '4:5 safe zone'}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Region Feedback Comment Overlay & Frame Pins (NEVER rendered in captureMode / exports) */}
      {!captureMode && (
        <CommentOverlay
          stageRootRef={stageRootRef}
          stageWidth={stageDims.width}
          stageHeight={stageDims.height}
          stageBg={stageBg}
        />
      )}
    </div>
  );

  // Frameless stage for headless Playwright export capture
  if (captureMode) {
    return (
      <div
        style={{
          width: `${stageDims.width}px`,
          height: `${stageDims.height}px`,
          overflow: 'hidden',
          background: stageBg,
        }}
      >
        {stageElement}
      </div>
    );
  }

  return (
    <section
      className="vs-panel flex h-full flex-col overflow-hidden"
      aria-label="Preview player"
      data-agent-id="player"
    >
      {/* Hidden Audio Sinks for Multi-Track Audio Playback */}
      <div className="hidden" aria-hidden="true">
        {audioLayers.map((a) => (
          <AudioClipSink
            key={a.clip.id}
            src={getMediaStreamUrl(projectSlug, a.asset)}
            sourceTimeSec={a.sourceTimeSec}
            isPlaying={isPlaying}
            playbackRate={(a.clip.playbackRate || 1) * shuttleRate}
            volume={a.volume}
            muted={a.muted}
          />
        ))}
      </div>

      {/* Center Letterboxed Stage Viewport (Chrome around Content) */}
      <div
        ref={stageContainerRef}
        className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3"
        style={{ background: 'var(--vs-stage-backdrop)' }}
      >
        {isEmptyProject ? (
          <div className="flex flex-col items-center justify-center gap-3 text-center">
            <IconMovie
              size={20}
              stroke={1.75}
              style={{ color: 'var(--vs-muted-fg)' }}
            />
            <p className="m-0 text-[13px]" style={{ color: 'var(--vs-fg)' }}>
              Agents add media and scenes here.
            </p>
            <button
              type="button"
              className="vs-btn"
              onClick={() => setViewportMode('library')}
            >
              Open Library
            </button>
          </div>
        ) : (
          stageElement
        )}
      </div>

      {/* Full-Width Precision Metric-Ruler Scrubber */}
      <PreviewMetricRuler
        playheadSec={playheadSec}
        totalDurationSec={totalDurationSec}
        fps={fps}
        musicLock={activeProject?.musicLock}
        beatGrid={activeProject?.beatGrid}
        onScrub={(nextSec) => setPlayheadSec(nextSec)}
        onStepFrames={(delta) => {
          pause();
          stepFrames(delta);
        }}
      />

      {/* Bottom Transport Bar (36px) */}
      <div
        data-agent-id="transport"
        className="flex shrink-0 items-center justify-between gap-2 px-3"
        style={{
          height: '36px',
          borderTop: '1px solid var(--vs-border-subtle)',
          background: 'var(--vs-titlebar-bg)',
        }}
      >
        {/* Left: Transport controls */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Jump to start (Home)"
            title="Jump to start (Home)"
            onClick={() => setPlayheadSec(0)}
          >
            <IconPlayerSkipBack size={16} stroke={1.75} />
          </button>
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            onClick={togglePlay}
          >
            {isPlaying ? (
              <IconPlayerPause size={16} stroke={1.75} />
            ) : (
              <IconPlayerPlay size={16} stroke={1.75} />
            )}
          </button>
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Jump to end (End)"
            title="Jump to end (End)"
            onClick={() => setPlayheadSec(totalDurationSec)}
          >
            <IconPlayerSkipForward size={16} stroke={1.75} />
          </button>
        </div>

        {/* Center: Clean m:ss Transport Time / Duration Readout */}
        <div className="flex min-w-0 flex-1 items-center justify-center gap-2">
          <span className="vs-mono shrink-0 text-[12px]" data-testid="preview-timecode-current">
            {formatTransportTime(playheadSec)}
          </span>
          <span className="vs-muted shrink-0 text-[12px]">/</span>
          <span className="vs-muted vs-mono shrink-0 text-[12px]">
            {formatTransportTime(totalDurationSec)}
          </span>
          {isPlaying && shuttleRate !== 1 && (
            <span className="vs-mono vs-muted shrink-0 text-[11px]">
              {shuttleRate}x
            </span>
          )}
        </div>

        {/* Right: Aspect fit, Safe guides, Audio mute, Preview menu (includes Export rough cut) */}
        <div className="flex shrink-0 items-center gap-1">
          <select
            aria-label="Canvas aspect ratio"
            title="Canvas aspect ratio"
            className="vs-select"
            style={{ width: 'auto', minWidth: '64px' }}
            value={aspectRatio === '9:16' && threadsGuidePreset ? 'threads' : aspectRatio}
            onChange={(e) => {
              const val = e.target.value;
              if (val === 'threads') {
                setThreadsGuidePreset(true);
                setAspectRatio('9:16');
              } else {
                setThreadsGuidePreset(false);
                setAspectRatio(val as AspectRatio);
              }
            }}
          >
            <option value="16:9">16:9</option>
            <option value="9:16">9:16</option>
            <option value="4:5">4:5</option>
            <option value="1:1">1:1</option>
            <option value="threads">Threads</option>
          </select>

          <button
            type="button"
            className={`vs-btn ${showSafeGuides ? 'vs-btn-active' : 'vs-btn-ghost'}`}
            aria-pressed={showSafeGuides}
            aria-label="Toggle safe-area framing guides"
            title="Toggle safe-area framing guides"
            onClick={toggleSafeGuides}
          >
            <IconFrame size={16} stroke={1.75} />
            <span className="hidden md:inline">Guides</span>
          </button>

          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-pressed={previewMuted}
            aria-label={previewMuted ? 'Unmute preview' : 'Mute preview'}
            title={previewMuted ? 'Unmute preview' : 'Mute preview'}
            onClick={togglePreviewMuted}
          >
            {previewMuted ? (
              <IconVolumeOff size={16} stroke={1.75} />
            ) : (
              <IconVolume size={16} stroke={1.75} />
            )}
          </button>

          {topClipUnderPlayhead && (
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              data-testid="preview-media-menu-btn"
              aria-label={`More actions for ${topClipUnderPlayhead.clip.name}`}
              title={`More actions for ${topClipUnderPlayhead.clip.name}`}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                openPreviewMediaMenu(r.right - 210, r.top - 160);
              }}
            >
              <IconDots size={15} stroke={1.75} />
            </button>
          )}
        </div>
      </div>

      <MediaContextMenu
        open={Boolean(mediaMenu)}
        clientX={mediaMenu?.clientX ?? 0}
        clientY={mediaMenu?.clientY ?? 0}
        target={mediaMenu?.target ?? null}
        onClose={() => setMediaMenu(null)}
        onOpenInLibrary={(itemId) => openInLibrary(itemId)}
        onNotify={(msg) => showToast(msg)}
      />
    </section>
  );
};

export default PreviewPlayer;

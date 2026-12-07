import React, { useEffect, useRef } from 'react';

import {
  CanvasConfigSchema,
  CaptionBurnInStyleSchema,
  type BlendMode,
  type ClipTransition,
  type MediaAsset,
  type RevealDirection,
  type StudioTheme,
  type TimelineClip,
} from '../shared/schema';
import { clamp, evaluateEasing } from '../shared/timeline-ops';


import '../features/blends/blends.css';

import '../features/generation/generation.css';


import '../features/slots/slots.css';


export const PREVIEW_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;

export function isPreviewAssetVideo(asset: MediaAsset | null | undefined): boolean {
  if (!asset) return false;
  if (asset.kind === 'video') return true;
  if (asset.kind === 'generated') {
    if (asset.mimeType?.startsWith('video/')) return true;
    if (asset.mimeType?.startsWith('image/')) return false;
    return PREVIEW_VIDEO_EXT_RE.test(asset.relPath || asset.name || '');
  }
  return false;
}

export function isPreviewAssetImage(asset: MediaAsset | null | undefined): boolean {
  if (!asset) return false;
  if (asset.kind === 'image') return true;
  if (asset.kind === 'generated') {
    return !isPreviewAssetVideo(asset);
  }
  return false;
}

export const DEFAULT_CANVAS_BG = CanvasConfigSchema.parse({}).backgroundColor;
export const DEFAULT_CAPTION_STYLE = CaptionBurnInStyleSchema.parse({});

/**
 * Converts ASS/SSA `&HAABBGGRR` colors (used in project `burnInStyle`) into CSS `rgba(...)`.
 * Standard CSS colors are returned unchanged.
 */
export function assColorToCss(raw: string): string {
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

export function getCaptureQueryTheme(): StudioTheme | null {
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

export function formatSmpteTimecode(sec: number, fps = 30): string {
  const safeFps = Math.max(1, Math.round(fps || 30));
  const totalFrames = Math.max(0, Math.floor(Math.max(0, sec) * safeFps + 1e-6));
  const frames = totalFrames % safeFps;
  const totalSecs = Math.floor(totalFrames / safeFps);
  const secs = totalSecs % 60;
  const mins = Math.floor(totalSecs / 60) % 60;
  const hours = Math.floor(totalSecs / 3600);
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
}

export function formatTransportTime(sec: number): string {
  const safe = Math.max(0, Math.floor(Math.max(0, sec) + 1e-4));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export interface TransitionStyleResult {
  opacityMultiplier: number;
  translateXPercent: number;
  translateYPercent: number;
  clipPath?: string;
}

export function evaluateSingleTransition(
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

export function evaluateClipTransitions(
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

export interface VideoClipLayerProps {
  src: string;
  sourceTimeSec: number;
  isPlaying: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
  /** True once a decoded frame is on screen (readyState >= 2 with a real width after the seek); false when the
   *  layer unmounts or its source changes. Lets the stage hold the outgoing picture across a cut. */
  onFrameReady?: (ready: boolean) => void;
}

/** Whether the element shows a decoded frame rather than nothing. */
export function hasDecodedFrame(el: Pick<HTMLVideoElement, 'readyState' | 'videoWidth' | 'seeking'>): boolean {
  return el.readyState >= 2 && el.videoWidth > 0 && !el.seeking;
}

export const VideoClipLayer: React.FC<VideoClipLayerProps> = ({
  src,
  sourceTimeSec,
  isPlaying,
  playbackRate,
  volume,
  muted,
  onFrameReady,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const onFrameReadyRef = useRef(onFrameReady);
  onFrameReadyRef.current = onFrameReady;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    let reported = false;
    const check = () => {
      if (reported || !hasDecodedFrame(el)) return;
      reported = true;
      onFrameReadyRef.current?.(true);
    };
    const events = ['loadeddata', 'seeked', 'canplay', 'playing'] as const;
    for (const name of events) el.addEventListener(name, check);
    check();
    return () => {
      for (const name of events) el.removeEventListener(name, check);
      onFrameReadyRef.current?.(false);
    };
  }, [src]);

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

export interface AudioClipSinkProps {
  src: string;
  sourceTimeSec: number;
  isPlaying: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
}

export const AudioClipSink: React.FC<AudioClipSinkProps> = ({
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

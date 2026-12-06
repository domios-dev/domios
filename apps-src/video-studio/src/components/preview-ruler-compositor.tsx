import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  type BeatGrid,
  type BlendMode,
  type MediaAsset,
  type MusicLock,
  type TimelineClip,
} from '../shared/schema';
import { clamp } from '../shared/timeline-ops';


import '../features/blends/blends.css';

import '../features/generation/generation.css';


import '../features/slots/slots.css';


import { isPreviewAssetVideo, formatSmpteTimecode, mapBlendModeToCanvasOp } from './preview-media';


export interface MetricRulerStep {
  majorSec: number;
  minorDivisions: number;
}

export const RULER_STEPS: readonly MetricRulerStep[] = [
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

export function chooseMetricRulerStep(durationSec: number, widthPx: number): MetricRulerStep {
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

export function formatMetricTickLabel(sec: number, majorSec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  if (majorSec < 1) {
    return `${mins}:${rem.toFixed(2).padStart(5, '0')}`;
  }
  return `${mins}:${String(Math.round(rem)).padStart(2, '0')}`;
}

export interface PreviewMetricRulerProps {
  playheadSec: number;
  totalDurationSec: number;
  fps: number;
  musicLock?: MusicLock | null;
  beatGrid?: BeatGrid | null;
  onScrub: (nextSec: number) => void;
  onStepFrames: (delta: number) => void;
}

export const PreviewMetricRuler: React.FC<PreviewMetricRulerProps> = ({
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

export interface RasterLayerSpec {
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

export interface Canvas2DBlendCompositorProps {
  layers: RasterLayerSpec[];
  width: number;
  height: number;
  stageBg: string;
  isPlaying: boolean;
  playheadSec: number;
}

export const Canvas2DBlendCompositor: React.FC<Canvas2DBlendCompositorProps> = ({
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

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

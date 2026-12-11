import React, { useCallback, useEffect, useRef } from 'react';
import { apiUrl } from '../../shared/api-contract';
import {
  evaluateClipCompositingAt,
  hasClipGeneralizedCompositing,
  rasterizeMasksAlpha,
  type CompositingClipLike,
  type LayerBlendMode,
  type LayerMask,
} from '../../shared/compositing';
import type { MediaAsset, TimelineClip } from '../../shared/schema';
import { clamp } from '../../shared/timeline-ops';
import { getMediaThumbUrl, useStudioStore } from '../../state/studio-store';
import { getFirstSlotKey, resolveSlotAssetThumbUrl } from '../slots/SlotInspectorSection';
import './compositing.css';

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;
const compositingPosterCache = new Map<string, HTMLImageElement>();

function extractProjectSlugFromMediaUrl(src: string): string | null {
  const match = src.match(/\/api\/projects\/([^/?#]+)\//);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function resolveVideoLayerPosterUrl(
  layer: CompositingLayerInput,
  projectSlug: string | null,
  mediaBin: readonly MediaAsset[],
): string | null {
  if (layer.posterSrc && layer.posterSrc.trim().length > 0) {
    return layer.posterSrc.trim();
  }
  const slug = projectSlug || extractProjectSlugFromMediaUrl(layer.src);
  if (!slug) return null;

  const mediaThumb = getMediaThumbUrl(slug, layer.asset);
  if (mediaThumb) return mediaThumb;

  if (layer.clip.slot) {
    const firstKey = getFirstSlotKey(layer.clip.slot);
    if (firstKey?.path) {
      const keyThumb = resolveSlotAssetThumbUrl(slug, firstKey.path, mediaBin);
      if (keyThumb) return keyThumb;
    }
  }

  const allRefs = [...(layer.clip.refs ?? []), ...(layer.clip.generation?.refs ?? [])];
  const preferredRef =
    allRefs.find((r) =>
      ['start_frame', 'keyframe', 'original_reference'].includes(r.role.toLowerCase()),
    ) ?? allRefs[0];
  if (preferredRef) {
    const refThumb = resolveSlotAssetThumbUrl(
      slug,
      preferredRef.thumbPath || preferredRef.path,
      mediaBin,
    );
    if (refThumb) return refThumb;
  }

  if (layer.asset.relPath) {
    return apiUrl(
      `projects/${encodeURIComponent(slug)}/library/thumb?path=${encodeURIComponent(layer.asset.relPath)}`,
    );
  }
  return null;
}

export function isCompositingAssetVideo(asset: MediaAsset | null | undefined): boolean {
  if (!asset) return false;
  if (asset.kind === 'video') return true;
  if (asset.kind === 'generated' || asset.kind === 'reference') {
    if (asset.mimeType?.startsWith('video/')) return true;
    if (asset.mimeType?.startsWith('image/')) return false;
    return VIDEO_EXT_RE.test(asset.relPath || asset.name || '');
  }
  return false;
}

/**
 * Returns true when a clip uses any generalized layer compositing feature:
 * masks, compositingKeyframes, non-default generalized transform, rotation, or crop.
 */
export function clipHasCompositing(
  clip: CompositingClipLike | null | undefined,
  options?: { canvasWidth?: number; canvasHeight?: number },
): boolean {
  if (!clip || typeof clip !== 'object') return false;
  if (hasClipGeneralizedCompositing(clip, options)) return true;
  const rawCrop =
    clip.transform && typeof clip.transform === 'object'
      ? (clip.transform as { crop?: { top?: number; right?: number; bottom?: number; left?: number } }).crop
      : null;
  if (rawCrop && typeof rawCrop === 'object') {
    const eps = 1e-5;
    if (
      Math.abs(Number(rawCrop.top ?? 0)) > eps ||
      Math.abs(Number(rawCrop.right ?? 0)) > eps ||
      Math.abs(Number(rawCrop.bottom ?? 0)) > eps ||
      Math.abs(Number(rawCrop.left ?? 0)) > eps
    ) {
      return true;
    }
  }
  return false;
}

export function mapLayerBlendModeToCanvasOp(
  mode?: LayerBlendMode | string | null,
): GlobalCompositeOperation {
  switch (mode) {
    case 'screen':
      return 'screen';
    case 'multiply':
      return 'multiply';
    case 'overlay':
      return 'overlay';
    case 'add':
      return 'lighter';
    case 'difference':
      return 'difference';
    case 'normal':
    default:
      return 'source-over';
  }
}

export interface CompositingLayerInput {
  clip: TimelineClip;
  asset: MediaAsset;
  src: string;
  posterSrc?: string | null;
  trackOrder: number;
  localOffsetSec: number;
  sourceTimeSec: number;
  transitionOpacityMultiplier: number;
  playbackRate: number;
  muted: boolean;
  volume: number;
}

export interface CompositingPreviewCanvasProps {
  layers: readonly CompositingLayerInput[];
  width: number;
  height: number;
  designWidth: number;
  designHeight: number;
  stageBg: string;
  isPlaying: boolean;
  playheadSec: number;
  /** A video layer has (true) or no longer has (false) a picture on the canvas: a decoded frame or its poster. */
  onVideoFrame?: (clipId: string, ready: boolean) => void;
}

/** How long a cut keeps the last composite while an incoming video has neither a frame nor a poster. */
const HOLD_LAST_COMPOSITE_MS = 600;

function buildMaskCacheKey(masks: readonly LayerMask[], width: number, height: number): string {
  return `${width}x${height}:${JSON.stringify(masks)}`;
}

/**
 * Live 2D Canvas layer compositor matching server/compositing-export.mjs and
 * src/shared/compositing-core.mjs bit-for-bit across position, scale, rotation,
 * anchor, crop, opacity, blend modes, all 6 mask shapes, and eased keyframes.
 */
export const CompositingPreviewCanvas: React.FC<CompositingPreviewCanvasProps> = ({
  layers,
  width,
  height,
  designWidth,
  designHeight,
  stageBg,
  isPlaying,
  playheadSec,
  onVideoFrame,
}) => {
  const onVideoFrameRef = useRef(onVideoFrame);
  onVideoFrameRef.current = onVideoFrame;
  const framedIdsRef = useRef<Set<string>>(new Set());
  const drewRef = useRef(false);
  const holdSinceRef = useRef<number | null>(null);
  const holdRetryRef = useRef(0);
  const drawRef = useRef<() => void>(() => {});
  const activeProjectSlug = useStudioStore((s) => s.activeProject?.metadata.slug ?? null);
  const activeMediaBin = useStudioStore((s) => s.activeProject?.mediaBin);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const mediaElsRef = useRef<Map<string, HTMLVideoElement | HTMLImageElement>>(new Map());
  const maskAlphaCacheRef = useRef<Map<string, { key: string; alpha: Uint8Array }>>(new Map());
  const layersRef = useRef<readonly CompositingLayerInput[]>(layers);
  layersRef.current = layers;
  const activeProjectSlugRef = useRef<string | null>(activeProjectSlug);
  activeProjectSlugRef.current = activeProjectSlug;
  const activeMediaBinRef = useRef<readonly MediaAsset[]>(activeMediaBin ?? []);
  activeMediaBinRef.current = activeMediaBin ?? [];

  const getMaskAlpha = useCallback(
    (clipId: string, masks: readonly LayerMask[], w: number, h: number): Uint8Array => {
      const key = buildMaskCacheKey(masks, w, h);
      const cached = maskAlphaCacheRef.current.get(clipId);
      if (cached && cached.key === key) {
        return cached.alpha;
      }
      const alpha = rasterizeMasksAlpha(masks as LayerMask[], w, h);
      maskAlphaCacheRef.current.set(clipId, { key, alpha });
      return alpha;
    },
    [],
  );

  const drawComposite = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));

    // Prepare reusable offscreen layer canvas for per-layer transform + mask alpha
    let offscreen = offscreenRef.current;
    if (!offscreen) {
      offscreen = document.createElement('canvas');
      offscreenRef.current = offscreen;
    }
    if (offscreen.width !== w || offscreen.height !== h) {
      offscreen.width = w;
      offscreen.height = h;
    }
    const offCtx = offscreen.getContext('2d', { willReadFrequently: true });
    if (!offCtx) return;

    // A cut to a video with nothing to draw yet keeps the last composite instead of flashing the stage.
    const posterFor = (layer: CompositingLayerInput): HTMLImageElement | undefined => {
      const url = resolveVideoLayerPosterUrl(layer, activeProjectSlugRef.current, activeMediaBinRef.current);
      const img = url ? compositingPosterCache.get(url) : undefined;
      return img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 ? img : undefined;
    };
    const incomingBlank = layersRef.current.some((layer) => {
      const el = mediaElsRef.current.get(layer.clip.id);
      return el instanceof HTMLVideoElement && !(el.readyState >= 2 && el.videoWidth > 0) && !posterFor(layer);
    });
    if (incomingBlank && drewRef.current) {
      const now = performance.now();
      holdSinceRef.current ??= now;
      if (now - holdSinceRef.current < HOLD_LAST_COMPOSITE_MS) {
        // Paused, nothing else redraws: look again next frame until the video decodes or the hold ends.
        if (!holdRetryRef.current) holdRetryRef.current = requestAnimationFrame(() => { holdRetryRef.current = 0; drawRef.current(); });
        return;
      }
    } else {
      holdSinceRef.current = null;
    }
    drewRef.current = true;

    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, w, h);
    if (stageBg && stageBg !== 'transparent') {
      ctx.fillStyle = stageBg;
      ctx.fillRect(0, 0, w, h);
    }

    const activeIds = new Set<string>();

    // Render active visual layers in z-order (lowest trackOrder at bottom -> highest on top)
    for (const layer of layersRef.current) {
      activeIds.add(layer.clip.id);
      const el = mediaElsRef.current.get(layer.clip.id);
      let drawSource: HTMLVideoElement | HTMLImageElement | null = null;
      let srcW = 0;
      let srcH = 0;

      if (el instanceof HTMLVideoElement) {
        if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0) {
          drawSource = el;
          srcW = el.videoWidth;
          srcH = el.videoHeight;
        }
      } else if (el && el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
        drawSource = el;
        srcW = el.naturalWidth;
        srcH = el.naturalHeight;
      }

      // Immediately fall back to cached poster / thumbnail / first-key image while video seeks or decodes
      if (!drawSource && isCompositingAssetVideo(layer.asset)) {
        const posterUrl = resolveVideoLayerPosterUrl(
          layer,
          activeProjectSlugRef.current,
          activeMediaBinRef.current,
        );
        const posterImg = posterUrl ? compositingPosterCache.get(posterUrl) : undefined;
        if (
          posterImg &&
          posterImg.complete &&
          posterImg.naturalWidth > 0 &&
          posterImg.naturalHeight > 0
        ) {
          drawSource = posterImg;
          srcW = posterImg.naturalWidth;
          srcH = posterImg.naturalHeight;
        }
      }

      if (drawSource && isCompositingAssetVideo(layer.asset) && !framedIdsRef.current.has(layer.clip.id)) {
        framedIdsRef.current.add(layer.clip.id);
        onVideoFrameRef.current?.(layer.clip.id, true);
      }
      if (!drawSource || srcW <= 0 || srcH <= 0) continue;

      // Evaluate exact compositing state at clip-local time
      const { transform, masks } = evaluateClipCompositingAt(
        layer.clip,
        layer.localOffsetSec,
        {
          canvasWidth: designWidth,
          canvasHeight: designHeight,
        },
      );

      const effectiveOpacity = clamp(
        transform.opacity * layer.transitionOpacityMultiplier,
        0,
        1,
      );
      if (effectiveOpacity <= 0.0005) continue;

      // Match server/compositing-export.mjs cover-fit (force_original_aspect_ratio=increase + centered crop)
      const coverScale = Math.max(w / Math.max(1, srcW), h / Math.max(1, srcH));
      const fitSrcW = w / coverScale;
      const fitSrcH = h / coverScale;
      const fitSrcX = (srcW - fitSrcW) * 0.5;
      const fitSrcY = (srcH - fitSrcH) * 0.5;

      // Apply normalized source crop [top, right, bottom, left]
      const cropLeft = clamp(transform.crop.left, 0, 0.95);
      const cropRight = clamp(transform.crop.right, 0, 0.95);
      const cropTop = clamp(transform.crop.top, 0, 0.95);
      const cropBottom = clamp(transform.crop.bottom, 0, 0.95);
      const cropFracW = Math.max(1e-4, 1 - cropLeft - cropRight);
      const cropFracH = Math.max(1e-4, 1 - cropTop - cropBottom);

      const srcCropX = fitSrcX + cropLeft * fitSrcW;
      const srcCropY = fitSrcY + cropTop * fitSrcH;
      const srcCropW = Math.max(1e-3, fitSrcW * cropFracW);
      const srcCropH = Math.max(1e-3, fitSrcH * cropFracH);

      const cw = Math.max(1, w * cropFracW);
      const ch = Math.max(1, h * cropFracH);
      const sw = cw * Math.max(1e-4, transform.scale.x);
      const sh = ch * Math.max(1e-4, transform.scale.y);

      const posX = transform.position.x * w;
      const posY = transform.position.y * h;
      const anchorX = transform.anchor.x * sw;
      const anchorY = transform.anchor.y * sh;

      // Draw transformed layer onto clean offscreen canvas
      offCtx.save();
      offCtx.globalCompositeOperation = 'source-over';
      offCtx.globalAlpha = 1;
      offCtx.clearRect(0, 0, w, h);
      offCtx.translate(posX, posY);
      if (Math.abs(transform.rotation) > 1e-5) {
        offCtx.rotate((transform.rotation * Math.PI) / 180);
      }
      offCtx.drawImage(
        drawSource,
        srcCropX,
        srcCropY,
        srcCropW,
        srcCropH,
        -anchorX,
        -anchorY,
        sw,
        sh,
      );
      offCtx.restore();

      // Apply exact signed-distance mask alpha channel matching FFmpeg export
      if (masks.length > 0) {
        const maskAlpha = getMaskAlpha(layer.clip.id, masks, w, h);
        try {
          const imgData = offCtx.getImageData(0, 0, w, h);
          const pixels = imgData.data;
          const total = w * h;
          for (let i = 0; i < total; i += 1) {
            const aIdx = i * 4 + 3;
            const dstAlpha = pixels[aIdx];
            if (dstAlpha !== 0) {
              pixels[aIdx] = Math.round((dstAlpha * maskAlpha[i]) / 255);
            }
          }
          offCtx.putImageData(imgData, 0, 0);
        } catch {
          // Defensive fallback if an external media source taints canvas readback
        }
      }

      // Composite layer onto main canvas with blendMode and opacity
      ctx.save();
      ctx.globalAlpha = effectiveOpacity;
      ctx.globalCompositeOperation = mapLayerBlendModeToCanvasOp(transform.blendMode);
      ctx.drawImage(offscreen, 0, 0);
      ctx.restore();
    }

    for (const framedId of [...framedIdsRef.current]) {
      if (!activeIds.has(framedId)) {
        framedIdsRef.current.delete(framedId);
        onVideoFrameRef.current?.(framedId, false);
      }
    }

    // Prune mask cache entries for clips no longer active
    for (const cachedId of maskAlphaCacheRef.current.keys()) {
      if (!activeIds.has(cachedId)) {
        maskAlphaCacheRef.current.delete(cachedId);
      }
    }

    ctx.restore();
  }, [width, height, designWidth, designHeight, stageBg, getMaskAlpha]);
  drawRef.current = drawComposite;
  useEffect(() => () => cancelAnimationFrame(holdRetryRef.current), []);

  // Preload off-DOM fallback poster/thumbnail/first-key images for video layers (zero black scrub flash)
  useEffect(() => {
    if (typeof Image === 'undefined') return;
    const cleanups: Array<() => void> = [];
    for (const layer of layers) {
      if (!isCompositingAssetVideo(layer.asset)) continue;
      const posterUrl = resolveVideoLayerPosterUrl(
        layer,
        activeProjectSlug,
        activeMediaBin ?? [],
      );
      if (!posterUrl) continue;
      let img = compositingPosterCache.get(posterUrl);
      if (!img) {
        img = new Image();
        img.decoding = 'async';
        img.src = posterUrl;
        compositingPosterCache.set(posterUrl, img);
      }
      if (!img.complete) {
        const onLoad = () => drawComposite();
        img.addEventListener('load', onLoad, { once: true });
        cleanups.push(() => img?.removeEventListener('load', onLoad));
      }
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [layers, activeProjectSlug, activeMediaBin, drawComposite]);

  // Synchronize hidden video elements and redraw on playhead / project changes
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
              // ignore before metadata
            }
          }
        }
      }
    }
    drawComposite();
  }, [layers, isPlaying, playheadSec, drawComposite]);

  // Pause hidden video sinks on unmount
  useEffect(() => {
    const els = mediaElsRef.current;
    return () => {
      for (const el of els.values()) {
        if (el instanceof HTMLVideoElement && !el.paused) {
          el.pause();
        }
      }
    };
  }, []);

  // Continuous RAF redraw while playing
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
    <div className="vs-comp-canvas-host">
      <canvas
        ref={canvasRef}
        data-testid="preview-compositing-canvas"
        width={Math.max(1, Math.floor(width))}
        height={Math.max(1, Math.floor(height))}
        className="vs-comp-canvas"
      />
      <div className="hidden" aria-hidden="true">
        {layers.map((layer) =>
          isCompositingAssetVideo(layer.asset) ? (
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
              onCanPlay={drawComposite}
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

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { API_ROUTES } from '../../shared/api-contract';
import type { ProjectState, RegionComment } from '../../shared/schema';
import { clamp } from '../../shared/timeline-ops';
import {
  getCommentDisplayLabel,
  getCommentDisplayState,
  getCommentTimeRange,
  isPlayheadInCommentRange,
  normalizeCommentBbox,
  truncateReplyBubble,
  useStudioStore,
  type CommentDisplayState,
  type CommentDraftSelection,
} from '../../state/studio-store';
import './comments.css';

export interface StageCaptureProvider {
  getStageElement: () => HTMLDivElement | null;
  getStageBg: () => string;
}

let activeStageProvider: StageCaptureProvider | null = null;

export function registerStageCaptureProvider(
  provider: StageCaptureProvider | null,
): void {
  activeStageProvider = provider;
}

function drawCroppedBase64(
  sourceCanvas: HTMLCanvasElement,
  rect: { x: number; y: number; w: number; h: number } | null | undefined,
  isPoint: boolean,
): string | undefined {
  if (!rect) return undefined;
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  if (sw <= 0 || sh <= 0) return undefined;

  let sx: number;
  let sy: number;
  let cw: number;
  let ch: number;

  if (isPoint) {
    const patchSize = Math.min(200, Math.round(Math.min(sw, sh) * 0.25));
    const half = Math.round(patchSize / 2);
    const cx = Math.round(clamp(rect.x, 0, 1) * sw);
    const cy = Math.round(clamp(rect.y, 0, 1) * sh);
    sx = clamp(cx - half, 0, Math.max(0, sw - patchSize));
    sy = clamp(cy - half, 0, Math.max(0, sh - patchSize));
    cw = Math.min(patchSize, sw - sx);
    ch = Math.min(patchSize, sh - sy);
  } else {
    sx = clamp(Math.floor(rect.x * sw), 0, sw - 1);
    sy = clamp(Math.floor(rect.y * sh), 0, sh - 1);
    cw = clamp(Math.ceil(rect.w * sw), 8, sw - sx);
    ch = clamp(Math.ceil(rect.h * sh), 8, sh - sy);
  }

  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = Math.max(1, cw);
  cropCanvas.height = Math.max(1, ch);
  const ctx = cropCanvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.drawImage(sourceCanvas, sx, sy, cw, ch, 0, 0, cropCanvas.width, cropCanvas.height);
  try {
    return cropCanvas.toDataURL('image/png');
  } catch {
    return undefined;
  }
}

function canvasHasVisibleContent(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || canvas.width < 4 || canvas.height < 4) return false;
  try {
    const sampleW = Math.min(32, canvas.width);
    const sampleH = Math.min(18, canvas.height);
    const stepX = Math.max(1, Math.floor(canvas.width / sampleW));
    const stepY = Math.max(1, Math.floor(canvas.height / sampleH));
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let firstR = -1;
    let firstG = -1;
    let firstB = -1;
    for (let y = 0; y < canvas.height; y += stepY) {
      for (let x = 0; x < canvas.width; x += stepX) {
        const idx = (y * canvas.width + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        if (firstR < 0) {
          firstR = r;
          firstG = g;
          firstB = b;
        } else if (
          Math.abs(r - firstR) > 10 ||
          Math.abs(g - firstG) > 10 ||
          Math.abs(b - firstB) > 10
        ) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

function compositeStageDomToCanvas(
  stageEl: HTMLDivElement,
  stageBg: string,
): { canvas: HTMLCanvasElement; drewVisual: boolean } | null {
  const stageRect = stageEl.getBoundingClientRect();
  if (stageRect.width < 2 || stageRect.height < 2) return null;

  const scale = Math.min(2, 1280 / stageRect.width);
  const outW = Math.max(16, Math.round(stageRect.width * scale));
  const outH = Math.max(16, Math.round(stageRect.height * scale));

  const out = document.createElement('canvas');
  out.width = outW;
  out.height = outH;
  const ctx = out.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = stageBg && stageBg !== 'transparent' ? stageBg : '#0b0f17';
  ctx.fillRect(0, 0, outW, outH);

  let drewVisual = false;
  const layers = stageEl.querySelectorAll<HTMLElement>('[data-clip-layer]');
  for (const layer of Array.from(layers)) {
    const drawDrawable = (
      drawable: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement,
      elRect: DOMRect,
    ) => {
      if (elRect.width <= 0 || elRect.height <= 0) return;
      const dx = (elRect.left - stageRect.left) * scale;
      const dy = (elRect.top - stageRect.top) * scale;
      const dw = elRect.width * scale;
      const dh = elRect.height * scale;
      try {
        ctx.drawImage(drawable, dx, dy, dw, dh);
        drewVisual = true;
      } catch {
        // ignore cross-origin or unready elements
      }
    };

    for (const c of Array.from(layer.querySelectorAll('canvas'))) {
      if (c.width > 0 && c.height > 0) {
        drawDrawable(c, c.getBoundingClientRect());
      }
    }
    for (const v of Array.from(layer.querySelectorAll('video'))) {
      if (v.readyState >= 2 && v.videoWidth > 0) {
        drawDrawable(v, v.getBoundingClientRect());
      }
    }
    for (const img of Array.from(layer.querySelectorAll('img'))) {
      if (img.complete && img.naturalWidth > 0) {
        drawDrawable(img, img.getBoundingClientRect());
      }
    }
    for (const iframe of Array.from(layer.querySelectorAll('iframe'))) {
      try {
        const doc = iframe.contentDocument;
        const iframeRect = iframe.getBoundingClientRect();
        if (doc) {
          for (const ic of Array.from(doc.querySelectorAll('canvas'))) {
            if (ic.width > 0 && ic.height > 0) {
              drawDrawable(ic, iframeRect);
            }
          }
        }
      } catch {
        // cross-origin iframe
      }
    }
  }

  return { canvas: out, drewVisual };
}

/**
 * Captures the current composition frame (strictly without pins or comment overlays)
 * and crops the selected region (or centered patch for point comments) into PNG base64.
 */
export async function captureActiveStageStill(
  draft: CommentDraftSelection | null,
  project: ProjectState | null,
  backendConnected: boolean,
): Promise<{ frameBase64?: string; cropBase64?: string }> {
  const rect = draft?.rect ?? null;
  const isPoint = Boolean(draft?.isPoint);

  const stageEl = activeStageProvider?.getStageElement() ?? null;
  const stageBg =
    activeStageProvider?.getStageBg() ??
    project?.metadata.canvas.backgroundColor ??
    '#0b0f17';

  if (stageEl) {
    const composited = compositeStageDomToCanvas(stageEl, stageBg);
    if (composited && composited.drewVisual && canvasHasVisibleContent(composited.canvas)) {
      try {
        const frameBase64 = composited.canvas.toDataURL('image/png');
        const cropBase64 = drawCroppedBase64(composited.canvas, rect, isPoint);
        return { frameBase64, cropBase64 };
      } catch {
        // fall through to API capture
      }
    }
  }

  // Fallback for HTML-only scene iframes: ask backend frame endpoint (short timeout)
  if (project && backendConnected && typeof fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const url = API_ROUTES.projectFrame(project.metadata.slug, {
        t: draft?.tIn ?? 0,
        aspect: project.metadata.canvas.aspectRatio,
      });
      const res = await fetch(url, { signal: controller.signal });
      if (res.ok) {
        const blob = await res.blob();
        const bitmap =
          typeof createImageBitmap === 'function'
            ? await createImageBitmap(blob)
            : null;
        if (bitmap) {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0);
            bitmap.close();
            const frameBase64 = canvas.toDataURL('image/png');
            const cropBase64 = drawCroppedBase64(canvas, rect, isPoint);
            return { frameBase64, cropBase64 };
          }
          bitmap.close();
        }
      }
    } catch {
      // fall through to background canvas fallback
    } finally {
      clearTimeout(timer);
    }
  }

  if (stageEl) {
    const composited = compositeStageDomToCanvas(stageEl, stageBg);
    if (composited) {
      try {
        const frameBase64 = composited.canvas.toDataURL('image/png');
        const cropBase64 = drawCroppedBase64(composited.canvas, rect, isPoint);
        return { frameBase64, cropBase64 };
      } catch {
        return {};
      }
    }
  }

  return {};
}

export function getCommentDotClass(state: CommentDisplayState): string {
  switch (state) {
    case 'queued':
      return 'vs-comment-dot-queued';
    case 'sent':
      return 'vs-comment-dot-sent';
    case 'working':
      return 'vs-comment-dot-working ct-run-breathe';
    case 'replied':
      return 'vs-comment-dot-replied';
    case 'resolved':
      return '';
  }
}

export interface CommentOverlayProps {
  stageRootRef: React.RefObject<HTMLDivElement | null>;
  stageWidth: number;
  stageHeight: number;
  stageBg: string;
}

interface DragState {
  startNormX: number;
  startNormY: number;
  curNormX: number;
  curNormY: number;
  startClientX: number;
  startClientY: number;
  movedPx: number;
}

export const CommentOverlay: React.FC<CommentOverlayProps> = ({
  stageRootRef,
  stageWidth,
  stageHeight,
  stageBg,
}) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const comments = useStudioStore((s) => s.comments);
  const commentMetaById = useStudioStore((s) => s.commentMetaById);
  const sentCommentIds = useStudioStore((s) => s.sentCommentIds);
  const commentMode = useStudioStore((s) => s.commentMode);
  const commentDraft = useStudioStore((s) => s.commentDraft);
  const selectedCommentId = useStudioStore((s) => s.selectedCommentId);
  const openThreadCommentId = useStudioStore((s) => s.openThreadCommentId);
  const hoveredCommentId = useStudioStore((s) => s.hoveredCommentId);
  const playheadSec = useStudioStore((s) => s.playheadSec);
  const isPlaying = useStudioStore((s) => s.isPlaying);

  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);
  const setSelectedCommentId = useStudioStore((s) => s.setSelectedCommentId);
  const setOpenThreadCommentId = useStudioStore((s) => s.setOpenThreadCommentId);
  const setHoveredCommentId = useStudioStore((s) => s.setHoveredCommentId);

  const [drag, setDrag] = useState<DragState | null>(null);
  const stageBgRef = useRef(stageBg);
  stageBgRef.current = stageBg;

  // Register stage capture provider strictly for non-capture preview mode
  useEffect(() => {
    registerStageCaptureProvider({
      getStageElement: () => stageRootRef.current,
      getStageBg: () => stageBgRef.current,
    });
    return () => {
      registerStageCaptureProvider(null);
    };
  }, [stageRootRef]);

  const fps = activeProject?.metadata.fps ?? 30;
  const canvasW = activeProject?.metadata.canvas.width ?? 1920;
  const canvasH = activeProject?.metadata.canvas.height ?? 1080;

  const clientToNorm = useCallback(
    (clientX: number, clientY: number) => {
      const stage = stageRootRef.current;
      if (!stage) return null;
      const r = stage.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      const x = clamp((clientX - r.left) / r.width, 0, 1);
      const y = clamp((clientY - r.top) / r.height, 0, 1);
      return { x, y, stageRect: r };
    },
    [stageRootRef],
  );

  // Track window pointermove/pointerup during rect drag so dragging outside clamps cleanly to composition frame
  useEffect(() => {
    if (!drag) return;

    const onPointerMove = (ev: PointerEvent) => {
      const pt = clientToNorm(ev.clientX, ev.clientY);
      if (!pt) return;
      const dist = Math.hypot(
        ev.clientX - drag.startClientX,
        ev.clientY - drag.startClientY,
      );
      setDrag((prev) =>
        prev
          ? {
              ...prev,
              curNormX: pt.x,
              curNormY: pt.y,
              movedPx: Math.max(prev.movedPx, dist),
            }
          : null,
      );
    };

    const onPointerUp = (ev: PointerEvent) => {
      const pt = clientToNorm(ev.clientX, ev.clientY);
      const stage = stageRootRef.current;
      const stageRect = stage?.getBoundingClientRect();
      const endNormX = pt ? pt.x : drag.curNormX;
      const endNormY = pt ? pt.y : drag.curNormY;
      const dist = Math.max(
        drag.movedPx,
        Math.hypot(ev.clientX - drag.startClientX, ev.clientY - drag.startClientY),
      );
      const isPoint = dist < 6;

      let rect: { x: number; y: number; w: number; h: number };
      if (isPoint) {
        rect = {
          x: clamp(drag.startNormX, 0, 1),
          y: clamp(drag.startNormY, 0, 1),
          w: 0.001,
          h: 0.001,
        };
      } else {
        const x1 = clamp(Math.min(drag.startNormX, endNormX), 0, 1);
        const y1 = clamp(Math.min(drag.startNormY, endNormY), 0, 1);
        const x2 = clamp(Math.max(drag.startNormX, endNormX), 0, 1);
        const y2 = clamp(Math.max(drag.startNormY, endNormY), 0, 1);
        rect = {
          x: x1,
          y: y1,
          w: Math.max(0.01, x2 - x1),
          h: Math.max(0.01, y2 - y1),
        };
      }

      const selClientRect = stageRect
        ? isPoint
          ? {
              left: stageRect.left + rect.x * stageRect.width - 6,
              top: stageRect.top + rect.y * stageRect.height - 6,
              right: stageRect.left + rect.x * stageRect.width + 6,
              bottom: stageRect.top + rect.y * stageRect.height + 6,
              width: 12,
              height: 12,
            }
          : {
              left: stageRect.left + rect.x * stageRect.width,
              top: stageRect.top + rect.y * stageRect.height,
              right: stageRect.left + (rect.x + rect.w) * stageRect.width,
              bottom: stageRect.top + (rect.y + rect.h) * stageRect.height,
              width: rect.w * stageRect.width,
              height: rect.h * stageRect.height,
            }
        : null;

      const existing = useStudioStore.getState().commentDraft;
      const curTime = useStudioStore.getState().playheadSec;
      const preserveRange = Boolean(
        existing && (existing.tOut - existing.tIn > 0.02 || existing.clipId || existing.trackId),
      );

      setCommentDraft({
        tIn: preserveRange && existing ? existing.tIn : curTime,
        tOut: preserveRange && existing ? existing.tOut : curTime,
        trackId: preserveRange && existing ? existing.trackId : null,
        clipId: preserveRange && existing ? existing.clipId : null,
        rect,
        isPoint,
        anchorClient: selClientRect
          ? { x: selClientRect.right, y: selClientRect.top }
          : { x: ev.clientX, y: ev.clientY },
        selectionClientRect: selClientRect,
        composerOpen: true,
      });
      setDrag(null);
    };

    const onPointerCancel = () => {
      setDrag(null);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [drag, clientToNorm, stageRootRef, setCommentDraft]);

  const handleOverlayPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (!commentMode || ev.button !== 0) return;
    // Let pin buttons handle their own clicks
    if ((ev.target as HTMLElement).closest('.vs-comment-frame-pin')) return;

    const pt = clientToNorm(ev.clientX, ev.clientY);
    if (!pt) return;
    ev.preventDefault();
    ev.stopPropagation();

    setSelectedCommentId(null);
    setOpenThreadCommentId(null);
    setDrag({
      startNormX: pt.x,
      startNormY: pt.y,
      curNormX: pt.x,
      curNormY: pt.y,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      movedPx: 0,
    });
  };

  // Compute live drag rect (if dragging >= 6px)
  const liveDragRect = useMemo(() => {
    if (!drag || drag.movedPx < 6) return null;
    const x1 = clamp(Math.min(drag.startNormX, drag.curNormX), 0, 1);
    const y1 = clamp(Math.min(drag.startNormY, drag.curNormY), 0, 1);
    const x2 = clamp(Math.max(drag.startNormX, drag.curNormX), 0, 1);
    const y2 = clamp(Math.max(drag.startNormY, drag.curNormY), 0, 1);
    return { x: x1, y: y1, w: Math.max(0.002, x2 - x1), h: Math.max(0.002, y2 - y1) };
  }, [drag]);

  // Visible frame pins: ONLY open (not resolved), has bbox, playhead in [tIn, tOut], and NOT playing!
  const visiblePins = useMemo(() => {
    if (isPlaying) return [];
    const clips = activeProject?.timeline.clips ?? [];
    const result: Array<{
      comment: RegionComment;
      norm: { x: number; y: number; w: number; h: number; isPoint: boolean };
      displayState: CommentDisplayState;
      latestReplyText: string | null;
    }> = [];

    for (const comment of comments) {
      if (comment.status === 'resolved') continue;
      if (!comment.bbox) continue;
      const meta = commentMetaById[comment.id];
      const range = getCommentTimeRange(comment, meta, clips);
      if (!isPlayheadInCommentRange(playheadSec, range.tIn, range.tOut, fps)) {
        continue;
      }
      const norm = normalizeCommentBbox(comment.bbox, canvasW, canvasH);
      if (!norm) continue;
      const isPoint = meta?.isPoint ?? norm.isPoint;
      const displayState = getCommentDisplayState(comment, sentCommentIds);
      const lastReply =
        comment.replies.length > 0
          ? comment.replies[comment.replies.length - 1]
          : null;
      const latestReplyText = lastReply
        ? truncateReplyBubble(lastReply.shortReply || lastReply.text, 140)
        : null;
      result.push({
        comment,
        norm: { ...norm, isPoint },
        displayState,
        latestReplyText,
      });
    }
    return result;
  }, [
    isPlaying,
    activeProject?.timeline.clips,
    comments,
    commentMetaById,
    playheadSec,
    fps,
    canvasW,
    canvasH,
    sentCommentIds,
  ]);

  const activeDraftRect = !liveDragRect && commentDraft?.rect ? commentDraft.rect : null;
  const activeDraftIsPoint = Boolean(!liveDragRect && commentDraft?.rect && commentDraft.isPoint);

  return (
    <div
      data-testid="comment-overlay"
      data-comment-mode={commentMode ? 'true' : 'false'}
      className={`vs-comment-overlay ${commentMode ? 'is-comment-mode' : ''}`}
      onPointerDown={handleOverlayPointerDown}
    >
      {/* Live Dragging Rect (1.5px --ct-accent + 35% --ct-bg outside scrim) */}
      {liveDragRect && (
        <div
          data-testid="comment-selection-rect"
          className="vs-comment-selection-rect"
          style={{
            left: `${liveDragRect.x * 100}%`,
            top: `${liveDragRect.y * 100}%`,
            width: `${liveDragRect.w * 100}%`,
            height: `${liveDragRect.h * 100}%`,
          }}
        />
      )}

      {/* Committed Draft Rect or 12px Point Circle while composer is open */}
      {activeDraftRect && !activeDraftIsPoint && (
        <div
          data-testid="comment-selection-rect"
          className="vs-comment-selection-rect"
          style={{
            left: `${activeDraftRect.x * 100}%`,
            top: `${activeDraftRect.y * 100}%`,
            width: `${activeDraftRect.w * 100}%`,
            height: `${activeDraftRect.h * 100}%`,
          }}
        />
      )}
      {activeDraftRect && activeDraftIsPoint && (
        <div
          data-testid="comment-selection-point"
          className="vs-comment-selection-point"
          style={{
            left: `${activeDraftRect.x * 100}%`,
            top: `${activeDraftRect.y * 100}%`,
          }}
        />
      )}

      {/* Visible Frame Pins (hidden while playing, hidden for Resolved) */}
      {visiblePins.map(({ comment, norm, displayState, latestReplyText }) => {
        const isSelected = selectedCommentId === comment.id;
        const isThreadOpen = openThreadCommentId === comment.id;
        const isHovered = hoveredCommentId === comment.id;
        const showDetail = isSelected || isHovered || isThreadOpen;
        const showReplyBubble = (isSelected || isHovered) && !isThreadOpen;
        const pinLeftPx = clamp(norm.x * stageWidth, 8, Math.max(8, stageWidth - 8));
        const pinTopPx = clamp(norm.y * stageHeight, 8, Math.max(8, stageHeight - 8));
        const bubbleOnLeft = pinLeftPx > stageWidth * 0.56;
        const bubbleAbove = pinTopPx > stageHeight - 44;
        const bubbleText =
          latestReplyText ?? truncateReplyBubble(comment.text, 140);
        const stateLabel = getCommentDisplayLabel(displayState);

        return (
          <React.Fragment key={comment.id}>
            {/* Show comment rect or 12px point ring on hover/selection */}
            {showDetail && !norm.isPoint && (
              <div
                data-testid={`comment-pin-rect-${comment.id}`}
                className={`vs-comment-pin-rect is-${displayState}`}
                style={{
                  left: `${norm.x * 100}%`,
                  top: `${norm.y * 100}%`,
                  width: `${norm.w * 100}%`,
                  height: `${norm.h * 100}%`,
                }}
              />
            )}
            {showDetail && norm.isPoint && (
              <div
                className="vs-comment-pin-point-ring"
                style={{
                  left: `${norm.x * 100}%`,
                  top: `${norm.y * 100}%`,
                }}
              />
            )}

            {/* 10px Frame Pin Dot at rect top-left or point center */}
            <button
              type="button"
              data-testid={`frame-pin-${comment.id}`}
              data-agent-id={comment.id}
              data-comment-state={displayState}
              className={`vs-comment-frame-pin ${isSelected || isThreadOpen ? 'is-selected' : ''}`}
              style={{
                left: `${pinLeftPx}px`,
                top: `${pinTopPx}px`,
              }}
              aria-label={`Comment (${stateLabel}): ${truncateReplyBubble(comment.text, 80)}`}
              onMouseEnter={() => setHoveredCommentId(comment.id)}
              onMouseLeave={() => {
                if (useStudioStore.getState().hoveredCommentId === comment.id) {
                  setHoveredCommentId(null);
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                setOpenThreadCommentId(isThreadOpen ? null : comment.id);
              }}
            >
              <span
                className={`vs-comment-frame-pin-dot ${getCommentDotClass(displayState)}`}
              />
            </button>

            {/* One-Line Reply Bubble (140 chars max) on hover or selection */}
            {showReplyBubble && (
              <div
                data-testid={`comment-reply-bubble-${comment.id}`}
                className="vs-comment-reply-bubble"
                style={{
                  left: bubbleOnLeft ? undefined : `${Math.min(stageWidth - 24, pinLeftPx + 14)}px`,
                  right: bubbleOnLeft ? `${Math.max(8, stageWidth - pinLeftPx + 14)}px` : undefined,
                  top: bubbleAbove ? undefined : `${Math.max(8, pinTopPx - 14)}px`,
                  bottom: bubbleAbove ? `${Math.max(8, stageHeight - pinTopPx + 10)}px` : undefined,
                }}
              >
                <span
                  className={`vs-status-dot ${
                    displayState === 'working'
                      ? 'vs-status-dot-accent ct-run-breathe'
                      : displayState === 'replied'
                        ? 'vs-status-dot-ok'
                        : displayState === 'sent'
                          ? 'vs-status-dot-accent'
                          : 'vs-status-dot-muted'
                  }`}
                  aria-hidden="true"
                />
                <span className="vs-comment-reply-bubble-state">{stateLabel}</span>
                <span className="vs-comment-reply-bubble-text">{bubbleText}</span>
              </div>
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
};

export default CommentOverlay;

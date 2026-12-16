import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
  computeCropPixels,
  computeSizePillPosition,
  formatDimensionsLabel,
  fullMonitorCrop,
  hitTestWindow,
  isDragSelection,
  normalizeDragRect,
  type MonitorDescriptor,
  type ScreenPoint,
  type ScreenRect,
  type ScreenSize,
  type WindowCandidate,
} from "../../lib/screenshot/captureModel";

export interface RawMonitorFrame {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface ScreenshotOverlayProps {
  /** Raw RGBA8 pixels for zero-encode native desktop capture. */
  rawFrame?: RawMonitorFrame;
  /** Encoded image URL for web getDisplayMedia capture fallback. */
  imageUrl?: string;
  imageSize: ScreenSize;
  monitor: MonitorDescriptor;
  windows?: readonly WindowCandidate[];
  hideDomios?: boolean;
  /** False while preparing off-screen/transparent; flips true simultaneously across all monitors. */
  revealed?: boolean;
  /** True when OS DWM cloaking hides the window until reveal, so the canvas can paint at opacity 1 immediately. */
  paintVisibleWhileCloaked?: boolean;
  /** Fires after the frozen frame is decoded/drawn and committed to the compositor. */
  onFramePainted?: () => void;
  onPointerEnterMonitor?: () => void;
  onConfirm: (crop: ScreenRect) => void;
  onCancel: () => void;
}

interface DragState {
  pointerId: number;
  start: ScreenPoint;
  end: ScreenPoint;
}

export function ScreenshotOverlay({
  rawFrame,
  imageUrl,
  imageSize,
  monitor,
  windows = [],
  hideDomios = false,
  revealed = true,
  paintVisibleWhileCloaked = false,
  onFramePainted,
  onPointerEnterMonitor,
  onConfirm,
  onCancel,
}: ScreenshotOverlayProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const onFramePaintedRef = useRef(onFramePainted);
  onFramePaintedRef.current = onFramePainted;
  const imageSizeRef = useRef(imageSize);
  imageSizeRef.current = imageSize;

  const [viewport, setViewport] = useState<ScreenSize>(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : monitor.width,
    height: typeof window !== "undefined" ? window.innerHeight : monitor.height,
  }));
  const [cursor, setCursor] = useState<ScreenPoint | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    if (revealed) {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [revealed]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        setViewport({ width: box.width, height: box.height });
      }
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", sync);
      return () => window.removeEventListener("resize", sync);
    }
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Paint raw RGBA8 pixels synchronously onto the canvas, then signal ready after 2 compositor frames.
  useLayoutEffect(() => {
    if (!rawFrame) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const expected = rawFrame.width * rawFrame.height * 4;
    if (rawFrame.width < 1 || rawFrame.height < 1 || rawFrame.data.byteLength < expected) return;

    canvas.width = rawFrame.width;
    canvas.height = rawFrame.height;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (ctx && typeof ImageData !== "undefined") {
      const pixels = new Uint8ClampedArray(
        rawFrame.data.buffer as ArrayBuffer,
        rawFrame.data.byteOffset,
        expected,
      );
      ctx.putImageData(new ImageData(pixels, rawFrame.width, rawFrame.height), 0, 0);
    }

    let cancelled = false;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      if (cancelled) return;
      raf2 = requestAnimationFrame(() => {
        if (!cancelled) onFramePaintedRef.current?.();
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [rawFrame]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.code === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancelRef.current();
        return;
      }
      if (event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter") {
        event.preventDefault();
        event.stopPropagation();
        const full = fullMonitorCrop(imageSizeRef.current);
        if (full) onConfirmRef.current(full);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const draggingArea = drag !== null && isDragSelection(drag.start, drag.end);
  const dragRect = draggingArea && drag ? normalizeDragRect(drag.start, drag.end, viewport) : null;
  const dragCrop = dragRect ? computeCropPixels(dragRect, viewport, imageSize) : null;
  const hoveredWindow = !draggingArea && cursor
    ? hitTestWindow(cursor, viewport, monitor, windows, hideDomios)
    : null;

  const currentStageSize = (): ScreenSize => {
    const box = stageRef.current?.getBoundingClientRect();
    if (box && box.width > 0 && box.height > 0) {
      if (box.width !== viewport.width || box.height !== viewport.height) {
        setViewport({ width: box.width, height: box.height });
      }
      return { width: box.width, height: box.height };
    }
    return viewport;
  };

  const toStagePoint = (event: PointerEvent<HTMLDivElement>): ScreenPoint => {
    const box = stageRef.current?.getBoundingClientRect();
    if (!box) return { x: event.clientX, y: event.clientY };
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button === 2) {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events in unit tests do not register active pointers.
    }
    currentStageSize();
    const point = toStagePoint(event);
    const nextDrag: DragState = { pointerId: event.pointerId, start: point, end: point };
    dragRef.current = nextDrag;
    setCursor(point);
    setDrag(nextDrag);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    currentStageSize();
    const point = toStagePoint(event);
    setCursor(point);
    const activeDrag = dragRef.current;
    if (activeDrag && event.pointerId === activeDrag.pointerId) {
      const updated = { ...activeDrag, end: point };
      dragRef.current = updated;
      setDrag(updated);
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const activeDrag = dragRef.current;
    if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
    const stageSize = currentStageSize();
    const end = toStagePoint(event);
    dragRef.current = null;
    setDrag(null);
    if (isDragSelection(activeDrag.start, end)) {
      const rect = normalizeDragRect(activeDrag.start, end, stageSize);
      const crop = computeCropPixels(rect, stageSize, imageSize);
      if (crop) onConfirm(crop);
      return;
    }
    const hit = hitTestWindow(end, stageSize, monitor, windows, hideDomios);
    if (hit) {
      onConfirm(hit.crop);
    }
  };

  const sizePillPos = dragRect ? computeSizePillPosition(dragRect, viewport) : null;

  return (
    <div
      ref={rootRef}
      role="application"
      aria-label="Screenshot capture overlay"
      tabIndex={0}
      data-testid="screenshot-overlay"
      data-revealed={revealed ? "true" : "false"}
      data-cloaked={paintVisibleWhileCloaked ? "true" : "false"}
      className="ct-shot-overlay"
      onPointerEnter={() => onPointerEnterMonitor?.()}
      onContextMenu={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <div
        ref={stageRef}
        className="ct-shot-overlay__stage"
        data-testid="screenshot-stage"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          dragRef.current = null;
          setDrag(null);
        }}
      >
        {rawFrame ? (
          <canvas
            ref={canvasRef}
            className="ct-shot-overlay__image"
            data-testid="screenshot-canvas"
          />
        ) : imageUrl ? (
          <img
            src={imageUrl}
            alt=""
            draggable={false}
            className="ct-shot-overlay__image"
            onLoad={(event) => {
              const el = event.currentTarget;
              const done = () => requestAnimationFrame(() => requestAnimationFrame(() => onFramePaintedRef.current?.()));
              if (typeof el.decode === "function") {
                void el.decode().then(done, done);
              } else {
                done();
              }
            }}
          />
        ) : null}

        {!dragRect && !hoveredWindow && <div className="ct-shot-overlay__scrim" aria-hidden="true" />}

        {hoveredWindow && (
          <div
            data-testid="screenshot-window-highlight"
            className="ct-shot-overlay__window"
            style={{
              left: hoveredWindow.overlay.x,
              top: hoveredWindow.overlay.y,
              width: hoveredWindow.overlay.width,
              height: hoveredWindow.overlay.height,
            }}
          />
        )}

        {dragRect && (
          <>
            <div
              data-testid="screenshot-selection-box"
              className="ct-shot-overlay__selection"
              style={{
                left: dragRect.x,
                top: dragRect.y,
                width: dragRect.width,
                height: dragRect.height,
              }}
            >
              <span className="ct-shot-overlay__corner ct-shot-overlay__corner--tl" />
              <span className="ct-shot-overlay__corner ct-shot-overlay__corner--tr" />
              <span className="ct-shot-overlay__corner ct-shot-overlay__corner--bl" />
              <span className="ct-shot-overlay__corner ct-shot-overlay__corner--br" />
            </div>
            {dragCrop && sizePillPos && (
              <div
                data-testid="screenshot-size-pill"
                className="ct-shot-overlay__size-pill"
                style={{ left: sizePillPos.x, top: sizePillPos.y }}
              >
                {formatDimensionsLabel(dragCrop)}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

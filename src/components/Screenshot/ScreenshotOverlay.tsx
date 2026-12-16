import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
  computeCropPixels,
  computeLoupePosition,
  computeSizePillPosition,
  formatDimensionsLabel,
  fullMonitorCrop,
  hitTestWindow,
  isDragSelection,
  LOUPE_SIZE_PX,
  LOUPE_ZOOM,
  normalizeDragRect,
  type MonitorDescriptor,
  type ScreenPoint,
  type ScreenRect,
  type ScreenSize,
  type WindowCandidate,
} from "../../lib/screenshot/captureModel";

export interface ScreenshotOverlayProps {
  imageUrl: string;
  imageSize: ScreenSize;
  monitor: MonitorDescriptor;
  windows?: readonly WindowCandidate[];
  hideDomios?: boolean;
  onToggleHideDomios?: (next: boolean) => void;
  /** True when the pointer is on this monitor; only the active monitor displays the control pill. */
  cursorActive?: boolean;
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
  imageUrl,
  imageSize,
  monitor,
  windows = [],
  hideDomios = false,
  onToggleHideDomios,
  cursorActive = true,
  onPointerEnterMonitor,
  onConfirm,
  onCancel,
}: ScreenshotOverlayProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement>(null);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const imageSizeRef = useRef(imageSize);
  imageSizeRef.current = imageSize;

  const [viewport, setViewport] = useState<ScreenSize>(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : monitor.width,
    height: typeof window !== "undefined" ? window.innerHeight : monitor.height,
  }));
  const [cursor, setCursor] = useState<ScreenPoint | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [altHeld, setAltHeld] = useState(false);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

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

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Alt") {
        setAltHeld(true);
        return;
      }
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
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Alt") setAltHeld(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, []);

  const draggingArea = drag !== null && isDragSelection(drag.start, drag.end);
  const dragRect = draggingArea && drag ? normalizeDragRect(drag.start, drag.end, viewport) : null;
  const dragCrop = dragRect ? computeCropPixels(dragRect, viewport, imageSize) : null;
  const hoveredWindow = !draggingArea && cursor
    ? hitTestWindow(cursor, viewport, monitor, windows, hideDomios)
    : null;

  // Restrained loupe: ONLY during region drag or while holding Alt to align a start corner.
  const showLoupe = cursor !== null && (draggingArea || altHeld);
  const loupePoint = drag ? drag.end : cursor;
  const loupePos = showLoupe && loupePoint ? computeLoupePosition(loupePoint, viewport) : null;
  const loupeImageCoord = loupePoint && viewport.width > 0 && viewport.height > 0
    ? {
        x: Math.round((loupePoint.x / viewport.width) * imageSize.width),
        y: Math.round((loupePoint.y / viewport.height) * imageSize.height),
      }
    : null;

  useLayoutEffect(() => {
    if (!showLoupe || !loupeImageCoord) return;
    const canvas = loupeCanvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !img.complete || img.naturalWidth < 1) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const sampleSpan = LOUPE_SIZE_PX / LOUPE_ZOOM;
    const sx = loupeImageCoord.x - sampleSpan / 2;
    const sy = loupeImageCoord.y - sampleSpan / 2;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#080b10";
    ctx.fillRect(0, 0, LOUPE_SIZE_PX, LOUPE_SIZE_PX);
    ctx.drawImage(img, sx, sy, sampleSpan, sampleSpan, 0, 0, LOUPE_SIZE_PX, LOUPE_SIZE_PX);
  }, [showLoupe, loupeImageCoord, imageUrl]);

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
    setAltHeld(event.altKey);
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
  const windowTagAbove = hoveredWindow && hoveredWindow.overlay.y >= 34;

  return (
    <div
      ref={rootRef}
      role="application"
      aria-label="Screenshot capture overlay"
      tabIndex={0}
      data-testid="screenshot-overlay"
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
        onPointerCancel={() => setDrag(null)}
      >
        <img
          ref={imgRef}
          src={imageUrl}
          alt=""
          draggable={false}
          className="ct-shot-overlay__image"
        />

        {!dragRect && !hoveredWindow && <div className="ct-shot-overlay__scrim" aria-hidden="true" />}

        {hoveredWindow && (
          <>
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
            <div
              data-testid="screenshot-window-tag"
              className="ct-shot-overlay__window-tag"
              style={{
                left: Math.max(8, hoveredWindow.overlay.x + (windowTagAbove ? 0 : 8)),
                top: windowTagAbove ? hoveredWindow.overlay.y - 30 : hoveredWindow.overlay.y + 8,
              }}
            >
              {hoveredWindow.window.title && (
                <span className="ct-shot-overlay__window-title">{hoveredWindow.window.title}</span>
              )}
              <span className="ct-shot-overlay__window-dims">
                {formatDimensionsLabel(hoveredWindow.crop)}
              </span>
            </div>
          </>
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

        {showLoupe && loupePos && loupeImageCoord && (
          <div
            data-testid="screenshot-loupe"
            className="ct-shot-overlay__loupe-wrap"
            style={{ left: loupePos.x, top: loupePos.y }}
          >
            <div className="ct-shot-overlay__loupe">
              <canvas
                ref={loupeCanvasRef}
                width={LOUPE_SIZE_PX}
                height={LOUPE_SIZE_PX}
                className="ct-shot-overlay__loupe-canvas"
              />
              <span className="ct-shot-overlay__loupe-crosshair-h" aria-hidden="true" />
              <span className="ct-shot-overlay__loupe-crosshair-v" aria-hidden="true" />
            </div>
            <span className="ct-shot-overlay__loupe-coords">
              {loupeImageCoord.x}, {loupeImageCoord.y}
            </span>
          </div>
        )}

        {cursorActive && (
          <div
            data-testid="screenshot-control-pill"
            data-dragging={draggingArea ? "true" : undefined}
            className="ct-shot-overlay__pill"
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
          >
            {onToggleHideDomios && (
              <>
                <button
                  type="button"
                  role="switch"
                  aria-checked={hideDomios}
                  data-testid="screenshot-hide-domios"
                  className="ct-shot-overlay__toggle"
                  onClick={() => onToggleHideDomios(!hideDomios)}
                >
                  <span
                    className="ct-shot-overlay__switch"
                    data-checked={hideDomios ? "true" : "false"}
                    aria-hidden="true"
                  />
                  <span>Hide Domios</span>
                </button>
                <span className="ct-shot-overlay__sep" aria-hidden="true" />
              </>
            )}
            <div className="ct-shot-overlay__hints">
              <button
                type="button"
                data-testid="screenshot-full-screen-btn"
                className="ct-shot-overlay__hint-btn"
                onClick={() => {
                  const full = fullMonitorCrop(imageSize);
                  if (full) onConfirm(full);
                }}
              >
                <kbd className="ct-kbd">Enter</kbd>
                <span>Full screen</span>
              </button>
              <button
                type="button"
                data-testid="screenshot-cancel-btn"
                className="ct-shot-overlay__hint-btn"
                onClick={onCancel}
              >
                <kbd className="ct-kbd">Esc</kbd>
                <span>Cancel</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

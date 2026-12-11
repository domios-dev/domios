import { useCallback, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type PointerEvent as ReactPointerEvent } from "react";
import { computeFitTransform, type ViewportBox, type ViewportTransform } from "@codeterm/canvas-camera";
import { swipeDirection } from "./galleryModel";
import { type InitialCanvasFit } from "./imageCanvasCamera";
import { useCanvasStage } from "./useCanvasStage";
import { isHandheldViewport } from "./canvasCameraPolicy";
import { canvasGrid } from "./canvasGrid";
import { nextCameraRest, type CameraRest, type CameraRestEvent } from "./canvasRest";
import { canvasPanDecision, canvasPanMode } from "./canvasPanModel";

export interface CanvasFocus { request: number; bounds: ViewportBox }
type ViewMode = "fit" | "focus" | "custom" | "natural";

const TOUCH_LONG_PRESS_MS = 320;
const TOUCH_LONG_PRESS_SLOP = 8;

export const CANVAS_FIT_SNAP_TOLERANCE = 0.02;

/** Snaps a computed fit transform to crisp 100% (1:1) when its scale lands within ±2% of 1. */
export function snapFitTransform(
  transform: ViewportTransform,
  bounds: ViewportBox,
  viewportWidth: number,
  viewportHeight: number,
  tolerance = CANVAS_FIT_SNAP_TOLERANCE,
): ViewportTransform {
  if (Math.abs(transform.scale - 1) > tolerance + 1e-9) return transform;
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  return {
    x: viewportWidth / 2 - cx,
    y: viewportHeight / 2 - cy,
    scale: 1,
  };
}

export function useZoomCanvas({
  bounds,
  focus,
  cameraKey,
  memoryKey,
  initialFit,
  wheelBehavior,
  onNavigate,
  onSelect,
  followContent = true,
  panGestures = false,
  tool,
  fitBottomPadding = 0,
  onEmptyPointerDown,
  onEmptyTouchLongPress,
}: {
  bounds: ViewportBox;
  /** `false` keeps the camera when the content's bounds change, as when a canvas file reloads. */
  followContent?: boolean;
  panGestures?: boolean;
  tool?: "select" | "hand";
  fitBottomPadding?: number;
  focus?: CanvasFocus | null;
  cameraKey?: string;
  /** Names a board whose camera a handheld keeps across remounts and reloads. */
  memoryKey?: string;
  initialFit: InitialCanvasFit;
  wheelBehavior: "pan" | "zoom";
  onNavigate?: (direction: number) => void;
  onSelect?: (index: number) => void;
  onEmptyPointerDown?: (event: ReactPointerEvent<HTMLDivElement>, ctx: { container: HTMLDivElement; transform: ViewportTransform }) => void;
  onEmptyTouchLongPress?: (
    point: { clientX: number; clientY: number; pointerId: number },
    ctx: { container: HTMLDivElement; transform: ViewportTransform },
  ) => void;
}) {
  const [mode, setMode] = useState<ViewMode>("fit");
  const focusRequest = useRef<number | null>(null);
  const scaleOutput = useRef<HTMLOutputElement>(null);
  const [scalePercent, setScalePercent] = useState(100);
  const imageCamera = cameraKey !== undefined;
  const [rest, setRest] = useState<CameraRest>(null);
  const restRef = useRef<CameraRest>(null);
  const fitBottomPaddingRef = useRef(fitBottomPadding);
  fitBottomPaddingRef.current = fitBottomPadding;
  const moveRest = (event: CameraRestEvent) => {
    const next = nextCameraRest(restRef.current, event);
    if (next === restRef.current) return;
    restRef.current = next;
    setRest(next);
  };
  const [handheld] = useState(() => panGestures && isHandheldViewport());
  const boardMemory = handheld && memoryKey !== undefined ? `board:${memoryKey}` : undefined;
  const stage = useCanvasStage({
    minScale: 0.0001,
    maxScale: 8,
    wheelBehavior,
    constrainToFit: false,
    memoryKey: boardMemory ?? (cameraKey === undefined ? undefined : `image:${cameraKey}`),
    persistMemory: boardMemory !== undefined,
    fitOnResize: !handheld,
    ready: initialFit === "ready",
    cancelled: initialFit === "cancelled",
    followFit: handheld || !imageCamera,
    fitRevision: followContent ? `${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}` : "",
    fit: (camera, viewportSize, initial) => {
      const target = initial ? focus?.bounds ?? bounds : bounds;
      const bottomPad = fitBottomPaddingRef.current;
      const usableHeight =
        bottomPad > 0 && viewportSize.height > bottomPad
          ? viewportSize.height - bottomPad
          : viewportSize.height;
      const computed =
        viewportSize.width > 0 && usableHeight > 0
          ? computeFitTransform(target, viewportSize.width, usableHeight, { minScale: 0.0001, maxScale: 8 })
          : null;
      if (computed) {
        camera.setTransform(snapFitTransform(computed, target, viewportSize.width, usableHeight));
      } else {
        camera.fitToView(target);
      }
      if (!initial) setMode("fit");
      else if (focus) setMode("custom");
    },
    onUserControl: () => setMode("custom"),
    onReset: () => natural(),
    onNavigate,
    onPaint: (transform) => {
      moveRest({ kind: "paint", scale: transform.scale });
      const pct = Math.round(transform.scale * 100);
      if (scaleOutput.current) scaleOutput.current.textContent = `${pct}%`;
      setScalePercent((prev) => (prev === pct ? prev : pct));
      const style = camera.containerRef.current?.style;
      const grid = canvasGrid(transform);
      style?.setProperty("--canvas-step", `${grid.spacing}px`);
      style?.setProperty("--canvas-dot", `${grid.radius}px`);
      style?.setProperty("--canvas-dot-opacity", String(grid.opacity));
      style?.setProperty("--canvas-x", `${grid.x}px`);
      style?.setProperty("--canvas-y", `${grid.y}px`);
    },
  });
  const { camera, size } = stage;
  const { animateToView } = camera;
  const previousSize = useRef(size);
  useLayoutEffect(() => moveRest({ kind: "settle", scale: camera.transform.scale }), [camera.transform]);
  useLayoutEffect(() => { if ((imageCamera && stage.restored) || stage.restoredMoved) setMode("custom"); }, [imageCamera, stage.restored, stage.restoredMoved]);
  useLayoutEffect(() => {
    const previous = previousSize.current;
    if (imageCamera && mode === "fit" && previous.width > 0 && (previous.width !== size.width || previous.height !== size.height)) setMode("custom");
    previousSize.current = size;
  }, [imageCamera, mode, size]);
  const touch = useRef<{ x: number; y: number; time: number; pinched: boolean } | null>(null);
  const lastTap = useRef<{ x: number; y: number; time: number } | null>(null);
  const mouseStart = useRef<{ x: number; y: number } | null>(null);
  const handledTap = useRef<{ x: number; y: number; time: number } | null>(null);
  const spaceHeld = useRef(false);
  const [spaceReady, setSpaceReady] = useState(false);
  const activePan = useRef<{ pointerId: number; x: number; y: number; tx: number; ty: number; target: HTMLDivElement; isTouch: boolean } | null>(null);
  const touchLongPress = useRef<{ timer: ReturnType<typeof setTimeout>; pointerId: number; x: number; y: number } | null>(null);
  const panClick = useRef(false);
  const [panning, setPanning] = useState(false);
  const hasTypingFocus = useCallback(() => {
    const active = document.activeElement;
    return active instanceof Element && (Boolean(active.closest("textarea, input, select, [contenteditable='true']")) || (active.tagName === "IFRAME" && Boolean(active.closest("[data-canvas-item]"))));
  }, []);
  const clearTouchLongPress = useCallback(() => {
    if (touchLongPress.current) {
      clearTimeout(touchLongPress.current.timer);
      touchLongPress.current = null;
    }
  }, []);
  useEffect(() => () => clearTouchLongPress(), [clearTouchLongPress]);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== "Space") return;
      const typing = hasTypingFocus();
      spaceHeld.current = !typing;
      setSpaceReady(!typing);
    };
    const release = () => {
      if (!spaceHeld.current) return;
      spaceHeld.current = false;
      setSpaceReady(false);
    };
    const up = (event: KeyboardEvent) => { if (event.code === "Space") release(); };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", release); };
  }, [hasTypingFocus]);
  const changeMode = (next: ViewMode) => { stage.takeControl(); setMode(next); };
  const fit = () => {
    changeMode("fit");
    stage.fit();
  };
  const zoom = (delta: number) => { changeMode("custom"); camera.zoomBy(delta); };
  const natural = () => {
    changeMode("natural");
    const usableHeight = Math.max(1, size.height - fitBottomPaddingRef.current);
    camera.setTransform({ x: size.width / 2 - bounds.x - bounds.width / 2, y: usableHeight / 2 - bounds.y - bounds.height / 2, scale: 1 });
  };
  const releasePan = () => {
    clearTouchLongPress();
    const active = activePan.current;
    if (!active) return;
    activePan.current = null;
    setPanning(false);
    if (active.target.hasPointerCapture(active.pointerId)) active.target.releasePointerCapture(active.pointerId);
  };
  const finishPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    clearTouchLongPress();
    if (activePan.current?.pointerId === event.pointerId) releasePan();
  };
  const onPanPointerDown: NonNullable<HTMLAttributes<HTMLDivElement>["onPointerDownCapture"]> = (event) => {
    if (!panGestures) return;
    const pinching = event.pointerType === "touch" && activePan.current?.isTouch && activePan.current.pointerId !== event.pointerId;
    // A second finger makes it a pinch: the one-finger pan lets go so it cannot fight the zoom.
    if (pinching) { releasePan(); return; }
    if (activePan.current) return;
    panClick.current = false;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("[data-graph-toolbar]")) return;
    const typingFocus = hasTypingFocus();
    const overItem = Boolean(target?.closest("[data-canvas-item]"));
    const isTouch = event.pointerType === "touch";
    const decision = canvasPanDecision({
      button: event.button,
      spaceHeld: spaceHeld.current,
      overItem,
      typingFocus,
      tool,
      isTouch,
    });
    if (decision !== "pan") {
      if (tool === "select" && event.button === 0 && !overItem && !spaceHeld.current && !isTouch) {
        onEmptyPointerDown?.(event, { container: event.currentTarget, transform: camera.transformRef.current });
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const element = event.currentTarget;
    try {
      element.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic pointer events in tests.
    }
    panClick.current = true;
    activePan.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, tx: camera.transformRef.current.x, ty: camera.transformRef.current.y, target: element, isTouch };
    changeMode("custom");
    setPanning(true);

    if (isTouch && tool === "select" && !overItem && onEmptyTouchLongPress) {
      const startX = event.clientX;
      const startY = event.clientY;
      const pointerId = event.pointerId;
      clearTouchLongPress();
      touchLongPress.current = {
        pointerId,
        x: startX,
        y: startY,
        timer: setTimeout(() => {
          touchLongPress.current = null;
          if (activePan.current?.pointerId === pointerId) {
            const targetEl = activePan.current.target;
            activePan.current = null;
            setPanning(false);
            if (targetEl.hasPointerCapture(pointerId)) targetEl.releasePointerCapture(pointerId);
            onEmptyTouchLongPress({ clientX: startX, clientY: startY, pointerId }, { container: targetEl, transform: camera.transformRef.current });
          }
        }, TOUCH_LONG_PRESS_MS),
      };
    }
  };
  const onPanPointerMove: NonNullable<HTMLAttributes<HTMLDivElement>["onPointerMove"]> = (event) => {
    const pendingLong = touchLongPress.current;
    if (pendingLong && pendingLong.pointerId === event.pointerId) {
      if (Math.hypot(event.clientX - pendingLong.x, event.clientY - pendingLong.y) > TOUCH_LONG_PRESS_SLOP) {
        clearTouchLongPress();
      }
    }
    const active = activePan.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    camera.setTransform({ ...camera.transformRef.current, x: active.tx + event.clientX - active.x, y: active.ty + event.clientY - active.y });
  };
  useLayoutEffect(() => {
    if (imageCamera || size.width <= 0 || size.height <= 0 || !focus || focus.request === focusRequest.current) return;
    const opening = focusRequest.current === null;
    focusRequest.current = focus.request;
    // The view a board opens on never overrides a camera the user left there.
    if (opening && stage.restoredMoved) return;
    changeMode("focus");
    const bottomPad = fitBottomPaddingRef.current;
    const usableHeight = bottomPad > 0 && size.height > bottomPad ? size.height - bottomPad : size.height;
    const computed = computeFitTransform(focus.bounds, size.width, usableHeight, { minScale: 0.0001, maxScale: 8 });
    if (computed) {
      camera.animateTo(snapFitTransform(computed, focus.bounds, size.width, usableHeight));
    } else {
      animateToView(focus.bounds);
    }
  });
  const interactions: HTMLAttributes<HTMLDivElement> = {
    onPointerDownCapture: onPanPointerDown,
    onPointerMove: onPanPointerMove,
    onPointerUp: finishPan,
    onPointerCancel: finishPan,
    onLostPointerCapture: finishPan,
    onMouseDownCapture: (event) => {
      if (activePan.current) { event.preventDefault(); event.stopPropagation(); return; }
      if (panGestures && tool === "select" && event.button === 0 && !spaceHeld.current) {
        event.stopPropagation();
        return;
      }
      changeMode("custom");
      mouseStart.current = { x: event.clientX, y: event.clientY };
    },
    onWheelCapture: () => changeMode("custom"),
    onClickCapture: (event) => {
      if (panClick.current && event.detail > 0) { panClick.current = false; event.preventDefault(); event.stopPropagation(); return; }
      const start = mouseStart.current;
      const tap = handledTap.current;
      const afterTap = tap && event.detail > 0 && event.timeStamp - tap.time < 800 && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) < 30;
      if (afterTap || (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5)) {
        event.preventDefault(); event.stopPropagation();
      }
      handledTap.current = null;
      mouseStart.current = null;
    },
    onDoubleClick: imageCamera ? undefined : fit,
    onTouchStartCapture: () => changeMode("custom"),
    onTouchStart: (event) => {
      if (event.touches.length > 1) { clearTouchLongPress(); if (touch.current) touch.current.pinched = true; return; }
      const point = event.touches[0];
      touch.current = { x: point.clientX, y: point.clientY, time: event.timeStamp, pinched: false };
    },
    onTouchCancel: () => { clearTouchLongPress(); touch.current = null; lastTap.current = null; },
    onTouchEnd: (event) => {
      clearTouchLongPress();
      const start = touch.current;
      if (!start || event.touches.length) return;
      touch.current = null;
      const point = event.changedTouches[0];
      if (!point) return;
      const dx = point.clientX - start.x, dy = point.clientY - start.y;
      const direction = swipeDirection(dx, dy, event.timeStamp - start.time, start.pinched);
      if (direction) onNavigate?.(direction);
      if (!start.pinched && Math.hypot(dx, dy) < 12) {
        handledTap.current = { x: point.clientX, y: point.clientY, time: event.timeStamp };
        const last = lastTap.current;
        if (!imageCamera && last && event.timeStamp - last.time < 320 && Math.hypot(point.clientX - last.x, point.clientY - last.y) < 30) {
          fit(); lastTap.current = null;
        } else {
          lastTap.current = { x: point.clientX, y: point.clientY, time: event.timeStamp };
          const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-zoom-target]") : null;
          if (target && target.dataset.zoomTarget !== undefined) onSelect?.(Number(target.dataset.zoomTarget));
        }
      }
    },
    onKeyDown: stage.interactions.onKeyDown,
  };
  const panMode = canvasPanMode({ panning: panning || camera.isDragging, spaceHeld: spaceReady, typingFocus: false, tool });
  return { camera, mode, rest, scaleOutput, scalePercent, spaceHeld: spaceReady, interactions, fit, zoom, natural, panning, panMode };
}

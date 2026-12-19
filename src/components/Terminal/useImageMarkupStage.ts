import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { touchTransform, type ViewportTransform } from "@codeterm/canvas-camera";
import {
  clientToImagePoint,
  constrainShapePoint,
  createPalmGuard,
  createStrokeSampler,
  DESKTOP_FIT_INSETS,
  extendMark,
  finishStrokeSampler,
  fitImageTransform,
  isDrawn,
  isFreehandTool,
  isPenEraserEvent,
  markupScale,
  MAX_ZOOM_SCALE,
  MIN_ZOOM_SCALE,
  naturalImageTransform,
  notePenActivity,
  PHONE_FIT_INSETS,
  pushStrokeSample,
  shouldIgnorePalmTouch,
  startMark,
  zoomTransformAtPoint,
  type DrawingTool,
  type MarkupMark,
  type MarkupPoint,
  type MarkupTool,
  type StrokeSampler,
} from "./imageMarkupModel";
import { MarkupCanvasEngine } from "./imageMarkupRenderer";

export interface CursorOverlayState {
  x: number;
  y: number;
  imageX: number;
  imageY: number;
  visible: boolean;
  pickedHex: string | null;
}

export interface ChromeProximity {
  topLeft: boolean;
  topRight: boolean;
  dock: boolean;
}

interface TouchTracker {
  points: Map<number, { x: number; y: number }>;
  pinching: boolean;
  baseTransform: ViewportTransform;
  basePoints: Array<{ x: number; y: number }>;
  maxPointers: number;
  startedAt: number;
  moved: boolean;
}

function isNearRect(x: number, y: number, rect: DOMRect | undefined, margin = 96): boolean {
  if (!rect) return false;
  return x >= rect.left - margin && x <= rect.right + margin && y >= rect.top - margin && y <= rect.bottom + margin;
}

export function useImageMarkupStage({
  stageRef,
  imageRef,
  committedRef,
  activeRef,
  topLeftRef,
  topRightRef,
  dockRef,
  imageSize,
  phone,
  tool,
  color,
  size,
  marks,
  saving,
  onCommitMark,
  onPickColor,
  onUndo,
  onRedo,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  imageRef: RefObject<HTMLImageElement | null>;
  committedRef: RefObject<HTMLCanvasElement | null>;
  activeRef: RefObject<HTMLCanvasElement | null>;
  topLeftRef: RefObject<HTMLDivElement | null>;
  topRightRef: RefObject<HTMLDivElement | null>;
  dockRef: RefObject<HTMLDivElement | null>;
  imageSize: { width: number; height: number } | null;
  phone: boolean;
  tool: MarkupTool;
  color: string;
  size: number;
  marks: readonly MarkupMark[];
  saving: boolean;
  onCommitMark: (mark: MarkupMark) => void;
  onPickColor: (hex: string) => void;
  onUndo: () => void;
  onRedo: () => void;
}) {
  const engineRef = useRef<MarkupCanvasEngine | null>(null);
  if (!engineRef.current) engineRef.current = new MarkupCanvasEngine();
  useEffect(() => () => { engineRef.current?.dispose(); }, []);

  const [transform, setTransform] = useState<ViewportTransform>({ x: 0, y: 0, scale: 1 });
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const [zoomMode, setZoomMode] = useState<"fit" | "natural" | "custom">("fit");
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [drawingChromeHidden, setDrawingChromeHidden] = useState(false);
  const [proximity, setProximity] = useState<ChromeProximity>({ topLeft: false, topRight: false, dock: false });
  const [eraserTipActive, setEraserTipActive] = useState(false);
  const [cursor, setCursor] = useState<CursorOverlayState>({ x: 0, y: 0, imageX: 0, imageY: 0, visible: false, pickedHex: null });

  const palmGuardRef = useRef(createPalmGuard());
  const samplerRef = useRef<StrokeSampler | null>(null);
  const activeStrokeRef = useRef<MarkupMark | null>(null);
  const strokePointerIdRef = useRef<number | null>(null);
  const panStateRef = useRef<{ pointerId: number; startX: number; startY: number; base: ViewportTransform } | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backdropGestureRef = useRef(false);
  const touchRef = useRef<TouchTracker>({
    points: new Map(),
    pinching: false,
    baseTransform: { x: 0, y: 0, scale: 1 },
    basePoints: [],
    maxPointers: 0,
    startedAt: 0,
    moved: false,
  });

  const fit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || !imageSize) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const next = fitImageTransform(imageSize, rect, phone ? PHONE_FIT_INSETS : DESKTOP_FIT_INSETS);
    setTransform(next);
    setZoomMode("fit");
  }, [imageSize, phone, stageRef]);

  const natural = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || !imageSize) return;
    const rect = stage.getBoundingClientRect();
    setTransform(naturalImageTransform(imageSize, rect));
    setZoomMode("natural");
  }, [imageSize, stageRef]);

  const toggleFitNatural = useCallback(() => {
    if (zoomMode === "fit") natural();
    else fit();
  }, [fit, natural, zoomMode]);

  const zoomBy = useCallback((factor: number, focal?: MarkupPoint) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const point = focal ?? { x: rect.width / 2, y: rect.height / 2 };
    setTransform((prev) => zoomTransformAtPoint(prev, point, factor, MIN_ZOOM_SCALE, MAX_ZOOM_SCALE));
    setZoomMode("custom");
  }, [stageRef]);

  useLayoutEffect(() => {
    if (!imageSize) return;
    fit();
  }, [imageSize, fit]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !imageSize || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (zoomMode === "fit") fit();
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [fit, imageSize, stageRef, zoomMode]);

  useLayoutEffect(() => {
    if (!imageSize || !committedRef.current) return;
    engineRef.current?.replayCommitted(committedRef.current, marks, markupScale(imageSize.width, imageSize.height));
  }, [committedRef, imageSize, marks]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      event.preventDefault();
      setSpaceHeld(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      const factor = Math.exp(-event.deltaY * 0.0022);
      zoomBy(factor, { x: event.clientX - rect.left, y: event.clientY - rect.top });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [stageRef, zoomBy]);

  const toImageCoords = (clientX: number, clientY: number, clampBounds = true): MarkupPoint => {
    if (!imageSize) return { x: 0, y: 0 };
    const canvasRect = activeRef.current?.getBoundingClientRect();
    if (canvasRect && canvasRect.width > 0 && canvasRect.height > 0) {
      const rawX = ((clientX - canvasRect.left) / canvasRect.width) * imageSize.width;
      const rawY = ((clientY - canvasRect.top) / canvasRect.height) * imageSize.height;
      if (!clampBounds) return { x: rawX, y: rawY };
      return {
        x: Math.min(imageSize.width, Math.max(0, rawX)),
        y: Math.min(imageSize.height, Math.max(0, rawY)),
      };
    }
    const stage = stageRef.current;
    if (!stage) return { x: 0, y: 0 };
    const rect = stage.getBoundingClientRect();
    return clientToImagePoint({ x: clientX, y: clientY }, rect, transformRef.current, imageSize, clampBounds);
  };

  const updateChromeProximity = (x: number, y: number) => {
    setProximity({
      topLeft: isNearRect(x, y, topLeftRef.current?.getBoundingClientRect()),
      topRight: isNearRect(x, y, topRightRef.current?.getBoundingClientRect()),
      dock: isNearRect(x, y, dockRef.current?.getBoundingClientRect()),
    });
  };

  const stageLocalPoint = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = stageRef.current?.getBoundingClientRect();
    return rect ? { x: clientX - rect.left, y: clientY - rect.top } : { x: clientX, y: clientY };
  };

  const scheduleChromeReveal = useCallback(() => {
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      revealTimerRef.current = null;
      setDrawingChromeHidden(false);
      setProximity({ topLeft: false, topRight: false, dock: false });
    }, 120);
  }, []);

  const cancelActiveStroke = useCallback(() => {
    if (!activeStrokeRef.current) return;
    activeStrokeRef.current = null;
    samplerRef.current = null;
    strokePointerIdRef.current = null;
    setEraserTipActive(false);
    scheduleChromeReveal();
    if (committedRef.current && activeRef.current && imageSize) {
      engineRef.current?.cancelLive(
        committedRef.current,
        activeRef.current,
        marks,
        markupScale(imageSize.width, imageSize.height),
      );
    }
  }, [activeRef, committedRef, imageSize, marks, scheduleChromeReveal]);

  const hideChromeForStroke = () => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setDrawingChromeHidden(true);
  };

  const consumeBackdropClickAllowed = useCallback((): boolean => {
    if (backdropGestureRef.current) {
      backdropGestureRef.current = false;
      return false;
    }
    return true;
  }, []);

  const onStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (saving || !imageSize) return;
    backdropGestureRef.current = false;
    const now = performance.now();
    if (event.pointerType === "pen") {
      palmGuardRef.current = notePenActivity(palmGuardRef.current, event.pointerId, "down", now);
    } else if (shouldIgnorePalmTouch(palmGuardRef.current, event.pointerType, now)) {
      return;
    }

    if (event.pointerType === "touch") {
      const tracker = touchRef.current;
      tracker.points.set(event.pointerId, stageLocalPoint(event.clientX, event.clientY));
      if (tracker.points.size === 1) {
        tracker.maxPointers = 1;
        tracker.startedAt = now;
        tracker.moved = false;
        tracker.pinching = false;
      } else {
        tracker.maxPointers = Math.max(tracker.maxPointers, tracker.points.size);
        if (tracker.points.size >= 2) {
          backdropGestureRef.current = true;
          cancelActiveStroke();
          tracker.pinching = true;
          tracker.baseTransform = transformRef.current;
          tracker.basePoints = [...tracker.points.values()];
          event.currentTarget.setPointerCapture?.(event.pointerId);
          return;
        }
      }
    }

    if (spaceHeld || event.button === 1) {
      backdropGestureRef.current = true;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      panStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        base: transformRef.current,
      };
      setPanning(true);
      return;
    }

    const isPenEraser = isPenEraserEvent(event);
    if (event.button !== 0 && !isPenEraser) return;

    if (tool === "eyedropper") {
      backdropGestureRef.current = true;
      const pt = toImageCoords(event.clientX, event.clientY, true);
      const hex = imageRef.current
        ? engineRef.current?.pickColorAt(imageRef.current, committedRef.current, pt.x, pt.y)
        : null;
      if (hex) onPickColor(hex);
      return;
    }

    if (tool === "text") {
      return;
    }

    // Only start a drawing stroke if the pointer landed on the picture surface (not empty dark backdrop).
    if (event.target === event.currentTarget) return;
    backdropGestureRef.current = true;

    const effectiveTool: Exclude<DrawingTool, "text"> = isPenEraser ? "eraser" : tool;
    setEraserTipActive(isPenEraser);
    const scale = markupScale(imageSize.width, imageSize.height);
    const pt = toImageCoords(event.clientX, event.clientY, true);
    const sampler = createStrokeSampler(scale.unit);
    const first = pushStrokeSample(sampler, {
      x: pt.x,
      y: pt.y,
      pressure: event.pressure,
      pointerType: event.pointerType,
      t: event.timeStamp,
    });
    if (!first) return;
    const mark = startMark(effectiveTool, first, color, size);
    activeStrokeRef.current = mark;
    samplerRef.current = sampler;
    strokePointerIdRef.current = event.pointerId;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    hideChromeForStroke();
    updateChromeProximity(event.clientX, event.clientY);

    if (committedRef.current && activeRef.current) {
      if ("points" in mark) {
        engineRef.current?.beginFreehand(committedRef.current, activeRef.current, mark, scale);
      } else if ("from" in mark) {
        engineRef.current?.paintLiveShape(activeRef.current, mark, scale);
      }
    }
  };

  const onStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!imageSize) return;
    const now = performance.now();
    if (event.pointerType === "pen") {
      palmGuardRef.current = notePenActivity(palmGuardRef.current, event.pointerId, "move", now);
    } else if (shouldIgnorePalmTouch(palmGuardRef.current, event.pointerType, now)) {
      return;
    }

    if (event.pointerType !== "touch") {
      const pt = toImageCoords(event.clientX, event.clientY, true);
      const pickedHex = tool === "eyedropper" && imageRef.current
        ? engineRef.current?.pickColorAt(imageRef.current, committedRef.current, pt.x, pt.y) ?? null
        : null;
      setCursor({ x: event.clientX, y: event.clientY, imageX: pt.x, imageY: pt.y, visible: true, pickedHex });
    }

    const tracker = touchRef.current;
    if (event.pointerType === "touch" && tracker.points.has(event.pointerId)) {
      const prev = tracker.points.get(event.pointerId)!;
      const local = stageLocalPoint(event.clientX, event.clientY);
      if (Math.hypot(local.x - prev.x, local.y - prev.y) > 8) tracker.moved = true;
      tracker.points.set(event.pointerId, local);
      if (tracker.pinching && tracker.points.size >= 2) {
        const current = [...tracker.points.values()];
        setTransform(touchTransform(tracker.baseTransform, tracker.basePoints, current, MIN_ZOOM_SCALE, MAX_ZOOM_SCALE));
        setZoomMode("custom");
        return;
      }
    }

    if (panStateRef.current && panStateRef.current.pointerId === event.pointerId) {
      const { startX, startY, base } = panStateRef.current;
      setTransform({
        ...base,
        x: base.x + (event.clientX - startX),
        y: base.y + (event.clientY - startY),
      });
      setZoomMode("custom");
      return;
    }

    const mark = activeStrokeRef.current;
    const sampler = samplerRef.current;
    if (!mark || !sampler || strokePointerIdRef.current !== event.pointerId) return;
    updateChromeProximity(event.clientX, event.clientY);

    const scale = markupScale(imageSize.width, imageSize.height);
    if ("points" in mark) {
      const native = event.nativeEvent;
      const coalesced = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
      const events = coalesced.length > 0 ? coalesced : [native];
      let appended = false;
      for (const sampleEvent of events) {
        const pt = toImageCoords(sampleEvent.clientX, sampleEvent.clientY, true);
        const emitted = pushStrokeSample(sampler, {
          x: pt.x,
          y: pt.y,
          pressure: sampleEvent.pressure,
          pointerType: sampleEvent.pointerType,
          t: sampleEvent.timeStamp,
        });
        if (emitted) {
          extendMark(mark, emitted);
          appended = true;
        }
      }
      if (appended && committedRef.current && activeRef.current) {
        engineRef.current?.stepFreehand(committedRef.current, activeRef.current, scale);
      }
    } else if ("from" in mark) {
      const rawPt = toImageCoords(event.clientX, event.clientY, true);
      const pt = event.shiftKey ? constrainShapePoint(mark.from, rawPt, mark.tool) : rawPt;
      extendMark(mark, { ...pt, pressure: 0.5, t: event.timeStamp });
      if (activeRef.current) engineRef.current?.paintLiveShape(activeRef.current, mark, scale);
    }
  };

  const onStagePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const now = performance.now();
    if (event.pointerType === "pen") {
      palmGuardRef.current = notePenActivity(palmGuardRef.current, event.pointerId, "up", now);
    }

    if (event.pointerType === "touch") {
      const tracker = touchRef.current;
      tracker.points.delete(event.pointerId);
      if (tracker.points.size === 0) {
        if (!tracker.moved && now - tracker.startedAt < 280) {
          if (tracker.maxPointers === 2) onUndo();
          else if (tracker.maxPointers === 3) onRedo();
        }
        tracker.pinching = false;
        tracker.maxPointers = 0;
      }
    }

    if (panStateRef.current?.pointerId === event.pointerId) {
      panStateRef.current = null;
      setPanning(false);
      return;
    }

    const mark = activeStrokeRef.current;
    const sampler = samplerRef.current;
    if (!mark || strokePointerIdRef.current !== event.pointerId) return;
    activeStrokeRef.current = null;
    samplerRef.current = null;
    strokePointerIdRef.current = null;
    setEraserTipActive(false);
    scheduleChromeReveal();

    if (!imageSize || !committedRef.current || !activeRef.current) return;
    const scale = markupScale(imageSize.width, imageSize.height);
    if ("points" in mark) {
      if (sampler) {
        const tail = finishStrokeSampler(sampler);
        if (tail) extendMark(mark, tail);
      }
      engineRef.current?.finishFreehand(committedRef.current, activeRef.current, scale);
      onCommitMark(mark);
    } else if (isDrawn(mark, scale)) {
      engineRef.current?.commitMark(committedRef.current, activeRef.current, mark, scale);
      onCommitMark(mark);
    } else {
      activeRef.current.getContext("2d")?.clearRect(0, 0, activeRef.current.width, activeRef.current.height);
    }
  };

  const onStagePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") {
      touchRef.current.points.delete(event.pointerId);
      if (touchRef.current.points.size === 0) touchRef.current.pinching = false;
    }
    if (panStateRef.current?.pointerId === event.pointerId) {
      panStateRef.current = null;
      setPanning(false);
    }
    if (strokePointerIdRef.current === event.pointerId) {
      cancelActiveStroke();
      scheduleChromeReveal();
    }
  };

  const onStagePointerLeave = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "pen") {
      palmGuardRef.current = notePenActivity(palmGuardRef.current, event.pointerId, "leave", performance.now());
    }
    setCursor((prev) => (prev.visible ? { ...prev, visible: false } : prev));
  };

  return {
    transform,
    zoomMode,
    spaceHeld,
    panning,
    drawingChromeHidden,
    proximity,
    eraserTipActive,
    cursor,
    fit,
    natural,
    toggleFitNatural,
    zoomBy,
    consumeBackdropClickAllowed,
    handlers: {
      onPointerDown: onStagePointerDown,
      onPointerMove: onStagePointerMove,
      onPointerUp: onStagePointerUp,
      onPointerCancel: onStagePointerCancel,
      onPointerLeave: onStagePointerLeave,
    },
    isActiveFreehand: isFreehandTool(tool),
  };
}

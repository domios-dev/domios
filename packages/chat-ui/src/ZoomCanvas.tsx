import { useEffect, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { t } from "@codeterm/chat-core";
import type { ViewportBox, ViewportTransform } from "@codeterm/canvas-camera";
import { CANVAS_BOTTOM_BAR_HEIGHT, CANVAS_BOTTOM_BAR_OFFSET, CanvasToolbar } from "./CanvasToolbar";
import { canvasPanCursor } from "./canvasPanModel";
import { CameraRestContext } from "./canvasRest";
import { CANVAS_ZOOM_STEP } from "./useCanvasStage";
import { useZoomCanvas, type CanvasFocus } from "./useZoomCanvas";
import type { InitialCanvasFit } from "./imageCanvasCamera";

const typingTarget = (target: EventTarget | null) =>
  target instanceof Element &&
  (Boolean(target.closest("textarea, input, select, [contenteditable='true']")) ||
    (target.tagName === "IFRAME" && Boolean(target.closest("[data-canvas-item]"))));

export function ZoomCanvas({
  bounds,
  focus,
  cameraKey,
  memoryKey,
  initialFit = "ready",
  children,
  onNavigate,
  onSelect,
  wheelBehavior = "zoom",
  fitLabel = t("Fit all"),
  resetLabel = t("Reset to 100%"),
  toolbar = "floating",
  toolbarLabel,
  toolbarAgentId,
  tool,
  renderHeader,
  renderBottomTools,
  stageOverlay,
  followContent,
  panGestures = false,
  transparentStage = false,
  floatingHeader = false,
  mac,
  onEmptyPointerDown,
  onEmptyTouchLongPress,
}: {
  toolbar?: "floating" | "header" | "bottom";
  toolbarLabel?: string;
  toolbarAgentId?: string;
  tool?: "select" | "hand";
  followContent?: boolean;
  panGestures?: boolean;
  transparentStage?: boolean;
  floatingHeader?: boolean;
  mac?: boolean;
  renderHeader?: (controls: ReactNode) => ReactNode;
  renderBottomTools?: (ctx: { spaceHeld: boolean }) => ReactNode;
  stageOverlay?: ReactNode;
  bounds: ViewportBox;
  focus?: CanvasFocus | null;
  cameraKey?: string;
  memoryKey?: string;
  initialFit?: InitialCanvasFit;
  children: ReactNode;
  onNavigate?: (direction: number) => void;
  onSelect?: (index: number) => void;
  wheelBehavior?: "pan" | "zoom";
  fitLabel?: string;
  resetLabel?: string;
  onEmptyPointerDown?: (event: ReactPointerEvent<HTMLDivElement>, ctx: { container: HTMLDivElement; transform: ViewportTransform }) => void;
  onEmptyTouchLongPress?: (
    point: { clientX: number; clientY: number; pointerId: number },
    ctx: { container: HTMLDivElement; transform: ViewportTransform },
  ) => void;
}) {
  const isBottom = toolbar === "bottom";
  const fitBottomPadding = isBottom ? CANVAS_BOTTOM_BAR_HEIGHT + CANVAS_BOTTOM_BAR_OFFSET : 0;
  const { camera, mode, rest, scaleOutput, scalePercent, spaceHeld, interactions, fit, zoom, natural, panMode } = useZoomCanvas({
    bounds,
    focus,
    cameraKey,
    memoryKey,
    initialFit,
    wheelBehavior,
    onNavigate,
    onSelect,
    followContent,
    panGestures,
    tool,
    fitBottomPadding,
    onEmptyPointerDown,
    onEmptyTouchLongPress,
  });

  // Global zoom shortcuts for the bottom-bar board (Ctrl/Cmd+-/=, Shift+0, Shift+1), gated by typing check.
  useEffect(() => {
    if (!isBottom) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (typingTarget(event.target) || typingTarget(document.activeElement)) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.altKey && (event.code === "Minus" || event.code === "NumpadSubtract")) {
        event.preventDefault();
        event.stopPropagation();
        zoom(-CANVAS_ZOOM_STEP);
      } else if (mod && !event.altKey && (event.code === "Equal" || event.code === "NumpadAdd")) {
        event.preventDefault();
        event.stopPropagation();
        zoom(CANVAS_ZOOM_STEP);
      } else if (!mod && !event.altKey && event.shiftKey && (event.code === "Digit0" || event.code === "Numpad0")) {
        event.preventDefault();
        event.stopPropagation();
        natural();
      } else if (!mod && !event.altKey && event.shiftKey && (event.code === "Digit1" || event.code === "Numpad1")) {
        event.preventDefault();
        event.stopPropagation();
        fit();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isBottom, fit, natural, zoom]);

  const zoomOutput = (
    <output
      ref={scaleOutput}
      aria-live="off"
      aria-label="Zoom level"
      className={
        isBottom
          ? "inline-block w-[4.5ch] text-center font-mono text-xs tabular-nums"
          : toolbar === "header"
            ? "block w-[4ch] text-center text-xs tabular-nums"
            : "px-1 font-mono text-xs tabular-nums"
      }
    >
      {scalePercent}%
    </output>
  );

  const controls = isBottom ? (
    <CanvasToolbar
      appearance="floating"
      placement="bottom"
      floating
      label={toolbarLabel ?? t("Board tools")}
      dataAgentId={toolbarAgentId}
      tools={renderBottomTools?.({ spaceHeld })}
      zoomPercent={scalePercent}
      mac={mac}
      fitLabel={fitLabel}
      actualSizeLabel={resetLabel}
      fitPressed={mode === "fit"}
      actualSizePressed={mode === "natural"}
      onFit={fit}
      onActualSize={natural}
      onZoomOut={() => zoom(-CANVAS_ZOOM_STEP)}
      onZoomIn={() => zoom(CANVAS_ZOOM_STEP)}
      extras={zoomOutput}
    />
  ) : (
    <CanvasToolbar
      appearance={toolbar === "header" ? "inline" : "floating"}
      floating={toolbar !== "header"}
      label={toolbarLabel ?? t("Canvas zoom controls")}
      fitLabel={fitLabel}
      actualSizeLabel={resetLabel}
      fitPressed={mode === "fit"}
      actualSizePressed={mode === "natural"}
      onFit={fit}
      onActualSize={natural}
      onZoomOut={() => zoom(-CANVAS_ZOOM_STEP)}
      onZoomIn={() => zoom(CANVAS_ZOOM_STEP)}
      extras={zoomOutput}
    />
  );

  const stageStyle = transparentStage
    ? { touchAction: "none", overscrollBehavior: "none", cursor: canvasPanCursor(panMode) }
    : {
      touchAction: "none",
      overscrollBehavior: "none",
      cursor: canvasPanCursor(panMode),
      backgroundColor: "var(--ct-bg)",
      backgroundImage: "radial-gradient(circle, color-mix(in srgb, var(--ct-fg) calc(11% * var(--canvas-dot-opacity, 1)), transparent) var(--canvas-dot, 0.85px), transparent calc(var(--canvas-dot, 0.85px) + 0.45px))",
      backgroundSize: "var(--canvas-step, 32px) var(--canvas-step, 32px)",
      backgroundPosition: "var(--canvas-x, 0px) var(--canvas-y, 0px)",
    };

  return <>
    {(toolbar === "header" || isBottom) && !floatingHeader && renderHeader?.(toolbar === "header" ? controls : null)}
    <div className="@container relative min-h-0 flex-1">
      <div
        ref={camera.containerRef}
        {...camera.handlers}
        {...interactions}
        role="region"
        aria-label="Zoomable canvas"
        data-zoomable-canvas=""
        tabIndex={0}
        data-fullscreen-autofocus=""
        data-canvas-pan={panMode}
        className="absolute inset-0 overflow-hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
        style={stageStyle}
      >
        <div ref={camera.layerRef} style={{ position: "absolute", left: 0, top: 0, transformOrigin: "0 0" }}>
          <CameraRestContext value={rest}>{children}</CameraRestContext>
        </div>
        {stageOverlay}
      </div>
      {toolbar === "header" && floatingHeader && renderHeader?.(controls)}
      {(toolbar === "floating" || isBottom) && controls}
    </div>
  </>;
}

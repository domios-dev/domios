import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowUpRight, Maximize2, Minimize2, Minus, Plus, Redo2, Square, Trash2, Type, Undo2, X } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { FloatingTooltip } from "../shared/FloatingTooltip";
import { ImageMarkupColorPopover } from "./ImageMarkupColorPopover";
import {
  BrushPreviewDab,
  BrushStrokeGlyph,
  EraserGlyph,
  MarkerStrokeGlyph,
  PenStrokeGlyph,
} from "./ImageMarkupGlyphs";
import {
  dockQuickColors,
  isBrushTool,
  MAX_MARKUP_SIZE,
  MIN_MARKUP_SIZE,
  type DrawingTool,
  type MarkupTool,
} from "./imageMarkupModel";

interface ToolSpec {
  id: DrawingTool;
  name: string;
  shortcut: string;
}

const BRUSH_TOOLS: readonly ToolSpec[] = [
  { id: "pen", name: "Pen", shortcut: "1" },
  { id: "marker", name: "Marker", shortcut: "2" },
  { id: "brush", name: "Brush", shortcut: "3" },
];

const UTILITY_TOOLS: readonly ToolSpec[] = [
  { id: "eraser", name: "Eraser", shortcut: "E" },
  { id: "arrow", name: "Arrow", shortcut: "A" },
  { id: "rectangle", name: "Rectangle", shortcut: "R" },
  { id: "text", name: "Text", shortcut: "T" },
];

function ToolTip({ name, shortcut, disabled, children }: { name: string; shortcut?: string; disabled?: boolean; children: ReactNode }) {
  return (
    <FloatingTooltip
      focusable={false}
      placement="top-center"
      disabled={disabled}
      tooltipClassName="ct-markup-tooltip"
      tooltipStyle={{ width: "max-content", padding: "4px 8px" }}
      content={(
        <span className="inline-flex items-center gap-1.5">
          <span>{name}</span>
          {shortcut && <kbd className="ct-kbd">{shortcut}</kbd>}
        </span>
      )}
    >
      {children}
    </FloatingTooltip>
  );
}

function ToolIcon({ id, active, color }: { id: DrawingTool; active: boolean; color: string }) {
  const ink = active ? color : "currentColor";
  switch (id) {
    case "pen":
      return <PenStrokeGlyph color={ink} />;
    case "marker":
      return <MarkerStrokeGlyph color={ink} />;
    case "brush":
      return <BrushStrokeGlyph color={ink} />;
    case "eraser":
      return <EraserGlyph />;
    case "arrow":
      return <ArrowUpRight size={16} aria-hidden="true" />;
    case "rectangle":
      return <Square size={15} strokeWidth={1.75} aria-hidden="true" />;
    case "text":
      return <Type size={15} aria-hidden="true" />;
  }
}

export interface ImageMarkupToolbarProps {
  phone: boolean;
  tool: MarkupTool;
  activeDrawingTool: DrawingTool;
  color: string;
  recentColors: readonly string[];
  size: number;
  sizeBubbleVisible: boolean;
  scale: number;
  zoomMode: "fit" | "natural" | "custom";
  canUndo: boolean;
  canRedo: boolean;
  canClear: boolean;
  canAttach: boolean;
  saving: boolean;
  drawingChromeHidden: boolean;
  nearTopLeft: boolean;
  nearTopRight: boolean;
  nearDock: boolean;
  eraserTipActive: boolean;
  colorOpen: boolean;
  fullscreenSupported: boolean;
  isFullscreen: boolean;
  topLeftRef: RefObject<HTMLDivElement | null>;
  topRightRef: RefObject<HTMLDivElement | null>;
  dockRef: RefObject<HTMLDivElement | null>;
  onSelectTool: (tool: DrawingTool) => void;
  onSelectColor: (hex: string, closePopover?: boolean) => void;
  onToggleColorOpen: () => void;
  onCloseColor: () => void;
  onToggleEyedropper: () => void;
  onSizeChange: (size: number, showBubble?: boolean) => void;
  onSizeDragEnd: () => void;
  onHideSizeBubble: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onToggleFitNatural: () => void;
  onToggleFullscreen: () => void;
  onCancel: () => void;
  onAttach: () => void;
}

export function ImageMarkupToolbar(props: ImageMarkupToolbarProps) {
  const {
    phone,
    tool,
    activeDrawingTool,
    color,
    recentColors,
    size,
    sizeBubbleVisible,
    scale,
    zoomMode,
    canUndo,
    canRedo,
    canClear,
    canAttach,
    saving,
    drawingChromeHidden,
    nearTopLeft,
    nearTopRight,
    nearDock,
    eraserTipActive,
    colorOpen,
    fullscreenSupported,
    isFullscreen,
    topLeftRef,
    topRightRef,
    dockRef,
  } = props;

  const swatchRef = useRef<HTMLButtonElement>(null);
  const previewWellRef = useRef<HTMLDivElement>(null);
  const [sliderDragging, setSliderDragging] = useState(false);

  useEffect(() => {
    if (!sliderDragging) return;
    const stop = () => {
      setSliderDragging(false);
      props.onSizeDragEnd();
    };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [sliderDragging, props.onSizeDragEnd]);

  const quickColors = dockQuickColors(color, recentColors);
  const zoomText = zoomMode === "fit" ? "Fit" : `${Math.round(scale * 100)}%`;
  const showBubble = sizeBubbleVisible || sliderDragging;

  const renderToolButton = (spec: ToolSpec) => {
    const active = tool === spec.id;
    const isEraserTip = spec.id === "eraser" && eraserTipActive;
    const btn = (
      <button
        key={spec.id}
        type="button"
        className="ct-markup-tool-btn"
        aria-label={spec.name}
        aria-pressed={active}
        data-tool={spec.id}
        data-eraser-tip={isEraserTip ? "true" : undefined}
        disabled={saving}
        onClick={() => props.onSelectTool(spec.id)}
      >
        <ToolIcon id={spec.id} active={active} color={color} />
        {active && isBrushTool(spec.id) && (
          <span className="ct-markup-active-dot" style={{ background: color }} aria-hidden="true" />
        )}
      </button>
    );
    return phone ? btn : (
      <ToolTip key={spec.id} name={spec.name} shortcut={spec.shortcut} disabled={drawingChromeHidden}>
        {btn}
      </ToolTip>
    );
  };

  return (
    <>
      <header className="ct-markup-header">
        {phone ? (
          <>
            <div
              ref={topLeftRef}
              className="ct-markup-cluster ct-markup-chrome"
              data-drawing={drawingChromeHidden ? "true" : undefined}
              data-near-cursor={nearTopLeft ? "true" : undefined}
            >
              <button
                type="button"
                className="ct-glass-circle"
                aria-label="Cancel"
                onClick={props.onCancel}
                style={{ width: 44, height: 44 }}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div
              className="ct-glass-pill ct-markup-chrome"
              data-drawing={drawingChromeHidden ? "true" : undefined}
              style={{ height: 44 }}
            >
              <button type="button" className="ct-glass-btn" aria-label="Undo" disabled={!canUndo || saving} onClick={props.onUndo}>
                <Undo2 size={17} aria-hidden="true" />
              </button>
              <button type="button" className="ct-glass-btn" aria-label="Redo" disabled={!canRedo || saving} onClick={props.onRedo}>
                <Redo2 size={17} aria-hidden="true" />
              </button>
            </div>
            <div
              ref={topRightRef}
              className="ct-markup-cluster ct-markup-chrome"
              data-drawing={drawingChromeHidden ? "true" : undefined}
              data-near-cursor={nearTopRight ? "true" : undefined}
            >
              <button
                type="button"
                className="ct-markup-attach-btn"
                style={{ height: 44, padding: "0 16px", fontSize: 13, fontWeight: 600, pointerEvents: "auto" }}
                disabled={!canAttach || saving}
                onClick={props.onAttach}
              >
                {saving ? "Saving…" : "Attach"}
              </button>
            </div>
          </>
        ) : (
          <>
            <div
              ref={topLeftRef}
              className="ct-glass-pill ct-markup-chrome"
              data-drawing={drawingChromeHidden ? "true" : undefined}
              data-near-cursor={nearTopLeft ? "true" : undefined}
            >
              <ToolTip name="Undo" shortcut="Ctrl+Z" disabled={drawingChromeHidden}>
                <button type="button" className="ct-glass-btn" aria-label="Undo" disabled={!canUndo || saving} onClick={props.onUndo}>
                  <Undo2 size={15} aria-hidden="true" />
                </button>
              </ToolTip>
              <ToolTip name="Redo" shortcut="Ctrl+Shift+Z" disabled={drawingChromeHidden}>
                <button type="button" className="ct-glass-btn" aria-label="Redo" disabled={!canRedo || saving} onClick={props.onRedo}>
                  <Redo2 size={15} aria-hidden="true" />
                </button>
              </ToolTip>
              <span className="ct-glass-sep" aria-hidden="true" />
              <ToolTip name="Clear" disabled={drawingChromeHidden}>
                <button
                  type="button"
                  className="ct-glass-btn ct-markup-clear-btn"
                  aria-label="Clear"
                  disabled={!canClear || saving}
                  onClick={props.onClear}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </ToolTip>
            </div>

            <div
              ref={topRightRef}
              className="ct-markup-cluster ct-markup-chrome"
              data-drawing={drawingChromeHidden ? "true" : undefined}
              data-near-cursor={nearTopRight ? "true" : undefined}
            >
              <div className="ct-glass-pill">
                <ToolTip name="Zoom out" shortcut="-" disabled={drawingChromeHidden}>
                  <button type="button" className="ct-glass-btn" aria-label="Zoom out" onClick={props.onZoomOut}>
                    <Minus size={14} aria-hidden="true" />
                  </button>
                </ToolTip>
                <ToolTip name="Fit / 100%" shortcut="0" disabled={drawingChromeHidden}>
                  <button
                    type="button"
                    className="ct-glass-btn tabular-nums"
                    aria-label="Toggle Fit and 100%"
                    style={{ minWidth: 46 }}
                    onClick={props.onToggleFitNatural}
                  >
                    {zoomText}
                  </button>
                </ToolTip>
                <ToolTip name="Zoom in" shortcut="+" disabled={drawingChromeHidden}>
                  <button type="button" className="ct-glass-btn" aria-label="Zoom in" onClick={props.onZoomIn}>
                    <Plus size={14} aria-hidden="true" />
                  </button>
                </ToolTip>
                {fullscreenSupported && (
                  <>
                    <span className="ct-glass-sep" aria-hidden="true" />
                    <ToolTip name={isFullscreen ? "Exit full screen" : "Full screen"} shortcut="F" disabled={drawingChromeHidden}>
                      <button
                        type="button"
                        className="ct-glass-btn"
                        aria-label={isFullscreen ? "Exit full screen" : "Full screen"}
                        aria-pressed={isFullscreen}
                        onClick={props.onToggleFullscreen}
                      >
                        {isFullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
                      </button>
                    </ToolTip>
                  </>
                )}
              </div>

              <div className="ct-glass-pill" style={{ padding: "4px" }}>
                <button type="button" className="ct-glass-btn" onClick={props.onCancel}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="ct-markup-attach-btn"
                  disabled={!canAttach || saving}
                  onClick={props.onAttach}
                >
                  {saving ? "Saving…" : "Attach"}
                </button>
              </div>
            </div>
          </>
        )}
      </header>

      <div
        ref={dockRef}
        className="ct-markup-dock-wrap ct-markup-chrome"
        data-drawing={drawingChromeHidden ? "true" : undefined}
        data-near-cursor={nearDock ? "true" : undefined}
      >
        {phone ? (
          <div className="ct-markup-phone-dock" role="toolbar" aria-label="Drawing tools">
            <div className="ct-markup-phone-upper">
              <button
                ref={swatchRef}
                type="button"
                className="ct-markup-swatch-btn"
                style={{ width: 32, height: 32 }}
                aria-label="Colour"
                aria-expanded={colorOpen}
                onClick={props.onToggleColorOpen}
              >
                <span className="ct-markup-swatch-dot" style={{ background: color }} />
              </button>
              <div className="ct-markup-preview-well" style={{ width: 26, height: 26 }}>
                <BrushPreviewDab tool={activeDrawingTool} color={color} size={size} maxDiameter={18} />
              </div>
              <input
                type="range"
                className="ct-markup-slider flex-1"
                aria-label="Brush size"
                min={MIN_MARKUP_SIZE}
                max={MAX_MARKUP_SIZE}
                value={size}
                onPointerDown={() => setSliderDragging(true)}
                onChange={(event) => props.onSizeChange(Number(event.target.value), true)}
              />
              <button
                type="button"
                className="ct-glass-btn ct-markup-clear-btn"
                style={{ width: 32, height: 32, padding: 0 }}
                aria-label="Clear"
                disabled={!canClear || saving}
                onClick={props.onClear}
              >
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="ct-markup-phone-sep" />
            <div className="ct-markup-phone-tools">
              {[...BRUSH_TOOLS, ...UTILITY_TOOLS].map(renderToolButton)}
            </div>
          </div>
        ) : (
          <div className="ct-markup-dock" role="toolbar" aria-label="Drawing tools">
            {BRUSH_TOOLS.map(renderToolButton)}
            <span className="ct-glass-sep" aria-hidden="true" />
            {UTILITY_TOOLS.map(renderToolButton)}
            <span className="ct-glass-sep" aria-hidden="true" />
            <div className="ct-markup-quick-colors" role="group" aria-label="Quick colours">
              {quickColors.map((swatch) => (
                <ToolTip key={swatch.hex} name={swatch.name} disabled={drawingChromeHidden}>
                  <button
                    type="button"
                    className="ct-markup-quick-dot"
                    aria-label={swatch.name}
                    aria-pressed={color.toLowerCase() === swatch.hex}
                    onClick={() => props.onSelectColor(swatch.hex, true)}
                  >
                    <span className="ct-markup-quick-dot__fill" style={{ background: swatch.hex }} />
                  </button>
                </ToolTip>
              ))}
              <ToolTip name="More colours" shortcut="C" disabled={drawingChromeHidden}>
                <button
                  ref={swatchRef}
                  type="button"
                  className="ct-markup-swatch-btn"
                  style={{ width: 28, height: 28 }}
                  aria-label="More colours"
                  aria-expanded={colorOpen}
                  onClick={props.onToggleColorOpen}
                >
                  <span
                    className="ct-markup-rainbow-btn"
                    style={{ width: 18, height: 18, pointerEvents: "none" }}
                    aria-hidden="true"
                  />
                </button>
              </ToolTip>
            </div>
            <span className="ct-glass-sep" aria-hidden="true" />
            <div className="ct-markup-size-wrap">
              <div ref={previewWellRef} className="ct-markup-preview-well">
                <BrushPreviewDab tool={activeDrawingTool} color={color} size={size} />
              </div>
              <AnchoredPopover
                open={showBubble}
                anchor={previewWellRef}
                placement="top-center"
                gap={12}
                onClose={() => { setSliderDragging(false); props.onHideSizeBubble(); }}
                style={{ pointerEvents: "none" }}
              >
                <div className="ct-markup-size-bubble" aria-hidden="true">
                  <BrushPreviewDab tool={activeDrawingTool} color={color} size={size} maxDiameter={28} />
                  <span className="ct-markup-size-bubble__value">{size} px</span>
                </div>
              </AnchoredPopover>
              <ToolTip name="Size" shortcut="[ ]" disabled={drawingChromeHidden || sliderDragging}>
                <input
                  type="range"
                  className="ct-markup-slider"
                  aria-label="Brush size"
                  min={MIN_MARKUP_SIZE}
                  max={MAX_MARKUP_SIZE}
                  value={size}
                  onPointerDown={() => setSliderDragging(true)}
                  onChange={(event) => props.onSizeChange(Number(event.target.value), true)}
                />
              </ToolTip>
            </div>
          </div>
        )}
      </div>

      <ImageMarkupColorPopover
        open={colorOpen}
        anchorRef={swatchRef}
        color={color}
        recentColors={recentColors}
        eyedropperActive={tool === "eyedropper"}
        onSelectColor={props.onSelectColor}
        onToggleEyedropper={props.onToggleEyedropper}
        onClose={props.onCloseColor}
      />
    </>
  );
}

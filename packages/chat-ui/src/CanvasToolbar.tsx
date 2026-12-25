import { useCallback, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { t } from "@codeterm/chat-core";
import { Minus, Plus, RefreshCw } from "lucide-react";
import { canvasToolTooltips, nextRovingIndex } from "./blocks/canvasToolsModel";

export const CANVAS_GHOST_BUTTON = "inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs text-[var(--ct-muted-fg)] hover:bg-[var(--ct-surface)] hover:text-[var(--ct-fg)] focus-visible:bg-[var(--ct-surface)] focus-visible:text-[var(--ct-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)] aria-pressed:bg-[var(--ct-surface)] aria-pressed:text-[var(--ct-fg)] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11";
export const CANVAS_BOTTOM_BUTTON = "inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-full border-0 bg-transparent px-2 text-xs text-[var(--ct-muted-fg)] hover:bg-[var(--ct-surface)] hover:text-[var(--ct-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)] focus-visible:outline-offset-2 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11";
export const CANVAS_SEPARATOR = "mx-1.5 h-[18px] w-px shrink-0 bg-[var(--ct-border)] @max-[560px]:hidden";
export const CANVAS_BOTTOM_SEPARATOR = "mx-0.5 h-[18px] w-px shrink-0 bg-[var(--ct-border)] @max-[560px]:hidden";
export const CANVAS_BOTTOM_BAR_HEIGHT = 44;
export const CANVAS_BOTTOM_BAR_OFFSET = 16;

export interface CanvasToolbarProps {
  appearance?: "floating" | "inline";
  placement?: "top-left" | "bottom";
  label?: string;
  floating?: boolean;
  dataAgentId?: string;
  tools?: ReactNode;
  view?: ReactNode;
  extras?: ReactNode;
  zoomPercent?: number;
  mac?: boolean;
  onFit?: () => void;
  onActualSize?: () => void;
  fitLabel?: string;
  actualSizeLabel?: string;
  fitPressed?: boolean;
  actualSizePressed?: boolean;
  onZoomOut?: () => void;
  onZoomIn?: () => void;
  onRefresh?: () => void;
  refreshTestId?: string;
}

function visibleToolbarButtons(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button:not([disabled])")).filter((btn) => {
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(btn) : null;
    return !cs || (cs.display !== "none" && cs.visibility !== "hidden");
  });
}

export function CanvasToolbar({
  appearance = "floating",
  placement = "top-left",
  label = t("Graph controls"),
  floating = true,
  dataAgentId,
  tools,
  view,
  extras,
  zoomPercent,
  mac,
  onFit,
  onActualSize,
  fitLabel = t("Fit all"),
  actualSizeLabel = t("Reset to 100%"),
  fitPressed,
  actualSizePressed,
  onZoomOut,
  onZoomIn,
  onRefresh,
  refreshTestId,
}: CanvasToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const rovingIndexRef = useRef(0);
  const isBottom = placement === "bottom";
  const inline = appearance === "inline" && !isBottom;
  const button = isBottom ? CANVAS_BOTTOM_BUTTON : inline ? CANVAS_GHOST_BUTTON : "ct-bar-pill";
  const tooltips = canvasToolTooltips(mac);

  const syncRovingTabIndex = useCallback((preferredIndex?: number) => {
    if (!isBottom) return;
    const buttons = visibleToolbarButtons(toolbarRef.current);
    if (buttons.length === 0) return;
    const idx = Math.max(0, Math.min(preferredIndex ?? rovingIndexRef.current, buttons.length - 1));
    rovingIndexRef.current = idx;
    buttons.forEach((btn, index) => {
      btn.tabIndex = index === idx ? 0 : -1;
    });
  }, [isBottom]);

  useLayoutEffect(() => {
    syncRovingTabIndex();
  });

  const handleToolbarKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (!isBottom) return;
    const buttons = visibleToolbarButtons(toolbarRef.current);
    if (buttons.length === 0) return;
    const active = document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
    const current = active >= 0 ? active : rovingIndexRef.current;
    const next = nextRovingIndex(current, event.key, buttons.length);
    if (next === null) return;
    event.preventDefault();
    syncRovingTabIndex(next);
    buttons[next]?.focus({ preventScroll: true });
  };

  const handleToolbarFocusCapture = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!isBottom || !(event.target instanceof HTMLButtonElement)) return;
    const buttons = visibleToolbarButtons(toolbarRef.current);
    const idx = buttons.indexOf(event.target);
    if (idx >= 0) syncRovingTabIndex(idx);
  };

  if (isBottom) {
    const pctText = zoomPercent !== undefined ? `${zoomPercent}%` : "100%";
    const zoomAriaLabel = t("Zoom {pct}, reset to 100%", { pct: pctText });
    return (
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label={label}
        data-testid="canvas-toolbar"
        data-graph-toolbar=""
        data-agent-id={dataAgentId}
        className="pointer-events-auto absolute bottom-[calc(16px+env(safe-area-inset-bottom,0px))] left-1/2 z-20 flex h-11 max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 rounded-full bg-[var(--ct-bg)] p-1.5 shadow-[var(--ct-shadow-capsule)] ring-1 ring-[var(--ct-border)] @max-[560px]:bottom-[calc(12px+env(safe-area-inset-bottom,0px))]"
        onMouseDown={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onKeyDown={handleToolbarKeyDown}
        onFocusCapture={handleToolbarFocusCapture}
      >
        {tools}
        {tools && (onZoomOut || onActualSize || onZoomIn || onFit) && (
          <span aria-hidden="true" className={CANVAS_BOTTOM_SEPARATOR} />
        )}
        {onZoomOut && (
          <button
            type="button"
            data-testid="canvas-zoom-out"
            aria-label="Zoom out"
            title={tooltips.zoomOut}
            className={`${button} w-8 px-0 @max-[560px]:hidden`}
            onClick={onZoomOut}
          >
            <Minus size={16} aria-hidden="true" />
          </button>
        )}
        {onActualSize && (
          <button
            type="button"
            data-testid="canvas-zoom-actual"
            aria-label={zoomAriaLabel}
            title={tooltips.zoomReset}
            className={`${button} px-1.5 font-mono text-xs tabular-nums @max-[380px]:hidden`}
            onClick={onActualSize}
          >
            {extras ?? <span className="inline-block w-[4.5ch] text-center">{pctText}</span>}
          </button>
        )}
        {onZoomIn && (
          <button
            type="button"
            data-testid="canvas-zoom-in"
            aria-label="Zoom in"
            title={tooltips.zoomIn}
            className={`${button} w-8 px-0 @max-[560px]:hidden`}
            onClick={onZoomIn}
          >
            <Plus size={16} aria-hidden="true" />
          </button>
        )}
        {onFit && (
          <button
            type="button"
            data-testid="canvas-zoom-fit"
            aria-label={fitLabel}
            title={tooltips.fit}
            className={`${button} px-2.5 font-sans text-xs font-medium`}
            onClick={onFit}
          >
            Fit
          </button>
        )}
      </div>
    );
  }

  return <div
    ref={toolbarRef}
    role="toolbar"
    aria-label={label}
    data-testid="canvas-toolbar"
    data-graph-toolbar
    data-agent-id={dataAgentId}
    className={inline ? "flex shrink-0 items-center gap-0.5 @max-[560px]:gap-0" : `${floating ? "absolute left-3 top-3" : "relative w-fit"} z-20 flex max-w-[calc(100%-1.5rem)] min-w-0 flex-wrap items-center gap-1.5 rounded-full bg-[var(--ct-bg)] p-1.5 shadow-[var(--ct-shadow-capsule)]`}
    onMouseDown={(event) => event.stopPropagation()}
    onPointerDown={(event) => event.stopPropagation()}
    onTouchStart={(event) => event.stopPropagation()}
    onKeyDown={(event) => event.stopPropagation()}
  >
    {view}
    {onFit && <button type="button" data-testid="canvas-zoom-fit" aria-label={fitLabel} aria-pressed={fitPressed} className={button} onClick={onFit}>{inline ? t("Fit") : t("Fit all")}</button>}
    {inline && onFit && <span aria-hidden className={CANVAS_SEPARATOR} />}
    {!inline && onActualSize && <button type="button" data-testid="canvas-zoom-actual" aria-label={actualSizeLabel} aria-pressed={actualSizePressed} className={button} onClick={onActualSize}>100%</button>}
    {onZoomOut && <button type="button" data-testid="canvas-zoom-out" aria-label="Zoom out" title="Zoom out" className={inline ? `${button} @max-[560px]:hidden` : button} onClick={onZoomOut}><Minus size={13} aria-hidden="true" /></button>}
    {inline && onActualSize && <button type="button" data-testid="canvas-zoom-actual" aria-label={actualSizeLabel} title={actualSizeLabel} aria-pressed={actualSizePressed} className={`${button} tabular-nums [@media(pointer:coarse)]:hidden`} onClick={onActualSize}>{extras}</button>}
    {onZoomIn && <button type="button" data-testid="canvas-zoom-in" aria-label="Zoom in" title="Zoom in" className={inline ? `${button} @max-[560px]:hidden` : button} onClick={onZoomIn}><Plus size={13} aria-hidden="true" /></button>}
    {onRefresh && <button type="button" data-testid={refreshTestId} aria-label="Refresh" title="Refresh" className={button} onClick={onRefresh}><RefreshCw size={13} aria-hidden="true" /></button>}
    {!inline && extras}
  </div>;
}

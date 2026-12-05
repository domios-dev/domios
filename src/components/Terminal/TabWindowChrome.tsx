import {
  createContext,
  useContext,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  Maximize2,
  PanelRight,
  PictureInPicture2,
  X,
} from "lucide-react";
import type { DockMoveDirection, SurfaceWindowMode } from "../Apps/surfaceWindowModel";
import "./tabWindow.css";

export interface TabWindowChromeState {
  mode: SurfaceWindowMode;
  isDragging: boolean;
  surfaceWidth: number;
  dockedIndex?: number;
  dockedCount: number;
  onHeaderPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onDockRight: () => void;
  onFloat: () => void;
  onReturnToFull: () => void;
  onMoveDocked: (direction: DockMoveDirection) => void;
  /** Full tab shown beside docked tabs: it offers the same Float and Full-width controls as its neighbour. */
  splitBeside?: boolean;
  /** Takes this tab out of the split grid; the tab itself stays open in the tab list. */
  onRemoveFromSplit?: () => void;
}

function RemoveFromSplitButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" data-testid="tab-window-remove-btn" className="workspace-app-ico-btn"
      aria-label="Remove from split" title="Remove from split (the tab stays open)" onClick={onClick}>
      <X size={14} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}

export const TabWindowContext = createContext<TabWindowChromeState | null>(null);

export function useTabWindowContext(): TabWindowChromeState | null {
  return useContext(TabWindowContext);
}

export function TabWindowControls({ chrome }: { chrome: TabWindowChromeState }) {
  const { mode, dockedIndex, dockedCount, onDockRight, onFloat, onReturnToFull, onMoveDocked, splitBeside, onRemoveFromSplit } =
    chrome;
  if (mode === "full" && splitBeside && onRemoveFromSplit) {
    return (
      <div className="ct-tab-window-controls" onPointerDown={(event) => event.stopPropagation()}>
        <button type="button" data-testid="tab-window-float-btn" className="workspace-app-ico-btn"
          aria-label="Float window" title="Float window" onClick={onFloat}>
          <PictureInPicture2 size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <RemoveFromSplitButton onClick={onRemoveFromSplit} />
      </div>
    );
  }
  if (mode !== "floating" && mode !== "docked") return null;

  const isStackedDock = mode === "docked" && dockedCount > 1;
  const canMoveUp = isStackedDock && typeof dockedIndex === "number" && dockedIndex > 0;
  const canMoveDown =
    isStackedDock && typeof dockedIndex === "number" && dockedIndex < dockedCount - 1;

  return (
    <div
      className="ct-tab-window-controls"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {mode === "floating" && (
        <>
          <button
            type="button"
            data-testid="tab-window-dock-btn"
            className="workspace-app-ico-btn"
            aria-label="Dock right"
            title="Dock right"
            onClick={onDockRight}
          >
            <PanelRight size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="tab-window-full-btn"
            className="workspace-app-ico-btn"
            aria-label="Return to full tab"
            title="Return to full tab"
            onClick={onReturnToFull}
          >
            <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </>
      )}
      {mode === "docked" && (
        <>
          {isStackedDock && (
            <>
              <button
                type="button"
                data-testid="tab-window-move-up-btn"
                className="workspace-app-ico-btn"
                aria-label="Move up in dock"
                title="Move up in dock"
                disabled={!canMoveUp}
                onClick={() => onMoveDocked("up")}
              >
                <ArrowUp size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                data-testid="tab-window-move-down-btn"
                className="workspace-app-ico-btn"
                aria-label="Move down in dock"
                title="Move down in dock"
                disabled={!canMoveDown}
                onClick={() => onMoveDocked("down")}
              >
                <ArrowDown size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </>
          )}
          <button
            type="button"
            data-testid="tab-window-float-btn"
            className="workspace-app-ico-btn"
            aria-label="Float window"
            title="Float window"
            onClick={onFloat}
          >
            <PictureInPicture2 size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
          {onRemoveFromSplit
            ? <RemoveFromSplitButton onClick={onRemoveFromSplit} />
            : <button
              type="button"
              data-testid="tab-window-full-btn"
              className="workspace-app-ico-btn"
              aria-label="Return to full tab"
              title="Return to full tab"
              onClick={onReturnToFull}
            >
              <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>}
        </>
      )}
    </div>
  );
}

export function FloatingTabCompactHeader({
  title,
  icon,
  chrome,
}: {
  title: string;
  icon: ReactNode;
  chrome: TabWindowChromeState;
}) {
  return (
    <header
      data-testid="tab-compact-window-header"
      data-window-header="true"
      data-window-mode={chrome.mode}
      data-dragging={chrome.isDragging ? "true" : undefined}
      className="ct-tab-compact-header"
      onPointerDown={chrome.onHeaderPointerDown}
    >
      <div className="ct-tab-compact-header__left">
        <span className="ct-tab-compact-header__icon" aria-hidden="true">
          {icon}
        </span>
        <span className="ct-tab-compact-header__title" title={title}>
          {title}
        </span>
      </div>
      <TabWindowControls chrome={chrome} />
    </header>
  );
}

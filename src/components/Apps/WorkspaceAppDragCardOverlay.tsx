import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { reducedMotion } from "../../lib/appearanceMotion";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { AppIcon } from "./appIcons";
import type { RectLike } from "./detachedAppDragStore";
import type { SnapPointer } from "./workspaceAppEdgeSnapModel";
import "./appCardDrag.css";
import "./appWindowMotion.css";

// Center of the 36x36 icon tile inside .app-card-drag-preview (12px padding left/top).
export const DRAG_CARD_ICON_ANCHOR_X = 30;
export const DRAG_CARD_ICON_ANCHOR_Y = 30;

export type InWindowAppDragCardPhase = "idle" | "visible" | "exiting" | "dropping";

export interface InWindowAppDragCardState {
  phase: InWindowAppDragCardPhase;
  app: ActiveAppInstance | null;
  pointer: SnapPointer;
  tearOffArmed: boolean;
  dropTargetRect: RectLike | null;
  seq: number;
}

const IDLE_CARD_STATE: InWindowAppDragCardState = {
  phase: "idle",
  app: null,
  pointer: { x: 0, y: 0 },
  tearOffArmed: false,
  dropTargetRect: null,
  seq: 0,
};

let cardState: InWindowAppDragCardState = IDLE_CARD_STATE;
const listeners = new Set<() => void>();
const pointerListeners = new Set<(pointer: SnapPointer) => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function emitPointer(pointer: SnapPointer): void {
  for (const listener of pointerListeners) listener(pointer);
}

export const inWindowAppDragCardStore = {
  get(): InWindowAppDragCardState {
    return cardState;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  subscribePointer(listener: (pointer: SnapPointer) => void): () => void {
    pointerListeners.add(listener);
    return () => {
      pointerListeners.delete(listener);
    };
  },
  show(app: ActiveAppInstance, pointer: SnapPointer, tearOffArmed = false): void {
    if (
      cardState.phase === "visible" &&
      cardState.app?.app_id === app.app_id &&
      cardState.tearOffArmed === tearOffArmed
    ) {
      if (cardState.pointer.x === pointer.x && cardState.pointer.y === pointer.y) return;
      // Fast path: move the visible card directly via DOM transform without re-rendering React.
      cardState = { ...cardState, pointer };
      emitPointer(pointer);
      return;
    }
    cardState = {
      phase: "visible",
      app,
      pointer,
      tearOffArmed,
      dropTargetRect: null,
      seq: cardState.phase === "visible" && cardState.app?.app_id === app.app_id ? cardState.seq : cardState.seq + 1,
    };
    emit();
  },
  hide(): void {
    if (cardState.phase === "idle" || cardState.phase === "exiting") return;
    cardState = {
      ...cardState,
      phase: "exiting",
      tearOffArmed: false,
      dropTargetRect: null,
    };
    emit();
  },
  dropInto(targetRect: RectLike): void {
    if (!cardState.app) {
      inWindowAppDragCardStore.clear();
      return;
    }
    cardState = {
      ...cardState,
      phase: "dropping",
      tearOffArmed: false,
      dropTargetRect: targetRect,
    };
    emit();
  },
  clear(): void {
    if (cardState.phase === "idle") return;
    cardState = { ...IDLE_CARD_STATE, seq: cardState.seq };
    emit();
  },
};

export function useInWindowAppDragCard(): InWindowAppDragCardState {
  return useSyncExternalStore(
    inWindowAppDragCardStore.subscribe,
    inWindowAppDragCardStore.get,
    () => IDLE_CARD_STATE,
  );
}

export function WorkspaceAppDragCardOverlay() {
  const state = useInWindowAppDragCard();
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (state.phase !== "visible") return;
    return inWindowAppDragCardStore.subscribePointer((pointer) => {
      const node = wrapperRef.current;
      if (!node) return;
      const x = Math.round(pointer.x - DRAG_CARD_ICON_ANCHOR_X);
      const y = Math.round(pointer.y - DRAG_CARD_ICON_ANCHOR_Y);
      node.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    });
  }, [state.phase]);

  useLayoutEffect(() => {
    if (state.phase !== "dropping" || !state.dropTargetRect) return;
    const node = wrapperRef.current;
    if (!node || typeof node.animate !== "function") {
      inWindowAppDragCardStore.clear();
      return;
    }
    let cancelled = false;
    const baseX = Math.round(state.pointer.x - DRAG_CARD_ICON_ANCHOR_X);
    const baseY = Math.round(state.pointer.y - DRAG_CARD_ICON_ANCHOR_Y);
    const rect = node.getBoundingClientRect();
    const target = state.dropTargetRect;
    const dx = target.left + target.width / 2 - (rect.left + rect.width / 2);
    const dy = target.top + target.height / 2 - (rect.top + rect.height / 2);
    const anim = reducedMotion()
      ? node.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 120,
          easing: "ease",
          fill: "forwards",
        })
      : node.animate(
          [
            { transform: `translate3d(${baseX}px, ${baseY}px, 0) scale(1)`, opacity: 1 },
            { transform: `translate3d(${baseX + dx}px, ${baseY + dy}px, 0) scale(0.24)`, opacity: 0 },
          ],
          {
            duration: 230,
            easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
            fill: "forwards",
          },
        );
    void anim.finished.catch(() => undefined).finally(() => {
      if (!cancelled) inWindowAppDragCardStore.clear();
    });
    return () => {
      cancelled = true;
      anim.cancel();
    };
  }, [state.phase, state.dropTargetRect, state.seq, state.pointer.x, state.pointer.y]);

  useEffect(() => {
    if (state.phase !== "exiting") return;
    const node = wrapperRef.current;
    if (!node || typeof node.getAnimations !== "function") {
      inWindowAppDragCardStore.clear();
      return;
    }
    let cancelled = false;
    const rafId = requestAnimationFrame(() => {
      if (cancelled) return;
      if (node.getAnimations().length === 0) {
        inWindowAppDragCardStore.clear();
      }
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [state.phase]);

  if (state.phase === "idle" || !state.app) return null;

  const baseX = Math.round(state.pointer.x - DRAG_CARD_ICON_ANCHOR_X);
  const baseY = Math.round(state.pointer.y - DRAG_CARD_ICON_ANCHOR_Y);
  const clearIfExiting = (propertyName: string) => {
    if (state.phase === "exiting" && propertyName === "opacity") {
      inWindowAppDragCardStore.clear();
    }
  };

  return (
    <div
      ref={wrapperRef}
      data-testid="workspace-app-drag-card-overlay"
      data-app-id={state.app.app_id}
      data-state={state.phase}
      data-tear-off-armed={state.tearOffArmed ? "true" : undefined}
      className="workspace-app-drag-card-overlay"
      style={{
        transform: `translate3d(${baseX}px, ${baseY}px, 0)`,
      }}
      aria-hidden="true"
      onTransitionEnd={(event) => clearIfExiting(event.propertyName)}
      onTransitionCancel={(event) => clearIfExiting(event.propertyName)}
    >
      <div className="app-card-drag-preview">
        <span className="app-card-drag-preview-icon">
          <AppIcon icon={state.app.icon} size={20} />
        </span>
        <span>{state.app.title}</span>
      </div>
    </div>
  );
}

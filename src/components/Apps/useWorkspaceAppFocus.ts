import { useCallback, useEffect, useRef } from "react";
import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

export const FOCUS_RING_ANIMATION_NAME = "app-surface-focus-ring";

interface PendingFocusRequest {
  appId: string;
  seq: number;
}

function playOneShotFocusHighlight(surface: HTMLElement): void {
  const existingCleanup = (
    surface as HTMLElement & { __ctFocusHighlightCleanup?: () => void }
  ).__ctFocusHighlightCleanup;
  existingCleanup?.();

  if (surface.dataset.appFocusHighlight === "true") {
    delete surface.dataset.appFocusHighlight;
    // Force reflow so re-clicking the same row replays the one-shot ring cleanly.
    void surface.offsetWidth;
  }

  const clear = (event: Event) => {
    if (event.target !== surface) return;
    const animName = (event as AnimationEvent).animationName;
    if (animName && animName !== FOCUS_RING_ANIMATION_NAME) return;
    delete surface.dataset.appFocusHighlight;
    surface.removeEventListener("animationend", clear);
    surface.removeEventListener("animationcancel", clear);
    delete (surface as HTMLElement & { __ctFocusHighlightCleanup?: () => void })
      .__ctFocusHighlightCleanup;
  };

  (surface as HTMLElement & { __ctFocusHighlightCleanup?: () => void }).__ctFocusHighlightCleanup =
    () => {
      surface.removeEventListener("animationend", clear);
      surface.removeEventListener("animationcancel", clear);
    };

  surface.addEventListener("animationend", clear);
  surface.addEventListener("animationcancel", clear);
  surface.dataset.appFocusHighlight = "true";
}

function moveKeyboardFocusToSurface(surface: HTMLElement): void {
  const iframe = surface.querySelector<HTMLIFrameElement>("iframe");
  if (iframe && typeof iframe.focus === "function") {
    iframe.focus({ preventScroll: true });
    if (document.activeElement === iframe) return;
  }
  if (typeof surface.focus === "function") {
    surface.focus({ preventScroll: true });
  }
}

export function useWorkspaceAppFocus(options: {
  onFocusDockedOrFloating: (workspaceId: string, appId: string) => void;
}) {
  const surfaceMapRef = useRef<Map<string, HTMLElement>>(new Map());
  const pendingFocusRef = useRef<PendingFocusRequest | null>(null);
  const onFocusRef = useRef(options.onFocusDockedOrFloating);
  onFocusRef.current = options.onFocusDockedOrFloating;

  const registerSurfaceElement = useCallback((appId: string, node: HTMLElement | null) => {
    const map = surfaceMapRef.current;
    if (node) {
      map.set(appId, node);
    } else {
      const prev = map.get(appId);
      if (prev) {
        (prev as HTMLElement & { __ctFocusHighlightCleanup?: () => void })
          .__ctFocusHighlightCleanup?.();
      }
      map.delete(appId);
    }
  }, []);

  const focusSurfaceNow = useCallback((appId: string, mode: WorkspaceAppWindowMode) => {
    if (mode !== "docked" && mode !== "floating") return;
    if (mode === "floating") {
      workspaceAppWindowStore.bringToFront(appId);
    }
    const surface = surfaceMapRef.current.get(appId);
    if (!surface || !surface.isConnected) return;
    moveKeyboardFocusToSurface(surface);
    playOneShotFocusHighlight(surface);
  }, []);

  useEffect(() => {
    return workspaceAppsSelectionStore.subscribeActivation(({ workspaceId, appId, seq }) => {
      const mode = workspaceAppWindowStore.get().entries[appId]?.mode;
      if (mode !== "docked" && mode !== "floating") return;
      pendingFocusRef.current = { appId, seq };
      onFocusRef.current(workspaceId, appId);
      // Surface may already be mounted and visible; focus & highlight immediately.
      const surface = surfaceMapRef.current.get(appId);
      if (surface && surface.isConnected && surface.style.display !== "none") {
        pendingFocusRef.current = null;
        focusSurfaceNow(appId, mode);
      }
    });
  }, [focusSurfaceNow]);

  // If the surface was hidden (e.g. switching from Settings back to workspace), flush once mounted & visible.
  const flushPendingFocus = useCallback(
    (appId: string, mode: WorkspaceAppWindowMode, visible: boolean) => {
      if (!visible) return;
      const pending = pendingFocusRef.current;
      if (!pending || pending.appId !== appId) return;
      pendingFocusRef.current = null;
      focusSurfaceNow(appId, mode);
    },
    [focusSurfaceNow],
  );

  return {
    registerSurfaceElement,
    focusSurfaceNow,
    flushPendingFocus,
  };
}

import { useCallback, useEffect, useRef } from "react";
import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import {
  appSurface,
  parseSurfaceKey,
  surfaceKey,
  type SurfaceRef,
  type SurfaceWindowMode,
} from "./surfaceWindowModel";
import { surfaceWindowStore } from "./workspaceAppWindowStore";

export const FOCUS_RING_ANIMATION_NAME = "app-surface-focus-ring";

interface PendingFocusRequest {
  surfaceKey: string;
  seq: number;
}

export function playOneShotFocusHighlight(surface: HTMLElement): void {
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

export function moveKeyboardFocusToSurface(surface: HTMLElement): void {
  const focusTarget = surface.querySelector<HTMLElement>(
    "iframe, [data-testid='stream-surface'], [data-native-app-surface]",
  );
  if (focusTarget && typeof focusTarget.focus === "function") {
    focusTarget.focus({ preventScroll: true });
    if (document.activeElement === focusTarget) return;
  }
  if (typeof surface.focus === "function") {
    surface.focus({ preventScroll: true });
  }
}

export function useSurfaceWindowFocus() {
  const surfaceMapRef = useRef<Map<string, HTMLElement>>(new Map());
  const pendingFocusRef = useRef<PendingFocusRequest | null>(null);

  const registerSurfaceByKey = useCallback((key: string, node: HTMLElement | null) => {
    const map = surfaceMapRef.current;
    if (node) {
      map.set(key, node);
    } else {
      const prev = map.get(key);
      if (prev) {
        (prev as HTMLElement & { __ctFocusHighlightCleanup?: () => void })
          .__ctFocusHighlightCleanup?.();
      }
      map.delete(key);
    }
  }, []);

  const focusSurfaceByKeyNow = useCallback((key: string, mode: SurfaceWindowMode) => {
    if (mode !== "docked" && mode !== "floating") return;
    if (mode === "floating") {
      surfaceWindowStore.bringSurfaceToFront(parseSurfaceKey(key));
    }
    const surface = surfaceMapRef.current.get(key);
    if (!surface || !surface.isConnected) return;
    moveKeyboardFocusToSurface(surface);
    playOneShotFocusHighlight(surface);
  }, []);

  const requestSurfaceFocus = useCallback(
    (surface: SurfaceRef, seq: number, onActivate?: () => void): boolean => {
      const key = surfaceKey(surface);
      const mode = surfaceWindowStore.getSurfaceEntry(surface)?.mode;
      if (mode !== "docked" && mode !== "floating") return false;
      pendingFocusRef.current = { surfaceKey: key, seq };
      onActivate?.();
      const node = surfaceMapRef.current.get(key);
      if (node && node.isConnected && node.style.display !== "none" && node.style.visibility !== "hidden") {
        pendingFocusRef.current = null;
        focusSurfaceByKeyNow(key, mode);
      }
      return true;
    },
    [focusSurfaceByKeyNow],
  );

  const flushPendingSurfaceFocus = useCallback(
    (key: string, mode: SurfaceWindowMode, visible: boolean) => {
      if (!visible) return;
      const pending = pendingFocusRef.current;
      if (!pending || pending.surfaceKey !== key) return;
      pendingFocusRef.current = null;
      focusSurfaceByKeyNow(key, mode);
    },
    [focusSurfaceByKeyNow],
  );

  return {
    registerSurfaceByKey,
    focusSurfaceByKeyNow,
    requestSurfaceFocus,
    flushPendingSurfaceFocus,
  };
}

export function useWorkspaceAppFocus(options: {
  onFocusDockedOrFloating: (workspaceId: string, appId: string) => void;
}) {
  const {
    registerSurfaceByKey,
    focusSurfaceByKeyNow,
    requestSurfaceFocus,
    flushPendingSurfaceFocus,
  } = useSurfaceWindowFocus();
  const onFocusRef = useRef(options.onFocusDockedOrFloating);
  onFocusRef.current = options.onFocusDockedOrFloating;

  useEffect(() => {
    return workspaceAppsSelectionStore.subscribeActivation(({ workspaceId, appId, seq }) => {
      surfaceWindowStore.revealDockedSurface(appSurface(appId));
      requestSurfaceFocus(appSurface(appId), seq, () => {
        onFocusRef.current(workspaceId, appId);
      });
    });
  }, [requestSurfaceFocus]);

  return {
    registerSurfaceElement: registerSurfaceByKey,
    focusSurfaceNow: focusSurfaceByKeyNow,
    flushPendingFocus: flushPendingSurfaceFocus,
  };
}

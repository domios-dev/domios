import { createContext, useContext, useSyncExternalStore } from "react";
import {
  createEmptyDockZones,
  DEFAULT_SPLIT_WIDTH,
  DEFAULT_VIEWPORT,
  shellBoundsFromViewport,
  type DockedZoneSlot,
  type FloatingAppRect,
  type LayoutRect,
  type ShellBounds,
  type SurfaceWindowMode,
} from "./surfaceWindowModel";
import {
  chooseDragOverlaySnap,
  edgeSnapResultsEqual,
  type DockSnapContext,
  type EdgeSnapResult,
  type TearOffDragHandoff,
} from "./workspaceAppEdgeSnapModel";

const NO_SNAP: EdgeSnapResult = { kind: "none" };
const EMPTY_SLOTS: ReadonlyMap<string, DockedZoneSlot> = new Map();
const EMPTY_KEYS: ReadonlySet<string> = new Set();

export interface SurfaceHostShellValue {
  shellBounds: ShellBounds;
  getShellBounds: () => ShellBounds;
  sidebarWidth: number;
  mainRect: LayoutRect;
  splitWidth: number;
  dockedCount: number;
  dockedSlotsByKey: ReadonlyMap<string, DockedZoneSlot>;
  dockedVisible: boolean;
  pointerShieldActive: boolean;
  getLiveDockContext: (movingKey: string) => DockSnapContext;
  onSnapPreviewChange: (snap: EdgeSnapResult) => void;
  onInteractionChange: (active: boolean) => void;
}

const DEFAULT_SHELL_BOUNDS = shellBoundsFromViewport(DEFAULT_VIEWPORT);

const DEFAULT_SHELL_VALUE: SurfaceHostShellValue = {
  shellBounds: DEFAULT_SHELL_BOUNDS,
  getShellBounds: () =>
    shellBoundsFromViewport(
      typeof window === "undefined"
        ? DEFAULT_VIEWPORT
        : {
            width: window.innerWidth || DEFAULT_VIEWPORT.width,
            height: window.innerHeight || DEFAULT_VIEWPORT.height,
          },
    ),
  sidebarWidth: 0,
  mainRect: { left: 0, top: 0, width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height },
  splitWidth: DEFAULT_SPLIT_WIDTH,
  dockedCount: 0,
  dockedSlotsByKey: EMPTY_SLOTS,
  dockedVisible: false,
  pointerShieldActive: false,
  getLiveDockContext: (movingKey: string) => ({
    zones: createEmptyDockZones(),
    liveKeys: EMPTY_KEYS,
    sidebarWidth: 0,
    viewport: DEFAULT_VIEWPORT,
    movingKey,
  }),
  onSnapPreviewChange: () => {},
  onInteractionChange: () => {},
};

export const SurfaceHostShellContext = createContext<SurfaceHostShellValue>(DEFAULT_SHELL_VALUE);

export function useSurfaceHostShell(): SurfaceHostShellValue {
  return useContext(SurfaceHostShellContext);
}

interface TabFocusActivation {
  tabId: string;
  seq: number;
}

let tabFocusSeq = 0;
const tabFocusListeners = new Set<(activation: TabFocusActivation) => void>();

export const tabSurfaceFocusStore = {
  requestFocus(tabId: string): void {
    tabFocusSeq += 1;
    const activation: TabFocusActivation = { tabId, seq: tabFocusSeq };
    for (const listener of tabFocusListeners) listener(activation);
  },
  subscribe(listener: (activation: TabFocusActivation) => void): () => void {
    tabFocusListeners.add(listener);
    return () => {
      tabFocusListeners.delete(listener);
    };
  },
};

export interface SurfaceDragOverlayState {
  snap: EdgeSnapResult;
  dragActive: boolean;
}

let externalSnap: EdgeSnapResult = NO_SNAP;
let externalDragActive = false;
let hostSnap: EdgeSnapResult = NO_SNAP;
let hostDragActive = false;
let hostPointerShieldActive = false;
let dndPointerShieldActive = false;
let dragOverlayState: SurfaceDragOverlayState = { snap: NO_SNAP, dragActive: false };
let hostShellBoundsGetter: (() => ShellBounds) | null = null;
let hostDockContextGetter: ((movingKey: string) => DockSnapContext) | null = null;
let appTearOffHandler:
  | ((appId: string, bounds: FloatingAppRect, dragHandoff?: TearOffDragHandoff) => boolean)
  | null = null;
const dragOverlayListeners = new Set<() => void>();
const dndShieldListeners = new Set<() => void>();

// Toggle synchronously so cross-origin app iframes lose hit-testing before the first pointermove.
function syncSurfacePointerShieldAttr(): void {
  if (typeof document === "undefined") return;
  if (hostPointerShieldActive || dndPointerShieldActive) {
    document.documentElement.dataset.surfacePointerShield = "true";
  } else {
    delete document.documentElement.dataset.surfacePointerShield;
  }
}

function syncDragOverlaySnapshot(): void {
  const nextSnap = chooseDragOverlaySnap(hostSnap, externalSnap);
  const nextActive = hostDragActive || externalDragActive;
  if (
    dragOverlayState.dragActive === nextActive &&
    edgeSnapResultsEqual(dragOverlayState.snap, nextSnap)
  ) {
    return;
  }
  dragOverlayState = { snap: nextSnap, dragActive: nextActive };
  for (const listener of dragOverlayListeners) listener();
}

export const surfaceDragOverlayStore = {
  get(): SurfaceDragOverlayState {
    return dragOverlayState;
  },
  subscribe(listener: () => void): () => void {
    dragOverlayListeners.add(listener);
    return () => {
      dragOverlayListeners.delete(listener);
    };
  },
  setSnap(snap: EdgeSnapResult, dragActive: boolean): void {
    if (externalDragActive === dragActive && edgeSnapResultsEqual(externalSnap, snap)) {
      return;
    }
    externalSnap = snap;
    externalDragActive = dragActive;
    syncDragOverlaySnapshot();
  },
  setHostSnap(snap: EdgeSnapResult): void {
    if (edgeSnapResultsEqual(hostSnap, snap)) return;
    hostSnap = snap;
    syncDragOverlaySnapshot();
  },
  setHostDragActive(dragActive: boolean): void {
    if (hostDragActive === dragActive) return;
    hostDragActive = dragActive;
    syncDragOverlaySnapshot();
  },
  clearHost(): void {
    hostSnap = NO_SNAP;
    hostDragActive = false;
    hostPointerShieldActive = false;
    syncSurfacePointerShieldAttr();
    syncDragOverlaySnapshot();
  },
  setHostPointerShield(active: boolean): void {
    if (hostPointerShieldActive === active) return;
    hostPointerShieldActive = active;
    syncSurfacePointerShieldAttr();
  },
  clear(): void {
    externalSnap = NO_SNAP;
    externalDragActive = false;
    syncDragOverlaySnapshot();
  },
  getDndActive(): boolean {
    return dndPointerShieldActive;
  },
  subscribeDndActive(listener: () => void): () => void {
    dndShieldListeners.add(listener);
    return () => {
      dndShieldListeners.delete(listener);
    };
  },
  setDndActive(active: boolean): void {
    if (dndPointerShieldActive === active) return;
    dndPointerShieldActive = active;
    syncSurfacePointerShieldAttr();
    for (const listener of dndShieldListeners) listener();
  },
  registerShellBoundsGetter(getter: (() => ShellBounds) | null): () => void {
    hostShellBoundsGetter = getter;
    return () => {
      if (hostShellBoundsGetter === getter) {
        hostShellBoundsGetter = null;
      }
    };
  },
  getShellBounds(): ShellBounds {
    if (hostShellBoundsGetter) return hostShellBoundsGetter();
    return DEFAULT_SHELL_VALUE.getShellBounds();
  },
  registerDockContextGetter(getter: ((movingKey: string) => DockSnapContext) | null): () => void {
    hostDockContextGetter = getter;
    return () => {
      if (hostDockContextGetter === getter) {
        hostDockContextGetter = null;
      }
    };
  },
  getDockContext(movingKey: string): DockSnapContext {
    if (hostDockContextGetter) return hostDockContextGetter(movingKey);
    return DEFAULT_SHELL_VALUE.getLiveDockContext(movingKey);
  },
  registerAppTearOffHandler(
    handler:
      | ((appId: string, bounds: FloatingAppRect, dragHandoff?: TearOffDragHandoff) => boolean)
      | null,
  ): () => void {
    appTearOffHandler = handler;
    return () => {
      if (appTearOffHandler === handler) {
        appTearOffHandler = null;
      }
    };
  },
  tearOffApp(appId: string, bounds: FloatingAppRect, dragHandoff?: TearOffDragHandoff): boolean {
    return appTearOffHandler ? appTearOffHandler(appId, bounds, dragHandoff) : false;
  },
};

export function useSurfaceDragOverlay(): SurfaceDragOverlayState {
  return useSyncExternalStore(
    surfaceDragOverlayStore.subscribe,
    surfaceDragOverlayStore.get,
    surfaceDragOverlayStore.get,
  );
}

export function useDndPointerShieldActive(): boolean {
  return useSyncExternalStore(
    surfaceDragOverlayStore.subscribeDndActive,
    surfaceDragOverlayStore.getDndActive,
    surfaceDragOverlayStore.getDndActive,
  );
}

export type SurfaceFocusMode = Extract<SurfaceWindowMode, "docked" | "floating">;

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { DEV_BUILD } from "../../lib/devBuild";
import type { Notification } from "../../lib/notificationTypes";
import {
  resolveAppScope,
  subscribeWorkspaceAppPlacement,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type WorkspaceAppPlacementEvent,
} from "../../lib/workspaceApps";
import type { TearOffDragHandoff } from "./workspaceAppEdgeSnapModel";
import {
  closeWorkspaceAppWindow,
  getRememberedDetachedApp,
  isNativeDesktopAppWindowsSupported,
  markRememberedDetachedState,
  openWorkspaceAppWindow,
  upsertRememberedDetachedApp,
} from "./workspaceAppNativeWindows";
import {
  ZONE_AXIS,
  clampOuterDividerValue,
  normalizeDockZone,
  resizeZoneRatios,
  type DockLayoutSolution,
  type DockZone,
  type FloatingAppRect,
  type InnerDividerSpec,
  type OuterDividerSpec,
  type OuterDividerTrack,
  type ShellBounds,
  type ViewportSize,
  type WorkspaceAppWindowMode,
} from "./surfaceWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

/** The owner-visible notice for a server-confirmed placement the layout could not apply. */
export function placementRefusalNotice(
  event: WorkspaceAppPlacementEvent,
  message: string,
): Omit<Notification, "timestamp" | "read"> {
  const who = event.actor === "owner" ? "" : " from an agent";
  return {
    id: `workspace-app-placement-refused-${event.app_id}`,
    title: `Could not ${event.action} app`,
    body: `${message}. The ${event.action} request${who} was not applied.`,
    severity: "Warning",
    tab_id: event.caller_tab_id ?? null,
    workspace_id: event.workspace_id || null,
  };
}

export function useWorkspaceAppPlacementSync(params: {
  subscribedPeersKey: string;
  activeWorkspaceIdRef: MutableRefObject<string | null>;
  getViewport: () => ViewportSize;
  /** The server already answered the caller, so a refusal must surface to the owner here. */
  onRefused: (notice: Omit<Notification, "timestamp" | "read">) => void;
}): void {
  const { subscribedPeersKey, activeWorkspaceIdRef, getViewport } = params;
  const onRefusedRef = useRef(params.onRefused);
  onRefusedRef.current = params.onRefused;

  useEffect(() => {
    const handlePlacement = (event: WorkspaceAppPlacementEvent) => {
      const appId = event.app_id;
      const workspaceId = event.workspace_id || activeWorkspaceIdRef.current || "";
      if (event.peerId) {
        workspaceAppsSelectionStore.rememberAppPeer(appId, event.peerId);
      }
      const zone = normalizeDockZone(event.zone) ?? undefined;
      const target = event.target === "floating" ? "floating" : "tab";
      const wasDetached = workspaceAppWindowStore.isDetached(appId);
      const result = workspaceAppWindowStore.applyPlacement({
        action: event.action,
        appId,
        workspaceId,
        zone,
        target,
        actor: event.actor === "owner" ? "owner" : "agent",
        callerTabId: event.caller_tab_id ?? null,
        authorized: true,
        viewport: getViewport(),
        now: event.ts,
      });
      if (!result.ok) {
        if (DEV_BUILD) console.warn("[workspace-apps] placement refused:", event, result.error);
        onRefusedRef.current(placementRefusalNotice(event, result.message));
        return;
      }
      // One instance, one view: a torn-off app placed back in the host leaves its OS window.
      if (wasDetached && !workspaceAppWindowStore.isDetached(appId)) {
        markRememberedDetachedState(appId, false);
        void closeWorkspaceAppWindow(appId).catch(() => undefined);
      }
      if (event.action === "dock") {
        workspaceAppsSelectionStore.closeApp(appId, event.peerId ?? undefined);
      } else if (event.action === "undock") {
        if (target === "tab") {
          workspaceAppsSelectionStore.openApp(workspaceId, appId, event.peerId ?? null);
        } else {
          workspaceAppsSelectionStore.closeApp(appId, event.peerId ?? undefined);
        }
      } else if (event.action === "focus") {
        const entry = workspaceAppWindowStore.get().entries[appId];
        if (!entry || entry.mode === "full") {
          workspaceAppsSelectionStore.openApp(workspaceId, appId, event.peerId ?? null);
        } else {
          workspaceAppsSelectionStore.openApp(workspaceId, appId, event.peerId ?? null);
          workspaceAppsSelectionStore.closeApp(appId, event.peerId ?? undefined);
        }
      }
    };

    const unsubs: Array<() => void> = [subscribeWorkspaceAppPlacement(handlePlacement)];
    if (subscribedPeersKey) {
      for (const peerId of subscribedPeersKey.split(",")) {
        if (peerId) unsubs.push(subscribeWorkspaceAppPlacement(handlePlacement, peerId));
      }
    }
    return () => {
      for (const fn of unsubs) fn();
    };
  }, [activeWorkspaceIdRef, getViewport, subscribedPeersKey]);
}

export function useDockDividerControllers(params: {
  dockLayoutRef: MutableRefObject<DockLayoutSolution>;
  dividerCleanupRef: MutableRefObject<(() => void) | null>;
  draggingDividerRef: MutableRefObject<boolean>;
  getShellBounds: () => ShellBounds;
  getViewport: () => ViewportSize;
  syncHostPointerShield: () => void;
}) {
  const {
    dockLayoutRef,
    dividerCleanupRef,
    draggingDividerRef,
    getShellBounds,
    getViewport,
    syncHostPointerShield,
  } = params;

  const [draggingOuterTrack, setDraggingOuterTrack] = useState<OuterDividerTrack | "cross" | null>(
    null,
  );
  const [draggingInnerId, setDraggingInnerId] = useState<string | null>(null);

  const handleOuterDividerPointerDown = useCallback(
    (divider: OuterDividerSpec, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      dividerCleanupRef.current?.();
      event.preventDefault();
      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      try {
        handleEl.setPointerCapture?.(pointerId);
      } catch {}
      const startX = event.clientX;
      const startY = event.clientY;
      const startValue = divider.value;
      const bounds = getShellBounds();
      const vp = getViewport();

      draggingDividerRef.current = true;
      syncHostPointerShield();
      setDraggingOuterTrack(divider.track);

      const onMove = (moveEvent: PointerEvent) => {
        if (
          pointerId !== undefined &&
          moveEvent.pointerId !== undefined &&
          moveEvent.pointerId !== pointerId
        ) {
          return;
        }
        const delta =
          divider.track === "top"
            ? moveEvent.clientY - startY
            : divider.track === "right"
              ? startX - moveEvent.clientX
              : startY - moveEvent.clientY;
        workspaceAppWindowStore.setZoneTrackSize(
          divider.track,
          clampOuterDividerValue(divider, startValue + delta),
          vp,
          bounds.height,
          { persist: false },
        );
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture?.(pointerId);
        } catch {}
        dividerCleanupRef.current = null;
        draggingDividerRef.current = false;
        syncHostPointerShield();
        setDraggingOuterTrack(null);
        workspaceAppWindowStore.persistLayout();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      dividerCleanupRef.current = finish;
    },
    [dividerCleanupRef, draggingDividerRef, getShellBounds, getViewport, syncHostPointerShield],
  );

  const handleOuterDividerDoubleClick = useCallback((track: OuterDividerTrack) => {
    workspaceAppWindowStore.resetZoneTrackSize(track);
  }, []);

  const handleOuterDividerStep = useCallback(
    (track: OuterDividerTrack, deltaPx: number) => {
      const layout = dockLayoutRef.current;
      const current = layout.effectiveSizes;
      const base =
        track === "top"
          ? current.topHeight
          : track === "right"
            ? current.rightColWidth
            : current.bottomRowHeight;
      const divider = layout.outerDividers.find((spec) => spec.track === track);
      workspaceAppWindowStore.setZoneTrackSize(
        track,
        divider ? clampOuterDividerValue(divider, base + deltaPx) : base + deltaPx,
        getViewport(),
        getShellBounds().height,
      );
    },
    [dockLayoutRef, getShellBounds, getViewport],
  );

  const handleCrossPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      dividerCleanupRef.current?.();
      event.preventDefault();
      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      try {
        handleEl.setPointerCapture?.(pointerId);
      } catch {}
      const startX = event.clientX;
      const startY = event.clientY;
      const startRight = dockLayoutRef.current.effectiveSizes.rightColWidth;
      const startBottom = dockLayoutRef.current.effectiveSizes.bottomRowHeight;
      const rightDivider = dockLayoutRef.current.outerDividers.find((spec) => spec.track === "right");
      const bottomDivider = dockLayoutRef.current.outerDividers.find((spec) => spec.track === "bottom");
      const bounds = getShellBounds();
      const vp = getViewport();

      draggingDividerRef.current = true;
      syncHostPointerShield();
      setDraggingOuterTrack("cross");

      const onMove = (moveEvent: PointerEvent) => {
        if (
          pointerId !== undefined &&
          moveEvent.pointerId !== undefined &&
          moveEvent.pointerId !== pointerId
        ) {
          return;
        }
        const rawRight = startRight + (startX - moveEvent.clientX);
        const rawBottom = startBottom + (startY - moveEvent.clientY);
        const nextRight = rightDivider ? clampOuterDividerValue(rightDivider, rawRight) : rawRight;
        const nextBottom = bottomDivider ? clampOuterDividerValue(bottomDivider, rawBottom) : rawBottom;
        workspaceAppWindowStore.resizeCrossJunction(nextRight, nextBottom, vp, bounds.height, {
          persist: false,
        });
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture?.(pointerId);
        } catch {}
        dividerCleanupRef.current = null;
        draggingDividerRef.current = false;
        syncHostPointerShield();
        setDraggingOuterTrack(null);
        workspaceAppWindowStore.persistLayout();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      dividerCleanupRef.current = finish;
    },
    [dividerCleanupRef, dockLayoutRef, draggingDividerRef, getShellBounds, getViewport, syncHostPointerShield],
  );

  const handleInnerDividerPointerDown = useCallback(
    (divider: InnerDividerSpec, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      dividerCleanupRef.current?.();
      event.preventDefault();
      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      try {
        handleEl.setPointerCapture?.(pointerId);
      } catch {}
      const startX = event.clientX;
      const startY = event.clientY;
      const zone = divider.zone;
      const axis = ZONE_AXIS[zone];
      const zoneRect = dockLayoutRef.current.zoneRects[zone];
      const axisSpan = zoneRect ? (axis === "horizontal" ? zoneRect.width : zoneRect.height) : 400;
      const visibleKeys = dockLayoutRef.current.visibleKeysByZone[zone];
      const startRatios = dockLayoutRef.current.visibleRatiosByZone[zone];

      draggingDividerRef.current = true;
      syncHostPointerShield();
      setDraggingInnerId(divider.id);

      const onMove = (moveEvent: PointerEvent) => {
        if (
          pointerId !== undefined &&
          moveEvent.pointerId !== undefined &&
          moveEvent.pointerId !== pointerId
        ) {
          return;
        }
        const deltaPx =
          axis === "horizontal" ? moveEvent.clientX - startX : moveEvent.clientY - startY;
        const nextRatios = resizeZoneRatios(zone, startRatios, divider.dividerIndex, deltaPx, axisSpan);
        workspaceAppWindowStore.setZoneRatios(zone, visibleKeys, nextRatios, axisSpan, {
          persist: false,
        });
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture?.(pointerId);
        } catch {}
        dividerCleanupRef.current = null;
        draggingDividerRef.current = false;
        syncHostPointerShield();
        setDraggingInnerId(null);
        workspaceAppWindowStore.persistLayout();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      dividerCleanupRef.current = finish;
    },
    [dividerCleanupRef, dockLayoutRef, draggingDividerRef, syncHostPointerShield],
  );

  const handleInnerDividerStep = useCallback(
    (zone: DockZone, dividerIndex: number, deltaPx: number) => {
      const axis = ZONE_AXIS[zone];
      const zoneRect = dockLayoutRef.current.zoneRects[zone];
      const axisSpan = zoneRect ? (axis === "horizontal" ? zoneRect.width : zoneRect.height) : 400;
      const visibleKeys = dockLayoutRef.current.visibleKeysByZone[zone];
      workspaceAppWindowStore.resizeZoneDivider(zone, visibleKeys, dividerIndex, deltaPx, axisSpan);
    },
    [dockLayoutRef],
  );

  return {
    draggingOuterTrack,
    draggingInnerId,
    handleOuterDividerPointerDown,
    handleOuterDividerDoubleClick,
    handleOuterDividerStep,
    handleCrossPointerDown,
    handleInnerDividerPointerDown,
    handleInnerDividerStep,
  };
}

export function useWorkspaceAppPopOut(params: {
  appPeerByIdRef: MutableRefObject<Map<string, string>>;
  getViewport: () => ViewportSize;
  onFallbackModeChange: (app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => void;
}) {
  const { appPeerByIdRef, getViewport, onFallbackModeChange } = params;

  return useCallback(
    (app: ActiveAppInstance, overrideBounds?: FloatingAppRect, dragHandoff?: TearOffDragHandoff) => {
      const ownerPeer =
        appPeerByIdRef.current.get(app.app_id) ?? workspaceAppsSelectionStore.getAppPeer(app.app_id);
      if (!isNativeDesktopAppWindowsSupported()) {
        onFallbackModeChange(app, "floating");
        return;
      }
      const remembered = getRememberedDetachedApp(app);
      const cachedBounds = workspaceAppWindowStore.getDetachedBounds(app.app_id);
      const x = overrideBounds?.x ?? cachedBounds?.x ?? remembered?.x;
      const y = overrideBounds?.y ?? cachedBounds?.y ?? remembered?.y;
      const width = overrideBounds?.width ?? cachedBounds?.width ?? remembered?.width;
      const height = overrideBounds?.height ?? cachedBounds?.height ?? remembered?.height;

      workspaceAppWindowStore.detachToOsWindow(app.app_id, app.workspace_id, getViewport());
      workspaceAppsSelectionStore.closeApp(app.app_id);
      upsertRememberedDetachedApp({
        appId: app.app_id,
        slug: app.slug ?? null,
        scope: resolveAppScope(app),
        workspaceId: app.workspace_id,
        title: app.title,
        detached: true,
        x,
        y,
        width,
        height,
      });

      void openWorkspaceAppWindow({
        appId: app.app_id,
        workspaceId: app.workspace_id,
        title: app.title,
        peerId: ownerPeer,
        x,
        y,
        width,
        height,
        ...(dragHandoff ? { dragHandoff } : {}),
      })
        .then((opened) => {
          if (!opened || !workspaceAppWindowStore.isDetached(app.app_id)) return;
          workspaceAppWindowStore.setDetachedBounds(app.app_id, opened);
          upsertRememberedDetachedApp({
            appId: app.app_id,
            slug: app.slug ?? null,
            scope: resolveAppScope(app),
            workspaceId: app.workspace_id,
            title: app.title,
            detached: true,
            x: opened.x,
            y: opened.y,
            width: opened.width,
            height: opened.height,
          });
        })
        .catch((error: unknown) => {
          if (DEV_BUILD) {
            console.warn("[workspace-apps] failed to open detached OS window:", error);
          }
          markRememberedDetachedState(app.app_id, false);
          workspaceAppWindowStore.setMode(app.app_id, app.workspace_id, "floating", getViewport());
        });
    },
    [appPeerByIdRef, getViewport, onFallbackModeChange],
  );
}

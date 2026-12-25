import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { DEV_BUILD } from "../../lib/devBuild";
import { currentEventStreamId, EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import type { Notification } from "../../lib/notificationTypes";
import { peerEventRail } from "../../lib/peerEventRail";
import {
  resolveAppScope,
  submitWorkspaceAppPlacementResult,
  subscribeWorkspaceAppPlacement,
  updateWorkspaceAppPlacementHost,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type WorkspaceAppPlacementEvent,
} from "../../lib/workspaceApps";
import { armEarlyAppEventCapture, disarmEarlyAppEventCapture } from "./appEarlyEventCapture";
import { nativeSurfaceKey } from "./nativeSurface/nativeSurfaceModel";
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
import { t } from "../../i18n";

/** The owner-visible notice for a server-confirmed placement the layout could not apply. */
export function placementRefusalNotice(
  event: WorkspaceAppPlacementEvent,
  message: string,
): Omit<Notification, "timestamp" | "read"> {
  const who = event.actor === "owner" ? "" : " from an agent";
  return {
    id: `workspace-app-placement-refused-${event.app_id}`,
    title: t("Could not {action} app", { action: event.action }),
    body: `${message}. The ${event.action} request${who} was not applied.`,
    severity: "Warning",
    tab_id: event.caller_tab_id ?? null,
    workspace_id: event.workspace_id || null,
  };
}

function createPlacementHostId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return `host_${random}`;
}

export function useWorkspaceAppPlacementSync(params: {
  subscribedPeersKey: string;
  activeWorkspaceIdRef: MutableRefObject<string | null>;
  getViewport: () => ViewportSize;
  hostReady?: boolean;
  onRefused: (notice: Omit<Notification, "timestamp" | "read">) => void;
}): void {
  const { subscribedPeersKey, activeWorkspaceIdRef, getViewport, hostReady = true } = params;
  const onRefusedRef = useRef(params.onRefused);
  onRefusedRef.current = params.onRefused;
  const localHostIdRef = useRef<string | null>(null);
  const peerHostIdsRef = useRef<Map<string, string>>(new Map());
  const peerReconcileUnsubsRef = useRef<Map<string, () => void>>(new Map());
  const armedKeysRef = useRef<Set<string>>(new Set());

  // Local placement host registration: fresh host ID per activation so a late remove never deletes a new registration.
  useEffect(() => {
    if (!hostReady) return;
    const hostId = createPlacementHostId();
    localHostIdRef.current = hostId;
    const registerLocal = () => {
      if (localHostIdRef.current !== hostId) return;
      const streamId = currentEventStreamId();
      void updateWorkspaceAppPlacementHost({
        host_id: hostId,
        action: "upsert",
        ...(streamId ? { stream_id: streamId } : {}),
      }).catch(() => {});
    };
    registerLocal();
    if (typeof window !== "undefined") {
      window.addEventListener(EVENT_STREAM_READY, registerLocal);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener(EVENT_STREAM_READY, registerLocal);
      }
      if (localHostIdRef.current === hostId) {
        localHostIdRef.current = null;
      }
      void updateWorkspaceAppPlacementHost({ host_id: hostId, action: "remove" }).catch(() => {});
    };
  }, [hostReady]);

  // Remote peer placement host registration: diff peers incrementally so unchanged peers keep their live host ID.
  useEffect(() => {
    const desiredPeers = new Set(
      hostReady && subscribedPeersKey ? subscribedPeersKey.split(",").filter(Boolean) : [],
    );
    const currentHosts = peerHostIdsRef.current;
    const currentUnsubs = peerReconcileUnsubsRef.current;

    for (const [peerId, oldHostId] of Array.from(currentHosts.entries())) {
      if (!desiredPeers.has(peerId)) {
        currentHosts.delete(peerId);
        currentUnsubs.get(peerId)?.();
        currentUnsubs.delete(peerId);
        void updateWorkspaceAppPlacementHost({ host_id: oldHostId, action: "remove" }, peerId).catch(
          () => {},
        );
      }
    }

    for (const peerId of desiredPeers) {
      if (currentHosts.has(peerId)) continue;
      const peerHostId = createPlacementHostId();
      currentHosts.set(peerId, peerHostId);
      const registerPeer = (streamIdOverride?: string) => {
        if (peerHostIdsRef.current.get(peerId) !== peerHostId) return;
        const streamId = streamIdOverride ?? peerEventRail.currentStreamId(peerId);
        void updateWorkspaceAppPlacementHost(
          {
            host_id: peerHostId,
            action: "upsert",
            ...(streamId ? { stream_id: streamId } : {}),
          },
          peerId,
        ).catch(() => {});
      };
      registerPeer();
      const unsub = peerEventRail.observe(peerId, (ev) => {
        if (ev.type === "reconcile") registerPeer(ev.streamId);
      });
      currentUnsubs.set(peerId, unsub);
    }
  }, [hostReady, subscribedPeersKey]);

  // Clean up any remaining peer host registrations and local capture arms on unmount.
  useEffect(() => {
    const hosts = peerHostIdsRef.current;
    const unsubs = peerReconcileUnsubsRef.current;
    const armedKeys = armedKeysRef.current;
    return () => {
      for (const unsub of unsubs.values()) unsub();
      unsubs.clear();
      for (const [peerId, hostId] of hosts.entries()) {
        void updateWorkspaceAppPlacementHost({ host_id: hostId, action: "remove" }, peerId).catch(
          () => {},
        );
      }
      hosts.clear();
      for (const key of armedKeys) disarmEarlyAppEventCapture(key);
      armedKeys.clear();
    };
  }, []);

  useEffect(() => {
    const peerIds = subscribedPeersKey ? subscribedPeersKey.split(",").filter(Boolean) : [];

    const handlePlacement = (event: WorkspaceAppPlacementEvent) => {
      const appId = event.app_id;
      const workspaceId = event.workspace_id || activeWorkspaceIdRef.current || "";
      if (event.peerId) {
        workspaceAppsSelectionStore.rememberAppPeer(appId, event.peerId);
      }
      const activeHostId = event.peerId
        ? (peerHostIdsRef.current.get(event.peerId) ?? null)
        : localHostIdRef.current;
      const isTargetHost =
        !event.target_host_id || (activeHostId !== null && event.target_host_id === activeHostId);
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
      const reupsertIfUndelivered = (
        ack: { ok: boolean; delivered: boolean } | void,
        hostId: string,
        peerId: string | null,
      ) => {
        if (!ack || ack.delivered !== false) return;
        if (peerId) {
          if (peerHostIdsRef.current.get(peerId) !== hostId) return;
          const streamId = peerEventRail.currentStreamId(peerId);
          void updateWorkspaceAppPlacementHost(
            { host_id: hostId, action: "upsert", ...(streamId ? { stream_id: streamId } : {}) },
            peerId,
          ).catch(() => {});
          return;
        }
        if (localHostIdRef.current !== hostId) return;
        const streamId = currentEventStreamId();
        void updateWorkspaceAppPlacementHost({
          host_id: hostId,
          action: "upsert",
          ...(streamId ? { stream_id: streamId } : {}),
        }).catch(() => {});
      };
      if (!result.ok) {
        if (DEV_BUILD) console.warn("[workspace-apps] placement refused:", event, result.error);
        if (event.request_id && isTargetHost && activeHostId) {
          void submitWorkspaceAppPlacementResult(
            appId,
            {
              request_id: event.request_id,
              host_id: activeHostId,
              ok: false,
              error: result.error,
              message: result.message,
            },
            event.peerId ?? null,
          )
            .then((ack) => reupsertIfUndelivered(ack, activeHostId, event.peerId ?? null))
            .catch(() => {});
        }
        if (isTargetHost) {
          onRefusedRef.current(placementRefusalNotice(event, result.message));
        }
        return;
      }
      // One instance, one view: a torn-off app placed back in the host leaves its OS window.
      if (wasDetached && !workspaceAppWindowStore.isDetached(appId)) {
        markRememberedDetachedState(appId, false);
        void closeWorkspaceAppWindow(appId).catch(() => undefined);
      }
      if (!event.peerId) {
        const key = nativeSurfaceKey(appId, null);
        if (workspaceAppWindowStore.isDetached(appId)) {
          disarmEarlyAppEventCapture(key);
          armedKeysRef.current.delete(key);
        } else {
          armEarlyAppEventCapture(key, appId);
          armedKeysRef.current.add(key);
        }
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
      if (event.request_id && isTargetHost && activeHostId) {
        const entry = workspaceAppWindowStore.get().entries[appId];
        const appliedZone =
          event.action === "dock"
            ? (result.event.zone ?? zone ?? null)
            : event.action === "focus"
              ? (result.event.zone ?? null)
              : null;
        const appliedTarget =
          event.action === "undock" ? (result.event.target ?? target) : null;
        const appliedMode =
          entry?.mode ??
          (event.action === "dock"
            ? "docked"
            : event.action === "undock"
              ? target === "floating"
                ? "floating"
                : "full"
              : "full");
        void submitWorkspaceAppPlacementResult(
          appId,
          {
            request_id: event.request_id,
            host_id: activeHostId,
            ok: true,
            zone: appliedZone,
            target: appliedTarget,
            mode: appliedMode,
            reopened_collapsed: result.event.reopenedCollapsed,
          },
          event.peerId ?? null,
        )
          .then((ack) => reupsertIfUndelivered(ack, activeHostId, event.peerId ?? null))
          .catch(() => {});
      }
    };

    const unsubs: Array<() => void> = [subscribeWorkspaceAppPlacement(handlePlacement)];
    for (const peerId of peerIds) {
      unsubs.push(subscribeWorkspaceAppPlacement(handlePlacement, peerId));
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
      if (!ownerPeer) disarmEarlyAppEventCapture(nativeSurfaceKey(app.app_id, null));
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

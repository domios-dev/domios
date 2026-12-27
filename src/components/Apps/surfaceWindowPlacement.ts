// i18n-ignore-file: programmatic placement API error payloads returned to app/agent callers
import { DEFAULT_VIEWPORT, type ViewportSize } from "./surfaceWindowGeometry";
import {
  ZONE_MAX_SURFACES,
  findSurfaceZone,
  zoneHasRoomFor,
  type DockPlacementAction,
  type DockPlacementActor,
  type DockZone,
  type UndockTarget,
} from "./dockZoneModel";
import { isSplitLeafHidden } from "./splitTreeModel";
import {
  appSurface,
  bringSurfaceFloatingToFront,
  dockSurface,
  setSurfaceHiddenInDock,
  setSurfaceWindowMode,
  surfaceKey,
  type DockPlacementEventRecord,
  type SurfaceWindowMode,
  type SurfaceWindowState,
} from "./surfaceWindowModel";

export interface AgentPlacementRequest {
  action: DockPlacementAction;
  appId: string;
  workspaceId: string;
  zone?: DockZone;
  target?: UndockTarget;
  actor: DockPlacementActor;
  callerTabId?: string | null;
  /** Controller tab id of the app instance (for pure-model authority enforcement). */
  controllerTabId?: string | null;
  /** Optional explicit override when scope-level control (team/general) was verified. */
  authorized?: boolean;
  viewport?: ViewportSize;
  now?: number;
  /** Which zone keys take a slot; defaults to keys with a docked entry. */
  isLiveKey?: (key: string) => boolean;
}

export type AgentPlacementResult =
  | { ok: true; state: SurfaceWindowState; event: DockPlacementEventRecord }
  | {
      ok: false;
      error: "app_controlled_by_another_tab" | "zone_full";
      message: string;
      state: SurfaceWindowState;
    };

export function applyPlacementRequest(
  state: SurfaceWindowState,
  request: AgentPlacementRequest,
): AgentPlacementResult {
  if (request.actor === "agent") {
    const allowed =
      request.authorized !== undefined
        ? request.authorized
        : Boolean(
            request.callerTabId &&
              request.controllerTabId &&
              request.callerTabId === request.controllerTabId,
          );
    if (!allowed) {
      return {
        ok: false,
        error: "app_controlled_by_another_tab",
        message: "Only the controlling agent tab or owner may change placement for this app",
        state,
      };
    }
  }

  const surface = appSurface(request.appId);
  const key = surfaceKey(surface);
  const now = typeof request.now === "number" && Number.isFinite(request.now) ? request.now : Date.now();
  const viewport: ViewportSize = request.viewport ?? DEFAULT_VIEWPORT;

  if (request.action === "dock") {
    const zone: DockZone = request.zone ?? "right";
    const currentZone = findSurfaceZone(state.zones, key);
    const zoneState = state.zones[zone];
    const isLiveKey = request.isLiveKey ?? ((k: string) => state.entries[k]?.mode === "docked");
    const zoneFull: AgentPlacementResult = {
      ok: false,
      error: "zone_full",
      message: `Dock zone '${zone}' already holds ${ZONE_MAX_SURFACES[zone]} apps`,
      state,
    };
    if (!zoneHasRoomFor(zone, zoneState.order, key, isLiveKey)) return zoneFull;
    const wasZoneCollapsed =
      zoneState.order.length > 0 &&
      zoneState.order.every((k) => zoneState.hidden.includes(k));
    const wasSelfHidden = currentZone === zone && zoneState.hidden.includes(key);
    const reopenedCollapsed = wasZoneCollapsed || wasSelfHidden;

    const docked = dockSurface(state, surface, request.workspaceId, zone, { viewport, now, isLiveKey });
    if (findSurfaceZone(docked.zones, key) !== zone) return zoneFull;
    const event: DockPlacementEventRecord = {
      action: "dock",
      appId: request.appId,
      workspaceId: request.workspaceId,
      zone,
      actor: request.actor,
      callerTabId: request.callerTabId ?? null,
      reopenedCollapsed,
      ts: now,
    };
    return {
      ok: true,
      state: { ...docked, lastPlacementEvent: event },
      event,
    };
  }

  if (request.action === "undock") {
    const target: UndockTarget = request.target ?? "tab";
    const mode: SurfaceWindowMode = target === "floating" ? "floating" : "full";
    const next = setSurfaceWindowMode(state, surface, request.workspaceId, mode, viewport);
    const event: DockPlacementEventRecord = {
      action: "undock",
      appId: request.appId,
      workspaceId: request.workspaceId,
      target,
      actor: request.actor,
      callerTabId: request.callerTabId ?? null,
      reopenedCollapsed: false,
      ts: now,
    };
    return {
      ok: true,
      state: { ...next, lastPlacementEvent: event },
      event,
    };
  }

  // action === "focus"
  const currentZone = findSurfaceZone(state.zones, key);
  let next = state;
  let reopenedCollapsed = false;
  if (currentZone) {
    if (state.zones[currentZone].hidden.includes(key)) {
      reopenedCollapsed = true;
      next = setSurfaceHiddenInDock(state, surface, false, now);
    }
  } else if (isSplitLeafHidden(state.zones.split, key)) {
    reopenedCollapsed = true;
    next = setSurfaceHiddenInDock(state, surface, false, now);
  } else if (state.entries[key]?.mode === "floating") {
    next = bringSurfaceFloatingToFront(state, surface);
  }
  const event: DockPlacementEventRecord = {
    action: "focus",
    appId: request.appId,
    workspaceId: request.workspaceId,
    zone: currentZone ?? undefined,
    actor: request.actor,
    callerTabId: request.callerTabId ?? null,
    reopenedCollapsed,
    ts: now,
  };
  return {
    ok: true,
    state: { ...next, lastPlacementEvent: event },
    event,
  };
}

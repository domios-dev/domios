export const POINTER_DRAG_ACTIVATION_DISTANCE = 10;
import type { DragEndEvent, UniqueIdentifier } from "@dnd-kit/core";
import { sameAppScope, type AppScope, type WorkspaceAppSource } from "../../lib/workspaceApps";
import type { SidebarAppDragSource } from "../Apps/sidebarAppDropModel";

export interface SortableGroupData {
  group: "workspace" | "tab" | "team" | "child" | "app" | "app-owner-drop" | "app-scope-drop";
  groupKey: string;
  workspaceId?: string;
  peerId?: string | null;
  bindTabId?: string;
  controllerTabId?: string | null;
  appScope?: AppScope;
  targetScope?: AppScope;
  canBindApp?: boolean;
  appRowKind?: "running" | "stopped";
  appTitle?: string;
  appIcon?: string | null;
  appSource?: WorkspaceAppSource;
  appDragSource?: SidebarAppDragSource;
  /** A surface tab (an agent's browser, canvas…) renders through the Apps host as this app id, so dragging it out
   *  of the sidebar places that app, not a tab window nobody draws. */
  surfaceAppId?: string;
  orderKeys?: Readonly<Record<string, string>>;
  onAppCardDrop?: () => void;
  pinnedIds?: string[];
  fullOrder?: (orderedRawIds: string[]) => string[];
  toWorkspaceOrder?: (orderedRawIds: string[]) => { workspaceId: string; orderedTabIds: string[] };
}

interface SortableEventData extends SortableGroupData {
  sortable?: { items: UniqueIdentifier[] };
}

export const WS_PREFIX = "ws:";
export const TAB_PREFIX = "tab:";
export const TEAM_PREFIX = "team:";
export const APP_PREFIX = "app:";
export const STOPPED_APP_PREFIX = "app-stopped:";
export const APP_OWNER_DROP_PREFIX = "apps-owner:";
export const APP_SCOPE_DROP_PREFIX = "apps-scope:";

export function rawId(prefixed: string): string {
  const idx = prefixed.indexOf(":");
  return idx === -1 ? prefixed : prefixed.slice(idx + 1);
}

export function sortByOrder<T extends { sort_order?: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
}

export interface ReorderHandlers {
  reorderWorkspaces: (orderedWorkspaceIds: string[]) => void;
  reorderTabs: (args: {
    workspaceId?: string;
    parentTabId?: string;
    orderedTabIds: string[];
  }) => void;
  reorderDisplay: (args: { workspaceId: string; orderedTabIds: string[] }) => void;
  reorderApps?: (args: {
    workspaceId: string;
    groupKey?: string;
    peerId?: string | null;
    controllerTabId: string | null;
    orderedAppIds: string[];
    orderedOrderKeys?: string[];
  }) => void;
  onBindApp?: (
    workspaceId: string,
    appId: string,
    controllerTabId: string | null,
    scope?: AppScope,
    peerId?: string | null,
  ) => void;
  onSidebarAppDrop?: (args: {
    source: SidebarAppDragSource;
    targetScope: AppScope;
    targetWorkspaceId: string;
    targetPeerId: string | null;
    onSuccess?: () => void;
  }) => void;
}

function resolveDragAppScope(data: SortableGroupData): AppScope | undefined {
  if (data.appScope) return data.appScope;
  if (data.controllerTabId) return { kind: "tab", tab_id: data.controllerTabId };
  return undefined;
}

function commitAppDrag(
  activeId: string,
  overId: string,
  activeData: SortableEventData,
  overData: SortableEventData,
  handlers: ReorderHandlers,
): void {
  const activePeerId = activeData.peerId ?? null;
  const overPeerId = overData.peerId ?? null;
  if (activePeerId !== overPeerId) return;
  const workspaceId = activeData.workspaceId ?? "";
  const appId = rawId(activeId);
  const currentController = activeData.controllerTabId ?? null;
  const currentScope = resolveDragAppScope(activeData);
  const invokeDrop = (
    targetWorkspaceId: string,
    controllerTabId: string | null,
    scope?: AppScope,
    onSuccess?: () => void,
  ) => {
    if (scope && currentScope && sameAppScope(currentScope, scope)) return;
    if (scope && activeData.appDragSource && handlers.onSidebarAppDrop) {
      handlers.onSidebarAppDrop({
        source: activeData.appDragSource,
        targetScope: scope,
        targetWorkspaceId,
        targetPeerId: activePeerId,
        onSuccess,
      });
      return;
    }
    if (activeData.appRowKind === "stopped" || activeId.startsWith(STOPPED_APP_PREFIX)) return;
    if (activePeerId) {
      handlers.onBindApp?.(targetWorkspaceId, appId, controllerTabId, scope, activePeerId);
    } else if (scope !== undefined) {
      handlers.onBindApp?.(targetWorkspaceId, appId, controllerTabId, scope);
    } else {
      handlers.onBindApp?.(targetWorkspaceId, appId, controllerTabId);
    }
  };

  if (overData.group === "app" && overData.groupKey === activeData.groupKey) {
    if (workspaceId && overData.workspaceId && overData.workspaceId !== workspaceId) return;
    const items = activeData.sortable?.items.map(String) ?? [];
    const from = items.indexOf(activeId);
    const to = items.indexOf(overId);
    if (from < 0 || to < 0) return;
    const reordered = [...items];
    reordered.splice(to, 0, ...reordered.splice(from, 1));
    const orderKeys = activeData.orderKeys;
    handlers.reorderApps?.({
      workspaceId,
      groupKey: activeData.groupKey,
      ...(activePeerId ? { peerId: activePeerId } : {}),
      controllerTabId: currentController,
      orderedAppIds: reordered.map(rawId),
      ...(orderKeys ? { orderedOrderKeys: reordered.map((id) => orderKeys[id] ?? rawId(id)) } : {}),
    });
    return;
  }

  if (overData.group === "app-scope-drop" || overId.startsWith(APP_SCOPE_DROP_PREFIX)) {
    const targetScope = overData.targetScope;
    if (!targetScope) return;
    if (currentScope && sameAppScope(currentScope, targetScope)) return;
    const targetController = targetScope.kind === "tab" ? targetScope.tab_id : null;
    invokeDrop(overData.workspaceId ?? workspaceId, targetController, targetScope, overData.onAppCardDrop);
    return;
  }

  if (overData.group === "app-owner-drop" || overId.startsWith(APP_OWNER_DROP_PREFIX)) {
    const targetWorkspaceId = overData.workspaceId ?? rawId(overId);
    if (workspaceId && targetWorkspaceId !== workspaceId) return;
    const targetScope: AppScope = { kind: "general" };
    if (!currentScope || !sameAppScope(currentScope, targetScope)) {
      invokeDrop(targetWorkspaceId, null, targetScope, overData.onAppCardDrop);
    }
    return;
  }

  if (overData.group === "app") {
    const targetScope = resolveDragAppScope(overData);
    const targetController = overData.controllerTabId ?? (targetScope?.kind === "tab" ? targetScope.tab_id : null);
    if (targetScope) {
      if (!currentScope || !sameAppScope(currentScope, targetScope)) {
        invokeDrop(overData.workspaceId ?? workspaceId, targetController, targetScope, overData.onAppCardDrop);
      }
      return;
    }
    if (workspaceId && overData.workspaceId && overData.workspaceId !== workspaceId) return;
    if (currentController !== targetController) {
      invokeDrop(workspaceId, targetController);
    }
    return;
  }

  if (overId.startsWith(TAB_PREFIX) && overData.canBindApp !== false) {
    const targetTabId = overData.bindTabId ?? rawId(overId);
    if (!targetTabId) return;
    const targetScope: AppScope = { kind: "tab", tab_id: targetTabId };
    if (currentController !== targetTabId || (currentScope && !sameAppScope(currentScope, targetScope))) {
      invokeDrop(overData.workspaceId ?? workspaceId, targetTabId, targetScope);
    }
  }
}

export function commitSidebarDrag(event: DragEndEvent, handlers: ReorderHandlers): void {
  const { active, over } = event;
  if (!over || active.id === over.id) return;
  const activeData = active.data.current as SortableEventData | undefined;
  const overData = over.data.current as SortableEventData | undefined;
  if (!activeData || !overData) return;
  const activeId = String(active.id);
  const overId = String(over.id);
  if (activeData.group === "app" || activeId.startsWith(APP_PREFIX) || activeId.startsWith(STOPPED_APP_PREFIX)) {
    commitAppDrag(activeId, overId, activeData, overData, handlers);
    return;
  }
  if (
    activeData.group !== overData.group
    || activeData.groupKey !== overData.groupKey
  ) return;
  const items = activeData.sortable?.items.map(String) ?? [];
  const from = items.indexOf(activeId);
  const to = items.indexOf(overId);
  if (from < 0 || to < 0) return;
  const reordered = [...items];
  reordered.splice(to, 0, ...reordered.splice(from, 1));
  const pinned = activeData.pinnedIds ?? [];
  if (pinned.some((pinnedId, index) => reordered[index] !== pinnedId)) return;
  const ordered = reordered.map(rawId);
  if (activeData.toWorkspaceOrder) {
    handlers.reorderDisplay(activeData.toWorkspaceOrder(ordered));
    return;
  }
  if (activeData.group === "workspace") {
    handlers.reorderWorkspaces(activeData.fullOrder ? activeData.fullOrder(ordered) : ordered);
  } else if (activeData.group === "child") {
    handlers.reorderTabs({ parentTabId: activeData.groupKey, orderedTabIds: ordered });
  } else {
    handlers.reorderTabs({ workspaceId: activeData.groupKey, orderedTabIds: ordered });
  }
}

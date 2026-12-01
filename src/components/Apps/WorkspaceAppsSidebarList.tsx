import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useDndContext, useDroppable } from "@dnd-kit/core";
import { ExternalLink } from "lucide-react";
import {
  appScopeKey,
  buildScopedAppItems,
  filterAppsByScope,
  launchWorkspaceApp,
  normalizeAppPeerId,
  parseAppAlreadyRunningError,
  refreshAllApps,
  sameAppScope,
  useAllApps,
  useWorkspaceAppsOrder,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type AppScope,
  type SavedWorkspaceApp,
  type ScopedAppRowItem,
} from "../../lib/workspaceApps";
import { DropdownMenu } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { SidebarSectionHeader } from "../Sidebar/SidebarSectionHeader";
import {
  APP_PREFIX,
  APP_SCOPE_DROP_PREFIX,
  SortableContext,
  SortableRow,
  type SortableGroupData,
  verticalListSortingStrategy,
} from "../Sidebar/sortable";
import { AppIcon } from "./appIcons";
import { appCardTarget, isAppCardDrag, type AppCardDragData } from "./appCardDropModel";
import { detachedAppDragStore, detachedOwnerTarget, useDetachedAppDrag } from "./detachedAppDragStore";
import {
  buildRunningAppMenuItems,
  buildSavedAppMenuItems,
  stopSidebarMenuEvent,
} from "./sidebarAppMenu";
import { useWorkspaceAppWindowMode } from "./workspaceAppWindowStore";
import "./appWindowMotion.css";
import "./workspaceApps.css";

const APPS_DISCLOSURE_STORAGE_KEY = "codeterm.sidebar.apps-disclosures.v1";
const MAX_STORED_SCOPES = 64;
const AUTO_EXPAND_MAX_ITEMS = 3;

function readDisclosureMap(): Map<string, boolean> {
  const map = new Map<string, boolean>();
  if (typeof localStorage === "undefined") return map;
  try {
    const raw = localStorage.getItem(APPS_DISCLOSURE_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
    let count = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= MAX_STORED_SCOPES) break;
      if (typeof value === "boolean" && key.length > 0) {
        map.set(key, value);
        count += 1;
      }
    }
  } catch {
    // Ignore unavailable or malformed localStorage.
  }
  return map;
}

export function loadScopedAppsDisclosure(scopeKey: string): boolean | null {
  return readDisclosureMap().get(scopeKey) ?? null;
}

export function persistScopedAppsDisclosure(scopeKey: string, expanded: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    const map = readDisclosureMap();
    map.delete(scopeKey);
    map.set(scopeKey, expanded);
    while (map.size > MAX_STORED_SCOPES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    const obj: Record<string, boolean> = {};
    for (const [key, value] of map) obj[key] = value;
    localStorage.setItem(APPS_DISCLOSURE_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function resetScopedAppsDisclosureForTest(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(APPS_DISCLOSURE_STORAGE_KEY);
  } catch {
    // Ignore storage failures in tests.
  }
}

export function defaultAppsSectionExpanded(count: number, storedOverride: boolean | null): boolean {
  if (storedOverride !== null) return storedOverride;
  return count <= AUTO_EXPAND_MAX_ITEMS;
}

function ScopedAppRow({
  item,
  workspaceId,
  peerId,
  isSelected,
  launching,
  touchMode,
  onActivate,
}: {
  item: ScopedAppRowItem;
  workspaceId: string;
  peerId?: string | null;
  isSelected: boolean;
  launching: boolean;
  touchMode: boolean;
  onActivate: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const windowMode = useWorkspaceAppWindowMode(item.activeInstance?.app_id ?? "");
  const isDetached = Boolean(!peerId && item.activeInstance && windowMode === "detached");
  const inlineGlyph = touchMode || isSelected;

  const menuItems = item.activeInstance
    ? buildRunningAppMenuItems({
        app: item.activeInstance,
        workspaceId: item.activeInstance.workspace_id || workspaceId,
        peerId,
      })
    : buildSavedAppMenuItems({
        slug: item.savedApp?.slug ?? item.slug,
        workspaceId,
        peerId,
        launching,
        onLaunch: onActivate,
      });

  return (
    <div
      ref={rowRef}
      data-testid="scoped-app-row"
      data-app-id={item.activeInstance?.app_id}
      data-app-slug={item.slug ?? undefined}
      data-running={item.running ? "true" : "false"}
      data-detached={isDetached ? "true" : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      aria-description={isDetached ? "Open in its own window" : undefined}
      className={`scoped-app-row${isSelected ? " is-active" : ""}${menuOpen ? " is-menu-open" : ""}${touchMode ? " is-touch" : ""}`}
    >
      <button
        type="button"
        className="scoped-app-row-main"
        aria-current={isSelected ? "page" : undefined}
        aria-label={item.running ? `${item.title}, running` : item.title}
        aria-description={isDetached ? "Open in its own window" : undefined}
        title={isDetached ? undefined : item.title}
        disabled={!item.running && launching}
        onClick={onActivate}
      >
        <span className="scoped-app-icon-tile" aria-hidden="true">
          <AppIcon icon={item.icon} size={touchMode ? 13 : 11} />
        </span>
        <span className="scoped-app-title">{item.title}</span>
        {item.running && (
          <span className="scoped-app-running" data-testid="scoped-app-running">
            <span className="scoped-app-running-dot" aria-hidden="true" />
            <span>running</span>
          </span>
        )}
      </button>
      <div
        className={`scoped-app-row-trailing${inlineGlyph ? " is-inline" : ""}`}
        onMouseDown={stopSidebarMenuEvent}
        onTouchStart={stopSidebarMenuEvent}
        onClick={stopSidebarMenuEvent}
      >
        <span
          className={`workspace-app-detached-glyph${inlineGlyph ? " is-inline" : " is-scoped-overlay"}`}
          data-testid="workspace-app-detached-glyph"
          data-visible={isDetached ? "true" : "false"}
          aria-hidden="true"
        >
          <ExternalLink size={12} strokeWidth={1.8} />
        </span>
        <div className="scoped-app-row-menu">
          <DropdownMenu
            items={menuItems}
            menuLabel={`App actions for ${item.title}`}
            placement="bottom-end"
            contextMenuTargetRef={rowRef}
            onOpenChange={setMenuOpen}
            trigger={
              <RowMenuButton
                label={`App actions for ${item.title}`}
                title="App actions"
                touchMode={touchMode}
              />
            }
          />
        </div>
      </div>
    </div>
  );
}

export interface ScopedAppsSidebarSectionProps {
  scope: AppScope;
  workspaceId: string;
  peerId?: string | null;
  sectionLabel: string;
  active?: readonly ActiveAppInstance[];
  saved?: readonly SavedWorkspaceApp[];
  touchMode?: boolean;
  testId?: string;
  onOpenApp?: (workspaceId: string, appId: string) => void;
}

export function ScopedAppsSidebarSection({
  scope,
  workspaceId,
  peerId,
  sectionLabel,
  active: activeProp,
  saved: savedProp,
  touchMode = false,
  testId = "scoped-apps-section",
  onOpenApp,
}: ScopedAppsSidebarSectionProps) {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const scopeKey = appScopeKey(scope);
  const storageScopeKey = explicitPeerId ? `${explicitPeerId}:${scopeKey}` : scopeKey;
  const controlled = activeProp !== undefined || savedProp !== undefined;
  const allApps = useAllApps(!controlled, explicitPeerId);
  const appOrder = useWorkspaceAppsOrder(storageScopeKey);
  const selection = useWorkspaceAppsSelection();
  const listId = useId();
  const [userExpanded, setUserExpanded] = useState<boolean | null>(() => loadScopedAppsDisclosure(storageScopeKey));
  const [launchingSlug, setLaunchingSlug] = useState<string | null>(null);

  const scoped = useMemo(() => {
    if (controlled) {
      return {
        active: activeProp ?? [],
        saved: savedProp ?? [],
      };
    }
    return filterAppsByScope(allApps.active, allApps.saved, scope);
  }, [controlled, activeProp, savedProp, allApps.active, allApps.saved, scope]);

  const items = useMemo(
    () => buildScopedAppItems(scoped.active, scoped.saved, appOrder),
    [scoped.active, scoped.saved, appOrder],
  );

  const { active: activeDrag } = useDndContext();
  const detachedDrag = useDetachedAppDrag();
  const dragData = activeDrag?.data?.current as SortableGroupData | AppCardDragData | undefined;
  const isDraggingForeignApp = Boolean(
    isAppCardDrag(dragData)
      ? appCardTarget(
          "scope",
          {
            group: "app-scope-drop",
            groupKey: storageScopeKey,
            targetScope: scope,
            ...(explicitPeerId ? { peerId: explicitPeerId } : {}),
          },
          dragData.source,
          { peerId: dragData.peerId },
        )
      : dragData?.group === "app"
        && (dragData.peerId ?? null) === explicitPeerId
        && (!dragData.appScope || !sameAppScope(dragData.appScope, scope)),
  );

  const targetId = `${APP_SCOPE_DROP_PREFIX}${storageScopeKey}`;
  const dropData: SortableGroupData = useMemo(
    () => ({
      group: "app-scope-drop",
      groupKey: storageScopeKey,
      workspaceId,
      ...(explicitPeerId ? { peerId: explicitPeerId } : {}),
      controllerTabId: null,
      targetScope: scope,
      onAppCardDrop: () => { setUserExpanded(true); persistScopedAppsDisclosure(storageScopeKey, true); },
    }),
    [storageScopeKey, workspaceId, explicitPeerId, scope],
  );
  const detachedTarget = Boolean(
    !explicitPeerId &&
      detachedDrag.active &&
      detachedDrag.source &&
      (detachedDrag.allowSameScope
        ? detachedOwnerTarget("scope", dropData, detachedDrag.source)
        : appCardTarget("scope", dropData, detachedDrag.source)),
  );
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: targetId,
    data: dropData,
  });

  const sectionNodeRef = useRef<HTMLElement | null>(null);
  const unregisterRef = useRef<(() => void) | null>(null);
  const dropDataRef = useRef(dropData);
  dropDataRef.current = dropData;

  useEffect(() => {
    const el = sectionNodeRef.current;
    unregisterRef.current?.();
    unregisterRef.current = null;
    if (el) {
      unregisterRef.current = detachedAppDragStore.registerTarget({
        targetId,
        data: dropData,
        element: el,
        onDropCallback: dropData.onAppCardDrop,
      });
    }
    return () => {
      unregisterRef.current?.();
      unregisterRef.current = null;
    };
  }, [targetId, dropData]);

  const mergedDropRef = useCallback(
    (node: HTMLElement | null) => {
      sectionNodeRef.current = node;
      setDropRef(node);
      unregisterRef.current?.();
      unregisterRef.current = null;
      if (node) {
        unregisterRef.current = detachedAppDragStore.registerTarget({
          targetId,
          data: dropDataRef.current,
          element: node,
          onDropCallback: dropDataRef.current.onAppCardDrop,
        });
      }
    },
    [setDropRef, targetId],
  );

  // Avoid painting empty headless drop boxes for card/detached drags when the owner header already carries the drop target.
  if (items.length === 0 && !(isDraggingForeignApp && !isAppCardDrag(dragData))) return null;

  const expanded = defaultAppsSectionExpanded(items.length, userExpanded);
  const openTargetApp = (targetWorkspaceId: string, appId: string) => {
    if (onOpenApp) onOpenApp(targetWorkspaceId, appId);
    else workspaceAppsSelectionStore.openApp(targetWorkspaceId, appId, explicitPeerId);
  };

  const handleRowClick = async (item: ScopedAppRowItem) => {
    if (item.activeInstance) {
      openTargetApp(item.activeInstance.workspace_id || workspaceId, item.activeInstance.app_id);
      return;
    }
    const slug = item.savedApp?.slug ?? item.slug;
    if (!slug || launchingSlug === slug) return;
    setLaunchingSlug(slug);
    try {
      const launched = await launchWorkspaceApp(slug, scope, workspaceId, explicitPeerId);
      openTargetApp(launched.workspace_id || workspaceId, launched.app_id);
    } catch (error) {
      const conflict = parseAppAlreadyRunningError(error);
      if (conflict) {
        await refreshAllApps(explicitPeerId);
        openTargetApp(workspaceId, conflict.app_id);
      }
    } finally {
      setLaunchingSlug((current) => (current === slug ? null : current));
    }
  };

  const toggleExpanded = () => {
    const next = !expanded;
    setUserExpanded(next);
    persistScopedAppsDisclosure(storageScopeKey, next);
  };

  const runningSortIds = items
    .filter((item): item is ScopedAppRowItem & { activeInstance: ActiveAppInstance } => item.activeInstance !== null)
    .map((item) => `${APP_PREFIX}${item.activeInstance.app_id}`);

  const dropHighlight = isDraggingForeignApp && isOver;
  const appCardTargetAttr =
    isAppCardDrag(dragData) && isDraggingForeignApp
      ? isOver
        ? "over"
        : "ready"
      : detachedTarget
        ? detachedDrag.overTargetId === targetId
          ? "over"
          : "ready"
        : undefined;

  return (
    <section
      ref={mergedDropRef}
      aria-label={sectionLabel}
      data-testid={testId}
      data-app-scope={scopeKey}
      data-drop-over={dropHighlight ? "true" : undefined}
      data-app-card-target={appCardTargetAttr}
      data-app-card-scope={appCardTargetAttr ? "" : undefined}
      className={`sidebar-team-section scoped-apps-section min-w-0${isDraggingForeignApp || detachedTarget ? " is-drop-ready" : ""}${dropHighlight ? " is-drop-over" : ""}`}
    >
      {items.length > 0 && (
        <SidebarSectionHeader
          kind="apps"
          count={items.length}
          expanded={expanded}
          aria-controls={listId}
          touchMode={touchMode}
          data-testid="apps-collapse-toggle"
          onClick={toggleExpanded}
        />
      )}
      {items.length > 0 && (
        <ul
          id={listId}
          aria-label={sectionLabel}
          hidden={!expanded}
          className="sidebar-team-member-list scoped-apps-list min-w-0"
        >
          <SortableContext items={runningSortIds} strategy={verticalListSortingStrategy}>
            {items.map((item) => {
              const isSelected = Boolean(
                item.activeInstance
                && selection.activeAppId === item.activeInstance.app_id
                && (selection.activeAppPeerId ?? null) === explicitPeerId,
              );
              const launching = Boolean(!item.running && item.slug && launchingSlug === item.slug);
              const rowContent = (
                <ScopedAppRow
                  item={item}
                  workspaceId={workspaceId}
                  peerId={explicitPeerId}
                  isSelected={isSelected}
                  launching={launching}
                  touchMode={touchMode}
                  onActivate={() => void handleRowClick(item)}
                />
              );

              if (!item.activeInstance) {
                return <li key={item.key}>{rowContent}</li>;
              }

              return (
                <li key={item.key}>
                  <SortableRow
                    id={`${APP_PREFIX}${item.activeInstance.app_id}`}
                    data={{
                      group: "app",
                      groupKey: storageScopeKey,
                      workspaceId: item.activeInstance.workspace_id || workspaceId,
                      ...(explicitPeerId ? { peerId: explicitPeerId } : {}),
                      controllerTabId: null,
                      appScope: scope,
                    }}
                  >
                    {rowContent}
                  </SortableRow>
                </li>
              );
            })}
          </SortableContext>
        </ul>
      )}
      {items.length === 0 && isDraggingForeignApp && !isAppCardDrag(dragData) && (
        <div data-testid="scoped-apps-drop-zone" className="workspace-apps-owner-drop-hint">
          {scope.kind === "team" ? "Drop to assign to team" : "Drop to move to General"}
        </div>
      )}
    </section>
  );
}

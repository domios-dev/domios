import { useRef, useState } from "react";
import { ExternalLink, EyeOff } from "lucide-react";
import { usePaneHint } from "./noRoomPanesStore";
import { reducedMotion } from "../../lib/appearanceMotion";
import { appActivityKey } from "../../lib/surfaceActivity";
import { useInflowPass } from "../../lib/useInflowPass";
import {
  normalizeAppPeerId,
  resolveAppScope,
  shouldBreatheDot,
  useWorkspaceAppsPending,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { pickUiFontScaleValue } from "../../lib/uiFontScale";
import { DropdownMenu } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { ActiveTabPill } from "../Sidebar/ActiveTabPill";
import { APP_PREFIX, SortableRow } from "../Sidebar/sortable";
import { isLiveTranscriptApp } from "../Terminal/liveTranscriptBridge";
import { useLiveTranscriptHost } from "../Terminal/useLiveTranscriptPanel";
import { AppIcon } from "./appIcons";
import { buildRunningAppMenuItems, stopSidebarMenuEvent } from "./sidebarAppMenu";
import { workspaceAppWindowStore, useWorkspaceAppWindowMode, useWorkspaceAppWindowState } from "./workspaceAppWindowStore";
import { appSurface, surfaceKey, type SurfaceWindowState } from "./surfaceWindowModel";
import { splitKeys } from "./splitTreeModel";
import { t } from "../../i18n";
import "./appWindowMotion.css";
import "./workspaceApps.css";
import "./scopedAppsSidebar.css";

export interface WorkspaceAppAttachmentRowProps {
  app: ActiveAppInstance;
  workspaceId: string;
  peerId?: string | null;
  isActive: boolean;
  insetPx: number;
  touchMode?: boolean;
  uiFontScale?: number;
  sortable?: boolean;
  onOpen: (workspaceId: string, appId: string) => void;
  onClose: (appId: string) => void;
}

export function WorkspaceAppAttachmentRow({
  app,
  workspaceId,
  peerId,
  isActive,
  insetPx,
  touchMode = false,
  uiFontScale,
  sortable = true,
  onOpen,
  onClose,
}: WorkspaceAppAttachmentRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const windowMode = useWorkspaceAppWindowMode(app.app_id);
  // A chip lights for its app wherever the app is on screen: the main view, a split or docked pane, or a window.
  const windows = useWorkspaceAppWindowState();
  const onScreen = isActive || appOnScreen(windows, app.app_id);
  const pending = useWorkspaceAppsPending();
  const stopping = pending.stoppingAppIds.has(app.app_id);
  const rowState = stopping ? "stopping" : "running";
  const breathing = shouldBreatheDot(rowState, reducedMotion());
  const explicitPeerId = normalizeAppPeerId(peerId);
  const isDetached = !explicitPeerId && windowMode === "detached";
  const { state: paneHidden, hint: paneHint } = usePaneHint(app.app_id);
  const inlineGlyph = touchMode || isActive;
  const tabText = pickUiFontScaleValue(uiFontScale, ["text-[10px]", "text-[10.5px]", "text-xs", "text-sm"]);
  const resolvedScope = resolveAppScope(app);
  const controllerTabId = resolvedScope.kind === "tab" ? resolvedScope.tab_id : app.controller_tab_id;
  const effectiveScope = controllerTabId ? { kind: "tab" as const, tab_id: controllerTabId } : resolvedScope;
  const transcript = useLiveTranscriptHost();
  const isLiveTranscript = isLiveTranscriptApp(app);
  const liveIndicator =
    isLiveTranscript && controllerTabId
      ? (transcript?.indicatorState?.(controllerTabId) ??
        (transcript?.locked && transcript.ownerId === controllerTabId ? "listening" : "off"))
      : "off";
  // A surface-backed app hears its surface tab's calls; any other app hears calls into the app itself.
  const inflow = useInflowPass(app.source.kind === "surface" && app.source.tab_id ? app.source.tab_id : appActivityKey(app.app_id));
  const menuItems = buildRunningAppMenuItems({
    app,
    workspaceId: app.workspace_id || workspaceId,
    scope: effectiveScope,
    peerId: explicitPeerId,
    stopping,
    onStop: onClose,
  });

  const row = (
    <div
      ref={rowRef}
      data-testid="workspace-app-attachment-row"
      data-app-id={app.app_id}
      data-variant="attachment"
      data-state={rowState}
      data-inflow={inflow}
      data-detached={isDetached ? "true" : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      data-pane-hidden={paneHidden ?? undefined}
      aria-description={isDetached ? t("Open in its own window") : undefined}
      style={{ paddingLeft: insetPx }}
      className={`sidebar-tab sidebar-tab--attachment workspace-app-attachment-row group flex items-center justify-between cursor-pointer transition-colors relative ${
        touchMode ? "sidebar-tab-touch is-touch min-h-9 pr-2 py-1" : "min-h-7 pr-4 py-0.5"
      } ${onScreen ? "is-active text-[var(--ct-fg)]" : "sidebar-tab-dimmed"}${menuOpen ? " is-menu-open" : ""}`}
    >
      {onScreen && <ActiveTabPill />}
      <button
        type="button"
        aria-current={isActive ? "page" : undefined}
        aria-pressed={onScreen}
        aria-label={stopping ? t("{title}, stopping", { title: app.title }) : app.title}
        aria-busy={stopping ? "true" : undefined}
        aria-description={isDetached ? t("Open in its own window") : paneHint}
        title={isDetached ? undefined : paneHint ? `${app.title} (${paneHint})` : app.title}
        onClick={() => {
          if (stopping) return;
          // A detached window is closed from its own chrome; the chip only refocuses it.
          if (onScreen && windowMode !== "detached") dismissAppView(app.app_id, explicitPeerId);
          else onOpen(app.workspace_id || workspaceId, app.app_id);
        }}
        className={`sidebar-tab-activation flex flex-1 items-center min-w-0 relative z-[1] border-0 bg-transparent p-0 text-left text-inherit font-inherit cursor-pointer ${
          touchMode ? "gap-2.5" : "gap-2"
        }`}
      >
        <div className={`sidebar-tab-body flex-1 min-w-0 ${touchMode ? "gap-x-2.5" : "gap-x-2"}`}>
          <span
            data-testid="tab-tab-icon"
            className="sidebar-tab-body__icon scoped-app-icon-tile relative leading-none text-[var(--ct-muted-fg)]"
          >
            <AppIcon icon={app.icon} size={touchMode ? 13 : 11} />
          </span>
          <span className="sidebar-tab-body__title flex min-w-0 items-center gap-1.5">
            <span
              className={`${tabText} block truncate min-w-0 ${
                isActive ? "text-[var(--ct-fg)] font-semibold" : "text-[var(--ct-muted-fg)]"
              }`}
            >
              {app.title}
            </span>
            {paneHint && <EyeOff size={11} strokeWidth={1.8} className="scoped-app-pane-hidden" aria-hidden="true" />}
            {stopping ? (
              <span className="scoped-app-running" data-testid="scoped-app-running" data-state="stopping">
                <span
                  className="scoped-app-running-dot"
                  data-testid="scoped-app-running-dot"
                  data-breathing={breathing ? "true" : undefined}
                  aria-hidden="true"
                />
                <span>stopping</span>
              </span>
            ) : liveIndicator !== "off" && (
              <span
                className="workspace-app-attachment-live-dot"
                data-testid="live-transcript-row-dot"
                data-live={liveIndicator === "listening" ? "true" : "false"}
                aria-hidden="true"
              />
            )}
          </span>
        </div>
      </button>
      {!inlineGlyph && (
        <span
          className="workspace-app-detached-glyph is-attachment-overlay"
          data-testid="workspace-app-detached-glyph"
          data-visible={isDetached ? "true" : "false"}
          aria-hidden="true"
        >
          <ExternalLink size={12} strokeWidth={1.8} />
        </span>
      )}
      <div
        className={
          touchMode
            ? "workspace-app-attachment-menu is-touch relative z-[2] shrink-0 flex items-center gap-1"
            : `sidebar-tab-kebab workspace-app-attachment-menu${inlineGlyph ? " gap-1" : ""}`
        }
        onMouseDown={stopSidebarMenuEvent}
        onTouchStart={stopSidebarMenuEvent}
        onClick={stopSidebarMenuEvent}
      >
        {inlineGlyph && (
          <span
            className="workspace-app-detached-glyph is-inline"
            data-testid="workspace-app-detached-glyph"
            data-visible={isDetached ? "true" : "false"}
            aria-hidden="true"
          >
            <ExternalLink size={12} strokeWidth={1.8} />
          </span>
        )}
        <DropdownMenu
          items={menuItems}
          menuLabel={t("App actions for {title}", { title: app.title })}
          placement="bottom-end"
          contextMenuTargetRef={rowRef}
          onOpenChange={setMenuOpen}
          trigger={
            <RowMenuButton
              label={t("App actions for {title}", { title: app.title })}
              title="App actions"
              touchMode={touchMode}
            />
          }
        />
      </div>
    </div>
  );

  if (!sortable) return row;

  return (
    <SortableRow
      id={`${APP_PREFIX}${app.app_id}`}
      data={{
        group: "app",
        groupKey: explicitPeerId ? `${explicitPeerId}:tab:${controllerTabId ?? ""}` : `tab:${controllerTabId ?? ""}`,
        workspaceId: app.workspace_id || workspaceId,
        ...(explicitPeerId ? { peerId: explicitPeerId } : {}),
        controllerTabId,
        appScope: effectiveScope,
        appRowKind: "running",
        appTitle: app.title,
        appIcon: app.icon ?? null,
        appSource: app.source,
        appDragSource: {
          kind: "running",
          appId: app.app_id,
          slug: app.slug ?? null,
          title: app.title,
          icon: app.icon ?? null,
          source: app.source,
          scope: effectiveScope,
          workspaceId: app.workspace_id || workspaceId,
          peerId: explicitPeerId,
          bundledByTeam: app.bundled_by_team ?? null,
          installedInSourceScope: false,
        },
      }}
    >
      {row}
    </SortableRow>
  );
}

/** Closes an app's panel the way the panel's own Close does, leaving the backend app running. */
function dismissAppView(appId: string, peerId: string | null): void {
  workspaceAppWindowStore.removeApp(appId);
  workspaceAppsSelectionStore.closeApp(appId, peerId);
}

/** Whether an app shows outside the main view: in a split pane, a visible docked pane, a floating or own window. */
export function appOnScreen(state: SurfaceWindowState, appId: string): boolean {
  const key = surfaceKey(appSurface(appId));
  const entry = state.entries[key];
  if (entry?.mode === "floating" || entry?.mode === "detached") return true;
  if (splitKeys(state.zones.split).includes(key)) return true;
  return Object.entries(state.zones).some(([zone, value]) => zone !== "split" && "order" in value
    && value.order.includes(key) && !value.hidden.includes(key));
}

import { useRef, useState } from "react";
import { resolveAppScope, type ActiveAppInstance } from "../../lib/workspaceApps";
import { pickUiFontScaleValue } from "../../lib/uiFontScale";
import { DropdownMenu } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { ActiveTabPill } from "../Sidebar/ActiveTabPill";
import { APP_PREFIX, SortableRow } from "../Sidebar/sortable";
import { AppIcon } from "./appIcons";
import { buildRunningAppMenuItems, stopSidebarMenuEvent } from "./sidebarAppMenu";
import "./workspaceApps.css";

export interface WorkspaceAppAttachmentRowProps {
  app: ActiveAppInstance;
  workspaceId: string;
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
  const tabText = pickUiFontScaleValue(uiFontScale, ["text-[10px]", "text-[10.5px]", "text-xs", "text-sm"]);
  const resolvedScope = resolveAppScope(app);
  const controllerTabId = resolvedScope.kind === "tab" ? resolvedScope.tab_id : app.controller_tab_id;
  const menuItems = buildRunningAppMenuItems({
    app,
    workspaceId: app.workspace_id || workspaceId,
    onStop: onClose,
  });

  const row = (
    <div
      ref={rowRef}
      data-testid="workspace-app-attachment-row"
      data-app-id={app.app_id}
      data-variant="attachment"
      data-menu-open={menuOpen ? "true" : undefined}
      style={{ paddingLeft: insetPx }}
      className={`sidebar-tab sidebar-tab--attachment workspace-app-attachment-row group flex items-center justify-between cursor-pointer transition-colors relative ${
        touchMode ? "sidebar-tab-touch is-touch min-h-9 pr-2 py-1" : "min-h-7 pr-4 py-0.5"
      } ${isActive ? "is-active text-[var(--ct-fg)]" : "sidebar-tab-dimmed"}${menuOpen ? " is-menu-open" : ""}`}
    >
      {isActive && <ActiveTabPill />}
      <button
        type="button"
        aria-current={isActive ? "page" : undefined}
        aria-label={app.title}
        title={app.title}
        onClick={() => onOpen(app.workspace_id || workspaceId, app.app_id)}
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
          </span>
        </div>
      </button>
      <div
        className={
          touchMode
            ? "workspace-app-attachment-menu is-touch relative z-[2] shrink-0 flex items-center"
            : "sidebar-tab-kebab workspace-app-attachment-menu"
        }
        onMouseDown={stopSidebarMenuEvent}
        onTouchStart={stopSidebarMenuEvent}
        onClick={stopSidebarMenuEvent}
      >
        <DropdownMenu
          items={menuItems}
          menuLabel={`App actions for ${app.title}`}
          placement="bottom-end"
          contextMenuTargetRef={rowRef}
          onOpenChange={setMenuOpen}
          trigger={
            <RowMenuButton
              label={`App actions for ${app.title}`}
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
        groupKey: `tab:${controllerTabId ?? ""}`,
        workspaceId: app.workspace_id || workspaceId,
        controllerTabId,
        appScope: controllerTabId ? { kind: "tab", tab_id: controllerTabId } : resolvedScope,
      }}
    >
      {row}
    </SortableRow>
  );
}

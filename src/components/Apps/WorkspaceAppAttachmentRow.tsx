import { X } from "lucide-react";
import { resolveAppScope, type ActiveAppInstance } from "../../lib/workspaceApps";
import { pickUiFontScaleValue } from "../../lib/uiFontScale";
import { ActiveTabPill } from "../Sidebar/ActiveTabPill";
import { APP_PREFIX, SortableRow } from "../Sidebar/sortable";
import { AppIcon } from "./appIcons";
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
  const tabText = pickUiFontScaleValue(uiFontScale, ["text-[10px]", "text-[10.5px]", "text-xs", "text-sm"]);
  const resolvedScope = resolveAppScope(app);
  const controllerTabId = resolvedScope.kind === "tab" ? resolvedScope.tab_id : app.controller_tab_id;

  const row = (
    <div
      data-testid="workspace-app-attachment-row"
      data-app-id={app.app_id}
      data-variant="attachment"
      style={{ paddingLeft: insetPx }}
      className={`sidebar-tab sidebar-tab--attachment workspace-app-attachment-row group flex items-center justify-between cursor-pointer transition-colors relative ${
        touchMode ? "sidebar-tab-touch is-touch min-h-9 pr-2 py-1" : "min-h-7 pr-3 py-0.5"
      } ${isActive ? "is-active text-[var(--ct-fg)]" : "sidebar-tab-dimmed"}`}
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
      <button
        type="button"
        className="workspace-app-sidebar-close relative z-[1]"
        aria-label={`Close app ${app.title}`}
        title={`Close ${app.title}`}
        onClick={(event) => {
          event.stopPropagation();
          onClose(app.app_id);
        }}
      >
        <X size={12} strokeWidth={2} aria-hidden="true" />
      </button>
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

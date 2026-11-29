import { X } from "lucide-react";
import {
  useWorkspaceApps,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
} from "../../lib/workspaceApps";
import { AppIcon, controllerTabLabel } from "./appIcons";
import "./workspaceApps.css";

interface WorkspaceAppsSidebarListProps {
  workspaceId: string;
  touchMode?: boolean;
  onOpenApp?: (workspaceId: string, appId: string) => void;
  tabTitles?: Readonly<Record<string, string | undefined>>;
}

export function WorkspaceAppsSidebarList({
  workspaceId,
  touchMode = false,
  onOpenApp,
  tabTitles,
}: WorkspaceAppsSidebarListProps) {
  const { active, close } = useWorkspaceApps(workspaceId);
  const selection = useWorkspaceAppsSelection();

  if (active.length === 0) return null;

  return (
    <div
      data-testid="workspace-apps-sidebar-list"
      data-workspace-id={workspaceId}
      className="workspace-apps-sidebar-list"
    >
      {active.map((app) => {
        const isActive = selection.activeAppId === app.app_id;
        const boundLabel = controllerTabLabel(app, tabTitles);
        const controllerText = boundLabel ? `Bound: ${boundLabel}` : "Owner";
        const open = () => {
          if (onOpenApp) onOpenApp(workspaceId, app.app_id);
          else workspaceAppsSelectionStore.openApp(workspaceId, app.app_id);
        };
        return (
          <div
            key={app.app_id}
            data-testid="workspace-app-sidebar-row"
            data-app-id={app.app_id}
            className={`workspace-app-sidebar-row${isActive ? " is-active" : ""}${touchMode ? " is-touch" : ""}`}
          >
            <button
              type="button"
              className="workspace-app-sidebar-main"
              aria-current={isActive ? "page" : undefined}
              aria-label={`${app.title}, ${controllerText}`}
              title={`${app.title} (${controllerText})`}
              onClick={open}
            >
              <AppIcon icon={app.icon} size={touchMode ? 15 : 13} />
              <span className="workspace-app-sidebar-title">{app.title}</span>
              <span className={`workspace-app-controller-pill${boundLabel ? " is-bound" : ""}`}>
                {boundLabel && <span className="workspace-app-live-dot" aria-hidden="true" />}
                <span className="workspace-app-controller-pill-text">{controllerText}</span>
              </span>
            </button>
            <button
              type="button"
              className="workspace-app-sidebar-close"
              aria-label={`Close app ${app.title}`}
              title={`Close ${app.title}`}
              onClick={(event) => {
                event.stopPropagation();
                void close(app.app_id).catch(() => undefined);
              }}
            >
              <X size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

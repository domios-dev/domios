import { useMemo } from "react";
import { useDndContext, useDroppable } from "@dnd-kit/core";
import { X } from "lucide-react";
import {
  applyWorkspaceAppOrder,
  partitionWorkspaceAppsByController,
  useWorkspaceApps,
  useWorkspaceAppsOrder,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
} from "../../lib/workspaceApps";
import {
  APP_OWNER_DROP_PREFIX,
  APP_PREFIX,
  SortableContext,
  SortableRow,
  type SortableGroupData,
  verticalListSortingStrategy,
} from "../Sidebar/sortable";
import { AppIcon } from "./appIcons";
import "./workspaceApps.css";

interface WorkspaceAppsSidebarListProps {
  workspaceId: string;
  workspaceTabIds?: ReadonlySet<string> | readonly string[];
  touchMode?: boolean;
  onOpenApp?: (workspaceId: string, appId: string) => void;
}

export function WorkspaceAppsSidebarList({
  workspaceId,
  workspaceTabIds,
  touchMode = false,
  onOpenApp,
}: WorkspaceAppsSidebarListProps) {
  const { active, close } = useWorkspaceApps(workspaceId);
  const appOrder = useWorkspaceAppsOrder(workspaceId);
  const selection = useWorkspaceAppsSelection();

  const ownerApps = useMemo(() => {
    const { ownerApps: unbound } = partitionWorkspaceAppsByController(active, workspaceTabIds);
    return applyWorkspaceAppOrder(unbound, appOrder);
  }, [active, workspaceTabIds, appOrder]);

  const { active: activeDrag } = useDndContext();
  const dragData = activeDrag?.data?.current as SortableGroupData | undefined;
  const isDraggingBoundApp = Boolean(
    dragData?.group === "app"
    && dragData.workspaceId === workspaceId
    && dragData.controllerTabId != null,
  );

  const dropData: SortableGroupData = useMemo(
    () => ({
      group: "app-owner-drop",
      groupKey: workspaceId,
      workspaceId,
      controllerTabId: null,
    }),
    [workspaceId],
  );
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: `${APP_OWNER_DROP_PREFIX}${workspaceId}`,
    data: dropData,
  });

  if (ownerApps.length === 0 && !isDraggingBoundApp) return null;

  const sortItems = ownerApps.map((app) => `${APP_PREFIX}${app.app_id}`);

  return (
    <div
      ref={setDropRef}
      data-testid="workspace-apps-sidebar-list"
      data-workspace-id={workspaceId}
      data-drop-over={isDraggingBoundApp && isOver ? "true" : undefined}
      className={`workspace-apps-sidebar-list${isDraggingBoundApp ? " is-drop-ready" : ""}${
        isDraggingBoundApp && isOver ? " is-drop-over" : ""
      }`}
    >
      <SortableContext items={sortItems} strategy={verticalListSortingStrategy}>
        {ownerApps.map((app) => {
          const isActive = selection.activeAppId === app.app_id;
          const open = () => {
            if (onOpenApp) onOpenApp(workspaceId, app.app_id);
            else workspaceAppsSelectionStore.openApp(workspaceId, app.app_id);
          };
          return (
            <SortableRow
              key={app.app_id}
              id={`${APP_PREFIX}${app.app_id}`}
              data={{
                group: "app",
                groupKey: `owner:${workspaceId}`,
                workspaceId,
                controllerTabId: null,
              }}
            >
              <div
                data-testid="workspace-app-sidebar-row"
                data-app-id={app.app_id}
                className={`workspace-app-sidebar-row${isActive ? " is-active" : ""}${touchMode ? " is-touch" : ""}`}
              >
                <button
                  type="button"
                  className="workspace-app-sidebar-main"
                  aria-current={isActive ? "page" : undefined}
                  aria-label={app.title}
                  title={app.title}
                  onClick={open}
                >
                  <AppIcon icon={app.icon} size={touchMode ? 15 : 13} />
                  <span className="workspace-app-sidebar-title">{app.title}</span>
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
            </SortableRow>
          );
        })}
      </SortableContext>
      {ownerApps.length === 0 && isDraggingBoundApp && (
        <div
          data-testid="workspace-apps-owner-drop-zone"
          className="workspace-apps-owner-drop-hint"
        >
          Drop to unbind
        </div>
      )}
    </div>
  );
}

import { useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useDraggable } from "@dnd-kit/core";
import { markAppCardArrival } from "./useAppCardDropAnimation";
import { bindWorkspaceApp, installWorkspaceApp, launchWorkspaceApp, uninstallWorkspaceApp, workspaceAppsSelectionStore, type AppScope } from "../../lib/workspaceApps";
import { appCardDropError, resolveAppCardDrop, type AppCardSource, type AppCardDragData } from "./appCardDropModel";
import "./appCardDrag.css";

interface AppDragCardProps {
  source: AppCardSource;
  workspaceId: string;
  testId: string;
  onError: (message: string | null) => void;
  children: ReactNode;
}

function useAppCardDrag({ source, workspaceId, testId, onError }: Omit<AppDragCardProps, "children">) {
  const pending = useRef(false);
  const onDrop = async (scope: AppScope, targetWorkspaceId?: string, onSuccess?: () => void) => {
    if (pending.current) return;
    const action = resolveAppCardDrop(source, scope);
    if (action.kind === "noop") return;
    pending.current = true;
    onError(null);
    let installed = false;
    try {
      if (action.kind === "install-launch") {
        await installWorkspaceApp(action.slug, scope);
        installed = true;
      }
      const app = action.kind === "bind"
        ? await bindWorkspaceApp(action.appId, scope.kind === "tab" ? scope.tab_id : null, scope)
        : await launchWorkspaceApp(action.slug, scope, targetWorkspaceId || workspaceId);
      flushSync(() => {
        onSuccess?.();
        workspaceAppsSelectionStore.openApp(app.workspace_id || targetWorkspaceId || workspaceId, app.app_id);
      });
      markAppCardArrival(app.app_id);
    } catch {
      if (installed && action.kind === "install-launch") {
        try { await uninstallWorkspaceApp(action.slug, scope); } catch { onError(appCardDropError(source, true)); return; }
      }
      onError(appCardDropError(source));
    } finally {
      pending.current = false;
    }
  };
  const data: AppCardDragData = { group: "app-card", source, onDrop };
  const id = `app-card:${testId}`;
  return { ...useDraggable({ id, data }), id };
}

export function AppDragCard({ children, ...props }: AppDragCardProps) {
  const { setNodeRef, listeners, attributes, isDragging, id } = useAppCardDrag(props);
  const { testId } = props;
  return <article ref={setNodeRef} data-testid={testId} data-dnd-id={id} data-card-dragging={isDragging || undefined}
    className="workspace-app-card workspace-app-drag-card" {...attributes} {...listeners}
    onMouseDown={event => {
      if (event.target instanceof Element && event.target.closest("button, input, textarea, select, [contenteditable]")) return;
      listeners?.onMouseDown?.(event);
    }}
    onTouchStart={event => {
      if (event.target instanceof Element && event.target.closest("button, input, textarea, select, [contenteditable]")) return;
      listeners?.onTouchStart?.(event);
    }}
    onKeyDown={event => { if (event.target === event.currentTarget) listeners?.onKeyDown?.(event); }}>
    {children}
  </article>;
}

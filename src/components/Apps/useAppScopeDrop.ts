import { useDndContext, useDroppable } from "@dnd-kit/core";
import { appScopeKey, type AppScope } from "../../lib/workspaceApps";
import { isAppCardDrag } from "./appCardDropModel";
import "./appCardDrag.css";

export function useAppScopeDrop(scope: AppScope, workspaceId: string, disabled = false, onAppCardDrop?: () => void) {
  const { active } = useDndContext();
  const ready = !disabled && isAppCardDrag(active?.data.current);
  const { setNodeRef, isOver } = useDroppable({
    id: `app-card-scope:${appScopeKey(scope)}`,
    data: { group: "app-scope-drop", targetScope: scope, workspaceId, onAppCardDrop },
    disabled: !ready,
  });
  return { ref: setNodeRef, "data-app-card-target": ready ? (isOver ? "over" : "ready") : undefined };
}

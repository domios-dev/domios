import { useDndContext, useDroppable } from "@dnd-kit/core";
import { appScopeKey, type AppScope } from "../../lib/workspaceApps";
import { appCardTarget, isAppCardDrag } from "./appCardDropModel";
import "./appCardDrag.css";

export function useAppScopeDrop(scope: AppScope, workspaceId: string, disabled = false, onAppCardDrop?: () => void) {
  const { active } = useDndContext();
  const card = active?.data.current;
  const ready = !disabled && isAppCardDrag(card) && Boolean(appCardTarget("scope", {
    group: "app-scope-drop", groupKey: appScopeKey(scope), targetScope: scope,
  }, card.source));
  const { setNodeRef, isOver } = useDroppable({
    id: `app-card-scope:${appScopeKey(scope)}`,
    data: { group: "app-scope-drop", targetScope: scope, workspaceId, onAppCardDrop },
    disabled: !ready,
  });
  return { ref: setNodeRef, "data-app-card-target": ready ? (isOver ? "over" : "ready") : undefined };
}

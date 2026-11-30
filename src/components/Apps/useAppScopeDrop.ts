import { useCallback, useEffect, useMemo, useRef } from "react";
import { useDndContext, useDroppable } from "@dnd-kit/core";
import { appScopeKey, type AppScope } from "../../lib/workspaceApps";
import type { SortableGroupData } from "../Sidebar/sidebarReorderModel";
import { appCardTarget, isAppCardDrag } from "./appCardDropModel";
import { detachedAppDragStore, detachedOwnerTarget, useDetachedAppDrag } from "./detachedAppDragStore";
import "./appCardDrag.css";

export function useAppScopeDrop(scope: AppScope, workspaceId: string, disabled = false, onAppCardDrop?: () => void) {
  const { active } = useDndContext();
  const detachedDrag = useDetachedAppDrag();
  const card = active?.data.current;
  const scopeKey = appScopeKey(scope);
  const targetId = `app-card-scope:${scopeKey}`;
  const scopeData: SortableGroupData = useMemo(
    () => ({ group: "app-scope-drop", groupKey: scopeKey, targetScope: scope, workspaceId, onAppCardDrop }),
    [scopeKey, scope, workspaceId, onAppCardDrop],
  );
  const ready = !disabled && isAppCardDrag(card) && Boolean(appCardTarget("scope", scopeData, card.source));
  const detachedReady =
    !disabled &&
    detachedDrag.active &&
    Boolean(detachedDrag.source) &&
    Boolean(
      detachedDrag.allowSameScope
        ? detachedOwnerTarget("scope", scopeData, detachedDrag.source ?? undefined)
        : appCardTarget("scope", scopeData, detachedDrag.source ?? undefined),
    );

  const { setNodeRef, isOver } = useDroppable({
    id: targetId,
    data: scopeData,
    disabled: !ready,
  });

  const nodeRef = useRef<HTMLElement | null>(null);
  const unregisterRef = useRef<(() => void) | null>(null);
  const scopeDataRef = useRef(scopeData);
  scopeDataRef.current = scopeData;
  const onDropRef = useRef(onAppCardDrop);
  onDropRef.current = onAppCardDrop;

  useEffect(() => {
    const el = nodeRef.current;
    unregisterRef.current?.();
    unregisterRef.current = null;
    if (!disabled && el) {
      unregisterRef.current = detachedAppDragStore.registerTarget({
        targetId,
        data: scopeData,
        element: el,
        onDropCallback: () => onDropRef.current?.(),
      });
    }
    return () => {
      unregisterRef.current?.();
      unregisterRef.current = null;
    };
  }, [disabled, targetId, scopeData]);

  const mergedRef = useCallback(
    (node: HTMLElement | null) => {
      nodeRef.current = node;
      setNodeRef(node);
      unregisterRef.current?.();
      unregisterRef.current = null;
      if (!disabled && node) {
        unregisterRef.current = detachedAppDragStore.registerTarget({
          targetId,
          data: scopeDataRef.current,
          element: node,
          onDropCallback: () => onDropRef.current?.(),
        });
      }
    },
    [disabled, setNodeRef, targetId],
  );

  const targetState = ready
    ? isOver
      ? "over"
      : "ready"
    : detachedReady
      ? detachedDrag.overTargetId === targetId
        ? "over"
        : "ready"
      : undefined;

  return { ref: mergedRef, "data-app-card-target": targetState, "data-app-card-scope": targetState ? "" : undefined };
}

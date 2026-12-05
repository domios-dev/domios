import { APP_OWNER_DROP_PREFIX, APP_PREFIX, APP_SCOPE_DROP_PREFIX, STOPPED_APP_PREFIX, commitSidebarDrag, rawId, TAB_PREFIX, type ReorderHandlers, type SortableGroupData } from "./sidebarReorderModel";
export { APP_OWNER_DROP_PREFIX, APP_PREFIX, APP_SCOPE_DROP_PREFIX, STOPPED_APP_PREFIX, commitSidebarDrag, rawId, sortByOrder, WS_PREFIX, TAB_PREFIX, TEAM_PREFIX, type ReorderHandlers, type SortableGroupData } from "./sidebarReorderModel";
import { useCallback, useContext, useEffect, useMemo, useRef, type MutableRefObject, type ComponentProps, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { SharedSidebarHandlers, SharedSidebarProvider, SharedSidebarRegistration } from "./sharedSidebarDnd";
import { appCardTarget, isAppCardDrag } from "../Apps/appCardDropModel";
import { isSidebarAppDropTargetAllowed } from "../Apps/sidebarAppDropModel";
import { detachedAppDragStore, detachedOwnerTarget, useDetachedAppDrag } from "../Apps/detachedAppDragStore";
import { appCardKeyboardCoordinates } from "../Apps/appCardKeyboardCoordinates";
import { surfaceDragOverlayStore } from "../Apps/surfaceHostContext";
import {
  type CollisionDetection,
  type DragEndEvent,
  DndContext,
  type Modifier,
  type UniqueIdentifier,
  closestCenter,
  pointerWithin,
  rectIntersection,
  useDndContext,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext as DndSortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { sidebarDropEdge, sidebarDropTarget } from "./sidebarDropGeometry";
import { trackComposerMentionDrop } from "./composerMentionDrop";
import {
  startAppSidebarDragOut,
  appSidebarDragOutStore,
  type AppSidebarDragTracker,
} from "./appSidebarDragOut";
import {
  startTabSidebarDragOut,
  tabSidebarDragOutStore,
  type TabSidebarDragTracker,
} from "./tabSidebarDragOut";
import { SidebarDragPreview } from "./SidebarDragPreview";
import { sortableSensorConfiguration } from "./sortableSensors";
import { ROW_TOUCH_HOLD, trackRowTouch } from "./rowTouchSensor";
export { POINTER_DRAG_ACTIVATION_DISTANCE } from "./sortableSensors";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest('input, textarea, select, [contenteditable], [role="textbox"]') !== null;
}

/** Cocoa WebKit focuses the sortable wrapper around a pressed button and scrolls it into view.
 *  Attach above every SortableRow: dnd-kit ignores a press whose default is already prevented. */
export function keepPressFocusInPlace(event: ReactMouseEvent<HTMLElement>): void {
  if (event.button !== 0 || event.defaultPrevented || isEditableTarget(event.target)) return;
  if (event.target instanceof Element && event.target.closest("[data-dnd-group]")) event.preventDefault();
}

/** A single draggable/sortable row. Drag listeners ride the wrapper, so the
 *  whole row is the handle; the pointer activation distance keeps a plain
 *  click (tab/workspace activation) from starting a drag. */
export function SortableRow({
  id,
  data,
  disabled,
  hidden,
  layoutStyle,
  children,
}: {
  id: string;
  data: SortableGroupData;
  disabled?: boolean;
  hidden?: boolean;
  layoutStyle?: CSSProperties;
  children: ReactNode;
}) {
  const { active, over } = useDndContext();
  const detachedDrag = useDetachedAppDrag();
  const card = active?.data.current;
  const cardDrag = isAppCardDrag(card);
  const activeSortData = card as SortableGroupData | undefined;
  const samePeerAppDrag = Boolean(
    active &&
      !cardDrag &&
      (activeSortData?.group === "app"
        || String(active.id).startsWith(APP_PREFIX)
        || String(active.id).startsWith(STOPPED_APP_PREFIX)) &&
      (activeSortData?.peerId ?? null) === (data.peerId ?? null),
  );
  const { setNodeRef, attributes, listeners, isDragging, items } =
    useSortable({ id, data, disabled: { draggable: disabled || hidden, droppable: hidden || (disabled && !cardDrag && !samePeerAppDrag) } });
  const cardTarget = cardDrag && Boolean(appCardTarget(id, data, cardDrag ? card.source : undefined, { peerId: cardDrag ? card.peerId : undefined }));
  const detachedTarget =
    !hidden &&
    !data.peerId &&
    detachedDrag.active &&
    Boolean(detachedDrag.source) &&
    Boolean(
      detachedDrag.allowSameScope
        ? detachedOwnerTarget(id, data, detachedDrag.source ?? undefined)
        : appCardTarget(id, data, detachedDrag.source ?? undefined),
    );

  const nodeRef = useRef<HTMLDivElement | null>(null);
  const unregisterRef = useRef<(() => void) | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const canAcceptDetached = !hidden && !data.peerId && Boolean(detachedOwnerTarget(id, data));

  useEffect(() => {
    const el = nodeRef.current;
    unregisterRef.current?.();
    unregisterRef.current = null;
    if (canAcceptDetached && el) {
      unregisterRef.current = detachedAppDragStore.registerTarget({
        targetId: id,
        data,
        element: el,
      });
    }
    return () => {
      unregisterRef.current?.();
      unregisterRef.current = null;
    };
  }, [canAcceptDetached, id, data]);

  const mergedRef = useCallback(
    (node: HTMLDivElement | null) => {
      nodeRef.current = node;
      setNodeRef(node);
      unregisterRef.current?.();
      unregisterRef.current = null;
      if (canAcceptDetached && node) {
        unregisterRef.current = detachedAppDragStore.registerTarget({
          targetId: id,
          data: dataRef.current,
          element: node,
        });
      }
    },
    [canAcceptDetached, id, setNodeRef],
  );
  const activeData = active?.data?.current as SortableGroupData | undefined;
  const edge = !cardDrag && active && over?.id === id
    ? sidebarDropEdge(items.map(String), String(active.id), id) : null;
  const isAppDropTarget = Boolean(
    active
    && over?.id === id
    && (activeData?.group === "app"
      || String(active.id).startsWith(APP_PREFIX)
      || String(active.id).startsWith(STOPPED_APP_PREFIX))
    && (activeData?.peerId ?? null) === (data.peerId ?? null)
    && (
      (id.startsWith(TAB_PREFIX)
        && data.canBindApp !== false
        && isSidebarAppDropTargetAllowed({
          activeScope: activeData?.appScope,
          activePeerId: activeData?.peerId,
          activeSource: activeData?.appSource,
          targetScope: { kind: "tab", tab_id: data.bindTabId ?? rawId(id) },
          targetPeerId: data.peerId,
        }))
      || (data.group === "app"
        && activeData?.groupKey !== data.groupKey
        && isSidebarAppDropTargetAllowed({
          activeScope: activeData?.appScope,
          activePeerId: activeData?.peerId,
          activeSource: activeData?.appSource,
          targetScope: data.appScope ?? (data.controllerTabId ? { kind: "tab", tab_id: data.controllerTabId } : undefined),
          targetPeerId: data.peerId,
        }))
    ),
  );
  const appCardTargetAttr = cardTarget
    ? over?.id === id
      ? "over"
      : "ready"
    : detachedTarget
      ? detachedDrag.overTargetId === id
        ? "over"
        : "ready"
      : undefined;
  return (
    <div
      ref={mergedRef}
      hidden={hidden}
      data-dnd-id={id}
      data-dnd-group={`${data.group}:${data.groupKey}`}
      data-dnd-dragging={isDragging ? "true" : undefined}
      data-dnd-disabled={disabled ? "true" : undefined}
      data-dnd-app-drop-target={isAppDropTarget ? "true" : undefined}
      data-app-card-target={appCardTargetAttr}
      style={{
        ...layoutStyle,
        touchAction: "auto",
        position: "relative",
        opacity: isDragging ? 0.35 : undefined,
      }}
      {...attributes}
      aria-disabled={undefined}
      {...listeners}
      onMouseDown={(event) => {
        if (isEditableTarget(event.target)) return;
        listeners?.onMouseDown?.(event);
      }}
      onTouchStart={(event) => {
        if (isEditableTarget(event.target)) return;
        // A pinned row has no drag sensor; without an enclosing draggable it tracks its own long press.
        if (disabled && event.touches.length === 1 && !event.currentTarget.parentElement?.closest("[data-dnd-group]:not([data-dnd-disabled])")) {
          trackRowTouch(event.nativeEvent, ROW_TOUCH_HOLD, null);
        }
        listeners?.onTouchStart?.(event);
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        listeners?.onKeyDown?.(event);
      }}
    >
      {children}
      {edge && <div aria-hidden="true" data-dnd-indicator={edge} style={{
        position: "absolute", left: 0, right: 0, [edge]: 0, height: 2,
        background: "var(--ct-accent)", pointerEvents: "none", zIndex: 1,
      }} />}
    </div>
  );
}

// Sensor options are compared by identity; fresh objects would hand every sortable row a new context each render.
const MOUSE_SENSOR = sortableSensorConfiguration("mouse");
const TOUCH_SENSOR = sortableSensorConfiguration("touch");
const KEYBOARD_OPTIONS = { ...MOUSE_SENSOR.keyboard.options, coordinateGetter: appCardKeyboardCoordinates };

/** Wraps the sidebar's sortable region in one DndContext. A drag is committed
 *  only within its own group (see SortableGroupData). */
export function SidebarDnd({
  handlers,
  children,
}: {
  handlers: ReorderHandlers;
  children: ReactNode;
}) {
  const shared = useContext(SharedSidebarHandlers);
  const local = useRef<ReorderHandlers | null>(handlers);
  local.current = handlers;
  if (shared) return <SharedSidebarRegistration handlers={handlers}>{children}</SharedSidebarRegistration>;
  return <SidebarDndRuntime handlersRef={local}>{children}</SidebarDndRuntime>;
}

export function SharedSidebarDnd({ children }: { children: ReactNode }) {
  return <SharedSidebarProvider>{handlers => <SidebarDndRuntime handlersRef={handlers}>{children}</SidebarDndRuntime>}</SharedSidebarProvider>;
}

function SidebarDndRuntime({ handlersRef, children }: { handlersRef: MutableRefObject<ReorderHandlers | null>; children: ReactNode }) {
  const sensors = useSensors(
    useSensor(MOUSE_SENSOR.sensor, MOUSE_SENSOR.options),
    useSensor(TOUCH_SENSOR.sensor, TOUCH_SENSOR.options),
    useSensor(MOUSE_SENSOR.keyboard.sensor, KEYBOARD_OPTIONS),
  );
  const finishMentionDrop = useRef<ReturnType<typeof trackComposerMentionDrop> | null>(null);
  const tabDragOut = useRef<TabSidebarDragTracker | null>(null);
  const appDragOut = useRef<AppSidebarDragTracker | null>(null);
  useEffect(() => () => {
    finishMentionDrop.current?.();
    tabDragOut.current?.cancel();
    appDragOut.current?.cancel();
    surfaceDragOverlayStore.setDndActive(false);
  }, []);

  const onDragEnd = useMemo(
    () => (event: DragEndEvent) => {
      surfaceDragOverlayStore.setDndActive(false);
      const card = event.active.data.current;
      if (isAppCardDrag(card)) {
        const overData = event.over?.data.current as SortableGroupData | undefined;
        const target = event.over && appCardTarget(String(event.over.id), overData, card.source, { peerId: card.peerId });
        if (target) card.onDrop(target, overData?.workspaceId, overData?.onAppCardDrop, overData?.peerId ?? card.peerId);
        return;
      }
      const tabId = String(event.active.id).startsWith("tab:") ? rawId(String(event.active.id)) : undefined;
      const dropped = finishMentionDrop.current?.(tabId);
      finishMentionDrop.current = null;
      const draggedOutTab = tabDragOut.current?.finish(!dropped) ?? false;
      tabDragOut.current = null;
      const draggedOutApp = appDragOut.current?.finish(!dropped) ?? false;
      appDragOut.current = null;
      if (!dropped && !draggedOutTab && !draggedOutApp && handlersRef.current) commitSidebarDrag(event, handlersRef.current);
    },
    [handlersRef],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={sameGroupCollision}
      modifiers={LIST_AXIS_MODIFIERS}
      autoScroll={false}
      onDragEnd={onDragEnd}
      onDragStart={event => {
        finishMentionDrop.current?.();
        tabDragOut.current?.cancel();
        appDragOut.current?.cancel();
        surfaceDragOverlayStore.setDndActive(true);
        const activeData = event.active.data.current as SortableGroupData | undefined;
        const appCard = isAppCardDrag(activeData);
        finishMentionDrop.current = appCard ? null : trackComposerMentionDrop();
        const activeId = String(event.active.id);
        const surfaceAppId = activeId.startsWith(TAB_PREFIX) ? activeData?.surfaceAppId : undefined;
        tabDragOut.current = !appCard && activeId.startsWith(TAB_PREFIX) && !surfaceAppId
          ? startTabSidebarDragOut({ tabId: rawId(activeId), workspaceId: activeData?.workspaceId ?? "" })
          : null;
        appDragOut.current = !appCard && (activeId.startsWith(APP_PREFIX) || surfaceAppId)
          ? startAppSidebarDragOut({ appId: surfaceAppId ?? rawId(activeId), workspaceId: activeData?.workspaceId ?? "" })
          : null;
      }}
      onDragCancel={() => {
        surfaceDragOverlayStore.setDndActive(false);
        finishMentionDrop.current?.();
        finishMentionDrop.current = null;
        tabDragOut.current?.cancel();
        tabDragOut.current = null;
        appDragOut.current?.cancel();
        appDragOut.current = null;
      }}
    >
      {children}
      <SidebarDragPreview />
    </DndContext>
  );
}

/** A tab row has left the sidebar; a surface chip drags through the app drag-out, so its state lives there. */
function tabRowDetached(data: unknown): boolean {
  return (data as SortableGroupData | undefined)?.surfaceAppId
    ? appSidebarDragOutStore.get().detachedFromSidebar
    : tabSidebarDragOutStore.get().detachedFromSidebar;
}

/** Tab and app rows travel only vertically inside the sidebar; crossing 8px past its right edge releases horizontal travel. */
export const lockListRowsToVerticalAxis: Modifier = ({ active, transform }) => {
  if (isAppCardDrag(active?.data.current)) return transform;
  if (active && String(active.id).startsWith(TAB_PREFIX) && tabRowDetached(active.data.current)) {
    return transform;
  }
  if (active && String(active.id).startsWith(APP_PREFIX) && appSidebarDragOutStore.get().detachedFromSidebar) {
    return transform;
  }
  const group = (active?.data.current as SortableGroupData | undefined)?.group;
  return group && group !== "workspace" ? { ...transform, x: 0 } : transform;
};

function sameGroup(a: SortableGroupData | undefined, b: SortableGroupData | undefined): boolean {
  return Boolean(a && b && a.group === b.group && a.groupKey === b.groupKey);
}

function isPointerPastSidebarRight(pointerX: number | undefined): boolean {
  if (typeof pointerX !== "number" || !Number.isFinite(pointerX) || typeof document === "undefined") {
    return false;
  }
  const sidebarRect = document.querySelector<HTMLElement>('[data-testid="sidebar"]')?.getBoundingClientRect();
  return Boolean(sidebarRect && sidebarRect.width > 0 && pointerX > sidebarRect.right);
}

function appDragCollision(args: Parameters<CollisionDetection>[0], activeData: SortableGroupData) {
  if (isPointerPastSidebarRight(args.pointerCoordinates?.x)) {
    return [];
  }
  const activePeerId = activeData.peerId ?? null;
  const samePeer = (data: SortableGroupData | undefined) => (data?.peerId ?? null) === activePeerId;
  const workspaceId = activeData.workspaceId;
  const activeId = String(args.active.id);
  const pointerY = args.pointerCoordinates?.y
    ?? (args.collisionRect ? args.collisionRect.top + args.collisionRect.height / 2 : null);

  const sameGroupApps = args.droppableContainers.filter((container) => {
    const data = container.data.current as SortableGroupData | undefined;
    return !container.disabled && samePeer(data) && sameGroup(activeData, data);
  });

  if (pointerY !== null) {
    const sameRows = sameGroupApps.flatMap((container) => {
      const rect = args.droppableRects.get(container.id);
      return rect ? [{ id: String(container.id), top: rect.top, bottom: rect.bottom }] : [];
    }).sort((a, b) => a.top - b.top);
    if (sameRows.length > 0 && pointerY >= sameRows[0].top && pointerY <= sameRows[sameRows.length - 1].bottom) {
      const target = sidebarDropTarget(sameRows, activeId, pointerY);
      const container = sameGroupApps.find((candidate) => String(candidate.id) === target);
      if (container) return [{ id: container.id, data: { droppableContainer: container, value: 1 } }];
    }

    const otherApps = args.droppableContainers.filter((container) => {
      if (container.disabled) return false;
      const data = container.data.current as SortableGroupData | undefined;
      if (!samePeer(data) || data?.group !== "app" || data.groupKey === activeData.groupKey) return false;
      const targetScope = data.appScope ?? (data.controllerTabId ? { kind: "tab", tab_id: data.controllerTabId } : undefined);
      return !targetScope || isSidebarAppDropTargetAllowed({
        activeScope: activeData.appScope,
        activePeerId: activeData.peerId,
        activeSource: activeData.appSource,
        targetScope,
        targetPeerId: data.peerId,
      });
    });
    for (const container of otherApps) {
      const rect = args.droppableRects.get(container.id);
      if (rect && pointerY >= rect.top && pointerY <= rect.bottom) {
        return [{ id: container.id, data: { droppableContainer: container, value: 1 } }];
      }
    }

    const scopeDrop = args.droppableContainers.find((container) => {
      if (container.disabled) return false;
      const id = String(container.id);
      const data = container.data.current as SortableGroupData | undefined;
      if (!samePeer(data)) return false;
      if (data?.group !== "app-scope-drop" && !id.startsWith(APP_SCOPE_DROP_PREFIX)) return false;
      if (
        !isSidebarAppDropTargetAllowed({
          activeScope: activeData.appScope,
          activePeerId: activeData.peerId,
          activeSource: activeData.appSource,
          targetScope: data?.targetScope,
          targetPeerId: data?.peerId,
        })
      ) return false;
      const rect = args.droppableRects.get(container.id);
      return Boolean(rect && pointerY >= rect.top && pointerY <= rect.bottom);
    });
    if (scopeDrop) {
      return [{ id: scopeDrop.id, data: { droppableContainer: scopeDrop, value: 1 } }];
    }

    const ownerDrop = args.droppableContainers.find((container) => {
      if (container.disabled) return false;
      const id = String(container.id);
      const data = container.data.current as SortableGroupData | undefined;
      if (!samePeer(data)) return false;
      if (data?.group !== "app-owner-drop" && !id.startsWith(APP_OWNER_DROP_PREFIX)) return false;
      if (workspaceId && (data?.workspaceId ?? rawId(id)) !== workspaceId) return false;
      if (
        !isSidebarAppDropTargetAllowed({
          activeScope: activeData.appScope,
          activePeerId: activeData.peerId,
          activeSource: activeData.appSource,
          targetScope: { kind: "general" },
          targetPeerId: data?.peerId,
        })
      ) return false;
      const rect = args.droppableRects.get(container.id);
      return Boolean(rect && pointerY >= rect.top && pointerY <= rect.bottom);
    });
    if (ownerDrop) {
      return [{ id: ownerDrop.id, data: { droppableContainer: ownerDrop, value: 1 } }];
    }

    const tabHits = args.droppableContainers.flatMap((container) => {
      if (container.disabled) return [];
      const id = String(container.id);
      if (!id.startsWith(TAB_PREFIX)) return [];
      const data = container.data.current as SortableGroupData | undefined;
      if (!data || !samePeer(data) || data.canBindApp === false) return [];
      const targetTabId = data.bindTabId ?? rawId(id);
      if (
        !isSidebarAppDropTargetAllowed({
          activeScope: activeData.appScope,
          activePeerId: activeData.peerId,
          activeSource: activeData.appSource,
          targetScope: { kind: "tab", tab_id: targetTabId },
          targetPeerId: data.peerId,
        })
      ) return [];
      const rect = args.droppableRects.get(container.id);
      if (!rect || pointerY < rect.top || pointerY > rect.bottom) return [];
      return [{ container, height: rect.bottom - rect.top }];
    }).sort((a, b) => a.height - b.height);
    if (tabHits.length > 0) {
      return [{ id: tabHits[0].container.id, data: { droppableContainer: tabHits[0].container, value: 1 } }];
    }
    if (args.pointerCoordinates) return [];
  }

  return closestCenter({
    ...args,
    droppableContainers: sameGroupApps,
  });
}

/**
 * Only movable rows of the dragged row's own group can be targets: nested groups never steal the drop,
 * and a pinned row is never chosen only to have the reorder refused and the row fly back.
 */
export const sameGroupCollision: CollisionDetection = (args) => {
  const card = args.active.data.current;
  if (isAppCardDrag(card)) {
    const droppableContainers = args.droppableContainers.filter(container => !container.disabled
      && appCardTarget(String(container.id), container.data.current as SortableGroupData | undefined, card.source, { peerId: card.peerId }));
    const hits = (args.pointerCoordinates ? pointerWithin : rectIntersection)({ ...args, droppableContainers });
    return hits.sort((a, b) => {
      const area = (id: UniqueIdentifier) => { const rect = args.droppableRects.get(id); return rect ? rect.width * rect.height : Infinity; };
      return area(a.id) - area(b.id);
    }).slice(0, 1);
  }
  const activeData = args.active.data.current as SortableGroupData | undefined;
  if (String(args.active.id).startsWith(APP_PREFIX) && appSidebarDragOutStore.get().detachedFromSidebar) {
    return [];
  }
  if (activeData?.group === "app") return appDragCollision(args, activeData);
  if (String(args.active.id).startsWith(TAB_PREFIX) && (tabRowDetached(args.active.data.current) || isPointerPastSidebarRight(args.pointerCoordinates?.x))) {
    return [];
  }
  const containers = args.droppableContainers.filter((container) =>
    !container.disabled && sameGroup(activeData, container.data.current as SortableGroupData | undefined));
  if (activeData?.group !== "workspace" && args.pointerCoordinates) {
    const rows = containers.flatMap(container => {
      const rect = args.droppableRects.get(container.id);
      return rect ? [{ id: String(container.id), top: rect.top, bottom: rect.bottom }] : [];
    }).sort((a, b) => a.top - b.top);
    const target = sidebarDropTarget(rows, String(args.active.id),
      args.pointerCoordinates?.y ?? args.collisionRect.top + args.collisionRect.height / 2);
    const container = containers.find(candidate => String(candidate.id) === target);
    return container ? [{ id: container.id, data: { droppableContainer: container, value: 1 } }] : [];
  }
  return closestCenter({
    ...args,
    droppableContainers: containers,
  });
};

/** A dragged row cannot travel above the pinned rows that head its own list. */
export const keepBelowPinnedRows: Modifier = ({ active, activeNodeRect, transform }) => {
  if (isAppCardDrag(active?.data.current)) return transform;
  if (active && String(active.id).startsWith(TAB_PREFIX) && tabRowDetached(active.data.current)) {
    return transform;
  }
  if (active && String(active.id).startsWith(APP_PREFIX) && appSidebarDragOutStore.get().detachedFromSidebar) {
    return transform;
  }
  const data = active?.data.current as SortableGroupData | undefined;
  if (!data || !activeNodeRect || data.group === "workspace") return transform;
  const pinned = document.querySelectorAll(`[data-dnd-group="${globalThis.CSS.escape(`${data.group}:${data.groupKey}`)}"][data-dnd-disabled="true"]`);
  let floor = -Infinity;
  for (const node of pinned) floor = Math.max(floor, node.getBoundingClientRect().bottom);
  if (floor === -Infinity) return transform;
  return { ...transform, y: Math.max(transform.y, floor - activeNodeRect.top) };
};

const LIST_AXIS_MODIFIERS = [lockListRowsToVerticalAxis, keepBelowPinnedRows];

/** dnd-kit publishes a new context for every new items array, waking each sortable row; equal ids keep the array. */
export function SortableContext({ items, ...props }: ComponentProps<typeof DndSortableContext>) {
  const stable = useRef(items);
  if (stable.current.length !== items.length
    || stable.current.some((item, index) => sortableId(item) !== sortableId(items[index]))) stable.current = items;
  return <DndSortableContext items={stable.current} {...props} />;
}

function sortableId(item: UniqueIdentifier | { id: UniqueIdentifier }): UniqueIdentifier {
  return typeof item === "object" ? item.id : item;
}

export { rectSortingStrategy, verticalListSortingStrategy } from "@dnd-kit/sortable";

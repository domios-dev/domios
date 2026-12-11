import type { KeyboardCoordinateGetter } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { appCardTarget, isAppCardDrag } from "./appCardDropModel";
import type { SortableGroupData } from "../Sidebar/sidebarReorderModel";

export const appCardKeyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  const card = args.context.active?.data.current;
  if (!isAppCardDrag(card)) return sortableKeyboardCoordinates(event, args);
  const directions: Record<string, readonly number[]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  const direction = directions[event.code];
  if (!direction) return;
  event.preventDefault();
  const { collisionRect, droppableRects, droppableContainers, over } = args.context;
  if (!collisionRect) return;
  const current = (over && droppableRects.get(over.id)) || collisionRect;
  const cx = current.left + current.width / 2;
  const cy = current.top + current.height / 2;
  const targets = droppableContainers.getEnabled().flatMap(container => {
    if (container.id === over?.id || !appCardTarget(String(container.id), container.data.current as SortableGroupData | undefined, card.source)) return [];
    const rect = droppableRects.get(container.id);
    if (!rect) return [];
    const dx = rect.left + rect.width / 2 - cx;
    const dy = rect.top + rect.height / 2 - cy;
    if (dx * direction[0] + dy * direction[1] <= 1) return [];
    return [{ rect, distance: dx * dx + dy * dy }];
  }).sort((a, b) => a.distance - b.distance);
  const target = targets[0]?.rect;
  return target ? {
    x: args.currentCoordinates.x + target.left + target.width / 2 - collisionRect.left - collisionRect.width / 2,
    y: args.currentCoordinates.y + target.top + target.height / 2 - collisionRect.top - collisionRect.height / 2,
  } : undefined;
};

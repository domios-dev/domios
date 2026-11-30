import { useRef } from "react";
import { useDndMonitor, type DropAnimation } from "@dnd-kit/core";
import { reducedMotion } from "../../lib/appearanceMotion";
import { appCardTarget, isAppCardDrag } from "./appCardDropModel";
import type { SortableGroupData } from "../Sidebar/sidebarReorderModel";

export function useAppCardDropAnimation(): DropAnimation {
  const target = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  useDndMonitor({
    onDragStart: () => { target.current = null; },
    onDragCancel: () => { target.current = null; },
    onDragEnd: event => {
      if (event.over && appCardTarget(String(event.over.id), event.over.data.current as SortableGroupData | undefined)) target.current = event.over.rect;
    },
  });
  return async ({ active, dragOverlay, transform }) => {
    if (!isAppCardDrag(active.data.current) || reducedMotion()) return;
    const home = target.current ?? active.node.getBoundingClientRect();
    const from = `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scaleX}, ${transform.scaleY})`;
    const x = transform.x + home.left + home.width / 2 - dragOverlay.rect.left - dragOverlay.rect.width / 2;
    const y = transform.y + home.top + home.height / 2 - dragOverlay.rect.top - dragOverlay.rect.height / 2;
    const animation = dragOverlay.node.animate?.([
      { transform: from, opacity: 1 },
      { transform: `translate3d(${x}px, ${y}px, 0) scale(${target.current ? .24 : 1})`, opacity: target.current ? 0 : 1 },
    ], { duration: target.current ? 230 : 180, easing: "cubic-bezier(.2,.8,.2,1)", fill: "forwards" });
    if (animation) await animation.finished.catch(() => undefined);
  };
}

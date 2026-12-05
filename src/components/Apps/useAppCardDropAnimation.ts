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
      if (isAppCardDrag(event.active.data.current) && event.over && appCardTarget(String(event.over.id), event.over.data.current as SortableGroupData | undefined, event.active.data.current.source)) target.current = event.over.rect;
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
    const preview = dragOverlay.node.querySelector<HTMLElement>(".app-card-drag-preview");
    const untilt = !target.current && preview?.animate?.([
      { transform: getComputedStyle(preview).transform },
      { transform: "none" },
    ], { duration: 180, easing: "cubic-bezier(.2,.8,.2,1)", fill: "forwards" });
    await Promise.all([animation, untilt].filter((item): item is Animation => Boolean(item))
      .map(item => item.finished.catch(() => undefined)));
  };
}

export function markAppCardArrival(appId: string): void {
  if (reducedMotion()) return;
  for (const row of document.querySelectorAll<HTMLElement>(".workspace-app-attachment-row, .scoped-app-row")) {
    if (row.dataset.appId !== appId || row.closest("[hidden]") || !(row.checkVisibility?.() ?? true)) continue;
    const clear = (event: AnimationEvent) => {
      if (event.target !== row || event.animationName !== "app-card-home") return;
      delete row.dataset.appArrived;
      row.removeEventListener("animationend", clear);
      row.removeEventListener("animationcancel", clear);
    };
    row.addEventListener("animationend", clear);
    row.addEventListener("animationcancel", clear);
    row.dataset.appArrived = appId;
  }
}

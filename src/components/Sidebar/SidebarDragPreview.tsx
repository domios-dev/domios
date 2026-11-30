import { useLayoutEffect, useRef } from "react";
import { DragOverlay, useDndContext } from "@dnd-kit/core";
import { isAppCardDrag } from "../Apps/appCardDropModel";
import { AppIcon } from "../Apps/appIcons";
import { useAppCardDropAnimation } from "../Apps/useAppCardDropAnimation";
import "../Apps/appCardDrag.css";

export function SidebarDragPreview() {
  const { active } = useDndContext();
  const dropAnimation = useAppCardDropAnimation();
  const data = active?.data.current;
  return <DragOverlay dropAnimation={dropAnimation}>
    {isAppCardDrag(data) ? <div className="app-card-drag-preview" aria-hidden="true">
      <span className="app-card-drag-preview-icon"><AppIcon icon={data.source.app.icon} size={20} /></span>
      <span>{data.source.app.title}</span>
    </div> : active ? <DragSnapshot id={String(active.id)} /> : null}
  </DragOverlay>;
}

function DragSnapshot({ id }: { id: string }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!host.current) return;
    const source = document.querySelector<HTMLElement>(`[data-dnd-id="${globalThis.CSS.escape(id)}"]`);
    if (!source) return;
    const clone = source.cloneNode(true) as HTMLElement;
    clone.style.opacity = "1";
    for (const node of [clone, ...clone.querySelectorAll("*")]) {
      for (const attribute of ["id", "data-dnd-id", "data-dnd-group", "data-dnd-dragging"]) node.removeAttribute(attribute);
    }
    const container = host.current;
    container.replaceChildren(clone);
    return () => container.replaceChildren();
  }, [id]);
  return <div ref={host} aria-hidden="true" inert style={{
    pointerEvents: "none", background: "var(--ct-bg)", borderRadius: 6, boxShadow: "var(--ct-shadow-md)",
  }} />;
}

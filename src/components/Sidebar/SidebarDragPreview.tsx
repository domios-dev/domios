import { useLayoutEffect, useRef, useState } from "react";
import { DragOverlay, useDndContext } from "@dnd-kit/core";
import { isAppCardDrag } from "../Apps/appCardDropModel";
import { AppIcon } from "../Apps/appIcons";
import { useAppCardDropAnimation } from "../Apps/useAppCardDropAnimation";
import "../Apps/appCardDrag.css";
import "../Terminal/tabWindow.css";
import { TAB_PREFIX } from "./sidebarReorderModel";
import { useTabSidebarDragOut } from "./tabSidebarDragOut";

export function SidebarDragPreview() {
  const { active } = useDndContext();
  const dropAnimation = useAppCardDropAnimation();
  const dragOut = useTabSidebarDragOut();
  const data = active?.data.current;
  const activeId = active ? String(active.id) : null;
  const isTabDrag = Boolean(activeId && !isAppCardDrag(data) && activeId.startsWith(TAB_PREFIX));

  return (
    <DragOverlay dropAnimation={dropAnimation}>
      {isAppCardDrag(data) ? (
        <div className="app-card-drag-preview" aria-hidden="true">
          <span className="app-card-drag-preview-icon">
            <AppIcon icon={data.source.app.icon} size={20} />
          </span>
          <span>{data.source.app.title}</span>
        </div>
      ) : isTabDrag && activeId ? (
        <TabDragCrossfadePreview id={activeId} detached={dragOut.detachedFromSidebar} />
      ) : activeId ? (
        <DragSnapshot id={activeId} />
      ) : null}
    </DragOverlay>
  );
}

function TabDragCrossfadePreview({ id, detached }: { id: string; detached: boolean }) {
  const iconHostRef = useRef<HTMLSpanElement>(null);
  const [title, setTitle] = useState("");
  const [everDetached, setEverDetached] = useState(detached);
  if (detached && !everDetached) setEverDetached(true);

  useLayoutEffect(() => {
    if (!everDetached) return;
    const source = document.querySelector<HTMLElement>(`[data-dnd-id="${globalThis.CSS.escape(id)}"]`);
    if (!source) return;
    const titleEl = source.querySelector<HTMLElement>('[data-testid="tab-title"]');
    setTitle(titleEl?.textContent?.trim() || "Tab");
    const iconEl = source.querySelector<HTMLElement>('[data-testid="tab-tab-icon"]');
    const iconHost = iconHostRef.current;
    if (iconHost && iconEl) {
      const clone = iconEl.cloneNode(true) as HTMLElement;
      clone.removeAttribute("id");
      clone.removeAttribute("data-testid");
      iconHost.replaceChildren(clone);
    }
    return () => {
      iconHost?.replaceChildren();
    };
  }, [everDetached, id]);

  return (
    <div
      className="ct-tab-drag-crossfade"
      data-testid="tab-drag-crossfade-preview"
      data-detached={detached ? "true" : "false"}
      aria-hidden="true"
      inert
    >
      <div className="ct-tab-drag-crossfade__layer ct-tab-drag-crossfade__layer--row">
        <DragSnapshot id={id} />
      </div>
      {everDetached && (
        <div className="ct-tab-drag-crossfade__layer ct-tab-drag-crossfade__layer--card">
          <div className="app-card-drag-preview">
            <span ref={iconHostRef} className="app-card-drag-preview-icon" />
            <span>{title}</span>
          </div>
        </div>
      )}
    </div>
  );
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

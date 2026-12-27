import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DragOverlay, useDndContext, type Modifier } from "@dnd-kit/core";
import { getEventCoordinates } from "@dnd-kit/utilities";
import { isAppCardDrag } from "../Apps/appCardDropModel";
import { AppIcon } from "../Apps/appIcons";
import { useAppCardDropAnimation } from "../Apps/useAppCardDropAnimation";
import "../Apps/appCardDrag.css";
import "../Terminal/tabWindow.css";
import { appSidebarDragOutStore, useAppSidebarDragOut } from "./appSidebarDragOut";
import { APP_PREFIX, STOPPED_APP_PREFIX, TAB_PREFIX, type SortableGroupData } from "./sidebarReorderModel";
import { tabSidebarDragOutStore, useTabSidebarDragOut } from "./tabSidebarDragOut";
import { t } from "../../i18n";

/** A carried row or chip rides centred on the pointer, wherever it was grabbed. In the sidebar list it keeps its
 *  column (only its height follows the pointer); out of the sidebar it follows the pointer freely. */
const centerOnPointer: Modifier = ({ active, activatorEvent, draggingNodeRect, transform }) => {
  const start = activatorEvent ? getEventCoordinates(activatorEvent) : null;
  if (!start || !draggingNodeRect || isAppCardDrag(active?.data.current)) return transform;
  const out = tabSidebarDragOutStore.get().detachedFromSidebar || appSidebarDragOutStore.get().detachedFromSidebar;
  const group = (active?.data.current as SortableGroupData | undefined)?.group;
  const y = transform.y + start.y - draggingNodeRect.top - draggingNodeRect.height / 2;
  if (out) return { ...transform, x: transform.x + start.x - draggingNodeRect.left - draggingNodeRect.width / 2, y };
  return group === "workspace" ? transform : { ...transform, x: 0, y };
};
const OVERLAY_MODIFIERS = [centerOnPointer];

export function SidebarDragPreview() {
  const { active, activatorEvent } = useDndContext();
  // Sticky, so the overlay is not remounted before its drop animation.
  const [byTouch, setByTouch] = useState(false);
  if (activatorEvent && (activatorEvent.type === "touchstart") !== byTouch) setByTouch(!byTouch);
  const dropAnimation = useAppCardDropAnimation();
  const tabDragOut = useTabSidebarDragOut();
  const appDragOut = useAppSidebarDragOut();
  const data = active?.data.current;
  const sortData = data as SortableGroupData | undefined;
  const activeId = active ? String(active.id) : null;
  const isTabDrag = Boolean(activeId && !isAppCardDrag(data) && activeId.startsWith(TAB_PREFIX));
  const isStoppedAppRowDrag = Boolean(
    activeId
    && !isAppCardDrag(data)
    && (activeId.startsWith(STOPPED_APP_PREFIX) || (sortData?.group === "app" && sortData.appRowKind === "stopped")),
  );
  const isAppRowDrag = Boolean(
    activeId && !isAppCardDrag(data) && !isStoppedAppRowDrag && activeId.startsWith(APP_PREFIX),
  );

  const overlay = (
    <DragOverlay dropAnimation={dropAnimation} modifiers={OVERLAY_MODIFIERS}>
      {isAppCardDrag(data) ? (
        <div className="app-card-drag-preview" aria-hidden="true">
          <span className="app-card-drag-preview-icon">
            <AppIcon icon={data.source.app.icon} size={20} />
          </span>
          <span>{data.source.app.title}</span>
        </div>
      ) : isStoppedAppRowDrag ? (
        <div
          className="app-card-drag-preview is-stopped"
          data-testid="stopped-app-drag-preview"
          data-stopped="true"
          aria-hidden="true"
        >
          <span className="app-card-drag-preview-icon">
            <AppIcon icon={sortData?.appIcon ?? null} size={20} />
          </span>
          <span>{sortData?.appTitle ?? t("App")}</span>
        </div>
      ) : isTabDrag && activeId ? (
        // A surface chip drags through the app drag-out, so its lift follows that store.
        sortData?.surfaceAppId && appDragOut.tornOff ? null : (
          <RowDragCrossfadePreview
            kind="tab"
            id={activeId}
            detached={sortData?.surfaceAppId ? appDragOut.detachedFromSidebar : tabDragOut.detachedFromSidebar}
            tearOffArmed={sortData?.surfaceAppId ? appDragOut.tearOffArmed : false}
          />
        )
      ) : isAppRowDrag && activeId ? (
        appDragOut.tornOff ? null : (
          <RowDragCrossfadePreview
            kind="app"
            id={activeId}
            detached={appDragOut.detachedFromSidebar}
            tearOffArmed={appDragOut.tearOffArmed}
          />
        )
      ) : activeId ? (
        <DragSnapshot id={activeId} />
      ) : null}
    </DragOverlay>
  );
  // The overlay is position:fixed; any transformed or contained sidebar ancestor (the phone drawer, a row's size
  // container) would become its containing block and throw it off the pointer, so it always lives on the body.
  return createPortal(byTouch ? <div data-touch-mode="true">{overlay}</div> : overlay, document.body);
}

function RowDragCrossfadePreview({
  kind,
  id,
  detached,
  tearOffArmed,
}: {
  kind: "tab" | "app";
  id: string;
  detached: boolean;
  tearOffArmed: boolean;
}) {
  const iconHostRef = useRef<HTMLSpanElement>(null);
  const [title, setTitle] = useState("");
  const [everDetached, setEverDetached] = useState(detached);
  if (detached && !everDetached) setEverDetached(true);

  useLayoutEffect(() => {
    if (!everDetached) return;
    const source = document.querySelector<HTMLElement>(`[data-dnd-id="${globalThis.CSS.escape(id)}"]`);
    if (!source) return;
    const titleEl =
      kind === "tab"
        ? source.querySelector<HTMLElement>('[data-testid="tab-title"]')
        : source.querySelector<HTMLElement>(".scoped-app-title, .sidebar-tab-body__title");
    setTitle(titleEl?.textContent?.trim() || (kind === "tab" ? "Tab" : "App"));
    const iconEl =
      kind === "tab"
        ? source.querySelector<HTMLElement>('[data-testid="tab-tab-icon"]')
        : source.querySelector<HTMLElement>('[data-testid="tab-tab-icon"], .scoped-app-icon-tile');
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
  }, [everDetached, id, kind]);

  return (
    <div
      className="ct-tab-drag-crossfade"
      data-testid={kind === "tab" ? "tab-drag-crossfade-preview" : "app-drag-crossfade-preview"}
      data-detached={detached ? "true" : "false"}
      data-tear-off-armed={tearOffArmed ? "true" : undefined}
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
  return <div ref={host} className="sidebar-drag-snapshot" aria-hidden="true" inert style={{
    pointerEvents: "none", background: "var(--ct-bg)", borderRadius: 6, boxShadow: "var(--ct-shadow-md)",
  }} />;
}

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SidebarSelectedRow } from "./sidebarSelectedRow";

interface ObservedCue {
  element: HTMLElement;
  edge: "above" | "below";
  headerHeight: number;
  visible: boolean;
}

interface SelectionCue extends Omit<ObservedCue, "element"> {
  row: SidebarSelectedRow;
}

/** The selected tab's row elements, stable while only the rows' tab metadata changes. */
function useStableElements(rows: readonly SidebarSelectedRow[], tabId: string | null): readonly HTMLElement[] {
  const previous = useRef<readonly HTMLElement[]>([]);
  const next = tabId ? rows.filter(row => row.tabId === tabId).map(row => row.element) : [];
  // Re-registration moves a row to the end, so compare as a set rather than by position.
  if (next.length !== previous.current.length || next.some(element => !previous.current.includes(element))) {
    previous.current = next;
  }
  return previous.current;
}

/** A header seen before keeps its observed height; only a header never observed is measured now. */
function stickyHeaderHeight(header: HTMLElement, observed: WeakMap<HTMLElement, number>, willObserve: boolean): number {
  const known = observed.get(header);
  if (known !== undefined || willObserve) return known ?? 0;
  return header.offsetHeight;
}

export function useSidebarSelectionCue(
  root: HTMLElement | null, tabId: string | null, registeredRows: readonly SidebarSelectedRow[],
): SelectionCue | null {
  const [cue, setCue] = useState<ObservedCue | null>(null);
  // Header heights come from ResizeObserver deliveries, so a tab switch never reads layout for them.
  const headerHeights = useRef(new WeakMap<HTMLElement, number>());
  // WHY: a row re-registers whenever its tab object changes (every activity tick of a working
  // agent); observing only element identity keeps the cue from resetting and blinking.
  const elements = useStableElements(registeredRows, tabId);

  useLayoutEffect(() => {
    setCue(null);
    if (!root || !tabId || typeof IntersectionObserver === "undefined") return;
    const candidates = elements.filter(element => root.contains(element));
    if (!candidates.length) return;

    let selected: HTMLElement | undefined;
    let oppositeEdge: { edge: ObservedCue["edge"]; scrollTop: number } | undefined;
    let observer: IntersectionObserver | undefined;
    let header: HTMLElement | null = null;
    let headerHeight = 0;
    const observeRow = () => {
      const element = selected;
      observer?.disconnect();
      if (!element) return;
      if (headerHeight) element.style.setProperty("--ct-sidebar-sticky-header", `${headerHeight}px`);
      else element.style.removeProperty("--ct-sidebar-sticky-header");
      const height = headerHeight;
      // The one-pixel inset keeps edge contact meaningful under the sticky header.
      observer = new IntersectionObserver((entries, currentObserver) => {
        if (currentObserver !== observer || element !== selected) return;
        const entry = entries.find(candidate => candidate.target === element);
        if (!entry?.rootBounds) return;
        oppositeEdge = undefined;
        if (entry.boundingClientRect.height === 0 || entry.rootBounds.height === 0) {
          setCue(null);
        } else if (entry.isIntersecting) {
          setCue(previous => previous?.visible ? { ...previous, visible: false } : previous);
        } else {
          const edge = entry.boundingClientRect.top < entry.rootBounds.top ? "above" : "below";
          const distance = edge === "above"
            ? entry.boundingClientRect.top - entry.rootBounds.bottom
            : entry.boundingClientRect.bottom - entry.rootBounds.top;
          oppositeEdge = { edge, scrollTop: root.scrollTop + distance };
          setCue(previous => previous?.element === element && previous.edge === edge && previous.headerHeight === height && previous.visible
            ? previous : { element, edge, headerHeight: height, visible: true });
        }
      }, { root, rootMargin: `-${height + 1}px 0px -1px`, threshold: [0, 1] });
      observer.observe(element);
    };
    const headerSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const height = header?.offsetHeight ?? 0;
      if (header) headerHeights.current.set(header, height);
      if (height === headerHeight) return;
      headerHeight = height;
      observeRow();
    });

    const observeVisibleRow = () => {
      const next = candidates.find(element => !element.closest("[hidden]"));
      if (next === selected) return;
      oppositeEdge = undefined;
      selected?.style.removeProperty("--ct-sidebar-sticky-header");
      headerSize?.disconnect();
      selected = next;
      header = next?.closest(".sidebar-workspace-detail")
        ?.querySelector<HTMLElement>(":scope > .sidebar-workspace-detail-header") ?? null;
      // The observation's first delivery, before paint, corrects a height that changed while unobserved.
      headerHeight = header ? stickyHeaderHeight(header, headerHeights.current, headerSize !== null) : 0;
      if (header) headerSize?.observe(header);
      setCue(null);
      observeRow();
    };
    const resampleAfterJump = () => {
      if (!selected || !observer || !oppositeEdge) return;
      const top = root.scrollTop;
      const skippedViewport = oppositeEdge.edge === "above" ? top < oppositeEdge.scrollTop : top > oppositeEdge.scrollTop;
      if (!skippedViewport) return;
      // A jump across both edges can leave the observer's intersection state unchanged.
      oppositeEdge = undefined;
      observer.unobserve(selected);
      observer.takeRecords();
      observer.observe(selected);
    };
    const visibility = new MutationObserver(observeVisibleRow);
    for (const element of candidates) {
      for (let ancestor: HTMLElement | null = element; ancestor && ancestor !== root; ancestor = ancestor.parentElement) {
        visibility.observe(ancestor, { attributes: true, attributeFilter: ["hidden"] });
      }
    }
    observeVisibleRow();
    root.addEventListener("scroll", resampleAfterJump, { passive: true });
    return () => {
      selected?.style.removeProperty("--ct-sidebar-sticky-header");
      selected = undefined;
      root.removeEventListener("scroll", resampleAfterJump);
      headerSize?.disconnect();
      visibility.disconnect();
      observer?.disconnect();
    };
  }, [root, tabId, elements]);

  // The cue keeps its element; title and harness icon come from the row's latest registration.
  const row = cue ? registeredRows.find(candidate => candidate.element === cue.element) : undefined;
  return useMemo(() => {
    if (!cue || !row) return null;
    const { element: _element, ...rest } = cue;
    return { ...rest, row };
  }, [cue, row]);
}

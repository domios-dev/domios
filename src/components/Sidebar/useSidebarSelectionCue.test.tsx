import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Tab } from "../../lib/types";
import type { SidebarSelectedRow } from "./sidebarSelectedRow";
import { useSidebarSelectionCue } from "./useSidebarSelectionCue";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("keeps the cue up while the selected row re-registers with a fresh tab object", async () => {
  const observers: { callback: IntersectionObserverCallback; disconnect: () => void }[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(readonly callback: IntersectionObserverCallback) { observers.push(this); }
    observe = vi.fn();
    unobserve = vi.fn();
    takeRecords = () => [];
    disconnect = vi.fn();
  });
  const root = document.createElement("div");
  const element = document.createElement("div");
  root.append(element);
  document.body.append(root);

  const seen: (string | null)[] = [];
  function Probe({ rows }: { rows: SidebarSelectedRow[] }) {
    const cue = useSidebarSelectionCue(root, "iris", rows);
    seen.push(cue ? `${cue.edge}:${cue.row.title}:${cue.row.tab?.title}` : null);
    return null;
  }
  const host = document.createElement("div");
  const view = createRoot(host);
  const tab = (title: string) => ({ id: "iris", title }) as Tab;
  await act(async () => view.render(<Probe rows={[{ tabId: "iris", title: "Iris", element, tab: tab("one") }]} />));
  expect(observers).toHaveLength(1);
  await act(async () => observers[0].callback([{
    target: element, isIntersecting: false,
    rootBounds: new DOMRect(0, 0, 200, 100), boundingClientRect: new DOMRect(0, 140, 150, 28),
  } as unknown as IntersectionObserverEntry], observers[0] as unknown as IntersectionObserver));
  expect(seen[seen.length - 1]).toBe("below:Iris:one");

  seen.length = 0;
  await act(async () => view.render(<Probe rows={[{ tabId: "iris", title: "Iris", element, tab: tab("two") }]} />));
  expect(observers).toHaveLength(1);
  expect(seen).not.toContain(null);
  expect(seen[seen.length - 1]).toBe("below:Iris:two");
  await act(async () => view.unmount());
});

it("switching between tabs under one workspace header reuses the header's observed height without reading layout", async () => {
  const margins: (string | undefined)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(_callback: IntersectionObserverCallback, options?: IntersectionObserverInit) { margins.push(options?.rootMargin); }
    observe = vi.fn();
    unobserve = vi.fn();
    takeRecords = () => [];
    disconnect = vi.fn();
  });
  const resizeCallbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(callback); }
    observe = vi.fn();
    disconnect = vi.fn();
  });
  const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
  const root = document.createElement("div");
  const detail = document.createElement("div");
  detail.className = "sidebar-workspace-detail";
  const header = document.createElement("div");
  header.className = "sidebar-workspace-detail-header";
  const first = document.createElement("div");
  const second = document.createElement("div");
  detail.append(header, first, second);
  root.append(detail);
  document.body.append(root);
  const rows: SidebarSelectedRow[] = [
    { tabId: "iris", title: "Iris", element: first, tab: { id: "iris", title: "Iris" } as Tab },
    { tabId: "juno", title: "Juno", element: second, tab: { id: "juno", title: "Juno" } as Tab },
  ];
  function Probe({ tabId }: { tabId: string }) {
    useSidebarSelectionCue(root, tabId, rows);
    return null;
  }
  const host = document.createElement("div");
  const view = createRoot(host);
  try {
    await act(async () => view.render(<Probe tabId="iris" />));
    expect(offsetHeight).not.toHaveBeenCalled();
    await act(async () => resizeCallbacks[resizeCallbacks.length - 1]([], {} as ResizeObserver));
    expect(margins[margins.length - 1]).toBe("-31px 0px -1px");
    expect(first.style.getPropertyValue("--ct-sidebar-sticky-header")).toBe("30px");

    offsetHeight.mockClear();
    await act(async () => view.render(<Probe tabId="juno" />));
    expect(offsetHeight).not.toHaveBeenCalled();
    expect(margins[margins.length - 1]).toBe("-31px 0px -1px");
    expect(second.style.getPropertyValue("--ct-sidebar-sticky-header")).toBe("30px");
  } finally {
    offsetHeight.mockRestore();
    await act(async () => view.unmount());
  }
});

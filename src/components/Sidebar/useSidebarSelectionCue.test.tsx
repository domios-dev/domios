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

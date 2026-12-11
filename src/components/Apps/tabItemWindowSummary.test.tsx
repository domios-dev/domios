import { act, memo, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { tabSurface } from "./surfaceWindowModel";
import { useTabItemWindowSummary, workspaceAppWindowStore, type FocusedTabSource } from "./workspaceAppWindowStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function focusSource(initial: string | null) {
  let focused = initial;
  const listeners = new Set<() => void>();
  const source: FocusedTabSource = {
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    read: () => focused,
  };
  return { source, focus(next: string | null) { focused = next; for (const listener of listeners) listener(); } };
}

const renders = new Map<string, number>();
const focusedRows = new Map<string, boolean>();
const Row = memo(function Row({ tabId, source }: { tabId: string; source: FocusedTabSource }) {
  renders.set(tabId, (renders.get(tabId) ?? 0) + 1);
  const summary = useTabItemWindowSummary(tabId, useMemo(() => source, [source]));
  focusedRows.set(tabId, summary.focused);
  return null;
});

describe("useTabItemWindowSummary focus", () => {
  it("moving focus between two rows leaves every other row unrendered", async () => {
    const focus = focusSource("tab-a");
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(<>{["tab-a", "tab-b", "tab-c"].map((id) => <Row key={id} tabId={id} source={focus.source} />)}</>));
      expect(focusedRows.get("tab-a")).toBe(true);
      renders.clear();
      await act(async () => focus.focus("tab-b"));
      expect(renders.get("tab-c") ?? 0).toBe(0);
      expect(focusedRows.get("tab-a")).toBe(false);
      expect(focusedRows.get("tab-b")).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("reports the windowed focused row as focused and windowed", async () => {
    const focus = focusSource("tab-a");
    const summaries = new Map<string, ReturnType<typeof useTabItemWindowSummary>>();
    function Probe({ tabId }: { tabId: string }) {
      summaries.set(tabId, useTabItemWindowSummary(tabId, focus.source));
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(<><Probe tabId="tab-a" /><Probe tabId="tab-f" /></>));
      await act(async () => workspaceAppWindowStore.setSurfaceMode(tabSurface("tab-f"), "ws", "floating"));
      expect(summaries.get("tab-f")).toMatchObject({ mode: "floating", focused: false, focusedWindowed: false });
      await act(async () => focus.focus("tab-f"));
      expect(summaries.get("tab-f")).toMatchObject({ mode: "floating", focused: true, focusedWindowed: true });
      expect(summaries.get("tab-a")).toMatchObject({ mode: "full", focused: false, focusedWindowed: true });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

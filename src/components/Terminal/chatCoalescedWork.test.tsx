import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { reuseEqualMap, reuseEqualSet, useCoalescedAfterPaint, useCoalescedIdleWork } from "./chatCoalescedWork";

describe("chatCoalescedWork", () => {
  it("coalesces repeated idle updates into one requestIdleCallback with zero churn", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const origRic = w.requestIdleCallback;
    const origCic = w.cancelIdleCallback;
    const pending = new Map<number, () => void>();
    let nextId = 0;
    let scheduled = 0;
    let canceled = 0;
    w.requestIdleCallback = (cb) => {
      scheduled++;
      const id = ++nextId;
      pending.set(id, cb);
      return id;
    };
    w.cancelIdleCallback = (id) => {
      canceled++;
      pending.delete(id);
    };

    const ran: number[] = [];
    function Harness({ active, resetKey, version }: { active: boolean; resetKey: string; version: number }) {
      useCoalescedIdleWork(active, resetKey, () => ran.push(version), version);
      return null;
    }

    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      for (let v = 1; v <= 20; v++) {
        await act(async () => root.render(<Harness active resetKey="tab-1" version={v} />));
      }
      expect(scheduled).toBe(1);
      expect(canceled).toBe(0);
      expect(ran).toEqual([]);

      // Fire the single pending idle callback — it sees the latest version (20).
      const cbs = [...pending.values()];
      pending.clear();
      for (const cb of cbs) cb();
      expect(ran).toEqual([20]);

      // Deactivating cancels a newly queued callback cleanly.
      await act(async () => root.render(<Harness active resetKey="tab-1" version={21} />));
      expect(scheduled).toBe(2);
      await act(async () => root.render(<Harness active={false} resetKey="tab-1" version={21} />));
      expect(canceled).toBe(1);
      expect(pending.size).toBe(0);
    } finally {
      await act(async () => root.unmount());
      w.requestIdleCallback = origRic;
      w.cancelIdleCallback = origCic;
    }
  });

  it("coalesces repeated paint probes into one double-rAF without canceling on every chunk", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const g = globalThis as unknown as {
      requestAnimationFrame?: (cb: FrameRequestCallback) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    const origRaf = g.requestAnimationFrame;
    const origCaf = g.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let nextId = 0;
    let requested = 0;
    let canceled = 0;
    g.requestAnimationFrame = (cb) => {
      requested++;
      const id = ++nextId;
      frames.set(id, cb);
      return id;
    };
    g.cancelAnimationFrame = (id) => {
      canceled++;
      frames.delete(id);
    };

    const recorded: Array<{ tabId: string; tail: string | null }> = [];
    function Harness({ tabId, tail }: { tabId: string; tail: string | null }) {
      useCoalescedAfterPaint(tabId, tail, (t, s) => recorded.push({ tabId: t, tail: s }));
      return null;
    }

    const host = document.createElement("div");
    const root = createRoot(host);
    const flushFrame = () => {
      const batch = [...frames.values()];
      frames.clear();
      for (const cb of batch) cb(performance.now());
    };
    try {
      for (let i = 1; i <= 20; i++) {
        await act(async () => root.render(<Harness tabId="tab-1" tail={`m1#${i * 10}`} />));
      }
      // Only 1 outer rAF was requested; zero cancellations across 20 chunks.
      expect(requested).toBe(1);
      expect(canceled).toBe(0);
      flushFrame();
      expect(recorded).toEqual([]);
      expect(requested).toBe(2);
      flushFrame();
      expect(recorded).toEqual([{ tabId: "tab-1", tail: "m1#200" }]);

      // Re-rendering with the same already-recorded tail schedules nothing.
      await act(async () => root.render(<Harness tabId="tab-1" tail="m1#200" />));
      expect(requested).toBe(2);

      // Switching tabs cancels any pending probe for the old tab.
      await act(async () => root.render(<Harness tabId="tab-1" tail="m1#210" />));
      await act(async () => root.render(<Harness tabId="tab-2" tail="m2#5" />));
      expect(canceled).toBeGreaterThan(0);
      flushFrame();
      flushFrame();
      expect(recorded[recorded.length - 1]).toEqual({ tabId: "tab-2", tail: "m2#5" });
    } finally {
      await act(async () => root.unmount());
      g.requestAnimationFrame = origRaf;
      g.cancelAnimationFrame = origCaf;
    }
  });

  it("reuses map and set references when entries are unchanged", () => {
    const m1 = new Map([[0, "Today"], [5, "Yesterday"]]);
    const m2 = new Map([[0, "Today"], [5, "Yesterday"]]);
    const m3 = new Map([[0, "Today"], [5, "10 April 2026"]]);
    expect(reuseEqualMap(m1, m2)).toBe(m1);
    expect(reuseEqualMap(m1, m3)).toBe(m3);

    const s1 = new Set(["a", "b"]);
    const s2 = new Set(["a", "b"]);
    const s3 = new Set(["a", "c"]);
    expect(reuseEqualSet(s1, s2)).toBe(s1);
    expect(reuseEqualSet(s1, s3)).toBe(s3);
  });
});

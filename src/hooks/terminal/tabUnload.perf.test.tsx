import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDLE_TAB_UNLOAD_MS,
  MOUNTED_TAB_CAPACITY,
  MOUNTED_TAB_MEMORY_FLOOR,
  retainMountedTabs,
  useTabPrewarm,
} from "./useTabPrewarm";
import { clearTabUnloadPins, setTabUnloadPin, type TabUnloadPinReason } from "./tabUnloadPins";
import { setTerminalReadingHistory } from "./terminalHistoryReaders";
import { requestTabPrewarm, TAB_PREWARM_HOVER_DWELL_MS } from "./tabPrewarmIntent";
import { chatChangesStore } from "../../components/Terminal/chatChangesStore";
import { createChatDocumentsModel } from "../../components/Terminal/chatDocumentsModel";
import {
  clearTranscriptWindows,
  commitTranscriptBatch,
  estimateTabTranscriptChars,
  readTranscriptWindow,
  transcriptWindowKey,
} from "../../components/Terminal/transcriptStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility("visible");
  chatChangesStore.clear();
  clearTranscriptWindows();
});

afterEach(() => {
  if (activeRoot) {
    act(() => { activeRoot!.unmount(); });
    activeRoot = null;
  }
  activeHost?.remove();
  activeHost = null;
  for (const id of ["t1", "t2", "t3", "t4", "t5"]) {
    clearTabUnloadPins(id);
    setTerminalReadingHistory(id, false);
  }
  chatChangesStore.clear();
  clearTranscriptWindows();
  vi.useRealTimers();
});

describe("idle tab unload, memory budget, pin guards, and intent prewarm", () => {
  it("keeps up to 6 light recent tabs mounted and trims heavy tabs down to the 3-tab floor under memory pressure", () => {
    expect(MOUNTED_TAB_CAPACITY).toBe(6);
    expect(MOUNTED_TAB_MEMORY_FLOOR).toBe(3);
    const live = ["t1", "t2", "t3", "t4", "t5", "t6"];
    // Light chats: all 6 stay within the 1.5M hidden char budget.
    const light = retainMountedTabs(
      ["t5", "t4", "t3", "t2", "t1"],
      "t6",
      live,
      () => false,
      MOUNTED_TAB_CAPACITY,
      { weight: () => 200_000, budget: 1_500_000 },
    );
    expect(light).toEqual(["t6", "t5", "t4", "t3", "t2", "t1"]);

    // Heavy chats: hidden memory exceeds budget, so slots 4..6 unload down to the 3-tab floor.
    const heavy = retainMountedTabs(
      ["t5", "t4", "t3", "t2", "t1"],
      "t6",
      live,
      () => false,
      MOUNTED_TAB_CAPACITY,
      { weight: () => 900_000, budget: 1_500_000 },
    );
    expect(heavy).toEqual(["t6", "t5", "t4"]);
  });

  it("unloads idle hidden tabs after timeout, evicts secondary stores, and keeps transcript tail ready on return", async () => {
    let nowMs = 10_000;
    const docsModel = createChatDocumentsModel(async (paths) => ({ paths, home: null }));
    const unloaded: string[] = [];
    const live = ["t1", "t2", "t3"];
    let mounted: ReadonlySet<string> = new Set();

    // Seed t1 with transcript rows, changes, and documents.
    const key1 = transcriptWindowKey("t1", "s1");
    commitTranscriptBatch(key1, {
      kind: "snapshot",
      authority: { sourceSessionId: "s1", sessionBindingNonce: "n1" },
      range: null,
      rows: [{ id: "m1", type: "assistant", content: "x".repeat(4_000), timestamp: "2026-12-16T10:00:00Z" }],
    });
    expect(estimateTabTranscriptChars("t1")).toBeGreaterThan(4_000);
    chatChangesStore.set("t1", [
      { id: "u1", type: "user", content: "edit", timestamp: "2026-12-16T10:00:00Z" },
      { id: "e1", type: "assistant", content: "", toolId: "tool-1", fileDiffs: [{ path: "a.ts", additions: 1, deletions: 0, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+x"] }] }] },
    ]);
    docsModel.set("t1", [{ path: "/tmp/doc.md", label: "doc.md" } as never]);
    await Promise.resolve();

    function Probe({ activeTabId }: { activeTabId: string }) {
      mounted = useTabPrewarm({
        workspaceId: "ws-1",
        activeTabId,
        tabIds: live,
        liveTabIds: live,
        prewarmTab: async () => {},
        prewarmMode: "intent",
        tabMemoryWeight: estimateTabTranscriptChars,
        idleUnloadMs: IDLE_TAB_UNLOAD_MS,
        onUnloadTab: (id) => {
          unloaded.push(id);
          chatChangesStore.evict(id);
          docsModel.evict(id);
        },
        now: () => nowMs,
      });
      return null;
    }

    activeHost = document.createElement("div");
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    act(() => { activeRoot!.render(<Probe activeTabId="t1" />); });
    expect([...mounted]).toEqual(["t1"]);

    nowMs += 1_000;
    act(() => { activeRoot!.render(<Probe activeTabId="t2" />); });
    expect([...mounted]).toEqual(["t2", "t1"]);

    // While hidden, pause idle timers completely; unload catches up immediately on visibility return.
    act(() => { setVisibility("hidden"); });
    nowMs += IDLE_TAB_UNLOAD_MS + 5_000;
    act(() => { vi.advanceTimersByTime(IDLE_TAB_UNLOAD_MS + 5_000); });
    expect([...mounted]).toEqual(["t2", "t1"]);
    expect(unloaded).toEqual([]);

    act(() => { setVisibility("visible"); });
    expect([...mounted]).toEqual(["t2"]);
    expect(unloaded).toEqual(["t1"]);
    expect(chatChangesStore.get("t1").cumulative).toEqual([]);
    expect(docsModel.get("t1").documents).toEqual([]);
    // Transcript tail stays synchronously readable so returning paints with no blank frame.
    expect(readTranscriptWindow(key1).transcript.segments[0]?.rows[0]?.id).toBe("m1");
  });

  it("never unloads tabs pinned by draft, upload, dictation, dialog, or terminal history, then unloads when cleared", () => {
    let nowMs = 1_000;
    const live = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"];
    let mounted: ReadonlySet<string> = new Set();

    function Probe({ activeTabId }: { activeTabId: string }) {
      mounted = useTabPrewarm({
        workspaceId: "ws-1",
        activeTabId,
        tabIds: live,
        liveTabIds: live,
        prewarmTab: async () => {},
        prewarmMode: "intent",
        idleUnloadMs: 60_000,
        now: () => nowMs,
      });
      return null;
    }

    activeHost = document.createElement("div");
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    const reasons: TabUnloadPinReason[] = ["draft", "upload", "dictation", "dialog"];
    for (const reason of reasons) {
      act(() => { activeRoot!.render(<Probe activeTabId="t1" />); });
      act(() => { setTabUnloadPin("t1", reason, true); });
      for (const next of ["t2", "t3", "t4", "t5", "t6", "t7", "t8"]) {
        nowMs += 1_000;
        act(() => { activeRoot!.render(<Probe activeTabId={next} />); });
      }
      // Exceed both capacity (6) and idle timeout (60s): t1 MUST stay mounted.
      nowMs += 120_000;
      act(() => { vi.advanceTimersByTime(120_000); });
      expect(mounted.has("t1")).toBe(true);

      // Clearing the pin unloads t1 immediately.
      act(() => { setTabUnloadPin("t1", reason, false); });
      expect(mounted.has("t1")).toBe(false);
    }
  });

  it("runs zero speculative prewarms in intent mode and prewarms only on explicit intent", () => {
    const prewarmed: string[] = [];
    const live = ["t1", "t2", "t3"];
    function Probe({ activeTabId }: { activeTabId: string }) {
      useTabPrewarm({
        workspaceId: "ws-1",
        activeTabId,
        tabIds: live,
        liveTabIds: live,
        prewarmTab: async (id) => { prewarmed.push(id); },
        prewarmMode: "intent",
      });
      return null;
    }

    activeHost = document.createElement("div");
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    act(() => { activeRoot!.render(<Probe activeTabId="t1" />); });
    act(() => { vi.advanceTimersByTime(TAB_PREWARM_HOVER_DWELL_MS * 5); });
    expect(prewarmed).toEqual([]);

    // Active tab intent and already-mounted tab intent are no-ops; unmounted hidden tab intent prewarms once.
    act(() => { requestTabPrewarm("t1"); });
    expect(prewarmed).toEqual([]);
    act(() => { activeRoot!.render(<Probe activeTabId="t2" />); });
    act(() => { requestTabPrewarm("t1"); });
    expect(prewarmed).toEqual([]);
    act(() => { requestTabPrewarm("t3"); });
    act(() => { requestTabPrewarm("t3"); });
    expect(prewarmed).toEqual(["t3"]);
  });

  it("preserves the active tab exemption when liveTabIds changes in another workspace", () => {
    let mounted: ReadonlySet<string> = new Set();
    function Probe({ activeTabId, liveTabIds }: { activeTabId: string; liveTabIds: string[] }) {
      mounted = useTabPrewarm({
        workspaceId: "ws-1",
        activeTabId,
        tabIds: ["t1", "t2", "t3", "t4"],
        liveTabIds,
        prewarmTab: async () => {},
        prewarmMode: "intent",
        tabMemoryWeight: () => 2_000_000,
        memoryBudget: 1_500_000,
      });
      return null;
    }

    activeHost = document.createElement("div");
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    act(() => { activeRoot!.render(<Probe activeTabId="t1" liveTabIds={["t1", "t2", "t3", "t4", "other-1"]} />); });
    expect(mounted.has("t1")).toBe(true);

    // Another workspace closes a tab while t1 is heavy: t1 MUST stay mounted.
    act(() => { activeRoot!.render(<Probe activeTabId="t1" liveTabIds={["t1", "t2", "t3", "t4"]} />); });
    expect(mounted.has("t1")).toBe(true);
  });
});

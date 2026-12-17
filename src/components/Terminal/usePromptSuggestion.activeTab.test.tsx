import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { fireResync } from "../../lib/resync";
import {
  clearConsumedTurnKeysCache,
  type PromptSuggestionBlockers,
  type PromptSuggestionPayload,
} from "./promptSuggestionModel";
import {
  __setPromptSuggestionClientForTest,
  usePromptSuggestion,
} from "./usePromptSuggestion";

function unblocked(): PromptSuggestionBlockers {
  return {
    draftEmpty: true,
    hasAttachments: false,
    hasCapsules: false,
    hasReply: false,
    agentBusy: false,
    hasPendingPrompt: false,
    hasPluginError: false,
    pickerOpen: false,
    mentionPickerOpen: false,
    composing: false,
    voiceActive: false,
    isActive: true,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
}

afterEach(() => {
  __setPromptSuggestionClientForTest(null);
  clearConsumedTurnKeysCache();
});

describe("usePromptSuggestion active-tab scoping", () => {
  it("loads and resyncs only the active tab across 30 mounted tabs and never flashes stale suggestions on switch", async () => {
    const reactEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const fetchLog: string[] = [];
    const activeSubscribers = new Set<(payload: PromptSuggestionPayload) => void>();
    const serverByTab = new Map<string, PromptSuggestionPayload | null>();
    serverByTab.set("tab-0", { tab_id: "tab-0", turn_key: "t0-1", text: "Initial tab-0 hint" });
    serverByTab.set("tab-1", { tab_id: "tab-1", turn_key: "t1-1", text: "Fresh tab-1 hint" });

    let deferredFetch: {
      tabId: string;
      resolve: (payload: PromptSuggestionPayload | null) => void;
    } | null = null;
    let deferNextFetch = false;

    __setPromptSuggestionClientForTest({
      fetch(id) {
        fetchLog.push(id);
        if (deferNextFetch) {
          deferNextFetch = false;
          return new Promise<PromptSuggestionPayload | null>((resolve) => {
            deferredFetch = { tabId: id, resolve };
          });
        }
        return Promise.resolve(serverByTab.get(id) ?? null);
      },
      async dismiss(id, turnKey) {
        const cur = serverByTab.get(id);
        if (!turnKey || cur?.turn_key === turnKey) serverByTab.set(id, null);
      },
      async subscribe(handler) {
        activeSubscribers.add(handler);
        return () => { activeSubscribers.delete(handler); };
      },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const latestByTab = new Map<string, ReturnType<typeof usePromptSuggestion>>();
    const renderedOfferedHistory: Array<{ tabId: string; offered: string | null }> = [];
    let setActiveTab!: (id: string) => void;

    function TabProbe({ tabId, isActive }: { tabId: string; isActive: boolean }) {
      const res = usePromptSuggestion(
        tabId,
        { ...unblocked(), isActive },
        true,
        `codex:${tabId}`,
        false,
      );
      latestByTab.set(tabId, res);
      if (isActive) renderedOfferedHistory.push({ tabId, offered: res.offered?.text ?? null });
      return null;
    }

    function Desk() {
      const [activeId, setActiveId] = useState("tab-0");
      setActiveTab = setActiveId;
      return (
        <>
          {Array.from({ length: 30 }, (_, index) => {
            const id = `tab-${index}`;
            return <TabProbe key={id} tabId={id} isActive={activeId === id} />;
          })}
        </>
      );
    }

    try {
      await act(async () => { root.render(<Desk />); });
      await flush();

      // Only the 1 active tab fetches and subscribes on mount.
      expect(fetchLog).toEqual(["tab-0"]);
      expect(activeSubscribers.size).toBe(1);
      expect(latestByTab.get("tab-0")?.offered?.text).toBe("Initial tab-0 hint");

      // Resync while active fetches only the 1 active tab.
      fetchLog.length = 0;
      await act(async () => { fireResync(); });
      await flush();
      expect(fetchLog).toEqual(["tab-0"]);

      // Switch to tab-1: loads tab-1 once and cleans up tab-0 subscription.
      fetchLog.length = 0;
      await act(async () => { setActiveTab("tab-1"); });
      await flush();
      expect(fetchLog).toEqual(["tab-1"]);
      expect(activeSubscribers.size).toBe(1);
      expect(latestByTab.get("tab-1")?.offered?.text).toBe("Fresh tab-1 hint");

      // While tab-0 is inactive, server clears tab-0's suggestion.
      // Switch back to tab-0 with a pending fetch: old tab-0 hint must NEVER flash synchronously.
      serverByTab.set("tab-0", null);
      fetchLog.length = 0;
      renderedOfferedHistory.length = 0;
      deferNextFetch = true;
      await act(async () => { setActiveTab("tab-0"); });
      expect(fetchLog).toEqual(["tab-0"]);
      expect(renderedOfferedHistory.filter((entry) => entry.tabId === "tab-0").map((entry) => entry.offered))
        .not.toContain("Initial tab-0 hint");
      expect(latestByTab.get("tab-0")?.offered).toBeNull();

      // Resolving the deferred fetch keeps it null.
      await act(async () => { deferredFetch?.resolve(null); });
      await flush();
      expect(latestByTab.get("tab-0")?.offered).toBeNull();
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
      delete reactEnv.IS_REACT_ACT_ENVIRONMENT;
    }
  });
});

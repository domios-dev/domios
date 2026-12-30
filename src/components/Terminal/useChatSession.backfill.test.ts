// Run: npx tsx src/components/Terminal/useChatSession.backfill.test.ts
// Pins paged host ordering, foreign-epoch rejection, and one bounded reading window.
import { HOST_LOADED_ROW_LIMIT, type HostTranscriptPage, type HostTranscriptRow, type NormalizedChatMessage } from "@codeterm/chat-core";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  DEFAULT_HOST_EPOCH,
  hostBackfillPage,
  hostPage,
  hostPageResult,
  hostRow,
  hostStartPage,
} from "./hostTranscript.testSupport";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

function setupHookDom(): void {
  const hookWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  Object.defineProperty(globalThis, "window", { configurable: true, value: hookWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: hookWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: hookWindow.navigator });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: hookWindow.HTMLElement });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: hookWindow.Event });
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: hookWindow.CustomEvent });
}

function msg(id: string, content: string, ts: number, seq: number): HostTranscriptRow {
  return hostRow(id, seq, content, { timestamp: String(ts) });
}

interface HookView {
  loading: boolean;
  allMessages: NormalizedChatMessage[];
  enrichedCount: number;
  hasHiddenOlder: boolean;
  hasNewerMessages: boolean;
  canBackfillOlder: boolean;
  backfillLoading: boolean;
  loadOlder: () => unknown;
  showLatest: () => void;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function main(): Promise<void> {
  setupHookDom();
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");
  setEventStreamId("fixture-stream");
  clearHostChatPictures();

  const PAGE_SIZE = 100;
  const state = {
    epoch: DEFAULT_HOST_EPOCH,
    snapshot: [] as HostTranscriptRow[],
    start: 0,
    end: 0,
    older: "complete" as HostTranscriptPage["older"],
    pages: new Map<number, HostTranscriptPage>(),
    beforePages: new Map<string, HostTranscriptPage>(),
    backfillCalls: [] as Array<{ beforeOffset?: number; beforeId?: string }>,
  };

  (bridge as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(async () => () => {});
  (bridge as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(
    async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        return hostStartPage(
          args.subscriptionId,
          hostPage([...state.snapshot], {
            epoch: state.epoch,
            revision: 1,
            start: state.start,
            end: state.end,
            older: state.older,
          }),
        );
      }
      if (command === "chat_backfill") {
        const beforeOffset = Number(args.beforeOffset);
        state.backfillCalls.push({ beforeOffset });
        const page = state.pages.get(beforeOffset);
        if (!page) throw new Error(`no page for ${beforeOffset}`);
        return hostBackfillPage(page);
      }
      if (command === "chat_page") {
        const target = args.target as { kind: string; id: string } | undefined;
        state.backfillCalls.push({ beforeId: target?.id });
        const page = target?.id ? state.beforePages.get(target.id) : undefined;
        if (!page) throw new Error(`no page before ${target?.id}`);
        return hostPageResult(page);
      }
      return {};
    },
  );

  let view: HookView | null = null;
  const v = (): HookView => {
    if (!view) throw new Error("hook view not rendered");
    return view;
  };
  function Harness({ tabId = "tab" }: { tabId?: string }) {
    const session = useChatSession({
      tabId,
      agentSessionId: "sid-1",
      sessionBindingNonce: "nonce-1",
      active: true,
    });
    view = {
      loading: session.loading,
      allMessages: session.allMessages,
      enrichedCount: session.enrichedMessages.length,
      hasHiddenOlder: session.hasHiddenOlder,
      hasNewerMessages: session.hasNewerMessages,
      canBackfillOlder: session.canBackfillOlder,
      backfillLoading: session.backfillLoading,
      loadOlder: session.loadOlder,
      showLatest: session.showLatest,
    };
    return null;
  }

  try {
    // Large session: bounded tail page with older history available.
    state.snapshot = Array.from({ length: PAGE_SIZE }, (_, i) => msg(`s-${i}`, `snap-${i}`, 20_000 + i, 5000 + i));
    state.start = 5000;
    state.end = 8000;
    state.older = "available";
    state.beforePages.set("s-0", hostPage(
      Array.from({ length: PAGE_SIZE }, (_, i) =>
        msg(`p1-${i}`, `page1-${i}`, i === PAGE_SIZE - 1 ? 20_000 : 10_000 + i, 3000 + i)),
      { epoch: DEFAULT_HOST_EPOCH, revision: 1, start: 3000, end: 5000, older: "available" },
    ));
    state.beforePages.set("p1-0", hostPage(
      Array.from({ length: 10 }, (_, i) => msg(`p2-${i}`, `page2-${i}`, 5_000 + i, i)),
      { epoch: DEFAULT_HOST_EPOCH, revision: 1, start: 0, end: 3000, older: "complete" },
    ));

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(createElement(Harness)); });
    await flush();

    assert(!v().loading, "session attached");
    assert(!v().hasHiddenOlder, "small snapshot hides nothing locally");
    assert(v().canBackfillOlder, "available older history exposes the backfill control");

    // --- page 1: fetch, merge before snapshot, boundary tie kept in host seq order ---
    await act(async () => { void v().loadOlder(); });
    await flush();
    assert((state.backfillCalls.length as number) === 1, "one bounded backfill request per click");
    assert(state.backfillCalls[0].beforeId === "s-0", "backfill pages before the first loaded canonical row");
    {
      const contents = v().allMessages.map((m) => m.content);
      assert(contents[0] === "page1-0", `older page sorts first (got ${contents[0]})`);
      const boundary = contents.indexOf(`page1-${PAGE_SIZE - 1}`);
      const snapFirst = contents.indexOf("snap-0");
      assert(boundary >= 0 && snapFirst >= 0 && boundary < snapFirst,
        "host seq order keeps older page rows before the snapshot despite an equal timestamp");
      assert(v().canBackfillOlder, "cursor advanced to the next older window");
    }

    // --- page 2: exhausts history, control disappears ---
    await act(async () => { void v().loadOlder(); });
    await flush();
    assert((state.backfillCalls.length as number) === 2, "second click pages once more");
    assert(state.backfillCalls[1].beforeId === "p1-0", "second page uses the new first loaded canonical row");
    assert(!v().canBackfillOlder, "reaching complete history ends paging");
    assert(v().allMessages.some((m) => m.content === "page2-0"), "second page merged");
    assert(
      v().allMessages.map((m) => m.content).indexOf("page2-9") <
        v().allMessages.map((m) => m.content).indexOf("page1-0"),
      "pages keep order across fetches",
    );

    // Exhausted cursor does not request again.
    {
      const before = v().allMessages.length;
      await act(async () => { void v().loadOlder(); });
      await flush();
      assert((state.backfillCalls.length as number) === 2, "no backfill once older is complete");
      assert(v().allMessages.length === before, "no extra messages merged");
    }

    await act(async () => root.unmount());
    host.remove();
    clearHostChatPictures();

    // --- authority: a foreign-epoch backfill response is never merged ---
    {
      state.epoch = "epoch-own";
      state.snapshot = [msg("own-0", "own-0", 1000, 500)];
      state.start = 500;
      state.end = 501;
      state.older = "available";
      state.beforePages.clear();
      state.beforePages.set("own-0", hostPage([msg("foreign", "foreign", 1, 0)], {
        epoch: "epoch-foreign",
        revision: 1,
        start: 0,
        end: 500,
        older: "complete",
      }));
      const hostForeign = document.createElement("div");
      document.body.appendChild(hostForeign);
      const rootForeign = createRoot(hostForeign);
      await act(async () => { rootForeign.render(createElement(Harness, { tabId: "tab-foreign" })); });
      await flush();
      await act(async () => { void v().loadOlder(); });
      await flush();
      assert(!v().allMessages.some((m) => m.content === "foreign"), "foreign-epoch backfill row was merged");
      await act(async () => rootForeign.unmount());
      hostForeign.remove();
      clearHostChatPictures();
    }

    // --- detached history is one bounded reading window; show-latest returns to the tail ---
    {
      const total = HOST_LOADED_ROW_LIMIT + 220;
      const allBulk = Array.from({ length: total }, (_, i) => msg(`b-${i}`, `bulk-${i}`, 30_000 + i, i));
      state.epoch = "epoch-bulk";
      state.snapshot = allBulk;
      state.start = 0;
      state.end = total;
      state.older = "complete";
      state.backfillCalls = [];
      state.beforePages.clear();
      const firstTailId = `b-${total - HOST_LOADED_ROW_LIMIT}`;
      state.beforePages.set(firstTailId, hostPage(allBulk.slice(0, total - HOST_LOADED_ROW_LIMIT), {
        epoch: "epoch-bulk",
        revision: 1,
        start: 0,
        end: total - HOST_LOADED_ROW_LIMIT,
        older: "complete",
      }));

      const host2 = document.createElement("div");
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      await act(async () => { root2.render(createElement(Harness, { tabId: "tab-bulk" })); });
      await flush();

      assert(v().allMessages.length === HOST_LOADED_ROW_LIMIT, `initial window holds bounded tail (${v().allMessages.length})`);
      assert(v().hasHiddenOlder && v().canBackfillOlder, "evicted older items remain reachable by exact ID");
      assert(!v().hasNewerMessages, "initial tail has no newer evicted rows");

      await act(async () => { void v().loadOlder(); });
      await flush();
      assert(state.backfillCalls.length === 1 && state.backfillCalls[0].beforeId === firstTailId,
        "detached reading pages before the exact evicted edge ID");
      assert(v().allMessages.length <= HOST_LOADED_ROW_LIMIT, "detached reading stays bounded within window limit");
      assert(v().allMessages[0]?.id === "b-0", "older evicted rows are loaded in order");
      assert(v().hasNewerMessages, "sliding into older history records newer tail eviction");

      await act(async () => { v().showLatest(); });
      await flush();
      assert(!v().hasNewerMessages, "show-latest returns to the tail");
      assert(v().allMessages.length === HOST_LOADED_ROW_LIMIT, "show-latest holds bounded tail");
      assert(v().allMessages[v().allMessages.length - 1]?.id === `b-${total - 1}`, "show-latest ends at the newest row");

      await act(async () => root2.unmount());
      host2.remove();
    }

    console.log("chat backfill paging checks passed");
  } finally {
    clearHostChatPictures();
    setEventStreamId(null);
    (bridge as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(null);
    (bridge as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(null);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  DEFAULT_HOST_EPOCH,
  hostBackfillPage,
  hostPage,
  hostRow,
  hostStartPage,
  hostStartChanges,
} from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";

const rows = (start: number, end: number): HostTranscriptRow[] =>
  Array.from({ length: end - start }, (_, index) =>
    hostRow(`item-${start + index}`, start + index, `answer-${start + index}`),
  );

function installDom(): Window {
  const browser = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: browser },
    document: { configurable: true, value: browser.document },
    navigator: { configurable: true, value: browser.navigator },
    Event: { configurable: true, value: browser.Event },
    CustomEvent: { configurable: true, value: browser.CustomEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  return browser;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

test("empty consumed backfill page advances to an older visible page", async () => {
  const browser = installDom();
  clearHostChatPictures();
  setEventStreamId("fixture-stream");
  const requests: number[] = [];
  let releasePage!: (value: unknown) => void;
  const nextPage = new Promise(resolve => { releasePage = resolve; });
  __setListenForTest(async () => () => {});
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_start") {
      return hostStartPage(
        args?.subscriptionId,
        hostPage(rows(200, 201), { epoch: DEFAULT_HOST_EPOCH, revision: 1, start: 800_000, end: 1_200_000, older: "available" }),
      );
    }
    if (command === "chat_page") {
      assert.deepEqual(args?.target, { kind: "before", id: "item-200" });
      // The owning host consumes empty source records before returning the exact-ID page.
      requests.push(800_000, 403_000);
      return nextPage;
    }
    return [];
  }) as Parameters<typeof __setInvokeForTest>[0]);
  let chat: ReturnType<typeof useChatSession> | undefined;
  function Harness() {
    chat = useChatSession({ tabId: "history", agentSessionId: "session", sessionBindingNonce: "nonce" });
    return createElement("output", null, chat.allMessages.map((row) => row.content).join(","));
  }
  const host = document.createElement("main");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Harness)));
    await flush();
    await act(async () => { chat?.loadOlder(); });
    await flush();
    assert.deepEqual(requests, [800_000, 403_000]);
    assert.equal(chat?.backfillLoading, true);
    assert.equal(host.textContent, "answer-200");
    await act(async () => {
      releasePage(hostBackfillPage(hostPage(rows(0, 1), {
        epoch: DEFAULT_HOST_EPOCH,
        revision: 1,
        start: 0,
        end: 403_000,
        older: "complete",
      })));
      await Promise.resolve();
    });
    await flush();
    assert.equal(chat?.backfillLoading, false);
    assert.equal(host.textContent, "answer-0,answer-200");
    assert.equal(chat?.canBackfillOlder, false);
  } finally {
    releasePage(hostBackfillPage(hostPage([], { epoch: DEFAULT_HOST_EPOCH, revision: 1, start: 0, end: 403_000, older: "complete" })));
    await act(async () => root.unmount());
    clearHostChatPictures();
    setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    await browser.happyDOM.abort();
  }
});

test("recovery snapshot keeps the detached reader's loaded row visible", async () => {
  const browser = installDom();
  clearHostChatPictures();
  setEventStreamId("fixture-stream");
  let starts = 0;
  __setListenForTest(async () => () => {});
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_start") {
      starts++;
      const known = args?.knownCut as { epoch: string; revision: number } | undefined;
      if (known?.epoch === DEFAULT_HOST_EPOCH && known.revision === 1) {
        return hostStartChanges(args?.subscriptionId, DEFAULT_HOST_EPOCH, 1, []);
      }
      return hostStartPage(
        args?.subscriptionId,
        hostPage(rows(200, 400), { epoch: DEFAULT_HOST_EPOCH, revision: 1, start: 200, end: 400, older: "available" }),
      );
    }
    if (command === "chat_page") {
      return hostBackfillPage(hostPage(rows(0, 200), {
        epoch: DEFAULT_HOST_EPOCH,
        revision: 1,
        start: 0,
        end: 200,
        older: "complete",
      }));
    }
    return [];
  }) as Parameters<typeof __setInvokeForTest>[0]);
  let chat: ReturnType<typeof useChatSession> | undefined;
  function Harness() {
    chat = useChatSession({ tabId: "reader", agentSessionId: "session", sessionBindingNonce: "nonce" });
    return createElement("output", null, chat.enrichedMessages.map((row) => row.msg.content).join(","));
  }
  const host = document.createElement("main");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Harness)));
    await flush();
    await act(async () => { chat?.loadOlder(); });
    await flush();
    await act(async () => { assert.equal(await chat?.prepareMessage("item-50"), true); });
    const detached = host.textContent;
    assert.ok(detached?.includes("answer-50"));
    await act(async () => chat?.retry());
    await flush();
    assert.equal(starts, 2);
    assert.equal(chat?.allMessages.length, 400);
    assert.equal(host.textContent, detached);
  } finally {
    await act(async () => root.unmount());
    clearHostChatPictures();
    setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    await browser.happyDOM.abort();
  }
});

test("rows from the host's session log join above the loaded ones and end with what is still kept", async () => {
  const browser = installDom();
  clearHostChatPictures();
  setEventStreamId("fixture-stream");
  const loaded = 2 ** 40;
  const asked: unknown[] = [];
  __setListenForTest(async () => () => {});
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_start") {
      return hostStartPage(
        args?.subscriptionId,
        hostPage(rows(300, 400), { epoch: DEFAULT_HOST_EPOCH, revision: 1, start: loaded, end: loaded + 100, older: "available" }),
      );
    }
    if (command !== "chat_page") return [];
    const beforeId = (args?.target as { kind?: string; id?: string } | undefined)?.id;
    asked.push(beforeId);
    return beforeId === "item-300"
      ? hostBackfillPage(hostPage(rows(100, 300), {
          epoch: DEFAULT_HOST_EPOCH,
          revision: 1,
          start: loaded - 200,
          end: loaded,
          older: "available",
        }))
      : hostBackfillPage(hostPage(rows(50, 100), {
          epoch: DEFAULT_HOST_EPOCH,
          revision: 1,
          start: 0,
          end: loaded - 200,
          older: "lost",
        }));
  }) as Parameters<typeof __setInvokeForTest>[0]);
  let chat: ReturnType<typeof useChatSession> | undefined;
  function Harness() {
    chat = useChatSession({ tabId: "logged", agentSessionId: "session", sessionBindingNonce: "nonce" });
    return null;
  }
  const root = createRoot(document.createElement("main"));
  try {
    await act(async () => root.render(createElement(Harness)));
    await flush();
    for (let step = 0; step < 6 && chat?.canBackfillOlder; step++) {
      await act(async () => { chat?.loadOlder(); });
      await flush();
    }
    assert.deepEqual(asked, ["item-300", "item-100"]);
    assert.deepEqual(chat?.allMessages.map(row => row.id), rows(50, 400).map(row => row.id));
    assert.equal(chat?.backfillNotice, "lost");
  } finally {
    await act(async () => root.unmount());
    clearHostChatPictures();
    setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    await browser.happyDOM.abort();
  }
});

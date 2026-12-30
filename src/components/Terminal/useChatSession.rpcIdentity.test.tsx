import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { clearHostChatPictures } from "./hostChatPictures";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { useChatSession } from "./useChatSession";
import type { HostTranscriptChange, HostTranscriptPage, HostTranscriptRow } from "@codeterm/chat-core";

const browser = new Window();
Object.defineProperties(globalThis, {
  window: { configurable: true, value: browser },
  document: { configurable: true, value: browser.document },
  navigator: { configurable: true, value: browser.navigator },
  Event: { configurable: true, value: browser.Event },
  CustomEvent: { configurable: true, value: browser.CustomEvent },
  IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
});

async function main() {
  let handler: ((event: { payload: { tab_id: string; transcript_change: HostTranscriptChange } }) => void) | undefined;
  const epoch = "owning-rpc-visit";
  const row = { id: "assistant-i", type: "assistant" as const, content: "answer", seq: 1 };
  let snapshot: HostTranscriptRow[] = [row];
  let revision = 1;
  let start = 0;
  let end = 1;
  let backfills = 0;
  let releaseBackfill!: (page: HostTranscriptPage) => void;
  const pendingBackfill = new Promise<HostTranscriptPage>(resolve => { releaseBackfill = resolve; });
  const page = (rows = snapshot, cut = revision): HostTranscriptPage => ({ epoch, revision: cut, rows, start, end, older: "available" });
  const publish = (next: HostTranscriptRow[]) => handler?.({ payload: { tab_id: "rpc",
    transcript_change: { epoch, revision: ++revision, upserts: next, removals: [], appends: [] } } });
  setEventStreamId("fixture-stream");
  __setListenForTest(async (name, callback) => {
    if (name === "tab-chat-msg-rpc") handler = callback as typeof handler;
    return () => {};
  });
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_status") return [];
    if (command === "chat_start") return { transcript: { kind: "page", page: page() }, subscription_id: args?.subscriptionId };
    if (command === "chat_page") {
      backfills++;
      assert.deepEqual(args?.target, { kind: "before", id: "tail-0" });
      return { transcript: { kind: "page", page: backfills === 1 ? await pendingBackfill
        : { ...page([{ ...row, id: "older-i", content: "already live", seq: 0 }]), start: 0, end: 1, older: "complete" } } };
    }
    return {};
  }) as Parameters<typeof __setInvokeForTest>[0]);
  const host = document.createElement("main");
  document.body.append(host);
  let loadOlder: (() => unknown) | undefined;
  function Harness() {
    const chat = useChatSession({ tabId: "rpc", agentSessionId: "thread", sessionBindingNonce: "nonce" });
    loadOlder = chat.loadOlder;
    return createElement("output", null, chat.allMessages.map(({ id, content }) =>
      createElement("p", { key: id, "data-row-id": id }, content)));
  }
  let root = createRoot(host);
  const rendered = () => Array.from(host.querySelectorAll("p"), (element) => ({
    id: element.getAttribute("data-row-id"), content: element.textContent,
  }));
  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => publish([row]));
    assert.deepEqual(rendered(), [{ id: row.id, content: "answer" }], "snapshot and completion share one DOM row");
    await act(async () => publish([{ ...row, content: "answer grows" }]));
    assert.deepEqual(rendered(), [{ id: row.id, content: "answer grows" }]);
    await act(async () => publish([
      { ...row, id: "different-1", seq: 2, content: "equal" }, { ...row, id: "different-2", seq: 3, content: "equal" },
    ]));
    assert.deepEqual(rendered().map((item) => item.id), [row.id, "different-1", "different-2"]);
    await act(async () => root.unmount());
    clearHostChatPictures();
    start = 1;
    end = 201;
    revision = 10;
    snapshot = Array.from({ length: 200 }, (_, index) => ({
      id: `tail-${index}`, type: "assistant", content: `tail ${index}`, seq: index + 1,
    }));
    root = createRoot(host);
    await act(async () => root.render(createElement(Harness)));
    await act(async () => { await loadOlder?.(); });
    assert.equal(backfills, 1, "the first click requests canonical older rows directly");
    await act(async () => {
      publish([{ ...row, id: "older-i", content: "already live", seq: 0 }]);
      releaseBackfill({ ...page([{ ...row, id: "older-i", content: "old", seq: 0 }], 10), start: 0, end: 1, older: "complete" });
      await pendingBackfill;
    });
    assert.equal(rendered().length, 201, "backfill of an already-live item keeps one row");
    assert.deepEqual(rendered()[0], { id: "older-i", content: "already live" }, "older page cannot overwrite live content");
    console.log("RPC snapshot, completion, growth, backfill and equal-text identities passed");
  } finally {
    await act(async () => root.unmount());
    clearHostChatPictures(); setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    await browser.happyDOM.abort();
  }
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });

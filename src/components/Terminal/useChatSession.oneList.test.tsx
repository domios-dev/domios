import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { beginHostAttach, createHostList, receiveHostPage, timelineItemAliases, type HostTranscriptChange, type HostTranscriptPage, type NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { useChatSession } from "./useChatSession";
import { chatBodyView, chatRowVisible } from "./chatBodyVisibility";
import { clearHostChatPictures, hostChatScope, rememberHostChatPicture, retainHostChatPicture } from "./hostChatPictures";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { __setChatSendClockForTest, __setChatSendRepositoryForTest, forgetChatSendsInMemory, readChatSends } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { encodeChatSend } from "./chatSendDurableModel";
import type { ChatSendStatus } from "./chatSendStatus";
import { canRetryChatSend, deliverySendForRow, deliveryState } from "./chatDeliveryModel";

const TAB = "one-list-return";
const SESSION = "one-list-session";
const NONCE = "one-list-binding";
const KEY = hostChatScope(TAB, SESSION, NONCE);
const NOW = 1_798_655_400_000;
const content = "opaque";
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => { resolve = next; reject = fail; });
  return { promise, resolve, reject };
}
const earlier: NormalizedChatMessage[] = [
  { id: "old-thinking-1", seq: 1, type: "thinking", content, toolFlowId: "past-flow" },
  { id: "old-thinking-2", seq: 2, type: "thinking", content, toolFlowId: "past-flow" },
  { id: "old-tool", seq: 3, type: "tool_call", content: "", toolName: "Bash", toolId: "old-tool",
    toolInput: { command: "printf opaque" }, toolFlowId: "past-flow", toolStatus: "running", toolStartedAtMs: NOW - 7_500_000 },
];
const receipts: ChatSendStatus[] = Array.from({ length: 16 }, (_, index) => ({
  tab_id: TAB, send_id: `relay-${index}`, correlationId: `relay-${index}`, ledger_id: "one-list-ledger",
  sequence: index + 1, retained_from: 1, state: "delivered", error: null,
  matched_row: { ordinal: 1, source: { source_session_id: SESSION,
    record: { kind: "structured", thread_id: SESSION, item_id: `disk-relay-${index}` } } },
  system_send: { content, sent_at_ms: NOW - 6_000_000 + index * 1000,
    placement: { sourceSessionId: SESSION, toolFlowId: `flow-${index}`, inputMidTurn: false } },
}));
const hostRows: NormalizedChatMessage[] = [
  ...earlier.map(row => row.id === "old-tool" ? { ...row, toolStatus: "completed" as const, toolCompletedAtMs: NOW - 7_499_000 } : row),
  ...receipts.flatMap((status, index): NormalizedChatMessage[] => [
    { id: status.send_id, seq: 4 + index * 2, type: "user", content, sourceSessionId: SESSION,
      runtimeSourceItemId: `disk-relay-${index}`, toolFlowId: `flow-${index}`, inboundKind: "tab",
      timestamp: new Date(status.system_send!.sent_at_ms).toISOString() },
    { id: `answer-${index}`, seq: 5 + index * 2, type: "assistant", content,
      toolFlowId: `flow-${index}`, timestamp: new Date(status.system_send!.sent_at_ms + 500).toISOString() },
  ]),
];
const page = (rows: NormalizedChatMessage[], revision: number): HostTranscriptPage => ({ epoch: "owning-host-visit", revision,
  rows: rows.map(row => ({ ...row, inheritedFromSessionId: row.inheritedFromSessionId ?? undefined,
    segments: row.segments ?? undefined, pluginIconSvg: row.pluginIconSvg ?? undefined, seq: row.seq! })), start: 0, end: rows.length, older: "complete" });

for (const mode of ["page", "buffered-change", "buffered-gap", "failed-local", "failed-empty-local"] as const) test(
  `one host list on return after sixteen answered relays, attach=${mode}, records every opening commit`, async () => {
  const browser = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: browser }, document: { configurable: true, value: browser.document },
    navigator: { configurable: true, value: browser.navigator }, HTMLElement: { configurable: true, value: browser.HTMLElement },
    Event: { configurable: true, value: browser.Event }, CustomEvent: { configurable: true, value: browser.CustomEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  clearHostChatPictures(); forgetChatSendsInMemory(); setEventStreamId("fixture-stream");
  __setChatSendClockForTest(() => NOW);
  const hydration = deferred<void>();
  const response = deferred<Record<string, unknown>>();
  const repository = new MemoryChatSendRepository(() => NOW);
  repository.hydrationGate = hydration.promise;
  for (const [index, status] of receipts.entries()) repository.records.set(status.send_id, encodeChatSend(TAB, {
    id: status.send_id, correlationId: status.correlationId!, content, sentAtMs: status.system_send!.sent_at_ms,
    status, restored: true, ownedLocally: false,
  }, 1, index));
  __setChatSendRepositoryForTest(repository);
  const localFailure = mode === "failed-local" || mode === "failed-empty-local";
  const kept: NormalizedChatMessage[] = mode === "failed-empty-local" ? [] : [{ id: "previous-answer", seq: 0, type: "assistant", content }, ...earlier];
  const initial = beginHostAttach(createHostList());
  const releasePicture = retainHostChatPicture(KEY, TAB);
  rememberHostChatPicture(KEY, receiveHostPage(initial, initial.generation, page(kept, 1)));
  releasePicture();
  const keptIds = ["previous-answer", ...earlier.map(row => row.id)];
  let pageReleased = false;
  let starts = 0;
  const localId = "fresh-local";
  const own: NormalizedChatMessage = { id: "fresh-host-identity", seq: 40, type: "user", content };
  let publish: (change: HostTranscriptChange) => void = () => {};
  __setListenForTest((async (event: string, handler: (event: { payload: unknown }) => void) => {
    if (event === `tab-chat-msg-${TAB}`) publish = change => handler({ payload: { tab_id: TAB, transcript_change: change } });
    return () => {};
  }) as Parameters<typeof __setListenForTest>[0]);
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_status") { await hydration.promise; return receipts; }
    if (command === "chat_start") {
      starts++;
      return { ...(starts === 1 ? await response.promise : { transcript: { kind: "page", page: page(localFailure ? [...hostRows, own] : hostRows, 3) } }), subscription_id: args?.subscriptionId };
    }
    return [];
  }) as Parameters<typeof __setInvokeForTest>[0]);
  type Commit = { pageReleased: boolean; attached: boolean; ids: string[]; painted: string[]; members: string[][]; running: string[] };
  const commits: Commit[] = [];
  let latest: ReturnType<typeof useChatSession> | undefined;
  function Harness() {
    const chat = useChatSession({ tabId: TAB, agentSessionId: SESSION, sessionBindingNonce: NONCE,
      active: true, activityKind: "idle", transcriptOrder: "source" });
    latest = chat;
    const hasHeldWindow = chat.hasHeldWindow;
    const setupView = chatBodyView({ hasTranscript: chat.enrichedMessages.length > 0, hasHeldWindow,
      snapshotReady: chat.snapshotReady, chatLoading: chat.loading, attachmentError: chat.attachmentState === "failed" ? chat.error : null,
      unavailable: chat.transcriptUnavailable, bootView: { kind: "none" } });
    const painted = chat.enrichedMessages.filter(({ msg }) => chatRowVisible(msg, { setupView,
      hasHeldWindow, snapshotReady: chat.snapshotReady, attachmentState: chat.attachmentState, preSnapshotSends: [] }));
    useLayoutEffect(() => {
      commits.push({ pageReleased, attached: chat.attachmentState === "attached", ids: chat.allMessages.map(row => row.id),
        painted: painted.map(entry => entry.msg.id), members: painted.map(({ msg, item }) => [...new Set([
          msg.id, msg.sourceMessageId ?? msg.id, ...timelineItemAliases(item),
          ...(item.kind === "tool" ? item.event.stream?.entries.flatMap(entry => entry.kind === "thought" ? [entry.id] : []) ?? [] : []),
        ])]), running: chat.allMessages.filter(row => row.toolStatus === "running").map(row => row.id) });
    });
    return createElement("section", null, ...painted.map(({ msg }) => createElement("div", {
      key: msg.id, "data-chat-window-row": msg.id, "data-message-role": msg.type,
    })));
  }
  const host = document.createElement("main"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(createElement(Harness)); });
    await act(async () => { hydration.resolve(); await hydration.promise; });
    assert.equal(starts, 1, "one deferred attach was reached");
    assert.equal(readChatSends(TAB).length, 16, "sixteen durable delivered receipts hydrated while attach is pending");
    assert.equal(commits.some(commit => !commit.pageReleased), true, "opening commits were observed before page release");
    if (localFailure) {
      const status = (state: ChatSendStatus["state"], sequence: number): ChatSendStatus => ({ tab_id: TAB, send_id: own.id,
        correlationId: localId, ledger_id: "one-list-ledger", retained_from: 1, sequence, state, error: null });
      await act(async () => { latest!.addOptimistic(content, localId); });
      const admittedAt = commits.length - 1;
      assert.equal(host.querySelectorAll(`[data-chat-window-row="${localId}"]`).length, 1, "fresh local admission is visible before the page");
      await act(async () => { response.reject(new Error("fixture attach failed")); });
      assert.equal(latest!.attachmentState, "failed");
      if (mode === "failed-local") {
        await act(async () => latest!.observeChatSendStatus(status("submit_unconfirmed", 18)));
        const shown = latest!.allMessages.find(row => row.id === own.id)!;
        const receipt = deliverySendForRow(readChatSends(TAB), shown)!;
        assert.equal(receipt.id, localId); assert.equal(deliveryState(receipt), "uncertain"); assert.equal(canRetryChatSend(receipt), false);
        assert.equal(host.querySelectorAll(`[data-chat-window-row="${own.id}"]`).length, 1, "failed attach keeps the admitted input and its honest actions");
      }
      await act(async () => latest!.observeChatSendStatus(status("delivered", 19)));
      assert.equal(host.querySelectorAll(`[data-chat-window-row="${own.id}"]`).length, 1, "delivery before the row retains this already painted input");
      assert.equal(commits.filter(commit => !commit.pageReleased).some(commit => commit.painted.some(id => id.startsWith("relay-"))), false,
        "historical delivered receipts still cannot appear ahead of the page");
      pageReleased = true;
      await act(async () => latest!.retry());
      assert.equal(latest!.attachmentState, "attached");
      assert.equal(host.querySelectorAll(`[data-chat-window-row="${own.id}"]`).length, 1, "the canonical row takes over without a second bubble");
      assert.deepEqual(latest!.allMessages.map(row => row.id), [...hostRows, own].map(row => row.id));
      assert.equal(commits.slice(admittedAt).every(commit => commit.painted.filter(id => id === localId || id === own.id).length === 1), true,
        "every admission/status/canonical-row commit has exactly one representation, including direct local-to-host delivered adoption");
      return;
    }
    pageReleased = true;
    await act(async () => {
      if (mode !== "page") publish({ epoch: "owning-host-visit", revision: mode === "buffered-gap" ? 3 : 2,
        upserts: page(hostRows, 2).rows, removals: ["previous-answer"], appends: [] });
      response.resolve({ transcript: { kind: "page", page: mode === "page" ? page(hostRows, 2) : page(kept, 1) } });
      await response.promise;
    });
    assert.equal(latest?.attachmentState, "attached", "the requested attach response was applied");
    const prePageReceipts = commits.filter(commit => !commit.pageReleased).flatMap(commit => commit.painted.filter(value => !keptIds.includes(value)));
    const duplicateCommits = commits.filter(commit => new Set(commit.painted).size !== commit.painted.length);
    const before = new Map<string, Set<string>>();
    const orderChanges: string[][] = [];
    for (const commit of commits) for (let first = 0; first < commit.painted.length; first++) {
      const left = commit.painted[first];
      for (const right of commit.painted.slice(first + 1)) {
        if (before.get(right)?.has(left)) orderChanges.push([left, right]);
        const following = before.get(left) ?? new Set<string>();
        following.add(right); before.set(left, following);
      }
    }
    const expected = hostRows.map(row => row.id);
    const last = commits[commits.length - 1];
    const coverage = hostRows.map(row => ({ id: row.id, kind: row.type, count: last.members.filter(members =>
      members.includes(row.id) || Boolean(row.runtimeSourceItemId && members.includes(row.runtimeSourceItemId))).length }));
    const finalCoverageFailures = coverage.filter(row => row.count !== 1);
    process.stdout.write(`${JSON.stringify({ mode, commits, prePageReceipts, hostIds: expected, finalCoverage: coverage })}\n`);
    assert.deepEqual({ prePageReceipts, duplicateCommits, orderChanges, finalIds: last.ids, finalRunning: last.running, finalCoverageFailures },
      { prePageReceipts: [], duplicateCommits: [], orderChanges: [], finalIds: expected, finalRunning: [], finalCoverageFailures: [] },
      "opening keeps only the retained picture, then the host's current rows replace it atomically, in order, with the old tool completed");
  } finally {
    response.resolve({ transcript: { kind: "page", page: page(hostRows, 3) } });
    hydration.resolve();
    await act(async () => root.unmount()); host.remove(); clearHostChatPictures(); forgetChatSendsInMemory(); setEventStreamId(null);
    __setChatSendRepositoryForTest(null); __setChatSendClockForTest(null); __setInvokeForTest(null); __setListenForTest(null);
    await browser.happyDOM.abort();
  }
});

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import {
  beginHostAttach,
  createHostList,
  receiveHostChange,
  receiveHostPage,
  type HostListState,
  type HostTranscriptChange,
  type HostTranscriptPage,
  type HostTranscriptRow,
  type NormalizedChatMessage,
} from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../src/lib/bridge";
import { setEventStreamId } from "../../src/lib/eventStreamReady";
import { clearHostChatPictures } from "../../src/components/Terminal/hostChatPictures";
import { HostDeliveryProjection } from "../../src/components/Terminal/hostDeliveryRows";
import { useChatSession } from "../../src/components/Terminal/useChatSession";
import { ChatWindowRow } from "../../src/components/Terminal/ChatWindowRow";
import { MessageBubble } from "../../packages/chat-ui/src/MessageBubble";
import { conversationEntries } from "../../src/components/Terminal/chatPagingModel";
import { runtimeReduce } from "../../plugins/provider-codex/src/runtimeReduce";
import type { RuntimeContext, JsonValue } from "@codeterm/plugin-sdk";

const tabId = "opaque-tab";
const sessionId = "opaque-session";
const bindingNonce = "opaque-nonce";
const epoch = "opaque-epoch";
const context: RuntimeContext = { epoch: 1, tabId, bindingNonce, cwd: "/opaque", hostVersion: "1.18.0", threadId: sessionId, settings: {}, providerSettings: {}, claimedSends: [], activeTurns: [], threadParents: [] };
const content = "x".repeat(256);
const makeRows = (count: number, prefix: string, startSeq: number): HostTranscriptRow[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, seq: startSeq + i, type: "assistant", content, sourceSessionId: sessionId }));
const stats = (samples: number[]) => { const sorted = [...samples].sort((a, b) => a - b); return { count: sorted.length, p50: sorted[Math.floor(sorted.length * 0.5)], p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))], max: sorted.at(-1) }; };

export async function runProbe(flush: () => void) {
  for (const expanded of [0, 1000, 10000]) {
    clearHostChatPictures();
    setEventStreamId("probe-stream");
    const host = document.createElement("main"); document.body.append(host);
    const initial: HostTranscriptRow[] = [...makeRows(expanded, "expanded", 0), ...makeRows(440, "retained", expanded)];
    let revision = 1;
    const initialPage: HostTranscriptPage = { epoch, revision, rows: initial, start: 0, end: initial.length, older: "complete" };
    let chatHandler: ((event: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (event: string, handler: (event: { payload: unknown }) => void) => {
      if (event === `tab-chat-msg-${tabId}`) chatHandler = handler;
      return () => { if (chatHandler === handler) chatHandler = null; };
    });
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") return { subscription_id: args?.subscriptionId, transcript: { kind: "page", page: initialPage } };
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      return {};
    }) as never);
    const attaching = beginHostAttach(createHostList());
    let listState: HostListState = receiveHostPage(attaching, attaching.generation, initialPage);
    const deliveryProjection = new HostDeliveryProjection(listState.rows);
    let view!: ReturnType<typeof useChatSession>;
    const stage: Record<string, number[]> = { reducer: [], projection: [], entries: [], eventToMockDOM: [] };
    const visits: Record<string, number[]> = { reducer: [], projection: [], entries: [] };
    let activeStage = "";
    let rowVisits = 0;
    const wrap = (row: HostTranscriptRow): HostTranscriptRow => new Proxy(row, {
      get(target, property, receiver) {
        if (activeStage && property === "id") rowVisits++;
        return Reflect.get(target, property, receiver);
      },
    });
    const measure = <T,>(name: string, run: () => T): T => {
      rowVisits = 0; activeStage = name; const start = performance.now(); const result = run();
      stage[name].push(performance.now() - start); visits[name].push(rowVisits); activeStage = ""; return result;
    };
    const root = createRoot(host);
    function Harness() {
      view = useChatSession({ tabId, agentSessionId: sessionId, sessionBindingNonce: bindingNonce, active: true });
      return createElement(
        "section",
        null,
        createElement("textarea", { "aria-label": "Probe input" }),
        view.enrichedMessages.map(entry => createElement(ChatWindowRow, {
          key: entry.msg.id,
          message: entry.msg,
          children: createElement(MessageBubble, { message: entry.msg, item: entry.item.kind === "tool" ? entry.item : undefined }),
        })),
      );
    }
    try {
      await act(async () => { root.render(createElement(Harness)); });
      await act(async () => { for (let step = 0; step < 5; step++) await Promise.resolve(); });
      assert.equal(view.attachmentState, "attached", "probe attaches before streaming changes");
      let providerState: JsonValue = null;
      const toolSeq = initial.length;
      const observed: { method: string; rows: number; status?: string; summary?: string }[] = [];
      for (let index = 0; index < 20; index++) {
        const method = index === 0 ? "turn/started" : index === 1 ? "item/started" : index === 19 ? "item/completed" : "item/commandExecution/outputDelta";
        const params = { threadId: sessionId, turnId: "opaque-turn", turn: { id: "opaque-turn" }, itemId: "opaque-tool", delta: `opaque-progress-${index}\n`, item: { id: "opaque-tool", type: "commandExecution", command: "opaque-current-operation", status: index === 19 ? "completed" : "inProgress", aggregatedOutput: index === 19 ? "opaque-progress-18" : "" } };
        const reduced = runtimeReduce(context, providerState, [{ kind: "notification", method, params }]); providerState = reduced.state;
        const incoming = reduced.events.flatMap(event => event.kind === "chatItem" ? [event.item as NormalizedChatMessage] : []);
        observed.push({ method, rows: incoming.length, status: incoming[0]?.toolStatus, summary: incoming[0]?.toolSummary });
        const upserts: HostTranscriptRow[] = incoming.map((item, offset) => ({ ...(item as HostTranscriptRow), seq: toolSeq + offset }));
        const change: HostTranscriptChange = { epoch, revision: ++revision, upserts, removals: [], appends: [] };
        const instrumented: HostListState = { ...listState, rows: listState.rows.map(wrap) };
        const next = measure("reducer", () => receiveHostChange(instrumented, change));
        const projected = measure("projection", () => deliveryProjection.project(next, []));
        measure("entries", () => conversationEntries(projected.rows.map(({ row }) => row as NormalizedChatMessage)));
        listState = receiveHostChange(listState, change);
        const start = performance.now();
        await act(async () => {
          chatHandler?.({ payload: { tab_id: tabId, transcript_change: change } });
          flush();
        });
        stage.eventToMockDOM.push(performance.now() - start);
        if (index > 1) assert.ok(host.textContent?.includes("opaque-current-operation"), "current command reaches rendered bubble before completion");
        const input = host.querySelector("textarea")!; input.value = `opaque-input-${index}`; input.setSelectionRange(3, 3); input.dispatchEvent(new Event("input", { bubbles: true })); assert.equal(input.selectionStart, 3);
      }
      console.log(JSON.stringify({ expanded, retained: 440, historicalContentBytes: (440 + expanded) * 256, finalRows: view.allMessages.length, stages: Object.fromEntries(Object.entries(stage).map(([name, samples]) => [name, stats(samples)])), idReads: Object.fromEntries(Object.entries(visits).map(([name, samples]) => [name, stats(samples)])), observed, visibleOperation: host.textContent?.includes("opaque-current-operation"), newestToolResult: view.allMessages.at(-1)?.toolResult }));
    } finally {
      await act(async () => root.unmount()); host.remove(); clearHostChatPictures(); setEventStreamId(null); __setInvokeForTest(null); __setListenForTest(null);
    }
  }
}

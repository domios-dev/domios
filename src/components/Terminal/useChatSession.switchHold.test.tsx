import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { __setChatSendRepositoryForTest, forgetChatSendsInMemory, observeDeliveryStatus } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostPage, hostRow, hostStartPage, hostStartPending } from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";
import type { SwitchHandoffState } from "./useProviderSwitchHold";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount()); root = null;
  clearHostChatPictures(); setEventStreamId(null); forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null); __setInvokeForTest(null); __setListenForTest(null);
  document.body.replaceChildren();
});

const handoff: SwitchHandoffState = { active: true, sourceSessionId: "source", archiveCount: 1 };
const idle: SwitchHandoffState = { active: false, sourceSessionId: null, archiveCount: 1 };
interface Props { tabId: string; sessionId: string | null; nonce: string | null; switchHandoff?: SwitchHandoffState }
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness() {
  setEventStreamId("fixture-stream");
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  __setListenForTest(async () => () => {});
  let latest!: ReturnType<typeof useChatSession>;
  const counts: number[] = [];
  function Probe(props: Props) {
    latest = useChatSession({ tabId: props.tabId, agentSessionId: props.sessionId, sessionBindingNonce: props.nonce,
      switchHandoff: props.switchHandoff, active: true });
    counts.push(latest.enrichedMessages.length);
    return createElement("output", null, latest.enrichedMessages.map(entry => entry.msg.content).join("|"));
  }
  const host = document.createElement("main"); document.body.append(host); root = createRoot(host);
  return { host, counts, get latest() { return latest; }, async render(props: Props) {
    await act(async () => { root!.render(createElement(Probe, props)); });
    await act(async () => { await Promise.resolve(); });
  } };
}
function serve(read: (args: Record<string, unknown>) => unknown) {
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "chat_start") return read(args);
    return [];
  }) as Parameters<typeof __setInvokeForTest>[0]);
}
const original = [hostRow("source-user", 0, "old-question", { type: "user" }), hostRow("source-answer", 1, "old-answer")];

describe("canonical pictures through provider switches", () => {
  it("keeps rows and the scroll key through pending and null-to-bound, with one mid-switch send and one target handoff", async () => {
    const tabId = "switch-canonical", pending = deferred<unknown>();
    let owner: "source" | "pending" | "target" = "source", pendingLease: unknown, nativeId = "";
    serve(args => {
      if (owner === "source") return hostStartPage(args.subscriptionId, hostPage(original, { epoch: "source-visit" }));
      if (owner === "pending") { pendingLease = args.subscriptionId; return pending.promise; }
      return hostStartPage(args.subscriptionId, hostPage([...original, hostRow(nativeId, 2, "mid-switch", { type: "user" })], { epoch: "target-visit" }));
    });
    const h = harness();
    await h.render({ tabId, sessionId: "source", nonce: "source-nonce", switchHandoff: idle });
    const sourceKey = h.latest.displaySessionKey; h.counts.length = 0;
    owner = "pending";
    await h.render({ tabId, sessionId: null, nonce: "target-nonce", switchHandoff: handoff });
    expect(h.latest.displaySessionKey).toBe(sourceKey);
    expect(h.latest.enrichedMessages.map(entry => entry.msg.id)).toEqual(original.map(row => row.id));
    let localId = ""; nativeId = "host-mid-switch";
    await act(async () => {
      localId = h.latest.addOptimistic("mid-switch");
      observeDeliveryStatus({ tab_id: tabId, send_id: nativeId, correlationId: localId, state: "written", error: null,
        ledger_id: "ledger", sequence: 1, retained_from: 1 });
    });
    expect(h.latest.enrichedMessages.filter(entry => entry.msg.content === "mid-switch")).toHaveLength(1);
    await act(async () => pending.resolve(hostStartPending(pendingLease, "unbound-target")));
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.displaySessionKey).toBe(sourceKey);
    owner = "target";
    await h.render({ tabId, sessionId: "target", nonce: "target-nonce", switchHandoff: idle });
    expect(Math.min(...h.counts)).toBeGreaterThan(0);
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.displaySessionKey).not.toBe(sourceKey);
    expect(h.latest.allMessages.map(row => row.id)).toEqual([...original.map(row => row.id), nativeId]);
    expect(h.latest.enrichedMessages.filter(entry => entry.msg.content === "mid-switch")).toHaveLength(1);
  });

  it("keeps the current B visit when returning to cached A until the new A epoch arrives", async () => {
    const tabId = "return-canonical", returning = deferred<unknown>();
    let owner: "A" | "B" | "return" = "A", lease: unknown;
    const visitB = [...original, hostRow("B-user", 2, "B-question", { type: "user" })];
    serve(args => {
      if (owner === "return") { lease = args.subscriptionId; return returning.promise; }
      return hostStartPage(args.subscriptionId, hostPage(owner === "A" ? original : visitB, { epoch: owner }));
    });
    const h = harness();
    await h.render({ tabId, sessionId: "A", nonce: "A", switchHandoff: idle });
    owner = "B"; await h.render({ tabId, sessionId: "B", nonce: "B", switchHandoff: idle });
    h.counts.length = 0; owner = "return";
    await h.render({ tabId, sessionId: "A", nonce: "A", switchHandoff: handoff });
    expect(h.latest.allMessages.map(row => row.id)).toEqual(visitB.map(row => row.id));
    await act(async () => returning.resolve(hostStartPage(lease, hostPage([...visitB, hostRow("A-return", 3, "return")], { epoch: "A-return" }))));
    expect(Math.min(...h.counts)).toBeGreaterThan(0);
    expect(h.latest.allMessages.map(row => row.id)).toEqual([...visitB.map(row => row.id), "A-return"]);
  });

  it("clears a new session only when its authoritative empty page arrives", async () => {
    const tabId = "new-session-canonical", next = deferred<unknown>();
    let fresh = false, lease: unknown;
    serve(args => fresh ? (lease = args.subscriptionId, next.promise)
      : hostStartPage(args.subscriptionId, hostPage(original, { epoch: "old" })));
    const h = harness(); await h.render({ tabId, sessionId: "old", nonce: "old" });
    fresh = true; await h.render({ tabId, sessionId: null, nonce: "new" });
    expect(h.latest.allMessages.map(row => row.id)).toEqual(original.map(row => row.id));
    await act(async () => next.resolve(hostStartPage(lease, hostPage([], { epoch: "new" }))));
    expect(h.latest.allMessages).toEqual([]);
    expect(h.latest.snapshotReady).toBe(true);
  });

  it("keeps the picture beside a failed switch attachment instead of losing the conversation", async () => {
    const tabId = "failed-switch-canonical", next = deferred<unknown>();
    let switching = false;
    serve(args => switching ? next.promise : hostStartPage(args.subscriptionId, hostPage(original, { epoch: "old" })));
    const h = harness(); await h.render({ tabId, sessionId: "old", nonce: "old" });
    switching = true; await h.render({ tabId, sessionId: null, nonce: "new", switchHandoff: handoff });
    await act(async () => next.reject(new Error("fixture source failure")));
    expect(h.latest.attachmentState).toBe("failed");
    expect(h.latest.error).toContain("fixture source failure");
    expect(h.latest.allMessages.map(row => row.id)).toEqual(original.map(row => row.id));
  });

  it("never borrows another tab's picture during a switch", async () => {
    let owner = "B";
    serve(args => owner === "B" ? hostStartPage(args.subscriptionId, hostPage(original, { epoch: "B" })) : new Promise(() => {}));
    const h = harness(); await h.render({ tabId: "tab-B", sessionId: "B", nonce: "B" });
    owner = "A"; await h.render({ tabId: "tab-A", sessionId: null, nonce: "A", switchHandoff: handoff });
    expect(h.latest.allMessages).toEqual([]);
    expect(h.host.textContent).not.toContain("old-question");
  });

  it("keeps every row through half-retired mux props and two consecutive provider switches", async () => {
    const tabId = "consecutive-canonical";
    let owner = 0, pending = false;
    const visits: HostTranscriptRow[][] = [original, [...original, hostRow("second", 2, "second")],
      [...original, hostRow("second", 2, "second"), hostRow("third", 3, "third")]];
    serve(args => pending ? hostStartPending(args.subscriptionId, `unbound-${owner}`)
      : hostStartPage(args.subscriptionId, hostPage(visits[owner], { epoch: `visit-${owner}` })));
    const h = harness(); await h.render({ tabId, sessionId: "initial", nonce: "initial" });
    h.counts.length = 0;
    for (owner = 1; owner < visits.length; owner++) {
      const previous = visits[owner - 1].map(row => row.id);
      pending = true;
      await h.render({ tabId, sessionId: null, nonce: null, switchHandoff: idle });
      expect(h.latest.allMessages.map(row => row.id)).toEqual(previous);
      await h.render({ tabId, sessionId: null, nonce: `target-${owner}`, switchHandoff: handoff });
      expect(h.latest.allMessages.map(row => row.id)).toEqual(previous);
      pending = false;
      await h.render({ tabId, sessionId: `bound-${owner}`, nonce: `target-${owner}`, switchHandoff: idle });
      expect(h.latest.allMessages.map(row => row.id)).toEqual(visits[owner].map(row => row.id));
    }
    expect(Math.min(...h.counts)).toBeGreaterThan(0);
  });
});

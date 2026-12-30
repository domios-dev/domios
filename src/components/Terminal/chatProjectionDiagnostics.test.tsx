// Run: pnpm exec tsx src/components/Terminal/chatProjectionDiagnostics.test.tsx
import type { HostTranscriptRow } from "@codeterm/chat-core";
import {
  act,
  createElement,
  useEffect,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { ChatProjectionMonitor, ChatResponsivenessTrace, scheduleAfterPaint } from "./chatProjectionDiagnostics";
import { paintTailSignature, tailSignatureOf } from "./useChatSession";
import type { ChatSessionDiagnosticEvent } from "./useChatSession";
import { hostChange, hostChatEvent, hostPage, hostStartChanges, hostStartPage } from "./hostTranscript.testSupport";
import { clearHostChatPictures, hostChatScope, readHostChatPicture } from "./hostChatPictures";
import { resetHostChatFrameNotifierForTest } from "./hostChatFrameNotifier";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { __setChatSendRepositoryForTest, forgetChatSendsInMemory } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

// Use a function boundary for the counter because TypeScript narrows a mutable assertion target to a literal.
function hitCounter() {
  let n = 0;
  return { hit: (): void => { n += 1; }, count: (): number => n };
}

const TAB_ID = "tab";

type EvMsg = { id: string; content?: string };
function arrival(tabId: string, msgs: EvMsg[]): ChatSessionDiagnosticEvent {
  return { edge: "event_arrival", tabId, sourceSessionId: null, sessionBindingNonce: null, messageIds: msgs.map((m) => m.id), tailSignature: tailSignatureOf(msgs) };
}
function adopt(tabId: string, msgs: EvMsg[]): ChatSessionDiagnosticEvent {
  return { edge: "authority_adopt", tabId, sourceSessionId: null, sessionBindingNonce: null, messageIds: msgs.map((m) => m.id), tailSignature: tailSignatureOf(msgs) };
}
function drop(tabId: string, msgs: EvMsg[]): ChatSessionDiagnosticEvent {
  return { edge: "authority_drop", tabId, sourceSessionId: null, sessionBindingNonce: null, messageIds: msgs.map((m) => m.id), tailSignature: tailSignatureOf(msgs) };
}
function commit(tabId: string, msgs: EvMsg[]): ChatSessionDiagnosticEvent {
  return { edge: "state_commit", tabId, sourceSessionId: null, sessionBindingNonce: null, messageIds: msgs.map((m) => m.id), tailSignature: tailSignatureOf(msgs) };
}
function snapshotArrival(
  tabId: string,
  msgs: EvMsg[],
  coords: { cursor?: string | null; offset?: number | null; startOffset?: number | null } = {},
): ChatSessionDiagnosticEvent {
  return {
    edge: "snapshot_arrival",
    tabId,
    sourceSessionId: null,
    sessionBindingNonce: null,
    messageIds: msgs.map((m) => m.id),
    subscriptionId: null,
    tailSignature: tailSignatureOf(msgs),
    cursor: coords.cursor ?? null,
    offset: coords.offset ?? null,
    startOffset: coords.startOffset ?? null,
  };
}
// Drive a tab up to a committed+painted steady state at the given tail.
function bringToSteadyState(monitor: ChatProjectionMonitor, tabId: string, msgs: EvMsg[]): void {
  monitor.ingest(snapshotArrival(tabId, msgs, { cursor: "c0", offset: msgs.length, startOffset: 0 }));
  monitor.ingest(arrival(tabId, msgs));
  monitor.ingest(adopt(tabId, msgs));
  monitor.ingest(commit(tabId, msgs));
  monitor.recordPaint(tabId, tailSignatureOf(msgs));
}

// ── Unit: distinct per-stage counters ──────────────────────────────────────
function testStageDistinction(): void {
  const monitor = new ChatProjectionMonitor();
  const list: EvMsg[] = [{ id: "m0", content: "aa" }, { id: "m1", content: "bbb" }];
  const tail = tailSignatureOf(list); // "m1#3"
  monitor.ingest(arrival(TAB_ID, list));
  monitor.ingest(adopt(TAB_ID, list));
  monitor.ingest(commit(TAB_ID, list));
  monitor.recordPaint(TAB_ID, tail);

  const snap = monitor.snapshot(TAB_ID)!;
  assert(snap.producedMessages === 2, "producer counter sums delivered messages");
  assert(snap.arrived === 1, "backend-emit counter counts delivered delta events");
  assert(snap.adopted === 1 && snap.dropped === 0, "authority distinguishes adopt from drop");
  assert(snap.committed === 1, "committed-state counter distinct from arrival");
  assert(snap.painted === 1, "painted-tail counter distinct from committed state");
  assert(snap.arrivalTail === tail && snap.committedTail === tail && snap.paintedTail === tail, "tails track the newest content signature");
  assert(monitor.firstStalledEdge(TAB_ID) === null, "fully caught-up chain reports no stall");
}

// ── Unit: authority drop surfaces as an arrival→authority gap ───────────────
function testAuthorityStall(): void {
  const monitor = new ChatProjectionMonitor();
  const own: EvMsg[] = [{ id: "own", content: "hi" }];
  monitor.ingest(arrival(TAB_ID, own));
  monitor.ingest(adopt(TAB_ID, own));
  monitor.ingest(commit(TAB_ID, own));
  monitor.recordPaint(TAB_ID, tailSignatureOf(own));
  // A foreign-session delta arrives and is rejected: arrival tail advances, authority does not.
  const foreign: EvMsg[] = [{ id: "foreign", content: "yo" }];
  monitor.ingest(arrival(TAB_ID, foreign));
  monitor.ingest(drop(TAB_ID, foreign));

  const snap = monitor.snapshot(TAB_ID)!;
  assert(snap.dropped === 1 && snap.arrivalTail === "foreign#2", "rejected delta advances arrival, not authority");
  assert(snap.authorityTail === "own#2", "authority tail holds at the last adopted signature");
  const edge = monitor.firstStalledEdge(TAB_ID);
  assert(edge?.from === "backend_emit" && edge?.to === "frontend_authority", "authority rejection is the first stalled edge");
}

// ── Unit: monotonic + bounded ───────────────────────────────────────────────
function testMonotonicAndBounded(): void {
  const monitor = new ChatProjectionMonitor(2);
  for (let i = 0; i < 5; i += 1) monitor.ingest(arrival(TAB_ID, [{ id: `m${i}`, content: "x" }]));
  assert(monitor.snapshot(TAB_ID)!.arrived === 5, "arrival counter only increases");

  monitor.ingest(arrival("a", [{ id: "x", content: "x" }]));
  monitor.ingest(arrival("b", [{ id: "y", content: "y" }]));
  assert(monitor.trackedTabCount() === 2, "tracked Tabs capped at bound");
  monitor.ingest(arrival(TAB_ID, [{ id: "z", content: "z" }])); // touch tab -> evicts the LRU tab ("a")
  assert(monitor.trackedTabCount() === 2, "adding beyond the cap evicts, stays bounded");
  assert(monitor.snapshot("a") === null, "least-recently-used Tab evicted");
  assert(monitor.snapshot(TAB_ID) !== null && monitor.snapshot("b") !== null, "recently-used Tabs retained");
}

// ── Unit: lifecycle cleanup — records do not outlive their tab ──────────────
function testForgetLifecycle(): void {
  const monitor = new ChatProjectionMonitor();
  monitor.ingest(arrival(TAB_ID, [{ id: "m0", content: "hi" }]));
  assert(monitor.trackedTabCount() === 1, "Tab tracked after ingest");
  monitor.forget(TAB_ID);
  assert(monitor.snapshot(TAB_ID) === null, "forget drops the Tab record");
  assert(monitor.trackedTabCount() === 0, "forget shrinks the tracked Tab count, not just evicts on cap");
}

// ── Unit: painted-tail probe fires after paint (double rAF), not at commit ───
function testScheduleAfterPaint(): void {
  const g = globalThis as unknown as {
    requestAnimationFrame?: (cb: () => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;
  const pending = new Map<number, () => void>();
  let nextId = 1;
  g.requestAnimationFrame = (cb) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id) => {
    pending.delete(id);
  };
  const runOne = (): boolean => {
    const first = pending.entries().next().value as [number, () => void] | undefined;
    if (!first) return false;
    pending.delete(first[0]);
    first[1]();
    return true;
  };
  try {
    // Happy path: one frame is React commit, the second is post-paint.
    const painted = hitCounter();
    scheduleAfterPaint(painted.hit);
    assert(painted.count() === 0, "no record before any frame");
    runOne();
    assert(painted.count() === 0, "no record after a single frame (React commit, not paint)");
    runOne();
    assert(painted.count() === 1, "record fires after the second frame (post-paint)");

    // Cancel before the first frame: nothing pending, nothing recorded.
    const early = hitCounter();
    scheduleAfterPaint(early.hit)();
    while (runOne()) { /* drain */ }
    assert(early.count() === 0, "cancelling before the first frame suppresses the record");

    // Cancel after the outer frame (renders outrun paints): inner frame cancelled.
    const superseded = hitCounter();
    const cancel = scheduleAfterPaint(superseded.hit);
    runOne(); // outer runs, schedules inner
    cancel(); // cancel the pending inner frame
    while (runOne()) { /* drain */ }
    assert(superseded.count() === 0, "cancelling a superseded frame before paint suppresses its stale record");
    const trace = new ChatResponsivenessTrace();
    trace.select({ trace: "opaque-trace", tab: TAB_ID, session: "s", nonce: "n", epoch: 1, turn: "t", item: "i" });
    const authority = { tab: TAB_ID, session: "s", nonce: "n", epoch: 1 };
    trace.bind(authority);
    trace.afterPaint(authority, [{ id: "i", toolFlowId: "t", toolResult: "opaque" }], () => true);
    runOne();
    trace.release(TAB_ID);
    while (runOne()) { /* drain */ }
    assert(trace.snapshot().records.length === 0 && pending.size === 0, "disposal cancels the pending selected paint opportunity");
  } finally {
    g.requestAnimationFrame = prevRaf;
    g.cancelAnimationFrame = prevCaf;
  }

  // No rAF host (non-browser/test): records synchronously so the probe still works.
  const prevRaf2 = g.requestAnimationFrame;
  g.requestAnimationFrame = undefined;
  try {
    const sync = hitCounter();
    scheduleAfterPaint(sync.hit);
    assert(sync.count() === 1, "falls back to a synchronous record when no rAF exists");
  } finally {
    g.requestAnimationFrame = prevRaf2;
  }
}

// ── Unit: frozen tail under STABLE-ID streaming (the real streaming shape) ────
function testFrozenTailStableIdStreaming(): void {
  const monitor = new ChatProjectionMonitor();
  // Baseline caught up: a prior assistant turn "a1" and the streaming turn seed.
  const base: EvMsg[] = [{ id: "m0", content: "hello" }, { id: "a1", content: "start" }];
  monitor.ingest(arrival(TAB_ID, base));
  monitor.ingest(adopt(TAB_ID, base));
  monitor.ingest(commit(TAB_ID, base));
  monitor.recordPaint(TAB_ID, tailSignatureOf(base)); // "a1#5"
  assert(monitor.firstStalledEdge(TAB_ID) === null, "baseline steady state has no stalled edge");

  // The content signature exposes same-id growth that an id-only tail would falsely treat as painted.
  const streamCount = 48;
  let content = "start";
  for (let i = 0; i < streamCount; i += 1) {
    content += "x";
    const delta: EvMsg[] = [{ id: "a1", content }];
    monitor.ingest(arrival(TAB_ID, delta));
    monitor.ingest(adopt(TAB_ID, delta));
    monitor.ingest(commit(TAB_ID, delta));
    // No recordPaint — the downstream projection never runs during urgent load.
    const edge = monitor.firstStalledEdge(TAB_ID);
    assert(
      edge?.from === "committed_state" && edge?.to === "painted_tail",
      `stable-id frozen tail: committed grew to ${content.length} chars but paint stuck at ${edge?.observedTail}`,
    );
  }

  const loaded = monitor.snapshot(TAB_ID)!;
  const finalTail = `a1#${5 + streamCount}`; // "a1#53"
  assert(loaded.committed === streamCount + 1, "every streamed delta committed state");
  assert(loaded.painted === 1, "paint stayed frozen through the whole urgent load");
  assert(loaded.committedTail === finalTail && loaded.paintedTail === "a1#5", "committed content signature advanced while painted signature froze under the stable id");

  // Release: one collapsed paint catches the visible tail up to the committed tail.
  monitor.recordPaint(TAB_ID, finalTail);
  assert(monitor.firstStalledEdge(TAB_ID) === null, "a single collapsed paint clears the stall (not mistaken for lag)");
  assert(monitor.snapshot(TAB_ID)!.painted === 2, "collapsed catch-up is one paint, not per-delta");
}

// ── Unit: snapshot_arrival records cursor/offset/signature (recovery coords) ──
function testSnapshotSignatureRecorded(): void {
  const monitor = new ChatProjectionMonitor();
  const msgs: EvMsg[] = [{ id: "m0", content: "hi" }, { id: "m1", content: "there" }];
  monitor.ingest(snapshotArrival(TAB_ID, msgs, { cursor: "cur-7", offset: 2, startOffset: 0 }));
  const snap = monitor.snapshot(TAB_ID)!;
  assert(snap.snapshotTail === "m1#5", "snapshot records the transcript tail signature it recovered to");
  assert(snap.snapshotCursor === "cur-7", "snapshot records the backend cursor");
  assert(snap.snapshotOffset === 2, "snapshot records the backend offset");
  // Recovery coordinates are metadata, not a projection stage: they never invent a stall.
  assert(monitor.firstStalledEdge(TAB_ID) === null, "snapshot coordinates do not participate in firstStalledEdge");
}

// Reactivation must attribute the archived tail by cursor and signature after teardown, not merely by message id.
function testActivationReconcileOracle(): void {
  // Clean recovery: the re-attach snapshot returns the full prior transcript.
  {
    const monitor = new ChatProjectionMonitor();
    const loaded: EvMsg[] = [{ id: "m0", content: "hello" }, { id: "a1", content: "start-xxxxx" }];
    bringToSteadyState(monitor, TAB_ID, loaded); // committed/painted tail "a1#11"
    assert(monitor.activationRecovery(TAB_ID) === "no_prior", "a live Tab never torn down has no prior activation");

    monitor.forget(TAB_ID); // Terminal switch: unmount
    assert(monitor.snapshot(TAB_ID) === null, "forget drops the live record");
    assert(monitor.trackedTabCount() === 0, "torn-down Tab is not counted as live");
    assert(monitor.firstStalledEdge(TAB_ID) === null, "a forgotten Tab reports no live stall");
    const prior = monitor.priorActivation(TAB_ID)!;
    assert(prior.committedTail === "a1#11", "prior committed tail is preserved across teardown");
    assert(prior.snapshotCursor === "c0", "prior recovery cursor is preserved across teardown");
    assert(monitor.activationRecovery(TAB_ID) === "pending", "torn down but not yet reactivated is pending, not a false desync");

    // Back to Chat: a fresh snapshot recovers to the same committed tail.
    monitor.ingest(snapshotArrival(TAB_ID, loaded, { cursor: "c1", offset: 2 }));
    assert(monitor.snapshot(TAB_ID)!.snapshotTail === "a1#11", "reactivated snapshot tail recorded on the fresh live record");
    assert(monitor.activationRecovery(TAB_ID) === "recovered", "away→back with a full re-attach is a clean signature-gated recovery");
  }

  // Regression: the re-attach lands on the same tail id but shorter content — the
  // backend tailer came back with less than the tab had already committed.
  {
    const monitor = new ChatProjectionMonitor();
    bringToSteadyState(monitor, TAB_ID, [{ id: "m0", content: "hi" }, { id: "a1", content: "abcdefghij" }]); // "a1#10"
    monitor.forget(TAB_ID);
    monitor.ingest(snapshotArrival(TAB_ID, [{ id: "m0", content: "hi" }, { id: "a1", content: "abc" }], { cursor: "c1" })); // "a1#3"
    assert(monitor.activationRecovery(TAB_ID) === "regressed", "a shorter same-id re-attach is flagged as a regression, not a clean recovery");
  }

  {
    const monitor = new ChatProjectionMonitor();
    bringToSteadyState(monitor, TAB_ID, [{ id: "m0", content: "hi" }, { id: "a1", content: "streamed" }]); // "a1#8"
    monitor.forget(TAB_ID);
    monitor.ingest(snapshotArrival(TAB_ID, [{ id: "m0", content: "hi" }], { cursor: "c1", offset: 1 })); // "m0#2"
    assert(monitor.activationRecovery(TAB_ID) === "diverged", "a re-attach on a different tail id is flagged as diverged");
    assert(monitor.priorActivation(TAB_ID)!.committedTail === "a1#8", "archived prior tail remains readable for cursor/offset attribution");
  }
}

// An empty reattach or cursor/offset desync must remain neither pending nor recovered because signature alone cannot detect it.
function testActivationAdversarial(): void {
  // (a) not-observed vs observed-empty are distinct verdicts.
  {
    const monitor = new ChatProjectionMonitor();
    bringToSteadyState(monitor, TAB_ID, [{ id: "m0", content: "hi" }, { id: "a1", content: "grown" }]); // "a1#5"
    monitor.forget(TAB_ID);
    assert(monitor.activationRecovery(TAB_ID) === "pending", "torn down, no re-attach snapshot observed → pending");

    // Re-attach returns an EMPTY transcript (backend replayed nothing).
    monitor.ingest(snapshotArrival(TAB_ID, [], { cursor: "c1", offset: 0 }));
    const live = monitor.snapshot(TAB_ID)!;
    assert(live.snapshots === 1, "the empty re-attach counts as an observed snapshot");
    assert(live.snapshotTail === null, "observed-empty resets the snapshot tail to null, not a stale tail");
    assert(monitor.activationRecovery(TAB_ID) === "regressed", "observed-empty re-attach after a non-empty prior is regressed, never pending");
  }

  // (b) backend offset rewound under a tail that otherwise looks caught up.
  {
    const monitor = new ChatProjectionMonitor();
    const loaded: EvMsg[] = [{ id: "m0", content: "hi" }, { id: "a1", content: "abcdefghij" }]; // "a1#10"
    monitor.ingest(snapshotArrival(TAB_ID, loaded, { cursor: "cA", offset: 9 }));
    monitor.ingest(commit(TAB_ID, loaded)); // committedTail "a1#10"
    monitor.forget(TAB_ID);
    // Tail grew (signature would say recovered) but the backend offset rewound to 3.
    monitor.ingest(snapshotArrival(TAB_ID, [{ id: "m0", content: "hi" }, { id: "a1", content: "abcdefghijkl" }], { cursor: "cB", offset: 3 })); // "a1#12"
    assert(classifyRecoveryProbe("a1#12", "a1#10") === "recovered", "precondition: the tail signature alone reads as recovered");
    assert(monitor.activationRecovery(TAB_ID) === "regressed", "a rewound backend offset overrides a caught-up signature → regressed");
  }

  // (c) same opaque cursor as the prior attach but a different transcript tail.
  {
    const monitor = new ChatProjectionMonitor();
    const loaded: EvMsg[] = [{ id: "m0", content: "hi" }, { id: "a1", content: "abcdefghij" }]; // "a1#10"
    monitor.ingest(snapshotArrival(TAB_ID, loaded, { cursor: "cX", offset: 5 }));
    monitor.ingest(commit(TAB_ID, loaded)); // committedTail "a1#10", prior snapshotTail "a1#10", cursor cX
    monitor.forget(TAB_ID);
    // Same cursor + same offset as prior, but the tail is a different (grown) content.
    monitor.ingest(snapshotArrival(TAB_ID, [{ id: "m0", content: "hi" }, { id: "a1", content: "abcdefghijkl mn" }], { cursor: "cX", offset: 5 }));
    assert(monitor.activationRecovery(TAB_ID) === "regressed", "identical cursor replaying a different tail is a desync, not a clean recovery");
  }

  // (d) a genuinely different tail id still diverges (cursor/offset do not mask it).
  {
    const monitor = new ChatProjectionMonitor();
    bringToSteadyState(monitor, TAB_ID, [{ id: "m0", content: "hi" }, { id: "a1", content: "streamed" }]);
    monitor.forget(TAB_ID);
    monitor.ingest(snapshotArrival(TAB_ID, [{ id: "m0", content: "hi" }, { id: "b9", content: "other" }], { cursor: "cB", offset: 2 }));
    assert(monitor.activationRecovery(TAB_ID) === "diverged", "a different tail id is diverged regardless of coordinates");
  }
}

// This assertion proves the coordinate gate flips the verdict, not the signature calculation.
function classifyRecoveryProbe(recovered: string, target: string): string {
  if (recovered === target) return "recovered";
  const rh = recovered.lastIndexOf("#");
  const th = target.lastIndexOf("#");
  const rid = recovered.slice(0, rh);
  const tid = target.slice(0, th);
  if (rid !== tid) return "diverged";
  return Number(recovered.slice(rh + 1)) >= Number(target.slice(th + 1)) ? "recovered" : "regressed";
}

// ── Unit: test-only exposure of the live monitor for E2E/integration probes ───
function testTestOnlyExposure(): void {
  // Mirrors TabSessionChat's test-mode wiring: expose the process-wide monitor on
  // window under a test-only key so harnesses can read live projection state.
  const monitor = new ChatProjectionMonitor();
  const w = globalThis as unknown as { __chatProjection?: ChatProjectionMonitor };
  const prev = w.__chatProjection;
  try {
    w.__chatProjection ??= monitor;
    assert(w.__chatProjection === monitor, "test-only global exposes the live monitor instance");
    monitor.ingest(arrival(TAB_ID, [{ id: "m0", content: "x" }]));
    assert(w.__chatProjection.snapshot(TAB_ID)!.arrived === 1, "read seams are reachable through the test-only global");
    // Idempotent: the ??= exposure does not clobber an already-published monitor.
    const other = new ChatProjectionMonitor();
    w.__chatProjection ??= other;
    assert(w.__chatProjection === monitor, "exposure is idempotent — an existing monitor is not overwritten");
  } finally {
    w.__chatProjection = prev;
  }
}

// ── Integration: real useChatSession feeds the monitor; frozen tail emerges ──
function setupHookDom(): void {
  const hookWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true, writable: true });
  Object.defineProperty(globalThis, "window", { configurable: true, value: hookWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: hookWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: hookWindow.navigator });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: hookWindow.localStorage });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: hookWindow.sessionStorage });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: hookWindow.HTMLElement });
  Object.defineProperty(globalThis, "Node", { configurable: true, value: hookWindow.Node });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: hookWindow.Event });
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: hookWindow.CustomEvent });
}

function msg(id: string, content = id, seq = 0): HostTranscriptRow {
  return { id, seq, type: "assistant", content, timestamp: id.slice(1) || "0" };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

type ChatHandler = (event: { payload: unknown }) => void;

async function testFrozenTailSignatureIntegration(): Promise<void> {
  setupHookDom();
  resetHostChatFrameNotifierForTest();
  clearHostChatPictures();
  forgetChatSendsInMemory();
  setEventStreamId("stream-1");
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");

  const snapshot: HostTranscriptRow[] = [msg("m0", "m0", 0)];
  let handler: ChatHandler | null = null;
  (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(
    async (event: string, next: ChatHandler) => {
      if (event === `tab-chat-msg-${TAB_ID}`) handler = next;
      return () => { if (event === `tab-chat-msg-${TAB_ID}` && handler === next) handler = null; };
    },
  );
  (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(
    async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        return hostStartPage(args.subscriptionId, hostPage(snapshot, { epoch: "epoch-1", revision: 1, start: 0, end: snapshot.length }));
      }
      return {};
    },
  );

  const monitor = new ChatProjectionMonitor();
  let bumpUrgent: (() => void) | null = null;

  function Harness() {
    const [urgent, setUrgent] = useState(0);
    bumpUrgent = () => setUrgent((v) => v + 1);
    const session = useChatSession({
      tabId: TAB_ID,
      agentSessionId: "session-own",
      sessionBindingNonce: "nonce-a",
      active: true,
      diagnosticSink: monitor.sink,
    });
    const rendered = session.enrichedMessages;
    // Mirror production: passive, post-paint probe recording the content signature.
    useEffect(() => {
      const tail = paintTailSignature(rendered[rendered.length - 1]?.msg);
      return scheduleAfterPaint(() => monitor.recordPaint(TAB_ID, tail));
    }, [rendered]);
    return createElement("output", { "data-urgent": urgent }, String(rendered.length));
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Harness)); });
  await flush();

  assert(monitor.firstStalledEdge(TAB_ID) === null, "integration: attach settles with no stalled edge");
  const baseCommitted = monitor.snapshot(TAB_ID)!.committed;

  // Streaming appends ONE assistant message "m1" and grows its content under a
  // stable id — the real streaming shape the id-only probe used to miss.
  const streamCount = 48;
  let committedDuringLoad = -1;
  let committedTailDuringLoad: string | null = null;
  let paintedTailDuringLoad: string | null = null;
  await act(async () => {
    for (let i = 0; i < streamCount; i += 1) {
      handler?.({
        payload: hostChatEvent(TAB_ID, hostChange(i + 2, {
          epoch: "epoch-1",
          upserts: [msg("m1", "x".repeat(i + 1), 1)],
        })),
      });
      flushSync(bumpUrgent!);
      const edge = monitor.firstStalledEdge(TAB_ID);
      assert(
        edge === null,
        `visible tail after delta ${i + 1}: expected no stall, got ${edge?.from}->${edge?.to}`,
      );
    }
    const snap = monitor.snapshot(TAB_ID)!;
    committedDuringLoad = snap.committed;
    committedTailDuringLoad = snap.committedTail;
    paintedTailDuringLoad = snap.paintedTail;
  });

  assert(committedDuringLoad - baseCommitted === streamCount, "integration: urgent ingestion committed every delta");
  assert(committedTailDuringLoad === `m1#${streamCount}`, "integration: committed content signature reached the newest delta");
  assert(paintedTailDuringLoad === committedTailDuringLoad, "integration: painted tail stayed level with committed tail during load");

  await flush();
  assert(monitor.firstStalledEdge(TAB_ID) === null, "integration: paint catches up and clears the stall after load");
  assert(monitor.snapshot(TAB_ID)!.paintedTail === `m1#${streamCount}`, "integration: painted tail catches up to committed tail");

  await act(async () => root.unmount());
  await flush();
  setEventStreamId(null);
  resetHostChatFrameNotifierForTest();
  clearHostChatPictures();
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(null as never);
  (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(null as never);
}

// Proves the archived tail survives real teardown and the reactivated snapshot is attributed as a clean, cursor/signature-gated recovery — end to end, not just through the monitor's own API.
async function testActivationRemountIntegration(): Promise<void> {
  setupHookDom();
  resetHostChatFrameNotifierForTest();
  clearHostChatPictures();
  forgetChatSendsInMemory();
  setEventStreamId("stream-1");
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");

  // The backend transcript the tailer would replay on re-attach. It grows as the
  // stream commits, so a remount recovers the full content (clean recovery).
  const backend: HostTranscriptRow[] = [msg("m0", "m0", 0)];
  let revision = 1;
  let handler: ChatHandler | null = null;
  (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(
    async (event: string, next: ChatHandler) => {
      if (event === `tab-chat-msg-${TAB_ID}`) handler = next;
      return () => { if (event === `tab-chat-msg-${TAB_ID}` && handler === next) handler = null; };
    },
  );
  (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(
    async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        return hostStartPage(args.subscriptionId, hostPage([...backend], { epoch: "epoch-1", revision, start: 0, end: backend.length }));
      }
      return {};
    },
  );

  const monitor = new ChatProjectionMonitor();
  function Harness() {
    const session = useChatSession({
      tabId: TAB_ID,
      agentSessionId: "session-own",
      sessionBindingNonce: "nonce-a",
      active: true,
      diagnosticSink: monitor.sink,
    });
    const rendered = session.enrichedMessages;
    // Mirror production: post-paint probe AND forget-on-unmount.
    useEffect(() => {
      const tail = paintTailSignature(rendered[rendered.length - 1]?.msg);
      return scheduleAfterPaint(() => monitor.recordPaint(TAB_ID, tail));
    }, [rendered]);
    useEffect(() => () => monitor.forget(TAB_ID), []);
    return createElement("output", null, String(rendered.length));
  }

  const host = document.createElement("div");
  document.body.appendChild(host);

  // Mount (Chat view) and settle the initial snapshot.
  const root1 = createRoot(host);
  await act(async () => { root1.render(createElement(Harness)); });
  await flush();
  assert(monitor.snapshot(TAB_ID)!.snapshotTail === "m0#2", "first snapshot recovers the seed transcript tail");

  // Stream a stable-id assistant turn; the backend transcript grows in lockstep.
  const streamCount = 24;
  await act(async () => {
    for (let i = 0; i < streamCount; i += 1) {
      revision += 1;
      const grown = msg("m1", "x".repeat(i + 1), 1);
      backend[1] = grown;
      handler?.({
        payload: hostChatEvent(TAB_ID, hostChange(revision, {
          epoch: "epoch-1",
          upserts: [grown],
        })),
      });
    }
  });
  await flush();
  assert(monitor.snapshot(TAB_ID)!.committedTail === `m1#${streamCount}`, "streaming committed the grown tail before teardown");

  // Terminal switch: unmount. forget() archives the prior committed tail.
  await act(async () => root1.unmount());
  await flush();
  assert(monitor.snapshot(TAB_ID) === null, "unmount drops the live record");
  assert(monitor.priorActivation(TAB_ID)!.committedTail === `m1#${streamCount}`, "prior committed tail survives real unmount teardown");

  // Back to Chat: remount re-runs chat_start, which replays the full transcript.
  const root2 = createRoot(host);
  await act(async () => { root2.render(createElement(Harness)); });
  await flush();
  assert(monitor.snapshot(TAB_ID)!.snapshotTail === `m1#${streamCount}`, "reactivated snapshot recovered the full committed tail");
  assert(monitor.snapshot(TAB_ID)!.snapshotCursor === `epoch-1@${revision}`, "reactivated snapshot recorded the fresh host cut");
  assert(monitor.activationRecovery(TAB_ID) === "recovered", "away→back reconcile is a clean signature-gated recovery end to end");

  await act(async () => root2.unmount());
  await flush();
  setEventStreamId(null);
  resetHostChatFrameNotifierForTest();
  clearHostChatPictures();
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(null as never);
  (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(null as never);
}

async function testFrameCoalescingOwnRowAndHiddenDocument(): Promise<void> {
  setupHookDom();
  const g = globalThis as unknown as {
    requestAnimationFrame?: (cb: () => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;
  const frames = new Map<number, () => void>();
  let nextFrame = 0;
  let rafRequests = 0;
  g.requestAnimationFrame = (cb) => {
    rafRequests += 1;
    const id = ++nextFrame;
    frames.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id) => { frames.delete(id); };
  const runFrames = async () => {
    await act(async () => {
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb();
    });
  };

  resetHostChatFrameNotifierForTest();
  clearHostChatPictures();
  forgetChatSendsInMemory();
  setEventStreamId("stream-1");
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");

  let handler: ChatHandler | null = null;
  let currentRevision = 1;
  (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(
    async (event: string, next: ChatHandler) => {
      if (event === `tab-chat-msg-${TAB_ID}`) handler = next;
      return () => { if (event === `tab-chat-msg-${TAB_ID}` && handler === next) handler = null; };
    },
  );
  (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(
    async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        const known = args.knownCut as { epoch: string; revision: number } | undefined;
        if (known?.epoch === "epoch-1" && known.revision === currentRevision) {
          return hostStartChanges(args.subscriptionId, "epoch-1", currentRevision, []);
        }
        return hostStartPage(args.subscriptionId, hostPage([msg("m0", "seed", 0)], { epoch: "epoch-1", revision: 1, start: 0, end: 1 }));
      }
      return {};
    },
  );

  const commits: string[][] = [];
  const commitCount = () => commits.length;
  const renderedText = () => host.textContent ?? "";
  let sessionRef: ReturnType<typeof useChatSession> | null = null;
  function Harness() {
    const session = useChatSession({
      tabId: TAB_ID,
      agentSessionId: "session-own",
      sessionBindingNonce: "nonce-a",
      active: true,
    });
    sessionRef = session;
    useEffect(() => {
      commits.push(session.allMessages.map((row) => `${row.id}:${row.content}`));
    }, [session.allMessages]);
    return createElement("output", null, session.allMessages.map((row) => row.content).join("|"));
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(createElement(Harness)); });
    await flush();
    const scope = hostChatScope(TAB_ID, "session-own", "nonce-a");

    // 1. 100 paceable prose deltas in one animation frame = one React commit with final text.
    const commitsBeforeBurst = commitCount();
    await act(async () => {
      for (let i = 1; i <= 100; i += 1) {
        currentRevision = 1 + i;
        handler?.({
          payload: hostChatEvent(TAB_ID, hostChange(currentRevision, {
            epoch: "epoch-1",
            upserts: [msg("m1", `chunk-${i}`, 1)],
          })),
        });
      }
    });
    assert(commitCount() === commitsBeforeBurst, "100 paceable prose deltas commit zero times before the frame fires");
    assert(readHostChatPicture(scope).rows[1]?.content === "chunk-100", "latest picture updates synchronously before paint");
    await runFrames();
    assert(commitCount() === commitsBeforeBurst + 1, "100 deltas in one frame produce exactly one commit");
    assert(renderedText() === "seed|chunk-100", "the single coalesced commit paints the final text");

    // 2. Own user row + receipt flush pending prose and settle together in one commit with no missing-bubble frame.
    await act(async () => {
      sessionRef!.addOptimistic("my prompt", "local-own");
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-own", correlationId: "local-own", state: "written",
        error: null, ledger_id: "l1", sequence: 1, retained_from: 1,
      });
    });
    const commitsBeforeOwn = commitCount();
    await act(async () => {
      for (let i = 1; i <= 5; i += 1) {
        currentRevision = 101 + i;
        handler?.({
          payload: hostChatEvent(TAB_ID, hostChange(currentRevision, {
            epoch: "epoch-1",
            upserts: [msg("m1", `prose-${i}`, 1)],
          })),
        });
      }
      currentRevision = 107;
      handler?.({
        payload: hostChatEvent(TAB_ID, hostChange(currentRevision, {
          epoch: "epoch-1",
          upserts: [{ id: "tx-own", seq: 2, type: "user", content: "my prompt", timestamp: "2" }],
        })),
      });
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-own", correlationId: "local-own", state: "delivered",
        error: null, ledger_id: "l1", sequence: 2, retained_from: 1,
      });
    });
    assert(commitCount() === commitsBeforeOwn + 1, "pending prose + own row + delivered receipt commit immediately in one commit");
    assert(commits[commits.length - 1]!.includes("tx-own:my prompt"), "own user bubble is present without any gap frame");
    assert(commits[commits.length - 1]!.includes("m1:prose-5"), "preceding prose flushed atomically with own row");

    // 3. Hidden document holds notifications (0 rAF, 0 commits) while updating latest picture, then delivers on visible.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    const commitsAtHide = commitCount();
    const rafsAtHide = rafRequests;
    await act(async () => {
      for (let i = 1; i <= 50; i += 1) {
        currentRevision = 107 + i;
        handler?.({
          payload: hostChatEvent(TAB_ID, hostChange(currentRevision, {
            epoch: "epoch-1",
            upserts: [msg("m1", `hidden-${i}`, 1)],
          })),
        });
      }
    });
    assert(commitCount() === commitsAtHide, "hidden document runs zero React commits while streaming");
    assert(rafRequests === rafsAtHide, "hidden document requests zero animation frames while streaming");
    assert(readHostChatPicture(scope).rows[1]?.content === "hidden-50", "hidden document keeps latest picture up to date");
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    assert(commitCount() === commitsAtHide + 1, "returning visible delivers all held deltas in one commit");
    assert(renderedText() === "seed|hidden-50|my prompt", "returning visible renders the final text");
  } finally {
    await act(async () => root.unmount());
    await flush();
    host.remove();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    setEventStreamId(null);
    resetHostChatFrameNotifierForTest();
    clearHostChatPictures();
    forgetChatSendsInMemory();
    __setChatSendRepositoryForTest(null);
    (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(null as never);
    (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(null as never);
    g.requestAnimationFrame = prevRaf;
    g.cancelAnimationFrame = prevCaf;
  }
}

async function testUnmatchedInputSingleFrameHandoff(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevRaf = g.requestAnimationFrame, prevCaf = g.cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  g.requestAnimationFrame = (cb: FrameRequestCallback) => { const id = nextFrame++; frames.set(id, cb); return id; };
  g.cancelAnimationFrame = (id: number) => { frames.delete(id); };
  const pendingFrames = () => frames.size;
  const runFrames = async () => {
    await act(async () => {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, cb] of pending) cb(16);
    });
  };
  const TAB_ID = "tab-unmatched-handoff", SESSION_ID = "session-relay";
  resetHostChatFrameNotifierForTest();
  clearHostChatPictures();
  forgetChatSendsInMemory();
  setEventStreamId("stream-1");
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");

  let handler: ChatHandler | null = null;
  let currentRevision = 1;
  (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(
    async (event: string, next: ChatHandler) => {
      if (event === `tab-chat-msg-${TAB_ID}`) handler = next;
      return () => { if (event === `tab-chat-msg-${TAB_ID}` && handler === next) handler = null; };
    },
  );
  (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(
    async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") return hostStartPage(args.subscriptionId, hostPage([msg("m0", "seed", 0)], { epoch: "epoch-1", revision: 1, start: 0, end: 1 }));
      return {};
    },
  );

  const commits: string[][] = [];
  const commitCount = () => commits.length;
  let sessionRef: ReturnType<typeof useChatSession> | null = null;
  function Harness() {
    const session = useChatSession({ tabId: TAB_ID, agentSessionId: SESSION_ID, sessionBindingNonce: "nonce-relay", active: true });
    sessionRef = session;
    useEffect(() => { commits.push(session.allMessages.map((row) => `${row.id}:${row.content}`)); }, [session.allMessages]);
    return createElement("output", null, session.allMessages.map((row) => `${row.id}:${row.content}`).join("|"));
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const relayRow = (id: string, seq: number, content: string, itemId: string, extra: Partial<Omit<HostTranscriptRow, "id" | "seq" | "content">> = {}): HostTranscriptRow => ({
    id, seq, type: "user", content, timestamp: String(seq), sourceSessionId: SESSION_ID, runtimeSourceItemId: itemId, ...extra,
  });
  const matched = (itemId: string) => ({
    ordinal: 0,
    source: { source_session_id: SESSION_ID, record: { kind: "structured" as const, thread_id: SESSION_ID, item_id: itemId } },
  });
  const countText = (entries: string[], text: string) => entries.filter((item) => item.endsWith(`:${text}`)).length;
  const emitRow = (row: HostTranscriptRow) => handler?.({ payload: hostChatEvent(TAB_ID, hostChange(++currentRevision, { epoch: "epoch-1", upserts: [row] })) });
  try {
    await act(async () => { root.render(createElement(Harness)); });
    await flush();

    // 1. Row then status in the same task before the frame: never two copies, row + removal land together on the frame.
    await act(async () => {
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-relay-12", correlationId: "corr-12", state: "written",
        error: null, ledger_id: "l1", sequence: 1, retained_from: 1, system_send: { content: "relay 12", sent_at_ms: 100 },
      });
    });
    const start1 = commitCount();
    await act(async () => {
      emitRow(relayRow("provider-12", 1, "relay 12", "item-12"));
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-relay-12", correlationId: "corr-12", state: "delivered",
        error: null, ledger_id: "l1", sequence: 2, retained_from: 1,
        matched_row: matched("item-12"), system_send: { content: "relay 12", sent_at_ms: 100 },
      });
    });
    assert(pendingFrames() === 1, "unmatched new user row queued for one frame");
    const beforeFrame1 = commitCount();
    await runFrames();
    assert(commitCount() === beforeFrame1 + 1, "same-task frame commits row + removal in one commit");
    for (const snap of commits.slice(start1)) assert(countText(snap, "relay 12") === 1, "same-task row->status never draws two copies");
    assert(commits[commits.length - 1]!.includes("provider-12:relay 12") && !commits[commits.length - 1]!.includes("tx-relay-12:relay 12"),
      "frame swaps in provider-12 and removes tx-relay-12 in one commit");

    // 2. Row then status in the NEXT task before the frame: 0 commits after row, status lands, frame swaps in 1 commit.
    await act(async () => {
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-relay-13", correlationId: "corr-13", state: "delivered",
        error: null, ledger_id: "l1", sequence: 3, retained_from: 1, system_send: { content: "relay 13", sent_at_ms: 101 },
      });
    });
    const start2 = commitCount();
    await act(async () => { emitRow(relayRow("provider-13", 2, "relay 13", "item-13")); });
    assert(commitCount() === start2 && pendingFrames() === 1, "next-task case defers unmatched user row until frame");
    await act(async () => {
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-relay-13", correlationId: "corr-13", state: "delivered",
        error: null, ledger_id: "l1", sequence: 4, retained_from: 1,
        matched_row: matched("item-13"), system_send: { content: "relay 13", sent_at_ms: 101 },
      });
    });
    const beforeFrame2 = commitCount();
    await runFrames();
    assert(commitCount() === beforeFrame2 + 1, "next-task frame commits row + removal in one commit");
    for (const snap of commits.slice(start2)) assert(countText(snap, "relay 13") === 1, "next-task row->status never draws two copies");
    assert(commits[commits.length - 1]!.includes("provider-13:relay 13") && !commits[commits.length - 1]!.includes("tx-relay-13:relay 13"),
      "next-task frame replaces tail bubble with provider-13");

    // 3. Status first, then row: matched receipt flushes immediately (0 frames queued).
    await act(async () => {
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-relay-14", correlationId: "corr-14", state: "delivered",
        error: null, ledger_id: "l1", sequence: 5, retained_from: 1,
        matched_row: matched("item-14"), system_send: { content: "relay 14", sent_at_ms: 102 },
      });
    });
    const start3 = commitCount();
    await act(async () => { emitRow(relayRow("provider-14", 3, "relay 14", "item-14")); });
    assert(pendingFrames() === 0 && commitCount() === start3 + 1, "status-first matched user row paints immediately without waiting a frame");
    assert(countText(commits[commits.length - 1]!, "relay 14") === 1, "status-first never draws two copies");

    // 4. No standing waiting/unnamed receipts (only already-represented + failed): new user row paints immediately.
    await act(async () => {
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-failed", correlationId: "corr-failed", state: "failed",
        error: "boom", ledger_id: "l1", sequence: 6, retained_from: 1, system_send: { content: "failed msg", sent_at_ms: 103 },
      });
    });
    const start4 = commitCount();
    await act(async () => { emitRow(relayRow("provider-15", 4, "no pending below", "item-15")); });
    assert(pendingFrames() === 0 && commitCount() === start4 + 1, "no standing waiting/unnamed receipts paints immediately");

    // 5. Inherited user row paints immediately even while an active waiting receipt stands below.
    await act(async () => {
      sessionRef!.observeChatSendStatus({
        tab_id: TAB_ID, send_id: "tx-wait-16", correlationId: "corr-16", state: "written",
        error: null, ledger_id: "l1", sequence: 7, retained_from: 1, system_send: { content: "waiting 16", sent_at_ms: 104 },
      });
    });
    const start5 = commitCount();
    await act(async () => { emitRow(relayRow("inherited-1", 5, "from parent", "item-parent", { inheritedFromSessionId: "parent-session" })); });
    assert(pendingFrames() === 0 && commitCount() === start5 + 1, "inherited user rows never defer");
  } finally {
    await act(async () => root.unmount());
    await flush();
    host.remove();
    setEventStreamId(null);
    resetHostChatFrameNotifierForTest();
    clearHostChatPictures();
    forgetChatSendsInMemory();
    __setChatSendRepositoryForTest(null);
    (bridge as never as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(null as never);
    (bridge as never as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(null as never);
    g.requestAnimationFrame = prevRaf;
    g.cancelAnimationFrame = prevCaf;
  }
}

function testResponsivenessPrearmRequiresProvenLiveOwnAssistant(): void {
  let now = 0;
  const trace = new ChatResponsivenessTrace(() => ++now, () => 1234);
  const authority = { tab: "tab", session: "session", nonce: "nonce", epoch: 7, generation: 3 };
  const binding = { trace: "opaque-prearm", ...authority, body: "opaque-private-extra" };
  const row = { id: "first", type: "assistant", toolFlowId: "turn", content: "opaque-private-body" };
  const origin = { kind: "runtime_live", turn: "turn" };
  trace.arm(binding);
  assert(trace.snapshot().armed?.epoch === 7 && trace.snapshot().selection === null, "arm has exact authority and no invented item/turn");
  let refused = false;
  try { trace.arm({ ...binding, nonce: "x".repeat(129) }); } catch { refused = true; }
  assert(refused && trace.snapshot().armed?.nonce === "nonce", "invalid oversized arm is refused before replacing the valid observer");
  assert(!trace.eligible(authority), "armed observer cannot scan rendered rows before a real live item");
  trace.observe("layout_commit", authority, [row]);
  trace.arrival(authority, [row]);
  trace.arrival(authority, [row], { kind: "cache", turn: "turn" });
  for (const incoming of [{ ...authority, tab: "foreign" }, { ...authority, session: "foreign" },
    { ...authority, nonce: "foreign" }, { ...authority, epoch: 8 }, { ...authority, epoch: undefined }]) {
    trace.arrival(incoming, [row], origin);
  }
  for (const type of ["user", "tool_call", "thinking", "system"]) trace.arrival(authority, [{ ...row, type }], origin);
  trace.arrival(authority, [{ ...row, toolFlowId: "stale-turn" }], origin);
  trace.arrival(authority, [{ ...row, id: "x".repeat(129) }], origin);
  trace.arrival(authority, [row], { kind: "runtime_live", turn: "" });
  assert(trace.snapshot().selection === null && trace.snapshot().records.length === 0, "history/cache/foreign/stale/non-assistant/invalid arrivals cannot select");
  trace.arrival(authority, [row, { ...row, id: "later" }], origin);
  let snapshot = trace.snapshot();
  assert(snapshot.selection?.item === "first" && snapshot.selection.turn === "turn" && snapshot.armed === null, "first exact eligible arrival chooses only its real ids");
  assert(snapshot.records.length === 1 && snapshot.records[0]!.stage === "frontend_arrival", "selection synchronously records that very first arrival");
  assert(snapshot.records[0]!.epochVerified && snapshot.records[0]!.listenerGeneration === 3 && snapshot.records[0]!.observerMs > 0, "first record retains provenance and measures selection work");
  assert(!JSON.stringify(snapshot).includes("opaque-private"), "selection/snapshot retain no row bodies or extra caller fields");
  trace.arrival(authority, [{ ...row, id: "later" }], origin);
  trace.arrival(authority, [row]);
  assert(trace.snapshot().records.length === 1 && trace.snapshot().selection?.item === "first", "selection never follows another item or unproven history");
  trace.arrival(authority, [{ ...row, content: row.content + "-growth" }], origin);
  assert(trace.snapshot().records[1]!.contentUnits > snapshot.records[0]!.contentUnits, "later proven growth records the same item");
  for (let index = 0; index < 2050; index++) trace.arrival(authority, [row], origin);
  const reads = hitCounter();
  const tracked = new Proxy([row], { get(target, key, receiver) { if (key === "0") reads.hit(); return Reflect.get(target, key, receiver); } });
  trace.arrival(authority, tracked, origin);
  snapshot = trace.snapshot();
  assert(snapshot.records.length === 2048 && snapshot.dropped > 0 && reads.count() === 0, "exhausted arrival cap rejects before row lookup");
  trace.arm(binding);
  const large = new Proxy(Array.from({ length: 2000 }, () => ({ ...row, type: "tool_call" })), {
    get(target, key, receiver) { if (typeof key === "string" && /^\d+$/.test(key)) reads.hit(); return Reflect.get(target, key, receiver); },
  });
  trace.arrival(authority, large, origin);
  assert(reads.count() === 1024 && trace.snapshot().armed !== null && trace.snapshot().dropped === 1, "pending selection scans at most1024 entries and counts a capped attempt");
  trace.arm(binding);
  trace.arrival(authority, [row, ...large], origin);
  assert(trace.snapshot().records.length === 1, "first eligible entry in a large batch is recorded without a second tail scan");
  trace.arm(binding);
  trace.bind({ ...authority, epoch: 8 });
  assert(!trace.snapshot().active, "authority replacement disposes a pending arm");
  trace.arm(binding);
  trace.release("tab");
  trace.arrival(authority, [row], origin);
  assert(!trace.snapshot().active && trace.snapshot().records.length === 0, "disposal/unmount cancels pending selection");
}

function testResponsivenessTraceSelectionGrowthBoundsAndDisposal(): void {
  let now = 0;
  const trace = new ChatResponsivenessTrace(() => ++now, () => 1234);
  const selection = { trace: "opaque-trace", tab: "tab", session: "session", nonce: "nonce", epoch: 7, turn: "turn", item: "item" };
  trace.select(selection);
  const authority = { tab: "tab", session: "session", nonce: "nonce", epoch: 7 };
  trace.bind(authority);
  const row = { id: "item", toolFlowId: "turn", content: "", toolResult: "opaque-result", toolDetail: "opaque-path" };
  trace.observe("frontend_arrival", { ...authority, nonce: "foreign" }, [row]);
  assert(trace.snapshot().records.length === 0, "foreign authority produces no trace evidence");
  trace.observe("frontend_arrival", authority, [row]);
  trace.observe("layout_commit", authority, [{ ...row, toolResult: row.toolResult + "-more" }]);
  const snapshot = trace.snapshot();
  assert(snapshot.records[1]!.resultUnits > snapshot.records[0]!.resultUnits, "tool growth changes trace without assistant content growth");
  assert(snapshot.records.every(record => record.clock === "browser-performance-ms" && record.epochVerified), "clock and exact epoch provenance stay explicit");
  assert(!JSON.stringify(snapshot).includes("opaque-result") && !JSON.stringify(snapshot).includes("opaque-path"), "trace never retains bodies or paths");
  for (let index = 0; index < 2050; index++) trace.observe("layout_commit", authority, [row]);
  assert(trace.snapshot().records.length === 2048 && trace.snapshot().dropped === 4, "trace has a fixed cap and exact drops");
  trace.bind({ ...authority, epoch: 8 });
  assert(!trace.snapshot().active, "epoch replacement disposes selected observer");
  trace.select(selection);
  trace.dispose();
  trace.observe("layout_commit", authority, [row]);
  assert(trace.snapshot().records.length === 0, "disposed observer cannot retain late events");
}

function testResponsivenessRenderedEligibilityAndMeasuredBoundedLookup(): void {
  const global = globalThis as unknown as { requestAnimationFrame?: (callback: () => void) => number; cancelAnimationFrame?: (id: number) => void };
  const previousRaf = global.requestAnimationFrame;
  const previousCancel = global.cancelAnimationFrame;
  let clock = 0;
  let visits = 0;
  let selectedAt = 0;
  let active = true;
  let mounted = true;
  let rangeStart = 9000;
  let rangeEnd = 10000;
  let revision = 1;
  let mountChecks = 0;
  const visitCount = () => visits;
  const currentClock = () => clock;
  let nextFrame = 0;
  const frames = new Map<number, () => void>();
  global.requestAnimationFrame = callback => { clock += 7; frames.set(++nextFrame, callback); return nextFrame; };
  global.cancelAnimationFrame = id => { frames.delete(id); };
  const runOne = () => {
    const entry = frames.entries().next().value as [number, () => void] | undefined;
    assert(entry != null, "a frame was explicitly scheduled");
    frames.delete(entry[0]); entry[1]();
  };
  const trace = new ChatResponsivenessTrace(() => clock, () => 1);
  const authority = { tab: "tab", session: "session", nonce: "nonce", epoch: 1 };
  const selection = { trace: "opaque-trace", ...authority, turn: "turn", item: "selected" };
  const entries = Array.from({ length: 10000 }, (_, index) => ({
    get msg() { visits++; clock++; return { id: index === selectedAt ? "selected" : `opaque-${index}`, toolFlowId: "turn", toolResult: "opaque" }; },
  }));
  const mountProof = () => {
    const captured = revision;
    return { active, start: rangeStart, end: rangeEnd, revision,
      isMounted: (_id: string, index: number) => { mountChecks++; clock += 3; return active && mounted && captured === revision && index >= rangeStart && index < rangeEnd; } };
  };
  try {
    trace.rendered(authority, entries, mountProof())();
    assert(visitCount() === 0 && currentClock() === 0, "unselected DEV render never reads or projects entries");
    trace.select(selection);
    trace.rendered({ ...authority, nonce: "foreign" }, entries, mountProof())();
    assert(visitCount() === 0, "foreign authority never reads entries");
    active = false;
    trace.rendered(authority, entries, mountProof())();
    assert(visitCount() === 0 && frames.size === 0, "inactive or loading surface exits before lookup and scheduling");
    active = true;
    rangeStart = 0; rangeEnd = 60; selectedAt = 9999;
    trace.rendered(authority, entries, mountProof())();
    assert(visitCount() === 60 && trace.snapshot().records.length === 0, "logical tail outside mounted range produces no rendered receipt");
    visits = 0; rangeStart = 0; rangeEnd = 10000; selectedAt = 0;
    trace.rendered(authority, entries, mountProof())();
    assert(visitCount() === 1024 && trace.snapshot().observerMs >= 1024, "selected lookup is bounded even for oversized mounted input and its full scan is timed");
    visits = 0; rangeStart = 9980; rangeEnd = 10000; selectedAt = 9999; mounted = false;
    trace.rendered(authority, entries, mountProof())();
    assert(trace.snapshot().records.length === 0 && frames.size === 0, "logical selected row without actual mounted content is not a render or paint");
    mounted = true; visits = 0; clock = 0;
    const cancel = trace.rendered(authority, entries, mountProof());
    const record = trace.snapshot().records.find(row => row.stage === "rendered_commit");
    assert(visitCount() === 1 && record != null && record.observerMs >= 11, "one accessor lookup, mount check and scheduling are measured without array projection");
    runOne();
    revision++; rangeStart = 0; rangeEnd = 60;
    runOne();
    assert(trace.snapshot().records.every(row => row.stage !== "paint_opportunity"), "range supersession is revalidated before a paint opportunity");
    cancel();
    trace.select(selection);
    rangeStart = 9980; rangeEnd = 10000;
    trace.rendered(authority, entries, mountProof());
    runOne(); active = false; runOne();
    assert(trace.snapshot().records.every(row => row.stage !== "paint_opportunity"), "a surface hidden between frames cannot claim paint");
    active = true; trace.select(selection); clock = 0;
    const paintRows = new Proxy([{ id: "selected", toolFlowId: "turn", toolResult: "opaque" }], {
      get(target, key, receiver) { if (key === "0") clock++; return Reflect.get(target, key, receiver); },
    });
    const cancelPaint = trace.afterPaint(authority, paintRows, () => true);
    assert(trace.snapshot().observerMs >= 8, "standalone paint lookup and scheduling contribute to observer time");
    cancelPaint();
    trace.select(selection);
    const row = { id: "selected", toolFlowId: "turn", toolResult: "opaque" };
    for (let index = 0; index < 2048; index++) trace.observe("layout_commit", authority, [row]);
    visits = 0; clock = 0; mountChecks = 0;
    const trackedRows = new Proxy([row], { get(target, key, receiver) { if (key === "0") visits++; return Reflect.get(target, key, receiver); } });
    trace.rendered(authority, entries, mountProof())();
    trace.afterPaint(authority, trackedRows, () => { mountChecks++; return true; })();
    trace.observe("layout_commit", authority, trackedRows);
    assert(visitCount() === 0 && currentClock() === 0 && mountChecks === 0 && frames.size === 0, "exhausted traces exit before all row, mount and scheduler work");
    assert(trace.snapshot().dropped === 3, "cap refusals retain cheap observer-attempt counters");
  } finally {
    trace.dispose();
    global.requestAnimationFrame = previousRaf;
    global.cancelAnimationFrame = previousCancel;
  }
}
async function main(): Promise<void> {
  testResponsivenessPrearmRequiresProvenLiveOwnAssistant();
  testResponsivenessRenderedEligibilityAndMeasuredBoundedLookup();
  testResponsivenessTraceSelectionGrowthBoundsAndDisposal();
  testStageDistinction();
  testAuthorityStall();
  testMonotonicAndBounded();
  testForgetLifecycle();
  testScheduleAfterPaint();
  testFrozenTailStableIdStreaming();
  testSnapshotSignatureRecorded();
  testActivationReconcileOracle();
  testActivationAdversarial();
  testTestOnlyExposure();
  await testFrozenTailSignatureIntegration();
  await testActivationRemountIntegration();
  await testFrameCoalescingOwnRowAndHiddenDocument();
  await testUnmatchedInputSingleFrameHandoff();
  console.log("PASS chat projection diagnostics: stage distinction, bounded monotonic counters, lifecycle cleanup, post-paint probe, stable-id frozen-tail read seam, snapshot recovery coords, away→back reconcile oracle, empty/cursor/offset adversarial reactivation, test-only exposure, frame coalescing");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

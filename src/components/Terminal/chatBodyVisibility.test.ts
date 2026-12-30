// Run: npx tsx src/components/Terminal/chatBodyVisibility.test.ts

import { describe, expect, finish, it } from "../../test/standaloneTest";
import { firstTurnLocalSends, isLocalSendRow } from "./firstTurnLocalRows";
import type { HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { canDeleteChatSend, canRetryChatSend, deliverySendForRow, undeliveredSends, type DeliverySend } from "./chatDeliveryModel";
import { HostDeliveryProjection } from "./hostDeliveryRows";
import { chatSetupView } from "./chatSetupModel";
import {
  chatBodyView,
  chatChannelLoadingRow,
  chatRailsVisible,
  chatRowsPartial,
  chatRowVisible,
  placeChatRails,
  preSnapshotDeliverySends,
  railRowCount,
  setupFlowsInLog,
  type ChatBodyView,
} from "./chatBodyVisibility";

const at = (ms: number | null) => ({ at: ms });
const timeOf = (m: { at: number | null }) => m.at;
const sendRow = (send: DeliverySend & { flowAtMs?: number }): NormalizedChatMessage => ({
  id: send.status?.send_id ?? send.id, type: "user", content: send.content,
  correlationId: send.correlationId, timestamp: String(send.flowAtMs ?? send.sentAtMs),
});

const THREE_REPORTS = [1_000, 2_000, 3_000];
const TWO_ASKS = [1_500, 2_500];

function railsFor(view: ChatBodyView, messages: Array<{ at: number | null }>) {
  const placed = placeChatRails({
    visible: chatRailsVisible(view),
    hiddenBefore: false,
    hiddenAfter: false,
    messages,
    messageTimeMs: timeOf,
    reportTimes: THREE_REPORTS,
    askTimes: TWO_ASKS,
  });
  return {
    reports: railRowCount(placed.reports),
    asks: railRowCount(placed.asks),
  };
}

describe("chat body authority", () => {
  it("keeps the saved transcript available when loading the session was refused", () => {
    const view = chatBodyView({ restoreLoadRefused: true, snapshotReady: true, hasTranscript: true,
      chatLoading: false, unavailable: null, bootView: { kind: "launch_failed", reason: "opaque" } });
    expect(view.kind).toBe("none");
    expect(chatRailsVisible(view)).toBe(true);
    expect(chatBodyView({ restoreLoadRefused: true, locked: true, hasTranscript: true,
      chatLoading: false, unavailable: null, bootView: view }).kind).toBe("locked");
  });
  it("pending first-turn rendering selects only exact current-attempt local sends", () => {
    const send = { id: "own-send", correlationId: "own-send", content: "opaque", sentAtMs: 1,
      localAttempt: { ptyId: "own-pty", bindingNonce: "own-nonce" } };
    const own = firstTurnLocalSends([send], "own-pty", "own-nonce");
    expect(own.length).toBe(1);
    expect(firstTurnLocalSends([send], "other-pty", "own-nonce").length).toBe(0);
    expect(firstTurnLocalSends([send], "own-pty", "other-nonce").length).toBe(0);
    expect(firstTurnLocalSends([{ ...send, restored: true }], "own-pty", "own-nonce").length).toBe(1);
    expect(isLocalSendRow(sendRow(send), own)).toBe(true);
    expect(isLocalSendRow({ ...sendRow(send), sourceSessionId: "foreign-session" }, own)).toBe(false);
    expect(isLocalSendRow({ ...sendRow(send), id: "cached-row" }, own)).toBe(false);
  });
  it("a pre-snapshot send keeps the unbound body open", () => {
    const input = { hasPreSnapshotSends: true, snapshotReady: false, hasTranscript: false,
      chatLoading: true, unavailable: null, bootView: { kind: "none" as const } };
    expect(chatBodyView(input).kind).toBe("none");
    expect(chatBodyView({ ...input, hasPreSnapshotSends: false }).kind).toBe("starting");
    expect(chatBodyView({ ...input, bootView: { kind: "launch_failed", reason: null } }).kind).toBe("launch_failed");
    expect(chatBodyView({ ...input, attachmentError: "opaque" }).kind).toBe("attach_failed");
    expect(chatBodyView({ ...input, unavailable: "no_transcript_source" }).kind).toBe("failed");
  });
  it("setup states that sit beside kept rows flow in the log; an empty launch failure keeps the full body", () => {
    expect(setupFlowsInLog({ kind: "attach_failed", reason: "opaque" }, false, false)).toBe(true);
    expect(setupFlowsInLog({ kind: "failed", reason: "no_transcript_source" }, false, false)).toBe(true);
    expect(setupFlowsInLog({ kind: "none" }, true, false)).toBe(true);
    expect(setupFlowsInLog({ kind: "launch_failed", reason: null }, false, false)).toBe(false);
    expect(setupFlowsInLog({ kind: "launch_failed", reason: null }, false, true)).toBe(true);
    expect(setupFlowsInLog({ kind: "starting", label: "opaque" }, false, true)).toBe(false);
    expect(setupFlowsInLog({ kind: "locked" }, false, true)).toBe(false);
  });
  it("a first-turn-ready composer does not wait for a nonexistent transcript", () => {
    const input = { firstTurnReady: true, snapshotReady: false, hasTranscript: false,
      chatLoading: false, unavailable: null, bootView: { kind: "none" as const } };
    expect(chatBodyView(input).kind).toBe("none");
    expect(chatBodyView({ ...input, hasTranscript: true }).kind).toBe("none");
    expect(chatBodyView({ ...input, firstTurnReady: false }).kind).toBe("starting");
    expect(chatBodyView({ ...input, attachmentError: "opaque-refusal" }).kind).toBe("attach_failed");
    expect(chatBodyView({ ...input, locked: true }).kind).toBe("locked");
  });
  it("reports attachment refusal instead of a loading overlay", () => {
    expect(chatBodyView({ snapshotReady: false, hasTranscript: false, chatLoading: false,
      attachmentError: "request_busy", unavailable: null, bootView: { kind: "none" } }))
      .toEqual({ kind: "attach_failed", reason: "request_busy" });
  });
  it("the lock state owns the body even when the transcript never attached", () => {
    expect(chatBodyView({ locked: true, snapshotReady: false, hasTranscript: false, chatLoading: true,
      attachmentError: "refused", unavailable: null, bootView: { kind: "starting", label: "opaque" } }))
      .toEqual({ kind: "locked" });
  });
  it("cached or tracked rows cannot paint before the first authoritative snapshot", () => {
    const view = chatBodyView({ snapshotReady: false, hasTranscript: true, chatLoading: true,
      unavailable: null, bootView: { kind: "none" } });
    expect(view.kind).toBe("starting");
    expect(chatRailsVisible(view)).toBe(false);
  });
  it("renders a held authority window while the attach is still loading", () => {
    const view = chatBodyView({ snapshotReady: false, hasHeldWindow: true, hasTranscript: true,
      chatLoading: true, unavailable: null, bootView: { kind: "starting", label: "opaque" } });
    expect(view.kind).toBe("none");
    expect(chatRailsVisible(view)).toBe(true);
    expect(chatChannelLoadingRow(true, view, false)).toBe("model");
    expect(chatChannelLoadingRow(true, view, true, true)).toBe("model");
  });
  it("an already loaded conversation remains visible during channel recovery", () => {
    const view = chatBodyView({ snapshotReady: true, hasTranscript: true, chatLoading: true,
      unavailable: null, bootView: { kind: "none" } });
    expect(view.kind).toBe("none");
  });
  it("a loaded empty snapshot remains ready while reconnecting", () => {
    expect(chatBodyView({ snapshotReady: true, hasTranscript: false, chatLoading: true,
      unavailable: null, bootView: { kind: "starting", label: "opaque" } }).kind).toBe("none");
  });
  it("spawn failure owns the body even when cached or tracked rows exist", () => {
    const failed: ChatBodyView = { kind: "launch_failed", reason: "opaque-refusal" };
    expect(chatBodyView({ hasTranscript: true, chatLoading: true, unavailable: null, bootView: failed })).toEqual(failed);
    expect(chatRailsVisible(failed)).toBe(false);
  });
  it("chatLoading with bootView none is not starting", () => {
    const view = chatBodyView({
      hasTranscript: false,
      chatLoading: true,
      unavailable: null,
      bootView: { kind: "none" },
    });
    expect(view.kind).toBe("none");
  });

  it("a launching agent owns the body even when the chat channel is idle", () => {
    const view = chatBodyView({
      hasTranscript: false,
      chatLoading: false,
      unavailable: null,
      bootView: { kind: "starting", label: "Starting" },
    });
    expect(view.kind).toBe("starting");
  });

  it("a resolved load over an empty transcript releases the body", () => {
    const view = chatBodyView({
      hasTranscript: false,
      chatLoading: false,
      unavailable: null,
      bootView: { kind: "none" },
    });
    expect(view.kind).toBe("none");
  });

  it("a transcript is authoritative over a late boot stage", () => {
    const view = chatBodyView({
      hasTranscript: true,
      chatLoading: false,
      unavailable: null,
      bootView: { kind: "starting", label: "Starting" },
    });
    expect(view.kind).toBe("none");
  });
});

describe("chat channel status", () => {
  it("shows channel recovery alongside an authoritative transcript", () => {
    const view = chatBodyView({ hasTranscript: true, chatLoading: true, unavailable: null, bootView: { kind: "none" } });
    expect(chatChannelLoadingRow(true, view, false)).toBe("model");
    expect(chatChannelLoadingRow(true, view, true)).toBe(null);
  });
  it("hides channel status after loading completes", () => {
    expect(chatChannelLoadingRow(false, { kind: "none" }, false)).toBe(null);
  });
  it("shows a loading row for an empty transcript", () => {
    const view = chatBodyView({ hasTranscript: false, chatLoading: true, unavailable: null, bootView: { kind: "none" } });
    expect(chatChannelLoadingRow(true, view, false)).toBe("model");
  });
  it("leaves a reported failure to its body indicator", () => {
    expect(chatChannelLoadingRow(true, { kind: "failed", reason: "no_transcript_source" }, false)).toBe(null);
  });
});

describe("chat rail gating", () => {
  it("a loading body produces zero report rows and zero ask rows", () => {
    const view: ChatBodyView = { kind: "starting", label: "Starting" };
    expect(chatRailsVisible(view)).toBe(false);
    expect(railsFor(view, [])).toEqual({ reports: 0, asks: 0 });
  });

  it("a boot overlay produces zero report rows and zero ask rows", () => {
    const view = chatBodyView({
      hasTranscript: false,
      chatLoading: false,
      unavailable: null,
      bootView: { kind: "starting", label: "Starting" },
    });
    expect(railsFor(view, [])).toEqual({ reports: 0, asks: 0 });
  });

  it("a loading body hides the rails even when the transcript window has messages", () => {
    const view: ChatBodyView = { kind: "starting", label: "Starting" };
    expect(railsFor(view, [at(1_200), at(2_200)])).toEqual({ reports: 0, asks: 0 });
  });

  // The trap in the gate: hiding rails whenever the transcript is empty swaps a
  // cosmetic bug for a functional one.
  it("a resolved load over a genuinely empty transcript still renders every rail row", () => {
    const view = chatBodyView({
      hasTranscript: false,
      chatLoading: false,
      unavailable: null,
      bootView: { kind: "none" },
    });
    expect(chatRailsVisible(view)).toBe(true);
    expect(railsFor(view, [])).toEqual({
      reports: THREE_REPORTS.length,
      asks: TWO_ASKS.length,
    });
  });

  it("a loaded transcript renders every rail row in its placed position", () => {
    const view = chatBodyView({
      hasTranscript: true,
      chatLoading: false,
      unavailable: null,
      bootView: { kind: "none" },
    });
    const placed = placeChatRails({
      visible: chatRailsVisible(view),
      hiddenBefore: false,
      hiddenAfter: false,
      messages: [at(1_500), at(2_500), at(3_500)],
      messageTimeMs: timeOf,
      reportTimes: THREE_REPORTS,
      askTimes: [],
    });
    expect(railRowCount(placed.reports)).toBe(THREE_REPORTS.length);
    expect(placed.reports.trailing).toEqual([]);
  });
});

describe("chat loader terminal state", () => {
  it("a bound session the host has no transcript source for is reported, not awaited", () => {
    const view = chatBodyView({
      hasTranscript: false,
      chatLoading: true,
      unavailable: "no_transcript_source",
      bootView: { kind: "none" },
    });
    expect(view).toEqual({ kind: "failed", reason: "no_transcript_source" });
  });

  it("a snapshot the tab cannot adopt is reported rather than left spinning", () => {
    const view = chatBodyView({
      hasTranscript: false,
      chatLoading: true,
      unavailable: "authority_mismatch",
      bootView: { kind: "starting", label: "Starting" },
    });
    expect(view.kind).toBe("failed");
  });

  it("a reported failure produces zero report rows and zero ask rows", () => {
    const view: ChatBodyView = { kind: "failed", reason: "no_transcript_source" };
    expect(railsFor(view, [])).toEqual({ reports: 0, asks: 0 });
  });

  it("an observed delta clears the reported failure and returns the body to content", () => {
    const view = chatBodyView({
      hasTranscript: true,
      chatLoading: false,
      unavailable: null,
      bootView: { kind: "none" },
    });
    expect(view.kind).toBe("none");
  });
});

describe("chatRowsPartial", () => {
  const none: ChatBodyView = { kind: "none" };
  const attached = { snapshotReady: true, hasHeldWindow: false, firstTurnReady: false };
  it("a relaunch that has not reattached its transcript draws only part of it", () => {
    expect(chatRowsPartial(none, { ...attached, snapshotReady: false })).toBe(true);
    expect(chatRowsPartial({ kind: "starting", label: "opaque" }, attached)).toBe(true);
    expect(chatRowsPartial({ kind: "launch_failed", reason: null }, attached)).toBe(true);
  });
  it("an attached transcript, a held window and a first turn draw every row they have", () => {
    expect(chatRowsPartial(none, attached)).toBe(false);
    expect(chatRowsPartial(none, { ...attached, snapshotReady: false, hasHeldWindow: true })).toBe(false);
    expect(chatRowsPartial(none, { ...attached, snapshotReady: false, firstTurnReady: true })).toBe(false);
  });
});

describe("chatRowVisible", () => {
  const none: ChatBodyView = { kind: "none" };
  const undeliveredSend = { id: "local-1", correlationId: "tok-1", content: "hello", sentAtMs: 1_000 };
  const priorAttemptSend = { id: "prior-1", correlationId: "tok-prior", content: "stale-prior-send", sentAtMs: 500,
    localAttempt: { ptyId: "prior-pty", bindingNonce: "prior-nonce" } };
  const localRow = sendRow(undeliveredSend);
  const priorAttemptRow = sendRow(priorAttemptSend);
  const runtimeNotice = { id: "notice:1:1", type: "system" as const, systemSubtype: "runtime_warning", content: "Claude had to restart" };
  const accountNotice = { id: "account-notice:1", type: "system" as const, systemSubtype: "account_transition", content: "Switched account", timestamp: "900" };
  const statusNotice = { id: "status:1", type: "status" as const, systemSubtype: "turn_stop_reason", content: "Stopped", timestamp: "910" };
  const textRow = { id: "a-1", type: "assistant" as const, content: "reply", timestamp: "950" };
  const attaching = {
    hasBoundSession: true, attachmentState: "attaching" as const, attachmentPaused: false, localFirstTurnSends: [],
  };
  const pendingView = { snapshotReady: false, hasHeldWindow: false, setupView: none };

  it("a bound chat opens its conversation in one frame when the send ledger loads first", () => {
    const turnCount = 240;
    const sessionId = "stored-session";
    const sends = Array.from({ length: turnCount }, (_, index) => ({
      id: `send-${index}`, correlationId: `correlation-${index}`, content: `question ${index}`,
      sentAtMs: 1_700_000_000_000 + 2 * index, restored: true,
    }));
    const projection = new HostDeliveryProjection();
    const attachingList = { phase: "attaching" as const, epoch: null, rows: [] as HostTranscriptRow[] };
    const ledgerProjection = projection.project(attachingList, sends).tail.map(sendRow);
    const preSnapshotSends = preSnapshotDeliverySends({
      ...attaching, undelivered: undeliveredSends(sends),
    });
    const loadingView = chatBodyView({
      snapshotReady: false, hasPreSnapshotSends: preSnapshotSends.length > 0, hasTranscript: false,
      chatLoading: true, unavailable: null, bootView: none,
    });
    const before = { snapshotReady: false, hasHeldWindow: false, setupView: loadingView,
      attachmentState: "attaching" as const, preSnapshotSends };
    expect(loadingView.kind).toBe("starting");
    expect(ledgerProjection.filter(row => chatRowVisible(row, before))).toEqual([]);
    expect(ledgerProjection.filter(row => chatRowVisible(row, { ...before, setupView: none }))).toEqual([]);

    const rows: HostTranscriptRow[] = sends.flatMap((send, index): HostTranscriptRow[] => [
      { ...(sendRow(send) as HostTranscriptRow), seq: 2 * index, sourceSessionId: sessionId },
      { id: `answer-${index}`, type: "assistant", content: `answer ${index}`, seq: 2 * index + 1,
        timestamp: String(send.sentAtMs + 1), sourceSessionId: sessionId },
    ]);
    const full = projection.project({ phase: "attached", epoch: "epoch-1", rows }, sends).rows.map(entry => entry.row as NormalizedChatMessage);
    const after = { ...before, snapshotReady: true, setupView: none, attachmentState: "attached" as const };
    expect(full.filter(row => chatRowVisible(row, after)).map(row => row.id)).toEqual(rows.map(row => row.id));
    expect(full.filter(row => chatRowVisible(row, { ...before, setupView: none, hasHeldWindow: true })))
      .toEqual(full);
  });

  it("shows a just-sent follow-up while a bound snapshot is pending", () => {
    const restored = { ...priorAttemptSend, restored: true };
    const queued = { ...undeliveredSend, id: "queued", correlationId: "queue-token", status: {
      state: "held" as const, tab_id: "tab", send_id: "queue-transaction", correlationId: "queue-token",
      error: null, ledger_id: "ledger", sequence: 1, retained_from: 1,
    } };
    const preSnapshotSends = preSnapshotDeliverySends({
      ...attaching, undelivered: undeliveredSends([restored, undeliveredSend, queued]),
    });
    const facts = { ...pendingView, setupView: { kind: "starting", label: "Loading conversation" } as const, preSnapshotSends };
    expect(chatRowVisible(localRow, facts)).toBe(true);
    expect(chatRowVisible(sendRow(queued), facts)).toBe(true);
    expect(chatRowVisible(sendRow(restored), facts)).toBe(false);
    expect(chatRowVisible(sendRow({ ...undeliveredSend, flowAtMs: 2_000 }), facts)).toBe(true);
  });

  it("keeps restored non-queued rows out while a stopped or exited chat is attaching, keeping really queued sends visible", () => {
    const sending = { ...priorAttemptSend, restored: true };
    const failed = { ...undeliveredSend, restored: true, requestFailed: true };
    const queued = { ...failed, id: "restored-queue", correlationId: "queue-token", requestFailed: false, status: {
      state: "held" as const, tab_id: "tab", send_id: "queue-transaction", correlationId: "queue-token",
      error: null, ledger_id: "ledger", sequence: 1, retained_from: 1,
    } };
    const undelivered = [sending, failed, queued];
    const stopped = chatSetupView({ agent_runtime_state: { state: "unloaded", epoch: 2 } });
    const exited: ChatBodyView = { kind: "exited" };
    for (const attachmentState of ["idle", "attaching"] as const) {
      const preSnapshotSends = preSnapshotDeliverySends({ ...attaching, attachmentState, undelivered });
      for (const setupView of [stopped, exited]) {
        const facts = { ...pendingView, setupView, attachmentState, preSnapshotSends };
        expect(chatRowVisible(sendRow(sending), facts)).toBe(false);
        expect(chatRowVisible(sendRow(failed), facts)).toBe(false);
        expect(chatRowVisible(sendRow(queued), facts)).toBe(true);
      }
    }
    expect(preSnapshotDeliverySends({ ...attaching, attachmentState: "awaiting_store", undelivered })).toBe(undelivered);
    const queuedOnly = [queued];
    expect(preSnapshotDeliverySends({ ...attaching, undelivered: queuedOnly })).toBe(queuedOnly);
  });

  it("hides old restored failures on failed snapshot while keeping fresh failed and really queued sends visible", () => {
    const oldFailed = { ...undeliveredSend, id: "old-failed", correlationId: "old-failed-tok", restored: true, requestFailed: true };
    const freshFailed = { ...undeliveredSend, id: "fresh-failed", correlationId: "fresh-failed-tok", requestFailed: true };
    const queued = { ...undeliveredSend, id: "live-queued", correlationId: "live-queued-tok", restored: true, status: {
      state: "held" as const, tab_id: "tab", send_id: "tx-held", correlationId: "live-queued-tok",
      pending_reason: "held_active_turn", error: null, ledger_id: "ledger", sequence: 1, retained_from: 1,
    } };
    const delivered = { ...priorAttemptSend, restored: true, status: {
      state: "delivered" as const, tab_id: "tab", send_id: priorAttemptSend.id, correlationId: priorAttemptSend.correlationId,
      error: null, ledger_id: "ledger", sequence: 2, retained_from: 1,
    } };
    const sends = [oldFailed, freshFailed, queued, delivered];
    const hostStatuses = new Map([["tx-held", { state: "held" as const }]]);

    // When the transcript fails to load (attach_failed or unavailable), old restored failures stay hidden
    // so only the error state plus fresh/queued sends appear.
    for (const [setupView, state] of [
      [{ kind: "attach_failed", reason: "Carrier lost" }, { attachmentState: "failed", unavailable: null }],
      [{ kind: "failed", reason: "no_transcript_source" }, { attachmentState: "awaiting_store", unavailable: "no_transcript_source" }],
    ] as const) {
      const preSnapshotSends = preSnapshotDeliverySends({
        ...attaching, ...state, hostStatuses, undelivered: undeliveredSends(sends),
      });
      const facts = { ...pendingView, setupView, preSnapshotSends };
      expect(chatRowVisible(sendRow(oldFailed), facts)).toBe(false);
      expect(chatRowVisible(sendRow(delivered), facts)).toBe(false);
      expect(chatRowVisible(sendRow(freshFailed), facts)).toBe(true);
      expect(chatRowVisible(sendRow(queued), facts)).toBe(true);
      const actionSend = deliverySendForRow(preSnapshotSends, sendRow(freshFailed));
      expect(actionSend != null && canRetryChatSend(actionSend) && canDeleteChatSend(actionSend)).toBe(true);
    }

    // When a brand-new tab has no store/session yet or remote attachment is paused, restored failures stay actionable.
    for (const state of [
      { hasBoundSession: false, attachmentState: "attaching" as const },
      { attachmentState: "awaiting_store" as const },
      { attachmentState: "awaiting_session" as const },
      { attachmentPaused: true },
    ]) {
      const preSnapshotSends = preSnapshotDeliverySends({ ...attaching, ...state, undelivered: undeliveredSends([oldFailed, delivered]) });
      const facts = { ...pendingView, setupView: none, preSnapshotSends };
      expect(chatRowVisible(sendRow(oldFailed), facts)).toBe(true);
      expect(chatRowVisible(sendRow(delivered), facts)).toBe(false);
    }
  });

  it("hides 38 old restored unresolved sends on failed snapshot while preserving a fresh send and 3 really queued sends", () => {
    const oldAgents = Array.from({ length: 30 }, (_, index) => ({
      id: `old-agent-${index}`,
      correlationId: `old-agent-${index}`,
      content: `<domios from="tab" label="Agent${index}">old note ${index}</domios>`,
      sentAtMs: 1_700_000_000_000 - (index + 1) * 86_400_000,
      restored: true,
      status: {
        tab_id: "tab", send_id: `tx-agent-${index}`, correlationId: `old-agent-${index}`,
        state: "submit_unconfirmed" as const, error: null, ledger_id: "old-ledger", sequence: index + 1, retained_from: 1,
        system_send: { content: `<domios from="tab" label="Agent${index}">old note ${index}</domios>`, sent_at_ms: 1_700_000_000_000 - (index + 1) * 86_400_000 },
      },
    }));
    const oldOwners = Array.from({ length: 8 }, (_, index) => ({
      id: `old-owner-${index}`,
      correlationId: `old-owner-${index}`,
      content: `weeks-old owner prompt ${index}`,
      sentAtMs: 1_700_000_000_000 - (index + 2) * 86_400_000,
      restored: true,
      ...(index % 2 === 0 ? { requestFailed: true, requestError: "launch_ended_before_write" } : { requestUncertain: true }),
    }));
    const freshNow = {
      id: "fresh-now",
      correlationId: "fresh-now",
      content: "message sent just now",
      sentAtMs: 1_796_000_000_000,
    };
    const queuedNow = Array.from({ length: 3 }, (_, index) => ({
      id: `queued-now-${index}`,
      correlationId: `queued-now-${index}`,
      content: `queued now ${index}`,
      sentAtMs: 1_796_000_000_000 + index * 100,
      restored: true,
      status: {
        tab_id: "tab", send_id: `tx-queued-${index}`, correlationId: `queued-now-${index}`,
        state: "held" as const, pending_reason: "held_active_turn", error: null, ledger_id: "live-ledger", sequence: index + 1, retained_from: 1,
      },
    }));
    const hostStatuses = new Map(queuedNow.map(send => [send.status.send_id, { state: "held" as const }]));
    const attachFailed: ChatBodyView = { kind: "attach_failed", reason: "Session read failed" };

    // With only the 38 old unresolved sends: preSnapshotSends is empty and ZERO old rows are visible.
    const oldOnly = preSnapshotDeliverySends({
      ...attaching, attachmentState: "failed", unavailable: null, hostStatuses,
      undelivered: undeliveredSends([...oldAgents, ...oldOwners]),
    });
    expect(oldOnly.length).toBe(0);
    const oldOnlyFacts = { ...pendingView, setupView: attachFailed, attachmentState: "failed" as const, preSnapshotSends: oldOnly };
    for (const oldSend of [...oldAgents, ...oldOwners]) {
      expect(chatRowVisible(sendRow(oldSend), oldOnlyFacts)).toBe(false);
    }

    // With 1 fresh send + 3 really queued sends alongside the 38 old ones: only those 4 stay visible.
    const withFreshAndQueued = preSnapshotDeliverySends({
      ...attaching, attachmentState: "failed", unavailable: null, hostStatuses,
      undelivered: undeliveredSends([...oldAgents, ...oldOwners, freshNow, ...queuedNow]),
    });
    expect(withFreshAndQueued.map(s => s.id)).toEqual(["fresh-now", "queued-now-0", "queued-now-1", "queued-now-2"]);
    const mixedFacts = { ...pendingView, setupView: attachFailed, attachmentState: "failed" as const, preSnapshotSends: withFreshAndQueued };
    expect(chatRowVisible(sendRow(freshNow), mixedFacts)).toBe(true);
    for (const q of queuedNow) expect(chatRowVisible(sendRow(q), mixedFacts)).toBe(true);
    for (const oldSend of [...oldAgents, ...oldOwners]) expect(chatRowVisible(sendRow(oldSend), mixedFacts)).toBe(false);
  });

  it("restores the lazy first send after reload while its session is unbound or awaiting the store", () => {
    const restored = { ...undeliveredSend, restored: true, localAttempt: { ptyId: "pty", bindingNonce: "binding" } };
    const delivery = {
      ...attaching, undelivered: [restored],
      localFirstTurnSends: firstTurnLocalSends([restored], "pty", "binding"),
    };
    const row = sendRow(restored);
    for (const state of [{ hasBoundSession: false }, { attachmentState: "awaiting_store" }] as const) {
      const preSnapshotSends = preSnapshotDeliverySends({ ...delivery, ...state });
      expect(chatRowVisible(row, { ...pendingView, preSnapshotSends })).toBe(true);
    }
    expect(preSnapshotDeliverySends(delivery)).toEqual([]);
  });

  it("shows the send behind a remote notice while attachment is blocked", () => {
    const restored = { ...undeliveredSend, restored: true };
    const offline = { ...restored, remoteFailure: { state: "offline" as const, raw: "offline", at: 1_000, neverWritten: true } };
    const reconnecting = { ...restored, requestUncertain: true };
    for (const remoteSend of [offline, reconnecting]) {
      const preSnapshotSends = preSnapshotDeliverySends({
        ...attaching, attachmentPaused: true, attachmentState: "idle", undelivered: undeliveredSends([remoteSend]),
      });
      const facts = { ...pendingView, preSnapshotSends, attachmentState: "idle" as const, showRemoteState: true };
      expect(chatRowVisible(sendRow(remoteSend), facts)).toBe(true);
      expect(chatRowVisible(accountNotice, facts)).toBe(true);
      expect(chatRowVisible(runtimeNotice, facts)).toBe(true);
      expect(chatRowVisible(statusNotice, facts)).toBe(true);
      expect(chatRowVisible(textRow, facts)).toBe(false);
    }
  });

  it("hides notices only while initial attach is actively running, never on settled empty/failed chats or open prompts", () => {
    const frame1 = {
      setupView: none,
      snapshotReady: false,
      hasHeldWindow: false,
      attachmentState: "attaching" as const,
      preSnapshotSends: preSnapshotDeliverySends({
        ...attaching, hasBoundSession: false, undelivered: [undeliveredSend],
      }),
    };
    expect(chatRowVisible(localRow, frame1)).toBe(true);
    expect(chatRowVisible(priorAttemptRow, frame1)).toBe(false);
    expect(chatRowVisible(runtimeNotice, frame1)).toBe(false);
    expect(chatRowVisible(accountNotice, frame1)).toBe(false);
    expect(chatRowVisible(statusNotice, frame1)).toBe(false);
    expect(chatRowVisible(runtimeNotice, { ...frame1, attachmentState: "idle" })).toBe(false);

    // Brand-new/empty history (awaiting_store / awaiting_session) and failed attach show notices and errors normally,
    // including brand-new lazy-session chats where firstTurnReady is true, while keeping prior-attempt cached sends hidden.
    for (const settled of ["awaiting_store", "awaiting_session", "failed"] as const) {
      expect(chatRowVisible(runtimeNotice, { ...frame1, attachmentState: settled })).toBe(true);
      expect(chatRowVisible(accountNotice, { ...frame1, attachmentState: settled })).toBe(true);
      expect(chatRowVisible(statusNotice, { ...frame1, attachmentState: settled })).toBe(true);
      expect(chatRowVisible(localRow, { ...frame1, attachmentState: settled })).toBe(true);
      expect(chatRowVisible(priorAttemptRow, { ...frame1, attachmentState: settled })).toBe(false);
      expect(chatRowVisible(textRow, { ...frame1, attachmentState: settled })).toBe(false);

      const settledLazy = { ...frame1, attachmentState: settled, preSnapshotSends: [undeliveredSend] };
      expect(chatRowVisible(runtimeNotice, settledLazy)).toBe(true);
      expect(chatRowVisible(accountNotice, settledLazy)).toBe(true);
      expect(chatRowVisible(statusNotice, settledLazy)).toBe(true);
      expect(chatRowVisible(localRow, settledLazy)).toBe(true);
      expect(chatRowVisible(priorAttemptRow, settledLazy)).toBe(false);
      expect(chatRowVisible(textRow, settledLazy)).toBe(false);
    }
    // While initial attach is still running on a brand-new lazy chat, local first-turn sends show immediately and notices wait.
    const lazyAttaching = { ...frame1, preSnapshotSends: preSnapshotDeliverySends({
      ...attaching, localFirstTurnSends: [undeliveredSend],
      undelivered: [{ ...priorAttemptSend, restored: true }, undeliveredSend],
    }) };
    expect(chatRowVisible(localRow, lazyAttaching)).toBe(true);
    expect(chatRowVisible(priorAttemptRow, lazyAttaching)).toBe(false);
    expect(chatRowVisible(runtimeNotice, lazyAttaching)).toBe(false);
    expect(chatRowVisible(accountNotice, lazyAttaching)).toBe(false);

    // Open interactive prompts and approvals are never held back, even during initial attach or a setup overlay.
    const approvalRow = { id: "app-1", type: "system" as const, systemSubtype: "approval", content: "Allow command?" };
    const deniedPending = { id: "den-1", type: "system" as const, systemSubtype: "action_denied", content: "Blocked", toolInput: { title: "Blocked", subject: "rm", approval: { id: "a1" } } };
    const deniedApproved = { id: "den-2", type: "system" as const, systemSubtype: "action_denied", content: "Blocked", toolInput: { title: "Blocked", subject: "rm", approval: { id: "a1" }, approved: true } };
    const questionRow = { id: "q-1", type: "assistant" as const, content: "Pick one", interactive: [{ id: "e1", kind: "choice", question: "Pick?", options: [] }] as never };
    expect(chatRowVisible(approvalRow, frame1)).toBe(true);
    expect(chatRowVisible(deniedPending, frame1)).toBe(true);
    expect(chatRowVisible(questionRow, frame1)).toBe(true);
    expect(chatRowVisible(approvalRow, { ...frame1, setupView: { kind: "starting", label: "Loading" } })).toBe(true);
    expect(chatRowVisible(deniedApproved, frame1)).toBe(false);

    // Frame 2: once the snapshot lands (or a held window is already present), texts and notices paint together.
    expect(chatRowVisible(textRow, { ...frame1, snapshotReady: true })).toBe(true);
    expect(chatRowVisible(runtimeNotice, { ...frame1, snapshotReady: true })).toBe(true);
    expect(chatRowVisible(accountNotice, { ...frame1, hasHeldWindow: true })).toBe(true);

    // A lasting attach/authority failure after rows are loaded keeps those rows readable beside the recovery notice.
    expect(chatBodyView({ snapshotReady: true, hasTranscript: true, chatLoading: false,
      unavailable: "authority_mismatch", bootView: { kind: "none" } }))
      .toEqual({ kind: "failed", reason: "authority_mismatch" });
    expect(chatRowVisible(textRow, { ...frame1, snapshotReady: true,
      setupView: { kind: "attach_failed", reason: "Carrier lost" } })).toBe(true);
    expect(chatRowVisible(textRow, { ...frame1, snapshotReady: true,
      setupView: { kind: "failed", reason: "authority_mismatch" } })).toBe(true);
    expect(chatRowVisible(textRow, { ...frame1, snapshotReady: false, hasHeldWindow: false,
      setupView: { kind: "attach_failed", reason: "Carrier lost" } })).toBe(false);
  });
});

finish();

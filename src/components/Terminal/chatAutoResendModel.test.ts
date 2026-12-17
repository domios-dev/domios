import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTO_RESEND_WINDOW_MS,
  autoResendDelayMs,
  isAutoResendableError,
  MAX_AUTO_RESEND_ATTEMPTS,
  resolveAutoResendTarget,
} from "./chatAutoResendModel";
import {
  applyDeliveryStatus,
  canAutoResend,
  deliveryPresentation,
  deliveryState,
  reconcileAdmissionEvidence,
  type DeliverySend,
} from "./chatDeliveryModel";
import { decodeChatSend, encodeChatSend, mergeChatSendRecord } from "./chatSendDurableModel";
import {
  __setChatSendClockForTest,
  addChatSend,
  beginChatSendRetry,
  failChatSendRequest,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
  reconcileChatSendAdmission,
  recordChatSendAdmissionFailure,
} from "./chatSendStore";

const T0 = 1_800_000_000_000;
const recipient = { provider_id: "claude", session_id: "sess-1", binding_nonce: "nonce-1" };

function failedSend(error: string | null, overrides: Partial<DeliverySend> = {}): DeliverySend {
  return {
    id: "bubble-1",
    correlationId: "tok-1",
    content: "hello",
    sentAtMs: T0,
    ownedLocally: true,
    target: { expectedRecipient: recipient },
    status: {
      tab_id: "tab",
      send_id: "tx-1",
      correlationId: "tok-1",
      state: "failed",
      error,
      ledger_id: "ledger",
      sequence: 1,
      retained_from: 1,
    },
    ...overrides,
  };
}

test("only proven transient non-delivery failures are eligible for automatic resend", () => {
  for (const error of [
    "launch_ended_before_write",
    "chat_backend_recipient_changed_before_write",
    "chat_backend_unavailable",
    "runtime_preflight_before_write: agent session is restarting",
    "pty_unavailable",
    "tab_busy_refused",
  ]) {
    assert.equal(isAutoResendableError(error), true, error);
    const send = failedSend(error);
    assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 100 }), true, error);
    assert.equal(deliveryPresentation(send, false, T0 + 100, true), "sending", `quiet sending state for ${error}`);
  }

  for (const error of [
    null,
    "",
    "withdrawn_unread",
    "user_cancelled_queued_send",
    "cancelled_before_write",
    "launch_degraded_before_write",
    "runtime_rejected_before_write: This ACP agent did not declare image support.",
    "runtime_auth_refused: access_sign_in: Sign in again.",
    "auth_authority_blocked",
    "expired_not_delivered",
    "wake_deadline_exceeded",
    "missing_folder: /gone",
    "concierge_read_only",
    "plan_limit_locked",
    "payload_too_large",
    "reserved_client_token",
    "user send capacity: 32 unsettled admissions",
    "Image was not sent: too big",
    "Recovered chat is read-only",
    "No message was sent because the prepared message is empty.",
    "Voice transcription failed",
  ]) {
    assert.equal(isAutoResendableError(error), false, String(error));
    const send = failedSend(error);
    assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 100 }), false, String(error));
    assert.equal(deliveryPresentation(send, false, T0 + 100, true), "failed", `shows failed immediately for ${error}`);
  }
});

test("uncertain, written, held, delivered, dismissed, tokenless, system, non-local, and restored sends never auto-resend", () => {
  const base: DeliverySend = {
    id: "b1", correlationId: "t1", content: "hello", sentAtMs: T0, ownedLocally: true,
    target: { expectedRecipient: recipient },
  };
  const statuses = [
    { state: "held" as const, error: null },
    { state: "written" as const, error: null },
    { state: "submit_unconfirmed" as const, error: null },
    { state: "submit_unconfirmed" as const, error: "agent_kept_unread: waiting" },
    { state: "submit_unconfirmed" as const, error: "agent_may_have_read: ended" },
    { state: "submit_unconfirmed" as const, error: "agent_refused_while_busy: busy" },
    { state: "submit_unconfirmed" as const, error: "agent_turn_unanswered: no reply" },
    { state: "delivered" as const, error: null },
  ];
  for (const { state, error } of statuses) {
    const send = applyDeliveryStatus(base, {
      tab_id: "tab", send_id: "tx", correlationId: "t1", state, error,
      ledger_id: "ledger", sequence: 1, retained_from: 1,
    });
    assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 100 }), false, `${state}:${error}`);
  }

  // Dropped request without absence proof -> uncertain -> never auto-resends.
  const unknownAdmission = reconcileAdmissionEvidence({ ...base, requestHadResponse: false }, "unknown");
  assert.equal(deliveryState(unknownAdmission), "uncertain");
  assert.equal(canAutoResend(unknownAdmission, { currentRecipient: recipient, nowMs: T0 + 100 }), false);

  // Dropped request WITH daemon absence proof -> proven non-delivery -> eligible!
  const absentAdmission = reconcileAdmissionEvidence({ ...base, requestHadResponse: false }, "absent");
  assert.equal(deliveryState(absentAdmission), "failed");
  assert.equal(canAutoResend(absentAdmission, { currentRecipient: recipient, nowMs: T0 + 100 }), true);

  // M1/M2: non-local (other window) and restored (reloaded) sends never auto-resend.
  assert.equal(canAutoResend(failedSend("pty_unavailable", { ownedLocally: undefined }), { currentRecipient: recipient, nowMs: T0 + 100 }), false);
  assert.equal(canAutoResend(failedSend("pty_unavailable", { ownedLocally: true, restored: true }), { currentRecipient: recipient, nowMs: T0 + 100 }), false);
  const decoded = decodeChatSend(encodeChatSend("tab", failedSend("pty_unavailable")))!;
  assert.equal(decoded.ownedLocally, undefined, "ownedLocally is never persisted");
  assert.equal(canAutoResend(decoded, { currentRecipient: recipient, nowMs: T0 + 100 }), false);

  // Tokenless, dismissed, system_send, remoteFailure -> never auto-resends.
  assert.equal(canAutoResend({ id: "tokenless", content: "x", sentAtMs: T0, ownedLocally: true }, { currentRecipient: recipient, nowMs: T0 + 100 }), false);
  assert.equal(canAutoResend(failedSend("launch_ended_before_write", { dismissed: true }), { currentRecipient: recipient, nowMs: T0 + 100 }), false);
  assert.equal(canAutoResend(failedSend("launch_ended_before_write", {
    status: {
      ...failedSend("launch_ended_before_write").status!,
      system_send: { content: "routed", sent_at_ms: T0 },
    },
  }), { currentRecipient: recipient, nowMs: T0 + 100 }), false);
  assert.equal(canAutoResend({
    ...base,
    requestFailed: true,
    autoResendable: true,
    remoteFailure: { state: "offline", raw: "offline", at: T0, neverWritten: true },
  }, { currentRecipient: recipient, nowMs: T0 + 100 }), false);
});

test("freshness window, newer sends, and Stop block automatic resend", () => {
  const send = failedSend("launch_ended_before_write");
  assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + AUTO_RESEND_WINDOW_MS }), true);
  assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + AUTO_RESEND_WINDOW_MS + 1 }), false, "stale send refuses late resend");
  assert.equal(deliveryPresentation(send, false, T0 + AUTO_RESEND_WINDOW_MS + 1, true), "failed");

  // Stop at or after attempt time blocks auto-resend.
  assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 200, lastStopAt: T0 - 1 }), true);
  assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 200, lastStopAt: T0 }), false);
  assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 200, lastStopAt: T0 + 50 }), false);

  // Newer non-dismissed user send supersedes an earlier failed send; dismissed or system sends do not.
  const newer: DeliverySend = { id: "bubble-2", correlationId: "tok-2", content: "later", sentAtMs: T0 + 10, ownedLocally: true };
  assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 200, sends: [send, newer] }), false);
  assert.equal(canAutoResend(send, { currentRecipient: recipient, nowMs: T0 + 200, sends: [send, { ...newer, dismissed: true }] }), true);
  assert.equal(canAutoResend(send, {
    currentRecipient: recipient,
    nowMs: T0 + 200,
    sends: [send, { ...newer, status: { ...send.status!, send_id: "tx-sys", correlationId: "tok-2", state: "delivered", error: null, system_send: { content: "note", sent_at_ms: T0 + 10 } } }],
  }), true);
});

test("automatic resend refreshes rotated nonce on the same session and refuses foreign sessions including first-turn binds", () => {
  const send = failedSend("launch_ended_before_write");
  const rotated = resolveAutoResendTarget(send, { provider_id: "claude", session_id: "sess-1", binding_nonce: "nonce-2" });
  assert.equal(rotated.allowed, true);
  if (rotated.allowed) assert.equal(rotated.target?.expectedRecipient?.binding_nonce, "nonce-2");

  assert.equal(resolveAutoResendTarget(send, { provider_id: "codex", session_id: "sess-1", binding_nonce: "nonce-2" }).allowed, false);
  assert.equal(resolveAutoResendTarget(send, { provider_id: "claude", session_id: "sess-2", binding_nonce: "nonce-2" }).allowed, false);
  assert.equal(resolveAutoResendTarget(send, undefined).allowed, false);

  // M3: first-turn send (session_id == null) must never target a foreign session with a different nonce.
  const firstTurn = failedSend("pty_unavailable", {
    target: { expectedRecipient: { provider_id: "claude", session_id: null, binding_nonce: "nonce-1" } },
  });
  assert.equal(
    resolveAutoResendTarget(firstTurn, { provider_id: "claude", session_id: "sess-foreign", binding_nonce: "nonce-2" }).allowed,
    false,
    "refuses foreign session attached on a new launch nonce",
  );
  assert.equal(
    resolveAutoResendTarget(
      failedSend("pty_unavailable", { target: { expectedRecipient: { provider_id: "claude", session_id: null, binding_nonce: null } } }),
      { provider_id: "claude", session_id: "sess-foreign", binding_nonce: "nonce-2" },
    ).allowed,
    false,
    "refuses session attach when original launch had no nonce",
  );
  const sameLaunchBound = resolveAutoResendTarget(firstTurn, { provider_id: "claude", session_id: "sess-own", binding_nonce: "nonce-1" });
  assert.equal(sameLaunchBound.allowed, true, "allows same launch that bound its own session");
  if (sameLaunchBound.allowed) assert.equal(sameLaunchBound.target?.expectedRecipient?.session_id, "sess-own");

  const stillUnbound = resolveAutoResendTarget(firstTurn, { provider_id: "claude", session_id: null, binding_nonce: "nonce-2" });
  assert.equal(stillUnbound.allowed, true, "allows unbound first-turn restart before any session exists");
});

test("automatic resend tries are strictly bounded and cannot be reset by reload or cross-window merge", () => {
  const tabId = "auto-resend-bounds";
  __setChatSendClockForTest(() => T0 + 100);
  forgetChatSendsInMemory();
  try {
    addChatSend(tabId, { id: "b1", correlationId: "tok-0", content: "hello", sentAtMs: T0, target: { expectedRecipient: recipient } });
    assert.ok(autoResendDelayMs(0) > 0);
    assert.ok(MAX_AUTO_RESEND_ATTEMPTS >= 1 && MAX_AUTO_RESEND_ATTEMPTS <= 3);

    for (let attempt = 0; attempt < MAX_AUTO_RESEND_ATTEMPTS; attempt += 1) {
      const current = readChatSends(tabId)[0]!;
      observeDeliveryStatus({
        tab_id: tabId, send_id: `tx-${attempt}`, correlationId: current.correlationId!,
        state: "failed", error: "launch_ended_before_write",
        ledger_id: "ledger", sequence: attempt + 1, retained_from: 1,
      });
      const failed = readChatSends(tabId)[0]!;
      assert.equal(canAutoResend(failed, { currentRecipient: recipient, nowMs: T0 + 100 }), true, `attempt ${attempt} eligible`);
      assert.equal(deliveryPresentation(failed, false, T0 + 100, true), "sending", "quiet sending before auto retry");

      // Durable round-trip preserves count and strips local window ownership.
      const reloaded = decodeChatSend(encodeChatSend(tabId, failed))!;
      assert.equal(reloaded.autoResendCount ?? 0, attempt);
      assert.equal(canAutoResend(reloaded, { currentRecipient: recipient, nowMs: T0 + 100 }), false);

      const retry = beginChatSendRetry(tabId, "b1", { automatic: true, currentRecipient: recipient });
      assert.ok(retry);
      assert.equal(retry.id, "b1", "reuses same bubble id");
      assert.equal(retry.autoResendCount, attempt + 1);
      assert.notEqual(retry.correlationId, current.correlationId);
    }

    // Final failure exhausts automatic retries -> shows failed + manual Retry, never auto-resends again.
    const last = readChatSends(tabId)[0]!;
    observeDeliveryStatus({
      tab_id: tabId, send_id: "tx-final", correlationId: last.correlationId!,
      state: "failed", error: "launch_ended_before_write",
      ledger_id: "ledger", sequence: 99, retained_from: 1,
    });
    const exhausted = readChatSends(tabId)[0]!;
    assert.equal(exhausted.autoResendCount, MAX_AUTO_RESEND_ATTEMPTS);
    assert.equal(canAutoResend(exhausted, { currentRecipient: recipient, nowMs: T0 + 100 }), false);
    assert.equal(deliveryPresentation(exhausted, false, T0 + 100, true), "failed");
    assert.equal(beginChatSendRetry(tabId, "b1", { automatic: true, currentRecipient: recipient }), undefined);

    // Durable reload and stale cross-window merge cannot reset the retry budget.
    const reloadedExhausted = decodeChatSend(encodeChatSend(tabId, exhausted))!;
    assert.equal(canAutoResend(reloadedExhausted, { currentRecipient: recipient, nowMs: T0 + 100 }), false);
    const mergedWithStale = mergeChatSendRecord(exhausted, undefined, { ...exhausted, autoResendCount: 0 });
    assert.equal(mergedWithStale.autoResendCount, MAX_AUTO_RESEND_ATTEMPTS);

    // Manual Retry still works after auto-resend exhaustion.
    const manual = beginChatSendRetry(tabId, "b1");
    assert.ok(manual);
    assert.equal(manual.autoResendCount, MAX_AUTO_RESEND_ATTEMPTS);

    // Explicit failChatSendRequest flag vs admission absent proof in store.
    addChatSend(tabId, { id: "b-transient", correlationId: "tok-tr", content: "hi", sentAtMs: T0 + 1 });
    failChatSendRequest(tabId, "b-transient", "Not sent.", { autoResendable: true });
    assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-transient")!, { nowMs: T0 + 100 }), true);

    addChatSend(tabId, { id: "b-perm", correlationId: "tok-pm", content: "hi", sentAtMs: T0 + 2 });
    failChatSendRequest(tabId, "b-perm", "Not sent.", { autoResendable: false });
    assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-perm")!, { nowMs: T0 + 100 }), false);

    addChatSend(tabId, { id: "b-absent", correlationId: "tok-ab", content: "hi", sentAtMs: T0 + 3 });
    recordChatSendAdmissionFailure(tabId, "tok-ab", false, "network dropped");
    assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-absent")!, { nowMs: T0 + 100 }), false, "uncertain until proven absent");
    reconcileChatSendAdmission(tabId, "tok-ab", "absent");
    assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-absent")!, { nowMs: T0 + 100 }), true, "proven absent is eligible");
  } finally {
    __setChatSendClockForTest(null);
  }
});

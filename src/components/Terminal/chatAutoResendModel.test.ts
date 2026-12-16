import assert from "node:assert/strict";
import { test } from "node:test";
import {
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
  addChatSend,
  beginChatSendRetry,
  failChatSendRequest,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
  reconcileChatSendAdmission,
  recordChatSendAdmissionFailure,
} from "./chatSendStore";

const recipient = { provider_id: "claude", session_id: "sess-1", binding_nonce: "nonce-1" };

function failedSend(error: string | null, overrides: Partial<DeliverySend> = {}): DeliverySend {
  return {
    id: "bubble-1",
    correlationId: "tok-1",
    content: "hello",
    sentAtMs: 1_800_000_000_000,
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
    assert.equal(canAutoResend(send, recipient), true, error);
    assert.equal(deliveryPresentation(send, false, undefined, true), "sending", `quiet sending state for ${error}`);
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
    assert.equal(canAutoResend(send, recipient), false, String(error));
    assert.equal(deliveryPresentation(send, false, undefined, true), "failed", `shows failed immediately for ${error}`);
  }
});

test("uncertain, written, held, delivered, dismissed, tokenless, and system sends never auto-resend", () => {
  const base: DeliverySend = {
    id: "b1", correlationId: "t1", content: "hello", sentAtMs: 1_800_000_000_000,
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
    assert.equal(canAutoResend(send, recipient), false, `${state}:${error}`);
  }

  // Dropped request without absence proof -> uncertain -> never auto-resends.
  const unknownAdmission = reconcileAdmissionEvidence({ ...base, requestHadResponse: false }, "unknown");
  assert.equal(deliveryState(unknownAdmission), "uncertain");
  assert.equal(canAutoResend(unknownAdmission, recipient), false);

  // Dropped request WITH daemon absence proof -> proven non-delivery -> eligible!
  const absentAdmission = reconcileAdmissionEvidence({ ...base, requestHadResponse: false }, "absent");
  assert.equal(deliveryState(absentAdmission), "failed");
  assert.equal(canAutoResend(absentAdmission, recipient), true);

  // Tokenless, dismissed, system_send, remoteFailure -> never auto-resends.
  assert.equal(canAutoResend({ id: "tokenless", content: "x", sentAtMs: 1 }, recipient), false);
  assert.equal(canAutoResend(failedSend("launch_ended_before_write", { dismissed: true }), recipient), false);
  assert.equal(canAutoResend(failedSend("launch_ended_before_write", {
    status: {
      ...failedSend("launch_ended_before_write").status!,
      system_send: { content: "routed", sent_at_ms: 1 },
    },
  }), recipient), false);
  assert.equal(canAutoResend({
    ...base,
    requestFailed: true,
    autoResendable: true,
    remoteFailure: { state: "offline", raw: "offline", at: 1, neverWritten: true },
  }, recipient), false);
});

test("automatic resend refreshes rotated nonce on the same session and refuses a different provider or session", () => {
  const send = failedSend("launch_ended_before_write");
  const rotated = resolveAutoResendTarget(send, { provider_id: "claude", session_id: "sess-1", binding_nonce: "nonce-2" });
  assert.equal(rotated.allowed, true);
  if (rotated.allowed) assert.equal(rotated.target?.expectedRecipient?.binding_nonce, "nonce-2");

  assert.equal(resolveAutoResendTarget(send, { provider_id: "codex", session_id: "sess-1", binding_nonce: "nonce-2" }).allowed, false);
  assert.equal(resolveAutoResendTarget(send, { provider_id: "claude", session_id: "sess-2", binding_nonce: "nonce-2" }).allowed, false);
  assert.equal(resolveAutoResendTarget(send, undefined).allowed, false);
});

test("automatic resend tries are strictly bounded and survive reload and cross-window merge", () => {
  const tabId = "auto-resend-bounds";
  forgetChatSendsInMemory();
  addChatSend(tabId, { id: "b1", correlationId: "tok-0", content: "hello", sentAtMs: 1_800_000_000_000, target: { expectedRecipient: recipient } });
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
    assert.equal(canAutoResend(failed, recipient), true, `attempt ${attempt} eligible`);
    assert.equal(deliveryPresentation(failed, false, undefined, true), "sending", "quiet sending before auto retry");

    // Simulate reload before retry: durable round-trip preserves count and eligibility.
    const reloaded = decodeChatSend(encodeChatSend(tabId, failed))!;
    assert.equal(reloaded.autoResendCount ?? 0, attempt);
    assert.equal(canAutoResend(reloaded, recipient), true);

    const retry = beginChatSendRetry(tabId, "b1", { automatic: true });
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
  assert.equal(canAutoResend(exhausted, recipient), false);
  assert.equal(deliveryPresentation(exhausted, false, undefined, true), "failed");
  assert.equal(beginChatSendRetry(tabId, "b1", { automatic: true }), undefined);

  // Durable reload and stale cross-window merge cannot reset the retry budget.
  const reloadedExhausted = decodeChatSend(encodeChatSend(tabId, exhausted))!;
  assert.equal(canAutoResend(reloadedExhausted, recipient), false);
  const mergedWithStale = mergeChatSendRecord(exhausted, undefined, { ...exhausted, autoResendCount: 0 });
  assert.equal(mergedWithStale.autoResendCount, MAX_AUTO_RESEND_ATTEMPTS);

  // Manual Retry still works after auto-resend exhaustion.
  const manual = beginChatSendRetry(tabId, "b1");
  assert.ok(manual);
  assert.equal(manual.autoResendCount, MAX_AUTO_RESEND_ATTEMPTS);

  // Explicit failChatSendRequest flag vs admission absent proof in store.
  addChatSend(tabId, { id: "b-transient", correlationId: "tok-tr", content: "hi", sentAtMs: 1_800_000_000_001 });
  failChatSendRequest(tabId, "b-transient", "Not sent.", { autoResendable: true });
  assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-transient")!), true);

  addChatSend(tabId, { id: "b-perm", correlationId: "tok-pm", content: "hi", sentAtMs: 1_800_000_000_002 });
  failChatSendRequest(tabId, "b-perm", "Not sent.", { autoResendable: false });
  assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-perm")!), false);

  addChatSend(tabId, { id: "b-absent", correlationId: "tok-ab", content: "hi", sentAtMs: 1_800_000_000_003 });
  recordChatSendAdmissionFailure(tabId, "tok-ab", false, new TypeError("failed to fetch"));
  assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-absent")!), false, "uncertain until proven absent");
  reconcileChatSendAdmission(tabId, "tok-ab", "absent");
  assert.equal(canAutoResend(readChatSends(tabId).find(s => s.id === "b-absent")!), true, "proven absent is eligible");
});

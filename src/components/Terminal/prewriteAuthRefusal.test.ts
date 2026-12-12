import { describe, expect, it, vi, beforeEach } from "vitest";
import { runtimeAuthBlockedAfterSignIn, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { runtimeSignInRequired } from "./RuntimeLoginActions";
import { formatPrewriteAuthRefusal, isProvenPrewriteAuthRefusal } from "./prewriteAuthRefusal";
import {
  bindPrewriteSendId,
  createPrewriteDraftTracker,
  markPrewriteDraftRestored,
  resolvePrewriteRefusalDraft,
  shouldRestoreRefusedDraft,
  syncPrewriteDraftInput,
  trackPrewriteSend,
} from "./useComposerPrewriteRefusal";
import { isProvenAdmissionRefusal } from "./chatSendStatus";
import {
  addChatSend,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
  reconcileDeliveryStatuses,
  subscribePrewriteAuthRefusal,
} from "./chatSendStore";

describe("prewrite auth refusal and local-owner subscription readiness", () => {
  beforeEach(() => {
    forgetChatSendsInMemory();
  });

  it("classifies proven zero-write auth refusals without treating admission_unknown as prewrite", () => {
    expect(isProvenPrewriteAuthRefusal("runtime_auth_refused: Confirm Subscription billing")).toBe(true);
    expect(isProvenPrewriteAuthRefusal(new Error("auth_authority_blocked"))).toBe(true);
    expect(isProvenPrewriteAuthRefusal("admission_unknown: runtime_auth_refused: ambiguous")).toBe(false);
    expect(isProvenAdmissionRefusal("runtime_auth_refused: scope changed")).toBe(true);
    expect(formatPrewriteAuthRefusal("runtime_auth_refused: Scope changed")).toBe("Scope changed");
    expect(formatPrewriteAuthRefusal("auth_authority_blocked")).toContain("account access is currently blocked");
  });

  it("removes optimistic bubble and notifies composer on late prewrite refusal without leaving a retry bubble", () => {
    const tabId = "general-tab";
    addChatSend(tabId, {
      id: "corr-1",
      correlationId: "corr-1",
      content: "hello claude",
      sentAtMs: 1000,
    });
    const onRefusal = vi.fn();
    const unsub = subscribePrewriteAuthRefusal(tabId, onRefusal);

    observeDeliveryStatus({
      send_id: "srv-1",
      tab_id: tabId,
      state: "failed",
      error: "runtime_auth_refused: Subscription billing confirmation is missing or stale",
      ledger_id: "ledger-1",
      sequence: 1,
      retained_from: 0,
      correlationId: "corr-1",
    });

    expect(readChatSends(tabId)).toHaveLength(0);
    expect(onRefusal).toHaveBeenCalledTimes(1);
    expect(onRefusal.mock.calls[0][0].error).toContain("Subscription billing confirmation");
    unsub();
  });

  it("also prunes optimistic bubbles on reconciled prewrite auth refusals without duplicate replay", () => {
    const tabId = "general-tab-reconcile";
    addChatSend(tabId, {
      id: "corr-2",
      correlationId: "corr-2",
      content: "draft text",
      sentAtMs: 1000,
    });
    const onRefusal = vi.fn();
    const unsub = subscribePrewriteAuthRefusal(tabId, onRefusal);

    reconcileDeliveryStatuses(tabId, [
      {
        send_id: "srv-2",
        tab_id: tabId,
        state: "failed",
        error: "auth_authority_blocked",
        ledger_id: "ledger-1",
        sequence: 2,
        retained_from: 0,
        correlationId: "corr-2",
      },
    ]);

    expect(readChatSends(tabId)).toHaveLength(0);
    expect(onRefusal).toHaveBeenCalledTimes(1);
    unsub();
  });

  it("restores refused draft only when the composer stayed empty and unedited, preserving newer edits", () => {
    expect(shouldRestoreRefusedDraft({ portable: "first draft", editSeq: 3 }, "", 3)).toBe(true);
    expect(shouldRestoreRefusedDraft({ portable: "first draft", editSeq: 3 }, "newer text", 4)).toBe(false);
    expect(shouldRestoreRefusedDraft({ portable: "first draft", editSeq: 3 }, "", 4)).toBe(false);
    expect(shouldRestoreRefusedDraft(undefined, "", 0)).toBe(false);
  });

  it("retains the submitted draft when a refusal arrives before React commits the submit clear", () => {
    const tracker = createPrewriteDraftTracker("existing draft");
    trackPrewriteSend(tracker, "opt-fast", "existing draft", "existing draft");

    // Stale pre-commit render still sees the submitted text while setInput("") is queued.
    syncPrewriteDraftInput(tracker, "existing draft");
    const refusal = resolvePrewriteRefusalDraft(tracker, "opt-fast");
    expect(refusal.restorePortable).toBe("existing draft");

    // Restoring marks the value restored; a later genuine edit still advances editSeq.
    markPrewriteDraftRestored(tracker, "existing draft");
    syncPrewriteDraftInput(tracker, "existing draft");
    trackPrewriteSend(tracker, "opt-second", "existing draft", "existing draft");
    syncPrewriteDraftInput(tracker, "");
    syncPrewriteDraftInput(tracker, "newer user edit");
    expect(resolvePrewriteRefusalDraft(tracker, "opt-second").restorePortable).toBeNull();
  });

  it("matches late prewrite refusals by bound server send_id when correlationId is omitted", () => {
    const tracker = createPrewriteDraftTracker("hello claude");
    trackPrewriteSend(tracker, "opt-late", "hello claude", "hello claude");
    syncPrewriteDraftInput(tracker, "");
    bindPrewriteSendId(tracker, "opt-late", "srv-uuid-99");

    const refusal = resolvePrewriteRefusalDraft(tracker, "srv-uuid-99", "srv-uuid-99");
    expect(refusal.resolvedKey).toBe("opt-late");
    expect(refusal.restorePortable).toBe("hello claude");
  });

  it("unblocks local-owner General subscription with entitlement=not_required (including null persisted confirmation) while keeping blocked states blocked", () => {
    const seamlessNull: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedIn",
      authAuthority: {
        billingMode: "subscription",
        confirmedBillingMethod: null,
        billingConfirmationRequired: false,
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "not_required",
        skipLogin: true,
        allowedForInference: true,
      },
    };
    expect(runtimeAuthBlockedAfterSignIn(seamlessNull)).toBe(false);
    expect(runtimeSignInRequired(seamlessNull)).toBe(false);

    const signedOutWithChoices: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedOut",
      loginChoices: [
        { id: "subscription", label: "Subscription" },
        { id: "console", label: "Console" },
        { id: "sso", label: "SSO" },
      ],
    };
    expect(runtimeSignInRequired(signedOutWithChoices)).toBe(true);
    expect(runtimeAuthBlockedAfterSignIn(signedOutWithChoices)).toBe(false);

    const ready: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedIn",
      authAuthority: {
        billingMode: "subscription",
        confirmedBillingMethod: "subscription",
        billingConfirmationRequired: false,
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "not_required",
        skipLogin: true,
        allowedForInference: true,
      },
    };
    expect(runtimeAuthBlockedAfterSignIn(ready)).toBe(false);

    const blocked: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedIn",
      authAuthority: {
        billingMode: "subscription",
        confirmedBillingMethod: null,
        billingConfirmationRequired: true,
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "blocked_unverified",
        skipLogin: true,
        allowedForInference: false,
      },
    };
    expect(runtimeAuthBlockedAfterSignIn(blocked)).toBe(true);
  });
});

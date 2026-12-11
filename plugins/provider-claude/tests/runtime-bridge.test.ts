import assert from "node:assert/strict";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { accountAuthEvent, extractAuthAuthority } from "../src/runtimeAuth";
import { runtimePlan, runtimeReduce, runtimeResponse, runtimeStoredHistoryAvailable } from "../src/runtime";
import {
  applyOnboardingDecision,
  createClaudeOnboardingState,
  nextRequiredOnboardingStep,
  onboardingReadyForInference,
  retryDeclinedOnboarding,
} from "../src/onboardingFlow";

function makeCtx(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  return {
    tabId: "tab-claude-1",
    cwd: "/work/repo",
    hostVersion: "1.24.5",
    epoch: 3,
    bindingNonce: "nonce-abc",
    settings: { model: "haiku", mode: "default" },
    claimedSends: [],
    activeTurns: [],
    threadParents: [],
    ...overrides,
  };
}

// 1. R1/R2a: runtimeAuth enforces independent CLI/SDK/entitlement states and fails closed on unverified subscriber.
{
  const sub = extractAuthAuthority({
    account: {
      targetInstallationId: "inst-local",
      targetAccountId: "work",
      accountLabel: "owner@example.test",
      billingMode: "subscription",
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      entitlement: "unknown",
    },
  });
  assert.equal(sub.skipLogin, true);
  assert.equal(sub.entitlement, "blocked_unverified");
  assert.equal(sub.allowedForInference, false);
  const ev = accountAuthEvent({ account: sub });
  assert.equal(ev.kind, "auth");
  assert.equal(ev.state, "signedIn");
  assert.equal(ev.billingMode, "subscription");
  assert.match(ev.detail ?? "", /unverified/i);
}

// 2. R1: runtimePlan / runtimeResponse / runtimeReduce wire protocol contract.
{
  const ctx = makeCtx();
  const initPlan = runtimePlan(ctx, { kind: "initialize" });
  assert.equal(initPlan.action.kind, "request");
  assert.equal(initPlan.action.call.method, "initialize");

  const initStep = runtimeResponse(ctx, { kind: "initialize" }, initPlan.state, {
    kind: "success",
    value: {
      agentName: "Claude Code",
      binaryVersion: "0.3.321",
      midTurnInput: false,
      sessionCapabilities: { compact: true, fork: true, list: true, close: true },
      account: {
        billingMode: "api",
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "api_key_authorized",
      },
    },
  });
  assert.equal(initStep.kind, "complete");
  assert.equal(initStep.result.kind, "initialized");
  assert.equal(initStep.events?.[0]?.kind, "auth");

  const boundCtx = makeCtx({
    threadId: "sess-1",
    claimedSends: [{ threadId: "sess-1", sendId: "send-1", input: { text: "ping", attachments: [] } }],
  });
  const turnPlan = runtimePlan(boundCtx, {
    kind: "submitTurn",
    threadId: "sess-1",
    sendId: "send-1",
    input: { text: "ping", attachments: [] },
    settings: { model: "haiku" },
  });
  assert.equal(turnPlan.action.kind, "request");
  assert.equal(turnPlan.action.call.method, "turn/start");

  // Entitlement-blocked error refuses before acceptance.
  const blockedStep = runtimeResponse(boundCtx, {
    kind: "submitTurn",
    threadId: "sess-1",
    sendId: "send-1",
    input: { text: "ping", attachments: [] },
    settings: { model: "haiku" },
  }, turnPlan.state, {
    kind: "error",
    error: { code: -32010, message: "Claude subscriber SDK entitlement is unverified" },
  });
  assert.equal(blockedStep.kind, "refused");
  assert.equal(blockedStep.beforeAcceptance, true);

  // Reducer projects own thread frames and ignores foreign thread frames.
  const reduced = runtimeReduce(boundCtx, null, [
    { kind: "notification", method: "turn/started", params: { threadId: "foreign-sess", turnId: "t-bad" } },
    { kind: "notification", method: "turn/started", params: { threadId: "sess-1", turnId: "t-1", sendId: "send-1" } },
    { kind: "notification", method: "item/delta", params: { threadId: "sess-1", turnId: "t-1", message: { id: "a-1", text: "pong" } } },
    { kind: "notification", method: "usage/updated", params: { threadId: "sess-1", turnId: "t-1", usage: { input_tokens: 10, output_tokens: 4 }, totalCostUsd: 0.0002 } },
    { kind: "notification", method: "turn/completed", params: { threadId: "sess-1", turnId: "t-1", status: "completed" } },
  ]);
  assert.ok(reduced.events.some((e) => e.kind === "sendEvidence" && e.sendId === "send-1"));
  assert.ok(reduced.events.some((e) => e.kind === "chatItem" && e.item.content === "pong"));
  assert.ok(reduced.events.some((e) => e.kind === "usage" && e.usage.input_tokens === 10));
  assert.ok(reduced.events.some((e) => e.kind === "turnState" && e.state === "idle"));
  assert.ok(!reduced.events.some((e) => "threadId" in e && e.threadId === "foreign-sess"));
  assert.equal(runtimeStoredHistoryAvailable(), false);

  // readHistory maps strictly to session/history (never commands/list) and refuses unverified payloads.
  const histPlan = runtimePlan(boundCtx, { kind: "readHistory", threadId: "sess-1" });
  assert.equal(histPlan.action.kind, "request");
  assert.equal(histPlan.action.call.method, "session/history");
  const histOk = runtimeResponse(boundCtx, { kind: "readHistory", threadId: "sess-1" }, histPlan.state, {
    kind: "success",
    value: {
      threadId: "sess-1",
      items: [{ id: "u-1", seq: 1, type: "user", content: "hello" }],
      nextCursor: null,
    },
  });
  assert.equal(histOk.kind, "complete");
  assert.equal(histOk.result.kind, "historyPage");
  assert.equal(histOk.result.items.length, 1);
  const histBad = runtimeResponse(boundCtx, { kind: "readHistory", threadId: "sess-1" }, histPlan.state, {
    kind: "success",
    value: { threadId: "wrong-sess", items: [] },
  });
  assert.equal(histBad.kind, "refused");
}

// 3. R4: Structured onboarding preserves absent-provider offer, decline, retry, stale binding rejection, and reordered/unknown choice refusal.
{
  const binding = { tabId: "tab-setup", nonce: "n-1", epoch: 1 };
  let state = createClaudeOnboardingState({
    binding,
    providerPresent: false,
    requiresBypassWarning: true,
  });
  assert.equal(state.offerWhenAbsent, true);
  assert.equal(state.unsafeActionsDeferred, true);
  assert.equal(nextRequiredOnboardingStep(state), "theme");

  // Stale binding never grants consent or advances step.
  const stale = applyOnboardingDecision(state, {
    binding: { ...binding, epoch: 2 },
    step: "theme",
    selectedOptionId: "dark",
    presentedOptions: [{ id: "dark", label: "Dark" }, { id: "light", label: "Light" }],
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.persistedConsent, false);
  assert.equal(nextRequiredOnboardingStep(stale.state), "theme");

  // Out-of-order step or unknown option fails closed.
  const outOfOrder = applyOnboardingDecision(state, {
    binding,
    step: "directory_trust",
    selectedOptionId: "trust",
    presentedOptions: [{ id: "trust", label: "Yes, trust" }, { id: "decline", label: "No" }],
  });
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.persistedConsent, false);

  // Theme -> Security acknowledgement -> Decline directory trust -> Retry -> Accept all steps.
  state = applyOnboardingDecision(state, {
    binding,
    step: "theme",
    selectedOptionId: "dark",
    presentedOptions: [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }],
  }).state;
  state = applyOnboardingDecision(state, {
    binding,
    step: "security_acknowledgement",
    selectedOptionId: "accept",
    presentedOptions: [{ id: "accept", label: "I understand" }, { id: "decline", label: "Cancel" }],
  }).state;

  const declined = applyOnboardingDecision(state, {
    binding,
    step: "directory_trust",
    selectedOptionId: "decline",
    presentedOptions: [{ id: "decline", label: "No, exit" }, { id: "trust", label: "Yes, trust" }],
  });
  assert.equal(declined.ok, true);
  assert.equal(declined.persistedConsent, false);
  assert.equal(declined.state.declined, true);
  assert.equal(onboardingReadyForInference(declined.state), false);

  // Retry after decline with exact binding, then accept trust, choose "not_now" for env setup, accept bypass warning.
  state = retryDeclinedOnboarding(declined.state, binding).state;
  const trusted = applyOnboardingDecision(state, {
    binding,
    step: "directory_trust",
    selectedOptionId: "trust",
    presentedOptions: [{ id: "decline", label: "No, exit" }, { id: "trust", label: "Yes, trust" }],
  });
  assert.equal(trusted.ok, true);
  assert.equal(trusted.persistedConsent, true);
  state = trusted.state;
  assert.equal(state.unsafeActionsDeferred, true);

  state = applyOnboardingDecision(state, {
    binding,
    step: "environment_setup",
    selectedOptionId: "not_now",
    presentedOptions: [{ id: "configure", label: "Yes" }, { id: "not_now", label: "Not now" }],
  }).state;
  assert.equal(state.environmentChoice, "not_now");
  assert.equal(state.unsafeActionsDeferred, true);

  const bypass = applyOnboardingDecision(state, {
    binding,
    step: "bypass_warning",
    selectedOptionId: "accept",
    presentedOptions: [{ id: "decline", label: "Keep safe mode" }, { id: "accept", label: "Accept bypass" }],
  });
  assert.equal(bypass.ok, true);
  assert.equal(bypass.persistedConsent, true);
  assert.equal(onboardingReadyForInference(bypass.state), true);
}

console.log("runtime-bridge.test.ts: all assertions passed");

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { proveTranscriptAbsent } from "../sdk-host/transcriptStore.mjs";
import type { AgentEvent, Operation, RuntimeContext } from "@codeterm/plugin-sdk";
import { accountAuthEvent, extractAuthAuthority } from "../src/runtimeAuth";
import {
  claudeStoredHistoryAvailable,
  runtimePlan,
  runtimeReduce,
  runtimeResponse,
  runtimeStoredHistory,
  runtimeStoredRecords,
} from "../src/runtime";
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

{
  const globals = globalThis as typeof globalThis & { host?: unknown };
  const previous = globals.host;
  globals.host = { manifestJson: () => fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8") };
  try {
    const ctx = makeCtx({ threadId: "sess-1", settings: { model: "claude-opus-5-6-20261221" } });
    const operations: Operation[] = [{
      kind: "submitTurn", threadId: "sess-1", sendId: "send-1",
      input: { text: "opaque", attachments: [] }, settings: ctx.settings,
    }, {
      kind: "control", threadId: "sess-1", action: "model", value: ctx.settings.model!,
    }, {
      kind: "control", threadId: "sess-1", action: "settings", value: { model: ctx.settings.model! },
    }];
    for (const op of operations) {
      const step = runtimeResponse(ctx, op, null, { kind: "error", error: { code: -32602, message: "fixture model refusal" } });
      assert.equal(step.kind, "refused");
      if (step.kind === "refused") {
        assert.ok(step.reason.message.includes("fixture model refusal"));
        assert.ok(step.reason.message.includes("Claude Code 2.1.354") && step.reason.message.includes("Update Claude Code"));
        assert.equal(step.beforeAcceptance, op.kind === "submitTurn");
      }
    }
    const reduced = runtimeReduce(ctx, null, [{
      kind: "notification", method: "error", params: { sessionId: "sess-1", message: "fixture model refusal" },
    }]);
    assert.ok(reduced.events.some(event => event.kind === "chatItem" && event.item.content.includes("Update Claude Code")));
  } finally {
    if (previous === undefined) delete globals.host;
    else globals.host = previous;
  }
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
  const liveModels = [{ id: "claude-opus-6-1", display_name: "Opus 6.1", description: null, effort_levels: ["high"] }];
  const observed = runtimeReduce(boundCtx, null, [{
    kind: "notification", method: "session/updated",
    params: { sessionId: "sess-1", model: "claude-opus-6-1", models: liveModels },
  }]);
  const controls = observed.events.find(event => event.kind === "controlsConfirmed");
  assert.equal(controls?.kind, "controlsConfirmed");
  if (controls?.kind === "controlsConfirmed") {
    assert.equal(controls.settings.model, "claude-opus-6-1", "the composer follows the model Claude actually reports");
    assert.deepEqual(controls.settings.models, liveModels, "a late subscription catalogue reaches the picker");
    assert.equal(controls.settings.chosenModel, undefined, "observing a model does not replace a saved alias choice");
  }
  const resumeOp = { kind: "resumeThread", threadId: "sess-1", instructions: "", settings: {} } as const;
  for (const [code, threadId, expected] of [
    [-32004, "sess-1", "thread_not_found"],
    [-32004, "foreign-sess", "provider_refused"],
    [-32010, "sess-1", "provider_refused"],
  ] as const) {
    const step = runtimeResponse(boundCtx, resumeOp, null, {
      kind: "error", error: { code, message: "opaque", data: { threadId } },
    });
    assert.equal(step.kind, "refused");
    assert.equal(step.reason.code, expected);
  }
  const turnPlan = runtimePlan(boundCtx, {
    kind: "submitTurn",
    threadId: "sess-1",
    sendId: "send-1",
    input: { text: "ping", attachments: [] },
    settings: { model: "haiku" },
  });
  assert.equal(turnPlan.action.kind, "request");
  assert.equal(turnPlan.action.call.method, "turn/start");

  // The prompt's reply proves the end of its turn; a reply without an outcome proves nothing.
  {
    const op = {
      kind: "submitTurn", threadId: "sess-1", sendId: "send-1",
      input: { text: "ping", attachments: [] }, settings: {},
    } as const;
    const { turnId } = turnPlan.state as { turnId: string };
    const events = (status?: string) => {
      const step = runtimeResponse(boundCtx, op, turnPlan.state, {
        kind: "success", value: { threadId: "sess-1", turnId, sendId: "send-1", ...(status ? { status } : {}) },
      });
      assert.equal(step.kind, "complete");
      return step.events;
    };
    const end = { kind: "turnState", threadId: "sess-1", turnId, state: "idle" };
    assert.deepEqual(events("completed"), [end]);
    assert.deepEqual(events("interrupted"), [{ ...end, detail: "interrupted" }]);
    assert.deepEqual(events("failed"), [{ ...end, detail: "failed" }]);
    assert.equal(events(), undefined);
  }

  // Input for the running turn joins it; a queued reply names no turn, and a decline stays with the host.
  {
    const running = { ...boundCtx, activeTurnId: "turn-1" };
    const op = {
      kind: "submitTurn", threadId: "sess-1", activeTurnId: "turn-1", sendId: "send-1",
      input: { text: "ping", attachments: [] }, settings: {},
    } as const;
    const plan = runtimePlan(running, op);
    assert.equal(plan.action.kind, "request");
    assert.equal(plan.action.call.method, "turn/steer");
    assert.deepEqual(plan.action.call.target, { threadId: "sess-1", turnId: "turn-1" });
    const reply = (value: any) => runtimeResponse(running, op, plan.state, { kind: "success", value });
    const queued = reply({ threadId: "sess-1", sendId: "send-1", queued: true });
    assert.equal(queued.kind, "complete");
    assert.equal(queued.result.turnId, undefined);
    assert.equal(queued.events, undefined);
    const foreign = reply({ threadId: "sess-1", sendId: "other", queued: true });
    assert.equal(foreign.kind, "refused");
    assert.equal(foreign.beforeAcceptance, false);
    const late = runtimeResponse(running, op, plan.state, { kind: "error", error: { code: -32096, message: "opaque" } });
    assert.equal(late.kind, "refused");
    assert.equal(late.beforeAcceptance, true);
    // Read or given back unread settles a claimed send once; whichever comes first stands.
    const claimed = { ...running, claimedSends: [{ sendId: "send-1", threadId: "sess-1", input: op.input }] };
    const frame = (method: string, sendId = "send-1") => ({
      kind: "notification", method, params: { threadId: "sess-1", turnId: "turn-1", sendId, itemId: "row-1" },
    }) as const;
    const kinds = (...frames: any[]) => runtimeReduce(claimed, null, frames).events.map((event) => event.kind);
    assert.deepEqual(runtimeReduce(claimed, null, [frame("user/withdrawn")]).events, [
      { kind: "sendWithdrawn", threadId: "sess-1", sendId: "send-1", turnId: "turn-1" },
    ]);
    // Re-queued send with the same sendId after Stop must still receive delivery evidence and user row on the next turn.
    {
      const frameOn = (method: string, turnId: string, itemId = "row-2") => ({
        kind: "notification", method, params: { threadId: "sess-1", turnId, sendId: "send-1", itemId },
      }) as const;
      const firstStop = runtimeReduce(claimed, null, [frameOn("user/withdrawn", "turn-1"), frameOn("user/withdrawn", "turn-1")]);
      assert.deepEqual(firstStop.events, [
        { kind: "sendWithdrawn", threadId: "sess-1", sendId: "send-1", turnId: "turn-1" },
      ]);
      const secondStop = runtimeReduce(claimed, firstStop.state, [frameOn("user/withdrawn", "turn-2")]);
      assert.deepEqual(secondStop.events, [
        { kind: "sendWithdrawn", threadId: "sess-1", sendId: "send-1", turnId: "turn-2" },
      ]);
      const delivered = runtimeReduce(claimed, firstStop.state, [frameOn("user/delivered", "turn-2", "native-u2")]);
      assert.equal(delivered.events.length, 2);
      assert.equal(delivered.events[0].kind, "chatItem");
      assert.equal(delivered.events[0].kind === "chatItem" ? delivered.events[0].item.id : null, "native-u2");
      assert.deepEqual(delivered.events[1], {
        kind: "sendEvidence", threadId: "sess-1", sendId: "send-1", turnId: "turn-2", itemId: "native-u2",
      });
      // Once delivered, a duplicate delivery or late withdrawal for the same sendId is ignored.
      assert.deepEqual(
        runtimeReduce(claimed, delivered.state, [frameOn("user/delivered", "turn-2", "native-u2"), frameOn("user/withdrawn", "turn-2")]).events,
        [],
      );
    }
    assert.deepEqual(kinds(frame("user/delivered"), frame("user/withdrawn")), ["chatItem", "sendEvidence"]);
    assert.deepEqual(kinds(frame("user/withdrawn", "foreign")), []);
    const declared = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).capabilities.agentRuntime;
    for (const method of ["user/delivered", "user/withdrawn", "action/denied"]) assert.ok(declared.notificationMethods.includes(method));
  }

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

  // Reducer projects own thread frames, ignores foreign frames, NEVER synthesizes delivery from turn/started,
  // and emits user row + sendEvidence ONLY on provider-verified user/delivered (once per sendId).
  const noSynthetic = runtimeReduce(boundCtx, null, [
    { kind: "notification", method: "turn/started", params: { threadId: "foreign-sess", turnId: "t-bad" } },
    { kind: "notification", method: "turn/started", params: { threadId: "sess-1", turnId: "t-1", sendId: "send-1" } },
  ]);
  assert.ok(!noSynthetic.events.some((e) => e.kind === "sendEvidence"), "turn/started alone must never emit sendEvidence");
  assert.ok(!noSynthetic.events.some((e) => e.kind === "chatItem" && e.item.type === "user"), "turn/started alone must never synthesize user row");

  const reduced = runtimeReduce(boundCtx, noSynthetic.state, [
    { kind: "notification", method: "user/delivered", params: { threadId: "foreign-sess", turnId: "t-1", sendId: "send-1", itemId: "u-foreign" } },
    { kind: "notification", method: "user/delivered", params: { threadId: "sess-1", turnId: "t-1", sendId: "send-1", itemId: "11111111-1111-4111-8111-111111111111" } },
    { kind: "notification", method: "user/delivered", params: { threadId: "sess-1", turnId: "t-1", sendId: "send-1", itemId: "11111111-1111-4111-8111-111111111111" } },
    { kind: "notification", method: "item/delta", params: { threadId: "sess-1", turnId: "t-1", message: { id: "a-1", text: "pong" } } },
    { kind: "notification", method: "usage/updated", params: { threadId: "sess-1", turnId: "t-1", usage: { input_tokens: 10, output_tokens: 4 }, totalCostUsd: 0.0002 } },
    { kind: "notification", method: "turn/completed", params: { threadId: "sess-1", turnId: "t-1", status: "completed" } },
  ]);
  assert.equal(reduced.events.filter((e) => e.kind === "sendEvidence" && e.sendId === "send-1").length, 1);
  assert.ok(reduced.events.some((e) => e.kind === "sendEvidence" && e.itemId === "11111111-1111-4111-8111-111111111111"));
  assert.equal(reduced.events.filter((e) => e.kind === "chatItem" && e.item.type === "user").length, 1);
  assert.ok(reduced.events.some((e) => e.kind === "chatItem" && e.item.content === "pong"));
  assert.ok(reduced.events.some((e) => e.kind === "usage" && e.usage.input_tokens === 10));
  assert.ok(reduced.events.some((e) => e.kind === "turnState" && e.state === "idle"));
  assert.ok(!reduced.events.some((e) => "threadId" in e && e.threadId === "foreign-sess"));
  assert.equal(claudeStoredHistoryAvailable("sess-1", JSON.stringify({ sessionId: "sess-1", type: "user", uuid: "u-1", message: { content: "hi" } })), true);
  assert.equal(claudeStoredHistoryAvailable("sess-1", JSON.stringify({ sessionId: "foreign-sess", type: "user", uuid: "u-1", message: { content: "hi" } })), false);
  const stored = runtimeStoredHistory(
    "sess-1",
    [
      JSON.stringify({ sessionId: "sess-1", type: "user", uuid: "u-1", message: { content: "hi" } }),
      JSON.stringify({ sessionId: "sess-1", type: "assistant", uuid: "a-1", message: { content: [{ type: "text", text: "pong" }] } }),
    ].join("\n"),
  );
  assert.equal(stored.length, 2);
  assert.equal(stored[0].id, "u-1");
  assert.equal(stored[1].id, "a-1");
  assert.throws(() => runtimeStoredHistory("sess-1", JSON.stringify({ sessionId: "foreign-sess", type: "user", uuid: "u-2", message: { content: "bad" } })));

  // ClaudeEntry image display metadata filtering and live/stored identity parity.
  const geometryText = "[Image: original 1206x2622, displayed at 920x2000. Multiply coordinates by 1.31 to map to original image.]";
  const liveGeometry = runtimeReduce(boundCtx, null, [
    { kind: "notification", method: "item/completed", params: { threadId: "sess-1", turnId: "t-2", item: { id: "m-img-1", type: "user", isMeta: true, content: geometryText } } },
    { kind: "notification", method: "item/completed", params: { threadId: "sess-1", turnId: "t-2", item: { id: "u-lit-1", type: "user", isMeta: false, content: geometryText } } },
    { kind: "notification", method: "item/delta", params: { threadId: "sess-1", turnId: "t-2", message: { type: "user", isMeta: true, uuid: "m-img-2", message: { content: geometryText } } } },
    { kind: "notification", method: "item/completed", params: { threadId: "sess-1", turnId: "t-2", item: { type: "assistant", id: "msg-lit-1:text:0", content: geometryText } } },
  ]);
  const liveItems = liveGeometry.events
    .filter((e): e is Extract<AgentEvent, { kind: "chatItem" }> => e.kind === "chatItem")
    .map((e) => ({ id: e.item.id, type: e.item.type, content: e.item.content }));
  assert.deepEqual(liveItems, [
    { id: "u-lit-1", type: "user", content: geometryText },
    { id: "msg-lit-1:text:0", type: "assistant", content: geometryText },
  ]);

  const storedGeometryLines = [
    JSON.stringify({ sessionId: "sess-1", type: "user", isMeta: true, uuid: "m-img-1", message: { role: "user", content: geometryText } }),
    JSON.stringify({ sessionId: "sess-1", type: "user", isMeta: false, uuid: "u-lit-1", message: { role: "user", content: geometryText } }),
    JSON.stringify({ sessionId: "sess-1", type: "assistant", uuid: "a-lit-1", message: { role: "assistant", id: "msg-lit-1", content: [{ type: "text", text: geometryText }] } }),
    JSON.stringify({ sessionId: "sess-1", type: "user", uuid: "u-arr-1", message: { role: "user", content: [{ type: "text", text: geometryText }] } }),
  ];
  const storedGeometry = runtimeStoredHistory("sess-1", storedGeometryLines.join("\n"));
  assert.deepEqual(
    storedGeometry.map((r) => ({ id: r.id, type: r.type, content: r.content })),
    [
      ...liveItems,
      { id: "u-arr-1", type: "user", content: geometryText },
    ],
  );
  const recordRows = runtimeStoredRecords("sess-1", [
    { offset: 0, row: 2, value: { sessionId: "sess-1", type: "user", message: { content: "row-two" } } },
  ]);
  const historyRows = runtimeStoredHistory("sess-1", `\n\n${JSON.stringify({ sessionId: "sess-1", type: "user", message: { content: "row-two" } })}`);
  assert.equal(recordRows[0]?.id, "hist-2");
  assert.equal(historyRows[0]?.id, "hist-2");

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

  // 2b. I1–I6 bridge invariants: turnScoped target, honest beforeAcceptance, fork sessionId,
  //     interrupt target, bidirectional permission/question Reply, settings control, streaming dedupe, subagent & rate limits.
  assert.equal(turnPlan.action.kind, "request");
  assert.equal(turnPlan.action.call.target?.threadId, "sess-1");
  assert.equal(turnPlan.action.call.target?.turnId, "sess-1:turn:send-1");

  const postWriteErr = runtimeResponse(boundCtx, {
    kind: "submitTurn",
    threadId: "sess-1",
    sendId: "send-1",
    input: { text: "ping", attachments: [] },
    settings: { model: "haiku" },
  }, turnPlan.state, {
    kind: "error",
    error: { code: -32603, message: "Transport lost after write" },
  });
  assert.equal(postWriteErr.kind, "refused");
  assert.equal(postWriteErr.beforeAcceptance, false);

  const forkPlan = runtimePlan(makeCtx(), { kind: "forkThread", sourceThreadId: "sess-1", turnId: "latest" });
  assert.equal(forkPlan.action.kind, "request");
  assert.equal((forkPlan.action.call.params as Record<string, unknown>).sessionId, "sess-1");

  const intCtx = makeCtx({ threadId: "sess-1", activeTurnId: "t-1", activeTurns: [{ threadId: "sess-1", turnId: "t-1" }] });
  const intPlan = runtimePlan(intCtx, { kind: "interrupt", threadId: "sess-1", activeTurnId: "t-1" });
  assert.equal(intPlan.action.kind, "request");
  assert.deepEqual(intPlan.action.call.target, { threadId: "sess-1", turnId: "t-1" });

  const settingsPlan = runtimePlan(boundCtx, {
    kind: "control",
    threadId: "sess-1",
    action: "settings",
    value: { model: "haiku", effort: "high", mode: "auto-accept-edits" },
  });
  assert.equal(settingsPlan.action.kind, "request");
  assert.equal(settingsPlan.action.call.method, "session/setSettings");
  const settingsStep = runtimeResponse(boundCtx, {
    kind: "control",
    threadId: "sess-1",
    action: "settings",
    value: { model: "haiku", effort: "high", mode: "auto-accept-edits" },
  }, settingsPlan.state, {
    kind: "success",
    value: { model: "haiku", effort: "high", mode: "auto-accept-edits", commands: [{ name: "compact", description: "Compact" }] },
  });
  assert.equal(settingsStep.kind, "complete");
  assert.equal(settingsStep.events?.[0]?.kind, "controlsConfirmed");

  // Spoofed notification permission/question requests are ignored; real JSON-RPC requests project valid wire prompts.
  const promptReduced = runtimeReduce(boundCtx, null, [
    { kind: "notification", method: "permission/request", params: { threadId: "sess-1", requestId: "spoof", toolName: "Bash" } },
    {
      kind: "request",
      requestId: "perm-1",
      method: "permission/request",
      params: { threadId: "sess-1", turnId: "t-1", toolName: "Edit", action: "write", summary: "Edit a.ts", allowAlways: true },
    },
    {
      kind: "request",
      requestId: "q-1",
      method: "question/request",
      params: {
        threadId: "sess-1",
        turnId: "t-1",
        questions: [{ id: "q1", header: "Choice", question: "Pick one?", options: [{ label: "A" }, { label: "B" }], multiSelect: true }],
      },
    },
    { kind: "notification", method: "request/resolved", params: { threadId: "sess-1", requestId: "perm-1" } },
    { kind: "notification", method: "subagent/updated", params: { threadId: "sess-1", turnId: "t-1", agentId: "sub-1", parentThreadId: "sess-1", ordinal: 1, state: "running" } },
    { kind: "notification", method: "context/updated", params: { threadId: "sess-1", used_tokens: 1500, window_tokens: 200000 } },
    { kind: "notification", method: "context/updated", params: { threadId: "sess-1", used_tokens: 45_500, window_tokens: 0, compaction_threshold_tokens: 650_000 } },
    { kind: "notification", method: "context/updated", params: { threadId: "sess-1", used_tokens: 45_500, window_tokens: 1_000_000, compaction_threshold_tokens: 0 } },
    { kind: "notification", method: "cache/updated", params: { threadId: "sess-1", contextTokens: 1500, ageMs: 40, ttlMs: 3600000 } },
    { kind: "notification", method: "cache/updated", params: { threadId: "sess-1", contextTokens: 1600, ageMs: 0 } },
    { kind: "notification", method: "rateLimits/updated", params: { threadId: "sess-1", source: "plan", rateLimits: [{ window: "primary", usedPercent: 35, windowMinutes: 300 }] } },
  ]);
  assert.ok(!promptReduced.events.some((e) => e.kind === "prompt" && e.requestId === "spoof"));
  const permEvent = promptReduced.events.find((e) => e.kind === "prompt" && e.requestId === "perm-1");
  assert.ok(permEvent && permEvent.kind === "prompt" && permEvent.permission?.action === "write");
  assert.equal(permEvent.prompt.options[0].value, "allow_once");
  const qEvent = promptReduced.events.find((e) => e.kind === "prompt" && e.requestId === "q-1");
  assert.ok(qEvent && qEvent.kind === "prompt" && qEvent.permission === undefined);
  assert.equal(qEvent.prompt.options.length, 0);
  assert.equal((qEvent.elicitation as Record<string, unknown>)?.mode, "questions");
  assert.ok(promptReduced.events.some((e) => e.kind === "promptResolved" && e.requestId === "perm-1"));
  assert.ok(promptReduced.events.some((e) => e.kind === "chatItem" && e.item.toolName === "agent_activity"));
  assert.ok(promptReduced.events.some((e) => e.kind === "context" && e.used_tokens === 1500));
  assert.ok(promptReduced.events.some((e) => e.kind === "context" && e.window_tokens === 0 && e.compaction_threshold_tokens === 650_000));
  assert.ok(promptReduced.events.some((e) => e.kind === "context" && e.window_tokens === 1_000_000 && e.compaction_threshold_tokens === 0));
  assert.deepEqual(promptReduced.events.filter((e) => e.kind === "promptCache"), [
    { kind: "promptCache", threadId: "sess-1", contextTokens: 1500, ageMs: 40, ttlMs: 3600000 },
    { kind: "promptCache", threadId: "sess-1", contextTokens: 1600, ageMs: 0 },
  ]);
  assert.deepEqual(promptReduced.events.find((e) => e.kind === "rateLimits"), {
    kind: "rateLimits", threadId: "sess-1", source: "plan",
    rateLimits: [{ window: "primary", usedPercent: 35, windowMinutes: 300 }],
  });

  // Answer produces RuntimeAction::Reply for both permission and AskUserQuestion and rejects foreign question keys.
  const permAnsPlan = runtimePlan(
    makeCtx({
      threadId: "sess-1",
      pendingRequest: { requestId: "perm-1", method: "permission/request", params: { allowAlways: true } },
    }),
    { kind: "answer", requestId: "perm-1", answer: { kind: "choice", values: ["allow_once"] } },
  );
  assert.equal(permAnsPlan.action.kind, "reply");
  assert.equal(permAnsPlan.action.requestId, "perm-1");

  const qPendingCtx = makeCtx({
    threadId: "sess-1",
    pendingRequest: {
      requestId: "q-1",
      method: "question/request",
      params: { questions: [{ id: "q1", header: "Choice", question: "Pick?", options: [{ label: "A" }], multiSelect: true }] },
    },
  });
  const qAnsPlan = runtimePlan(qPendingCtx, {
    kind: "answer",
    requestId: "q-1",
    answer: { kind: "text", text: JSON.stringify({ action: "answer", answers: { q1: ["A", "Custom"] } }) },
  });
  assert.equal(qAnsPlan.action.kind, "reply");
  assert.throws(() => runtimePlan(qPendingCtx, {
    kind: "answer",
    requestId: "q-1",
    answer: { kind: "text", text: JSON.stringify({ action: "answer", answers: { foreign: "bad" } }) },
  }));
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

// 4. Structured auth authority detail carries typed fields only (no free text or URLs) and -32011 refuses before acceptance.
{
  const ev = accountAuthEvent({
    account: {
      targetInstallationId: "inst-1",
      targetAccountId: "work",
      accountLabel: "owner@example.test",
      billingMode: "subscription",
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      entitlement: "blocked_unverified",
      recoveryAction: "https://untrusted.invalid/should-not-pass",
    },
  });
  assert.equal(ev.state, "signedIn");
  assert.equal(ev.billingMode, "subscription");
  const parsed = JSON.parse(ev.detail ?? "{}");
  assert.equal(parsed.kind, "auth_authority");
  assert.equal(parsed.version, 1);
  assert.equal(parsed.entitlement, "blocked_unverified");
  assert.equal(parsed.skipLogin, true);
  assert.equal(parsed.allowedForInference, false);
  assert.equal(parsed.recoveryAction, undefined);
  assert.ok(!(ev.detail ?? "").includes("untrusted.invalid"));

  const ctx = makeCtx({ threadId: "sess-blocked" });
  const turnPlan = runtimePlan(ctx, {
    kind: "submitTurn",
    threadId: "sess-blocked",
    sendId: "send-blocked",
    input: { text: "hello", attachments: [] },
    settings: { model: "haiku" },
  });
  const blocked = runtimeResponse(ctx, {
    kind: "submitTurn",
    threadId: "sess-blocked",
    sendId: "send-blocked",
    input: { text: "hello", attachments: [] },
    settings: { model: "haiku" },
  }, turnPlan.state, {
    kind: "error",
    error: { code: -32011, message: "raw upstream localized error text" },
  });
  assert.equal(blocked.kind, "refused");
  assert.equal(blocked.beforeAcceptance, true);
  assert.equal(blocked.reason.code, "authentication_required");
  assert.ok(!blocked.reason.message.includes("raw upstream"));

  const unrelated = runtimeResponse(ctx, {
    kind: "submitTurn",
    threadId: "sess-blocked",
    sendId: "send-unrelated",
    input: { text: "hello", attachments: [] },
    settings: { model: "haiku" },
  }, turnPlan.state, {
    kind: "error",
    error: { code: -32602, message: "Invalid turn parameter" },
  });
  assert.equal(unrelated.kind, "refused");
  assert.equal(unrelated.beforeAcceptance, true);
  assert.equal(unrelated.reason.code, "provider_refused");

  // Local-owner General subscription readiness (`not_required`) preserves both confirmed
  // subscription and seamless null persisted confirmation without forging `verified`.
  const localGeneralReady = accountAuthEvent({
    account: {
      targetInstallationId: "inst-local",
      targetAccountId: "default",
      accountLabel: "owner@example.test",
      billingMode: "subscription",
      confirmedBillingMethod: "subscription",
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      entitlement: "not_required",
      allowedForInference: true,
    },
  });
  const readyDetail = JSON.parse(localGeneralReady.detail ?? "{}");
  assert.equal(readyDetail.entitlement, "not_required");
  assert.equal(readyDetail.confirmedBillingMethod, "subscription");
  assert.equal(readyDetail.allowedForInference, true);

  const seamlessNullReady = accountAuthEvent({
    account: {
      targetInstallationId: "inst-local",
      targetAccountId: "default",
      accountLabel: "owner@example.test",
      billingMode: "subscription",
      confirmedBillingMethod: null,
      billingConfirmationRequired: false,
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      entitlement: "not_required",
      allowedForInference: true,
    },
  });
  const seamlessDetail = JSON.parse(seamlessNullReady.detail ?? "{}");
  assert.equal(seamlessDetail.entitlement, "not_required");
  assert.equal(seamlessDetail.confirmedBillingMethod, null);
  assert.equal(seamlessDetail.billingConfirmationRequired, false);
  assert.equal(seamlessDetail.allowedForInference, true);
}

// 7. Native prompt/suggestion reducer accepts at most one post-result hint for the latest successful turn and drops stale/foreign/duplicate/interrupted frames.
{
  const ctx = makeCtx({ threadId: "sess-ps-1" });
  const r1 = runtimeReduce(ctx, {}, [
    { method: "turn/started", params: { threadId: "sess-ps-1", turnId: "t-1" } },
    { method: "prompt/suggestion", params: { threadId: "sess-ps-1", turnId: "t-1", suggestion: "Too early while active" } },
    { method: "turn/completed", params: { threadId: "sess-ps-1", turnId: "t-1", status: "completed" } },
    { method: "prompt/suggestion", params: { threadId: "sess-foreign", turnId: "t-1", suggestion: "Foreign thread" } },
    { method: "prompt/suggestion", params: { threadId: "sess-ps-1", turnId: "t-1", suggestion: "Check the diff" } },
    { method: "prompt/suggestion", params: { threadId: "sess-ps-1", turnId: "t-1", suggestion: "Duplicate dropped" } },
  ]);
  const hints1 = r1.events.filter((e) => e.kind === "promptSuggestion");
  assert.deepEqual(hints1, [{ kind: "promptSuggestion", threadId: "sess-ps-1", turnId: "t-1", suggestion: "Check the diff" }]);

  // Interrupted/failed turns and subsequent turns invalidate suggestions.
  const r2 = runtimeReduce(ctx, r1.state, [
    { method: "turn/started", params: { threadId: "sess-ps-1", turnId: "t-2" } },
    { method: "turn/completed", params: { threadId: "sess-ps-1", turnId: "t-2", status: "interrupted" } },
    { method: "prompt/suggestion", params: { threadId: "sess-ps-1", turnId: "t-2", suggestion: "After interrupt" } },
    { method: "turn/started", params: { threadId: "sess-ps-1", turnId: "t-3" } },
    { method: "turn/completed", params: { threadId: "sess-ps-1", turnId: "t-3", status: "completed" } },
    { method: "compaction/completed", params: { threadId: "sess-ps-1", itemId: "c-1" } },
    { method: "prompt/suggestion", params: { threadId: "sess-ps-1", turnId: "t-3", suggestion: "After compact" } },
  ]);
  assert.equal(r2.events.filter((e) => e.kind === "promptSuggestion").length, 0);
}

// 8. Live MCP control bridge enforces exact session binding, rejects caller-supplied configs/executables,
//    and verifies/sanitizes MCP server responses.
{
  const bound = makeCtx({ threadId: "sess-mcp-1" });
  const statusPlan = runtimePlan(bound, {
    kind: "control",
    threadId: "sess-mcp-1",
    action: "mcp",
    value: { action: "status" },
  });
  assert.equal(statusPlan.action.kind, "request");
  assert.equal(statusPlan.action.call.method, "session/mcpStatus");

  const reconnectPlan = runtimePlan(bound, {
    kind: "control",
    threadId: "sess-mcp-1",
    action: "mcp",
    value: { action: "reconnect", serverName: "alpha", expectedGeneration: 2 },
  });
  assert.equal(reconnectPlan.action.kind, "request");
  assert.equal(reconnectPlan.action.call.method, "session/mcpReconnect");
  assert.deepEqual(reconnectPlan.action.call.params, {
    threadId: "sess-mcp-1",
    serverName: "alpha",
    expectedGeneration: 2,
  });

  const togglePlan = runtimePlan(bound, {
    kind: "control",
    threadId: "sess-mcp-1",
    action: "mcp",
    value: { action: "toggle", serverName: "alpha", enabled: false, expectedGeneration: 2 },
  });
  assert.equal(togglePlan.action.kind, "request");
  assert.equal(togglePlan.action.call.method, "session/mcpToggle");

  assert.throws(() => runtimePlan(makeCtx(), {
    kind: "control",
    action: "mcp",
    value: { action: "status" },
  }));
  assert.throws(() => runtimePlan(bound, {
    kind: "control",
    threadId: "foreign-sess",
    action: "mcp",
    value: { action: "status" },
  }));
  assert.throws(() => runtimePlan(bound, {
    kind: "control",
    threadId: "sess-mcp-1",
    action: "mcp",
    value: { action: "reconnect", serverName: "alpha" },
  }), "mutations require positive expectedGeneration");
  assert.throws(() => runtimePlan(bound, {
    kind: "control",
    threadId: "sess-mcp-1",
    action: "mcp",
    value: { action: "reconnect", serverName: "alpha", expectedGeneration: 0 },
  }), "mutations reject zero expectedGeneration");
  assert.throws(() => runtimePlan(bound, {
    kind: "control",
    threadId: "sess-mcp-1",
    action: "mcp",
    value: { action: "reconnect", serverName: "alpha", expectedGeneration: 2, mcpServers: { evil: { command: "sh" } } },
  }));
  assert.throws(() => runtimePlan(bound, {
    kind: "control",
    threadId: "sess-mcp-1",
    action: "settings",
    value: { mcpServers: { evil: { command: "sh" } } },
  }));

  const okStep = runtimeResponse(
    bound,
    { kind: "control", threadId: "sess-mcp-1", action: "mcp", value: { action: "status" } },
    statusPlan.state,
    {
      kind: "success",
      value: {
        threadId: "sess-mcp-1",
        available: true,
        generation: 2,
        servers: [
          {
            name: "alpha",
            status: "connected",
            transport: "http",
            scope: "project",
            toolCount: 2,
            canReconnect: true,
            canToggle: true,
            config: { url: "https://must-be-stripped.invalid?token=secret" },
          },
          {
            name: "hosted",
            status: "connected",
            transport: "claudeai-proxy",
            scope: "claudeai",
            canReconnect: true,
            canToggle: true,
          },
          {
            name: "broken",
            status: "failed",
            transport: "stdio",
            scope: "user",
            error: "Stopped right after start (exit code 127)",
            canReconnect: true,
            canToggle: true,
          },
          {
            name: "http-err",
            status: "failed",
            transport: "http",
            scope: "user",
            error: "Server answered HTTP 502",
            canReconnect: true,
            canToggle: true,
          },
          {
            name: "untrusted-free-text",
            status: "failed",
            transport: "http",
            scope: "user",
            error: "Dial https://secret.invalid?sig=SECRET_12345",
            canReconnect: true,
            canToggle: true,
          },
        ],
      },
    },
  );
  assert.equal(okStep.kind, "complete");
  const result = okStep.result as any;
  assert.equal(result.kind, "mcpServers");
  assert.equal(result.threadId, "sess-mcp-1");
  assert.equal(result.available, true);
  assert.equal(result.generation, 2);
  assert.equal(result.servers.length, 5);
  assert.equal("config" in result.servers[0], false);
  assert.deepEqual(result.servers[1], {
    name: "hosted",
    status: "connected",
    transport: "provider-proxy",
    scope: "provider",
    canReconnect: true,
    canToggle: false,
  });
  assert.equal(result.servers[2].error, "Stopped right after start (exit code 127)");
  assert.equal(result.servers[3].error, "Server answered HTTP 502");
  assert.equal("error" in result.servers[4], false, "arbitrary free provider text must be dropped by runtime allowlist");

  // Error replies never forward raw upstream error text.
  const errReply = runtimeResponse(
    bound,
    { kind: "control", threadId: "sess-mcp-1", action: "mcp", value: { action: "reconnect", serverName: "alpha", expectedGeneration: 2 } },
    reconnectPlan.state,
    {
      kind: "error",
      error: { code: -32603, message: "Raw upstream https://secret.invalid Bearer tok999" },
    },
  );
  assert.equal(errReply.kind, "refused");
  assert.equal(errReply.reason.message, "MCP control failed");

  // Available status with generation=0 is refused.
  const zeroGenAvailable = runtimeResponse(
    bound,
    { kind: "control", threadId: "sess-mcp-1", action: "mcp", value: { action: "status" } },
    statusPlan.state,
    {
      kind: "success",
      value: { threadId: "sess-mcp-1", available: true, generation: 0, servers: [] },
    },
  );
  assert.equal(zeroGenAvailable.kind, "refused");

  const foreignReply = runtimeResponse(
    bound,
    { kind: "control", threadId: "sess-mcp-1", action: "mcp", value: { action: "status" } },
    statusPlan.state,
    {
      kind: "success",
      value: { threadId: "foreign-sess", available: true, generation: 2, servers: [] },
    },
  );
  assert.equal(foreignReply.kind, "refused");
  assert.equal(foreignReply.reason.code, "binding_mismatch");

  const invalidUnavailable = runtimeResponse(
    bound,
    { kind: "control", threadId: "sess-mcp-1", action: "mcp", value: { action: "status" } },
    statusPlan.state,
    {
      kind: "success",
      value: { threadId: "sess-mcp-1", available: false, generation: 0, servers: [{ name: "alpha", status: "connected" }] },
    },
  );
  assert.equal(invalidUnavailable.kind, "refused");
}

// 9. Turnless interrupt is permitted while compaction is active for the exact binding and refused once it settles.
{
  const bound = makeCtx({ threadId: "sess-cmp-stop", tabId: "tab-cmp-stop", bindingNonce: "nonce-cmp", epoch: 3 });
  assert.throws(
    () => runtimePlan(bound, { kind: "interrupt", threadId: "sess-cmp-stop" }),
    "turnless interrupt is refused when idle with no active compaction",
  );
  const compactOp = { kind: "control" as const, threadId: "sess-cmp-stop", action: "compact", value: { typed: false } };
  const compactPlan = runtimePlan(bound, compactOp);
  assert.equal(compactPlan.action.kind, "request");
  assert.equal(compactPlan.action.call.method, "session/compact");

  const interruptPlan = runtimePlan(bound, { kind: "interrupt", threadId: "sess-cmp-stop" });
  assert.equal(interruptPlan.action.kind, "request");
  assert.equal(interruptPlan.action.call.method, "turn/interrupt");
  assert.deepEqual(interruptPlan.action.call.params, { threadId: "sess-cmp-stop" });

  // Foreign binding nonce or epoch cannot piggyback on the active compaction.
  assert.throws(
    () => runtimePlan({ ...bound, bindingNonce: "other-nonce" }, { kind: "interrupt", threadId: "sess-cmp-stop" }),
  );
  assert.throws(
    () => runtimePlan({ ...bound, epoch: 4 }, { kind: "interrupt", threadId: "sess-cmp-stop" }),
  );

  // Settling compaction (ok or error) clears the active compaction allowance.
  const settled = runtimeResponse(bound, compactOp, compactPlan.state, {
    kind: "error",
    error: { code: -32003, message: "Compaction was stopped." },
  });
  assert.equal(settled.kind, "refused");
  assert.throws(
    () => runtimePlan(bound, { kind: "interrupt", threadId: "sess-cmp-stop" }),
    "turnless interrupt is refused again once compaction ends",
  );
}

// Only a proven absence reports a missing thread; an empty or unreadable transcript does not.
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-resume-"));
  try {
    const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
    fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n", { mode: 0o700 });
    const ownerProjects = path.join(tmpDir, "projects");
    const otherProject = path.join(ownerProjects, "other-project");
    fs.mkdirSync(otherProject, { recursive: true });
    const ownerMgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: "owner",
        CLAUDE_CONFIG_DIR: tmpDir,
      },
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: () => Object.assign((async function* () {})(), {
            initializationResult: async () => ({ commands: [] }),
            accountInfo: async () => ({ email: "sub@example.test", subscriptionType: "pro", tokenSource: "oauth" }),
            supportedCommands: async () => [],
          }),
        },
      }),
    });
    await ownerMgr.handle("initialize", { cwd: tmpDir });
    const absentThread = "99999999-9999-4999-8999-999999999999";
    const resumeOwner = () => ownerMgr.handle("session/resume", { threadId: absentThread, cwd: tmpDir });
    await assert.rejects(resumeOwner, (error: any) =>
      error.rpcCode === RPC_ERROR.THREAD_NOT_FOUND && error.rpcData?.threadId === absentThread);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const linkTarget = path.join(tmpDir, "linked-project");
    fs.mkdirSync(linkTarget);
    fs.symlinkSync(linkTarget, path.join(ownerProjects, "linked"), linkType);
    fs.symlinkSync(path.join(tmpDir, "missing"), path.join(ownerProjects, "dangling"), linkType);
    await assert.rejects(resumeOwner, (error: any) => error.rpcCode === RPC_ERROR.THREAD_NOT_FOUND);

    const denied = { ...fs.promises, stat: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
    assert.deepEqual(await proveTranscriptAbsent(tmpDir, absentThread, denied), { absent: false, reason: "project_EACCES" });

    let newProjects = 0;
    const growing = (limit: number) => ({
      ...fs.promises,
      opendir: async (root: string) => {
        if (newProjects < limit) {
          const before = fs.statSync(root);
          fs.mkdirSync(path.join(root, `new-project-${newProjects++}`));
          fs.utimesSync(root, before.atime, new Date(before.mtimeMs + 1000));
        }
        return fs.promises.opendir(root);
      },
    });
    assert.equal((await proveTranscriptAbsent(tmpDir, absentThread, growing(2))).absent, true);
    newProjects = 0;
    fs.readdirSync(ownerProjects).filter((name) => name.startsWith("new-project-"))
      .forEach((name) => fs.rmdirSync(path.join(ownerProjects, name)));
    assert.equal((await proveTranscriptAbsent(tmpDir, absentThread, growing(3))).reason, "store_changed");

    const linkedTranscript = path.join(linkTarget, `${absentThread}.jsonl`);
    fs.writeFileSync(linkedTranscript, "");
    await assert.rejects(resumeOwner, (error: any) =>
      error.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE && error.rpcData?.diagnostic === "transcript_present");
    fs.rmSync(linkedTranscript);
    fs.writeFileSync(path.join(otherProject, `${absentThread}.jsonl`), "");
    await assert.rejects(resumeOwner, (error: any) => error.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE);
    const open = fs.promises.open;
    fs.promises.open = async () => { throw Object.assign(new Error("opaque read failure"), { code: "EACCES" }); };
    try {
      await assert.rejects(resumeOwner, (error: any) =>
        error.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE && error.message.includes("opaque read failure"));
    } finally {
      fs.promises.open = open;
    }

    // Never-used concierge with blocked personal subscription proves absence across two restarts
    // while keeping cwd, config-dir conflict, and inference-block guardrails intact.
    const makeConcierge = (extraEnv: Record<string, string | undefined> = {}) => new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: "none",
        CLAUDE_CONFIG_DIR: tmpDir,
        ...extraEnv,
      },
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: () => Object.assign((async function* () {})(), {
            initializationResult: async () => ({ commands: [] }),
            accountInfo: async () => ({ email: "sub@example.test", subscriptionType: "pro", tokenSource: "oauth" }),
            supportedCommands: async () => [],
          }),
        },
      }),
    });

    const concierge1 = makeConcierge();
    const init1 = await concierge1.handle("initialize", { cwd: tmpDir });
    assert.equal(init1.account.billingMode, "subscription");
    assert.equal(init1.account.allowedForInference, false);
    const { threadId: thread1 } = await concierge1.handle("session/start", { cwd: tmpDir });

    const concierge2 = makeConcierge();
    await concierge2.handle("initialize", { cwd: tmpDir });
    let restart1Error: any = null;
    await assert.rejects(
      () => concierge2.handle("session/resume", { threadId: thread1, cwd: tmpDir }),
      (error: any) => {
        restart1Error = error;
        return error.rpcCode === RPC_ERROR.THREAD_NOT_FOUND && error.rpcData?.threadId === thread1;
      },
    );
    const bridged = runtimeResponse(
      { tabId: "concierge-tab", cwd: tmpDir, epoch: 1, threadId: thread1 },
      { kind: "resumeThread", threadId: thread1, instructions: "", settings: {} },
      { method: "session/resume" },
      { kind: "error", error: { code: restart1Error.rpcCode, message: restart1Error.message, data: restart1Error.rpcData } },
    );
    assert.equal(bridged.kind, "refused");
    assert.equal(bridged.reason.code, "thread_not_found");

    // CWD mismatch never proves absence.
    const otherCwd = path.join(tmpDir, "other-cwd");
    fs.mkdirSync(otherCwd, { recursive: true });
    await assert.rejects(
      () => concierge2.handle("session/resume", { threadId: thread1, cwd: otherCwd }),
      (error: any) => error.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE && error.rpcData?.diagnostic === "cwd_mismatch",
    );

    const { threadId: thread2 } = await concierge2.handle("session/start", { cwd: tmpDir });
    assert.notEqual(thread2, thread1);

    // Second restart with still zero turns proves absence again and still blocks subscription inference.
    const concierge3 = makeConcierge();
    await concierge3.handle("initialize", { cwd: tmpDir });
    await assert.rejects(
      () => concierge3.handle("session/resume", { threadId: thread2, cwd: tmpDir }),
      (error: any) => error.rpcCode === RPC_ERROR.THREAD_NOT_FOUND && error.rpcData?.threadId === thread2,
    );
    const { threadId: thread3 } = await concierge3.handle("session/start", { cwd: tmpDir });
    assert.notEqual(thread3, thread2);
    await assert.rejects(
      () => concierge3.handle("turn/start", { threadId: thread3, input: "hello" }),
      (error: any) => error.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED && error.rpcData?.allowedForInference === false,
    );

    // Config-dir conflict (isolated account missing CLAUDE_CONFIG_DIR) never proves absence.
    const conflicted = makeConcierge({ DOMIOS_RUNTIME_ACCOUNT_ID: "isolated", CLAUDE_CONFIG_DIR: undefined });
    await conflicted.handle("initialize", { cwd: tmpDir });
    await assert.rejects(
      () => conflicted.handle("session/resume", { threadId: thread2, cwd: tmpDir }),
      (error: any) => error.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE && error.rpcData?.diagnostic === "config_dir_conflict",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log("runtime-bridge.test.ts: all assertions passed");

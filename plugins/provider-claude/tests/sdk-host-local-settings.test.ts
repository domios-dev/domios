import assert from "node:assert/strict";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { DIRECT_LOCAL_OWNER_ORIGIN } from "../sdk-host/environment.mjs";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";

const tick = () => new Promise((resolve) => setImmediate(resolve));

const ctx = {
  tabId: "tab",
  epoch: 1,
  bindingNonce: "n",
  threadId: SID,
  activeTurnId: "t1",
  claimedSends: [],
  threadParents: [],
  activeTurns: [],
} as unknown as RuntimeContext;

const t = await liveTurn();
t.mgr.liveModels = [
  { id: "claude-haiku-5-5", display_name: "Haiku 5.5", description: null, effort_levels: [] },
  { id: "claude-sonnet-5-5", display_name: "Sonnet 5.5", description: null, effort_levels: ["low", "medium", "high"] },
  { id: "opus[1m]", display_name: "Opus 5.5 (1M context)", description: null, effort_levels: ["low", "medium", "high", "max"] },
];
t.mgr.session.model = "claude-haiku-5-5";
t.mgr.session.effort = "medium";
t.mgr.reusableQuery?.adoptSettings({ model: "claude-haiku-5-5", effort: "medium" });

await t.acceptUser();
const system = (subtype: string, fields: object = {}) => t.live.emit({ type: "system", subtype, ...fields });
const sessionUpdates = () => t.events.filter((e) => e.method === "session/updated");

// 1. Typed /model sonnet confirmed by Claude's local_command_output.
const beforeModelUpdates = sessionUpdates().length;
system("local_command_output", {
  uuid: "cmd-model-1",
  content: "<local-command-stdout>Set model to `Sonnet 5.5` for this session only</local-command-stdout>",
});
await tick();

const afterModelUpdates = sessionUpdates().slice(beforeModelUpdates);
assert.equal(afterModelUpdates.length, 1, "model confirmation must emit session/updated immediately");
assert.equal(afterModelUpdates[0].params.model, "claude-sonnet-5-5");
assert.equal(afterModelUpdates[0].params.chosenModel, true);
assert.equal(afterModelUpdates[0].params.chosenEffort, undefined);
assert.equal(t.mgr.session.model, "claude-sonnet-5-5");
assert.equal(t.mgr.reusableQuery?.liveSettings().model, "claude-sonnet-5-5");

const reducedModel = runtimeReduce(ctx, null, [
  { kind: "notification", method: afterModelUpdates[0].method, params: afterModelUpdates[0].params } as any,
]);
const modelEvent = reducedModel.events.find((e) => e.kind === "controlsConfirmed");
assert.ok(modelEvent && modelEvent.kind === "controlsConfirmed");
assert.equal(modelEvent.settings.model, "claude-sonnet-5-5");
assert.equal((modelEvent.settings as any).chosenModel, true);
assert.equal((modelEvent.settings as any).chosenEffort, undefined);

// 2. Kept / failed / stderr outputs must NOT emit a chosen model update.
const beforeNoopUpdates = sessionUpdates().length;
system("local_command_output", {
  uuid: "cmd-kept",
  content: "<local-command-stdout>Kept model as `Haiku 5.5`</local-command-stdout>",
});
system("local_command_output", {
  uuid: "cmd-stderr",
  content: "<local-command-stderr>Set model to `Haiku 5.5` for this session only</local-command-stderr>",
});
system("local_command_output", {
  uuid: "cmd-err",
  content: "<local-command-stdout>Couldn't switch model: unavailable</local-command-stdout>",
});
await tick();
assert.equal(sessionUpdates().length, beforeNoopUpdates, "kept/stderr/error must not switch model");
assert.equal(t.mgr.session.model, "claude-sonnet-5-5");

// 3. Unsolicited automatic fallback (message_start with another model) updates display only, NOT chosenModel.
const beforeFallbackUpdates = sessionUpdates().length;
t.live.emit({
  type: "stream_event",
  event: { type: "message_start", message: { id: "msg-fb", model: "claude-haiku-5-5" } },
});
await tick();
const fallbackUpdates = sessionUpdates().slice(beforeFallbackUpdates);
assert.equal(fallbackUpdates.length, 1);
assert.equal(fallbackUpdates[0].params.model, "claude-haiku-5-5");
assert.equal(fallbackUpdates[0].params.chosenModel, undefined, "fallback must never mark chosenModel");
const reducedFallback = runtimeReduce(ctx, null, [
  { kind: "notification", method: fallbackUpdates[0].method, params: fallbackUpdates[0].params } as any,
]);
const fallbackEvent = reducedFallback.events.find((e) => e.kind === "controlsConfirmed");
assert.ok(fallbackEvent && fallbackEvent.kind === "controlsConfirmed");
assert.equal(fallbackEvent.settings.model, "claude-haiku-5-5");
assert.equal((fallbackEvent.settings as any).chosenModel, undefined);

// 4. Typed /effort high during a fallback marks chosenEffort ONLY (never chosenModel).
const beforeEffortUpdates = sessionUpdates().length;
system("local_command_output", {
  uuid: "cmd-effort-1",
  content: "<local-command-stdout>Set effort level to high (this session only): Comprehensive implementation</local-command-stdout>",
});
await tick();
const effortUpdates = sessionUpdates().slice(beforeEffortUpdates);
assert.equal(effortUpdates.length, 1, "effort confirmation must emit session/updated immediately");
assert.equal(effortUpdates[0].params.effort, "high");
assert.equal(effortUpdates[0].params.chosenEffort, true);
assert.equal(effortUpdates[0].params.chosenModel, undefined, "effort switch must not persist fallback model");
assert.equal(t.mgr.session.effort, "high");
assert.equal(t.mgr.reusableQuery?.liveSettings().effort, "high");

// 5. ANSI formatting, Default (...), 1M context, and custom model ids.
for (const [stdout, expected] of [
  ["<local-command-stdout>Set model to \x1b[1mSonnet 5.5\x1b[22m for this session only</local-command-stdout>", "claude-sonnet-5-5"],
  ["<local-command-stdout>Set model to `Default (Sonnet 5.5)` for this session only</local-command-stdout>", "claude-sonnet-5-5"],
  ["<local-command-stdout>Set model to `Opus 5.5 (1M context)` and saved as your default for new sessions</local-command-stdout>", "opus[1m]"],
  ["<local-command-stdout>Set model to `us.anthropic.claude-sonnet-5-v1:0` for this session only</local-command-stdout>", "us.anthropic.claude-sonnet-5-v1:0"],
] as const) {
  const before = sessionUpdates().length;
  system("local_command_output", { uuid: `cmd-${before}`, content: stdout });
  await tick();
  const next = sessionUpdates().slice(before);
  assert.equal(next.length, 1, `expected update for ${stdout}`);
  assert.equal(next[0].params.model, expected);
  assert.equal(next[0].params.chosenModel, true);
}

// 6. Family alias fallback when liveModels has not been populated yet.
t.mgr.liveModels = null;
const beforeFallbackFamily = sessionUpdates().length;
system("local_command_output", {
  uuid: "cmd-no-live-models",
  content: "<local-command-stdout>Set model to `Sonnet 5.5` for this session only</local-command-stdout>",
});
await tick();
const familyUpdates = sessionUpdates().slice(beforeFallbackFamily);
assert.equal(familyUpdates.length, 1);
assert.equal(familyUpdates[0].params.model, "sonnet");
assert.equal(familyUpdates[0].params.chosenModel, true);

// 7. Real Claude CLI 2.1.347 wire shape: synthetic assistant frame carrying local_command_source.
const beforeSyntheticModel = sessionUpdates().length;
t.live.emit({
  type: "assistant",
  parent_tool_use_id: null,
  uuid: "syn-model-1",
  local_command_source: "<local-command-stdout>Set model to `Opus 5.5 (1M context)` for this session only</local-command-stdout>",
  local_command_run: { command: "model", args: "opus[1m]", form: "note" },
  message: {
    id: "de000d5c-6806-4772-86de-c5faadb6e4c4",
    model: "<synthetic>",
    role: "assistant",
    content: [{ type: "text", text: "Set model to `Opus 5.5 (1M context)` for this session only" }],
  },
});
await tick();
const synModelUpdates = sessionUpdates().slice(beforeSyntheticModel);
assert.equal(synModelUpdates.length, 1, "synthetic assistant local_command_source must emit session/updated");
assert.equal(synModelUpdates[0].params.model, "opus[1m]");
assert.equal(synModelUpdates[0].params.chosenModel, true);
assert.equal(synModelUpdates[0].params.chosenEffort, undefined);
assert.equal(t.mgr.session.model, "opus[1m]");
assert.equal(t.mgr.reusableQuery?.liveSettings().model, "opus[1m]");

const beforeSyntheticEffort = sessionUpdates().length;
t.live.emit({
  type: "assistant",
  parent_tool_use_id: null,
  uuid: "syn-effort-1",
  local_command_source: "<local-command-stdout>Set effort level to max (this session only): Maximum depth</local-command-stdout>",
  local_command_run: { command: "effort", args: "max", form: "note_and_more" },
  message: {
    id: "1d7dee07-f661-41c7-8091-b90499930ab1",
    model: "<synthetic>",
    role: "assistant",
    content: [{ type: "text", text: "Set effort level to max (this session only): Maximum depth" }],
  },
});
await tick();
const synEffortUpdates = sessionUpdates().slice(beforeSyntheticEffort);
assert.equal(synEffortUpdates.length, 1, "synthetic assistant effort local_command_source must emit session/updated");
assert.equal(synEffortUpdates[0].params.effort, "max");
assert.equal(synEffortUpdates[0].params.chosenEffort, true);
assert.equal(synEffortUpdates[0].params.chosenModel, undefined);
assert.equal(t.mgr.session.effort, "max");
assert.equal(t.mgr.reusableQuery?.liveSettings().effort, "max");

// A real model answer (non-synthetic) must never trigger chosenModel even if its text quotes Set model to.
const beforeModelProse = sessionUpdates().length;
t.live.emit({
  type: "assistant",
  parent_tool_use_id: null,
  uuid: "real-assistant-1",
  message: {
    id: "msg_01real",
    model: "claude-haiku-5-5",
    role: "assistant",
    content: [{ type: "text", text: "Set model to `Sonnet 5.5` for this session only" }],
  },
});
await tick();
const proseUpdates = sessionUpdates().slice(beforeModelProse);
assert.equal(proseUpdates.length, 1);
assert.equal(proseUpdates[0].params.model, "claude-haiku-5-5");
assert.equal(proseUpdates[0].params.chosenModel, undefined, "real model message must never set chosenModel");

// Restore adopted model/effort to sonnet/high before verifying turn 2 reuse below.
t.live.emit({
  type: "assistant",
  parent_tool_use_id: null,
  uuid: "syn-restore-1",
  local_command_source: "<local-command-stdout>Set model to `Sonnet 5.5` for this session only</local-command-stdout>",
  message: { id: "syn-r1", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "ok" }] },
});
t.live.emit({
  type: "assistant",
  parent_tool_use_id: null,
  uuid: "syn-restore-2",
  local_command_source: "<local-command-stdout>Set effort level to high (this session only)</local-command-stdout>",
  message: { id: "syn-r2", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "ok" }] },
});
await tick();

// 8. initializationResult().models populates liveModels on a live query (e.g. when account check was shared).
const { createReusableQuerySession } = await import("../sdk-host/reusableQuery.mjs");
const { readLiveModels } = await import("../sdk-host/liveModels.mjs");
let populatedModels: any = null;
const initQuery: any = (async function* () {})();
initQuery.initializationResult = async () => ({
  commands: [],
  models: [{ value: "claude-custom-7", displayName: "Custom Seven" }],
});
const initSession = createReusableQuerySession({
  queryHandle: initQuery,
  channel: { isClosed: () => false, close: () => {}, push: () => true },
  queryController: new AbortController(),
  fingerprint: { sessionId: SID },
  emit: () => {},
  getSecrets: () => [],
  isCurrentSession: () => true,
  isClosed: () => false,
  onModels: (raw: any) => { populatedModels = readLiveModels(raw); },
});
await tick();
assert.equal(populatedModels?.[0]?.id, "claude-custom-7");
assert.equal(populatedModels?.[0]?.display_name, "Custom Seven");
await initSession.close("cancelled");

// Finish turn 1 and verify turn 2 reuses the live query with the adopted model and effort without restarting.
t.ownResult();
await t.turn;

const nextPrompt = t.nextUser();
const turn2 = t.mgr.handle("turn/start", {
  prompt: "hello on sonnet",
  turnId: "t2",
  sendId: "s2",
  model: "sonnet",
  effort: "high",
  hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
});
const user2 = await nextPrompt;
assert.equal(t.queries.length, 1, "adopted local command settings must reuse the live query without restart");
t.live.emit({ type: "user", isReplay: true, uuid: user2.uuid, parent_tool_use_id: null, message: user2.message });
t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user2.uuid, user_message_uuids: [user2.uuid] });
await turn2;

await t.mgr.close();
cleanup();
console.log("sdk-host local settings: ok");

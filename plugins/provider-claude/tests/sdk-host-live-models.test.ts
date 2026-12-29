import assert from "node:assert/strict";
import { probeQueryAccountAndCommands, validateRequestedModel } from "../sdk-host/controls.mjs";
import { readLiveModels } from "../sdk-host/liveModels.mjs";
import { modelDisplayName } from "../sdk-host/modelIdentity.mjs";

const rows = [
  { value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["low"] },
  { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.5", supportedEffortLevels: ["low", "max"] },
  { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" },
  { value: "claude-opus-5-6", displayName: "again" },
  { displayName: "nameless" },
];
const listed = [
  { id: "claude-opus-5-6", display_name: "Opus 5.6", description: null, effort_levels: ["low", "max"] },
  { id: "opus", display_name: "Opus (CLI alias)", description: null, effort_levels: ["low", "max"] },
  { id: "claude-haiku-4-5-20251001", display_name: "Haiku 4.5", description: null, effort_levels: [] },
  { id: "haiku", display_name: "Haiku (CLI alias)", description: null, effort_levels: [] },
];
assert.deepEqual(readLiveModels(rows), listed);
assert.equal(readLiveModels([{ value: "claude-opus-5-5" }])![0].effort_levels, null, "an older Claude says nothing about effort");
assert.equal(readLiveModels([{ value: "opus", displayName: "Opus 5.5" }]), null,
  "an older alias-only catalogue keeps exact manifest choices and their CLI update gate");
assert.equal(readLiveModels([]), null);
assert.equal(readLiveModels(undefined), null);

// Resolution names the selectable model; a marketing label cannot change its identity.
const resolved = readLiveModels([
  { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.5" },
  { value: "claude-opus-5-6", displayName: "again" },
  { value: "sonnet", resolvedModel: "claude-sonnet-6-1", displayName: "Sonnet" },
]);
assert.deepEqual(resolved?.map(({ id, display_name }) => ({ id, display_name })), [
  { id: "claude-opus-5-6", display_name: "Opus 5.6" },
  { id: "opus", display_name: "Opus (CLI alias)" },
  { id: "claude-sonnet-6-1", display_name: "Sonnet 6.1" },
  { id: "sonnet", display_name: "Sonnet (CLI alias)" },
]);
for (const alias of ["opus", "sonnet[1m]", "best", "opusplan"]) {
  assert.ok(!modelDisplayName(alias, "Opus 5.6").includes("5.6"), `${alias} never claims a pinned version`);
}
assert.equal(modelDisplayName("claude-opus-5", "Opus 5.6"), "Opus 5", "a major-only model ID is still an exact version");

// Claude decides which models exist; only what cannot be a model id is refused here.
for (const id of ["us.anthropic.claude-opus-5-v1:0", "my-gateway/opus", "opus[1m]"]) {
  assert.deepEqual(validateRequestedModel(id), { ok: true, model: id });
}
for (const id of ["", "two words", "--dangerous", 7]) assert.equal(validateRequestedModel(id as any).ok, false);

// The account check asks an idle Claude or the running one; both name their models.
const base = {
  cwd: ".", executablePath: "claude", scopedEnv: {}, timeoutMs: 1000, normalizeCommandsList: () => [],
  withTimeout: (value: any) => value, emptyPromptStream: async function* () {}, hasCachedCommands: () => true, setCommands: () => {},
};
for (const source of [
  { sdk: { query: () => ({ initializationResult: async () => ({ models: rows }) }) }, activeQuery: null },
  { sdk: null, activeQuery: { supportedModels: async () => rows } },
]) {
  let seen: any;
  await probeQueryAccountAndCommands({ ...base, ...source, setModels: (raw: any) => { seen = readLiveModels(raw); } } as any);
  assert.deepEqual(seen, listed);
}
console.log("live models: ok");

import assert from "node:assert/strict";
import { probeQueryAccountAndCommands, validateRequestedModel } from "../sdk-host/controls.mjs";
import { readLiveModels } from "../sdk-host/liveModels.mjs";

const rows = [
  { value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["low"] },
  { value: "opus", displayName: "Opus 5.5", supportedEffortLevels: ["low", "max"] },
  { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" },
  { value: "opus", displayName: "again" },
  { displayName: "nameless" },
];
const listed = [
  { id: "opus", display_name: "Opus 5.5", description: null, effort_levels: ["low", "max"] },
  { id: "claude-haiku-4-5-20251001", display_name: "Haiku 4.5", description: null, effort_levels: [] },
];
assert.deepEqual(readLiveModels(rows), listed);
assert.equal(readLiveModels([{ value: "opus" }])![0].effort_levels, null, "an older Claude says nothing about effort");
assert.equal(readLiveModels([]), null);
assert.equal(readLiveModels(undefined), null);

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

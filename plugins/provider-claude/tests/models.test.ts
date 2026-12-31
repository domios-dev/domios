import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { ModelInfo } from "@codeterm/plugin-sdk";
import { ioTestContext } from "../../provider-shared/tests/hostIo";

const manifest = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
const bundle = fs.readFileSync(new URL("../plugin.js", import.meta.url), "utf8");
const pins = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5-2"];
const aliases = ["opus", "sonnet", "haiku", "fable"];

function discover({ version = "2.1.358", key = false, keyName = "ANTHROPIC_API_KEY", data, fetch, probe, seed = manifest }: {
  version?: string; key?: boolean; data?: unknown[]; fetch?: () => string;
  keyName?: string; probe?: () => string; seed?: typeof manifest;
} = {}): ModelInfo[] {
  const context = {
    console, module: { exports: {} as { default?: any } }, exports: {},
    host: {
      manifestJson: () => JSON.stringify(seed),
      homeDir: () => "/tmp", platform: () => "linux", unixNowMs: () => 0,
      envGet: (name: string) => key && name === keyName ? "fixture-key" : null,
      providerVersionJson: probe ?? (() => JSON.stringify({ status: "detected", version })),
      fetch: (raw: string) => {
        assert.ok(key, "a subscription never sends an OAuth token to /v1/models");
        const request = JSON.parse(raw);
        assert.equal(request.headers["x-api-key"], "fixture-key");
        assert.equal(request.headers.Authorization, undefined);
        return fetch ? fetch() : JSON.stringify({ status: 200, body: JSON.stringify({ data }) });
      },
      fs: { readFile: () => { throw new Error("catalogue discovery must not read subscription credentials"); } },
      log: () => {},
    },
  };
  new vm.Script(bundle).runInNewContext(ioTestContext(context));
  return JSON.parse(JSON.stringify(context.module.exports.default.discoverModels()));
}

const offline = discover();
assert.deepEqual(offline.filter(model => model.primary).map(model => model.id), pins);
assert.ok(!manifest.models.some((model: ModelInfo) => model.available === false), "no static veto can hide a supported model");
for (const alias of aliases) {
  const row = offline.find(model => model.id === alias)!;
  assert.ok(row, `saved ${alias} choices remain valid`);
  assert.equal(row.primary, undefined);
  assert.equal(row.group, "Always uses the latest version");
  assert.ok(!/alias/i.test(row.displayName));
  assert.ok(!/\d\.\d/.test(row.displayName), "an alias never promises a version");
}

for (const id of ["opus[1m]", "sonnet[1m]", "fable[1m]", "best", "opusplan"]) {
  const row = offline.find(model => model.id === id)!;
  assert.ok(row);
  assert.equal(row.group, "Always uses the latest version");
  assert.ok(!/alias/i.test(row.displayName));
}

for (const [id, minimum] of [
  ["claude-opus-5-6", "2.1.354"], ["claude-sonnet-5-6", "2.1.354"],
  ["claude-haiku-5-5", "2.1.293"], ["claude-fable-5-2", "2.1.321"],
] as const) {
  const patch = minimum.split(".").map(Number);
  const older = `${patch[0]}.${patch[1]}.${patch[2] - 1}`;
  const blocked = discover({ version: older }).find(model => model.id === id)!;
  assert.equal(blocked.available, false, `${id} must not silently run an older model`);
  assert.equal(blocked.availability, "unavailable");
  assert.equal(blocked.badge, "Claude update required");
  assert.ok(blocked.description?.includes(minimum));
  assert.equal(discover({ version: minimum }).find(model => model.id === id)?.available, true);
}
assert.equal(discover({ version: "2.1.300" }).find(model => model.id === "claude-opus-5-6")?.available, false);
for (const suffix of ["-20261221", "[1m]", "-20261221[1m]"]) {
  const id = "claude-opus-5-6" + suffix;
  const data = [{ id }];
  const old = discover({ version: "2.1.300", key: true, data }).find(model => model.id === id)!;
  assert.equal(old.available, false, "dated and context variants inherit the exact pin's CLI gate");
  assert.equal(old.badge, "Claude update required");
  const unknown = discover({ key: true, data, probe: () => JSON.stringify({ status: "failed" }) })
    .find(model => model.id === id)!;
  assert.equal(unknown.availability, "unknown");
  assert.ok(!("available" in unknown));
  assert.ok(unknown.description?.includes("2.1.354") && unknown.description.includes("update Claude Code"));
}

for (const probe of [
  () => { throw new Error("not found"); },
  () => JSON.stringify({ status: "failed" }),
  () => JSON.stringify({ status: "detected", version: "unparsable" }),
  () => "not json",
]) {
  const row = discover({ probe }).find(model => model.id === pins[0])!;
  assert.equal(row.availability, "unknown", "could not ask is not answered no");
  assert.ok(!("available" in row), "unknown must not freeze a false boolean in the cache");
}

const live = discover({ key: true, data: [
  { id: pins[0], display_name: "Opus 5.5" },
  { id: "claude-sonnet-6-1", display_name: "Sonnet" },
] });
assert.equal(discover({ key: true, keyName: "CLAUDE_API_KEY", data: [{ id: pins[0] }] })
  .find(model => model.id === pins[0])?.available, true, "both explicit API key names use the authenticated catalogue");
assert.equal(live.find(model => model.id === pins[0])?.displayName, "Opus 5.6", "the ID, not stale marketing text, names the version");
assert.equal(live.find(model => model.id === pins[0])?.available, true);
assert.equal(live.find(model => model.id === "claude-sonnet-6-1")?.displayName, "Sonnet 6.1", "a later model needs no manifest release");
assert.equal(live.find(model => model.id === pins[1])?.available, false, "family presence is not evidence that a specific pin exists");
assert.equal(live.find(model => model.id === "opus")?.displayName, "Opus");
assert.equal(live.find(model => model.id === "opus")?.defaultReasoningEffort, "medium");
assert.deepEqual(live.find(model => model.id === "opus")?.reasoningEfforts?.map(effort => effort.id), ["low", "medium", "high", "xhigh", "max"]);
assert.deepEqual(live.filter(model => model.primary).map(model => model.id), pins);
assert.equal(discover({ version: "2.1.300", key: true, data: [{ id: pins[0] }] }).find(model => model.id === pins[0])?.available, false,
  "an API listing cannot make an old installed CLI support a new pin");
assert.equal(discover({ version: "2.1.300", key: true, data: [{ id: "claude-fable-5-1" }] })
  .find(model => model.id === "best")?.available, true, "older Claude still resolves best through Fable");

for (const probe of [
  () => JSON.stringify({ status: "detected", version: "2.1.358" }),
  () => JSON.stringify({ status: "failed" }),
]) {
  const absent = discover({ key: true, data: [{ id: pins[0] }], probe }).find(model => model.id === "fable")!;
  assert.equal(absent.available, false, "a live negative survives a satisfied or unreachable CLI gate");
  assert.equal(absent.availability, "unavailable");
}

for (const fetch of [
  () => { throw new Error("offline"); },
  () => JSON.stringify({ status: 401, body: "unauthorized" }),
  () => JSON.stringify({ status: 200, body: "not json" }),
  () => JSON.stringify({ status: 200, body: JSON.stringify({ data: [] }) }),
]) {
  const fallback = discover({ key: true, fetch });
  assert.deepEqual(fallback.filter(model => model.primary).map(model => model.id), pins);
  assert.equal(fallback.find(model => model.id === "opus")?.displayName, "Opus");
}

for (const [available, version, expected] of [[false, "2.1.358", true], [undefined, "2.1.0", false]] as const) {
  const seed = { ...manifest, models: [{ id: "fable", displayName: "Fable", available }] };
  assert.equal(discover({ seed, version }).find(model => model.id === "fable")?.available, expected,
    "neither a stale static veto nor a permissive seed overrides the CLI gate");
}
console.log("Claude model identities and CLI gates: ok");

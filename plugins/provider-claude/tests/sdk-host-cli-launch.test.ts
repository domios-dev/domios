import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTurnQueryOptions, probeQueryAccountAndCommands } from "../sdk-host/controls.mjs";
import { validateExecutablePath } from "../sdk-host/environment.mjs";
import { createPackagedSdkLoader } from "../sdk-host/runtimeResolution.mjs";

// The packaged SDK starts a stand-in CLI, laid out as npm installs it, which records what it was given.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "domios claude launch "));
const record = path.join(root, "record.json");
const script = path.join(root, "cli.js");
fs.writeFileSync(script, `#!/usr/bin/env node
const fs = require("node:fs");
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "control_request" || message.request.subtype !== "initialize") return;
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ node: process.execPath, args: process.argv.slice(2), initialize: message.request }));
  process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], models: [], account: {} } } }) + "\\n");
});
`, { mode: 0o755 });
const windows = process.platform === "win32";
const cli = path.join(root, windows ? "claude.cmd" : "claude");
if (windows) fs.writeFileSync(cli, `@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\nIF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe") ELSE (SET "_prog=node")\r\n"%_prog%"  "%dp0%\\cli.js" %*\r\n`);
else fs.symlinkSync(script, cli);

// The person has no Node.js of their own: only the one running the host exists.
const withoutNode = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
withoutNode.PATH = path.join(root, "empty");

const installed = validateExecutablePath(cli);
assert.equal(installed.ok, true, installed.reason);

async function launch(session: Record<string, unknown>, binding: Record<string, unknown> = {}) {
  fs.rmSync(record, { force: true });
  const { module: sdk } = await createPackagedSdkLoader()();
  const abortController = new AbortController();
  const query = sdk.query({
    prompt: (async function* () { await new Promise((resolve) => abortController.signal.addEventListener("abort", resolve)); })(),
    options: buildTurnQueryOptions({
      session: { cwd: os.tmpdir(), allowedTools: [], disallowedTools: [], ...session },
      sessionBindingOptions: binding,
      promptSuggestionsEnabled: false,
      executablePath: installed.path,
      scopedEnv: withoutNode,
      abortController,
      canUseTool: async () => ({ behavior: "deny", message: "unused" }),
    } as any),
  });
  try {
    await query.initializationResult();
    return JSON.parse(fs.readFileSync(record, "utf8"));
  } finally {
    abortController.abort();
    await query.close?.();
  }
}

try {
  const append = "opaque \"role\" & 100% ^ fragment\nsecond line";
  const fresh = await launch({ systemPrompt: append });
  assert.equal(fresh.initialize.appendSystemPrompt, append, "Domios' text is added to Claude Code's prompt");
  assert.equal(fresh.initialize.systemPrompt, undefined, "Claude Code's prompt is not replaced");
  assert.ok(!fresh.args.some((arg: string) => arg.startsWith("--model")), "the person's default model stays in charge");
  assert.ok(!fresh.args.some((arg: string) => arg.startsWith("--setting-sources")), "every settings source loads");

  assert.equal(fs.realpathSync(fresh.node), fs.realpathSync(process.execPath), "Claude runs on the host's own Node.js");

  fs.rmSync(record, { force: true });
  await probeQueryAccountAndCommands({
    sdk: (await createPackagedSdkLoader()()).module, cwd: os.tmpdir(), executablePath: installed.path,
    scopedEnv: withoutNode, timeoutMs: 20_000, withTimeout: (work: Promise<unknown>) => work,
    normalizeCommandsList: () => [], emptyPromptStream: async function* () {}, setCommands: () => {}, hasCachedCommands: () => true,
  } as any).catch(() => {});
  assert.ok(fs.existsSync(record), "the account check starts Claude without a Node.js on PATH");

  const bare = await launch({ systemPrompt: "" });
  assert.equal(bare.initialize.systemPrompt, undefined);
  assert.equal(bare.initialize.appendSystemPrompt, undefined);

  const id = "11111111-1111-4111-8111-111111111111";
  const resumed = await launch({ systemPrompt: append, model: "opaque-model" }, { resume: id });
  assert.ok(resumed.args.join(" ").includes(id), "an earlier session is resumed");
  assert.match(resumed.args.join(" "), /--model[= ]opaque-model/, "a chosen model is passed on");
  assert.equal(resumed.initialize.appendSystemPrompt, append);
  assert.equal(resumed.initialize.systemPromptSnapshot, false, "a resumed session gets the current text, not a recorded one");
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log("sdk-host-cli-launch.test.ts: all assertions passed");

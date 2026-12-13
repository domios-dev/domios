import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  DIRECT_LOCAL_OWNER_ORIGIN,
  MIN_NODE_VERSION,
  PINNED_SDK_VERSION,
  buildScopedSdkEnv,
  classifyBillingMode,
  evaluateAuthAndEntitlement,
  meetsMinVersion,
  validateExecutablePath,
} from "../sdk-host/environment.mjs";
import {
  BoundedJsonRpcTransport,
  RPC_ERROR,
  collectSecrets,
  redactText,
} from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { runIsolatedRerank } from "../sdk-host/rerank.mjs";
import {
  VENDOR_BUNDLE_FILE,
  VENDOR_MANIFEST_FILE,
  createPackagedSdkLoader,
  sha256Normalized,
  verifyVendorSdkBundle,
} from "../sdk-host/runtimeResolution.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeProbeQuery({ accountInfo, commands = [], onClose = () => {} }: any) {
  const gen: any = (async function* () {})();
  gen.initializationResult = async () => ({ commands });
  gen.accountInfo = async () => accountInfo;
  gen.supportedCommands = async () => commands;
  gen.close = async () => { onClose(); };
  return gen;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-sdk-host-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
const fakeShellBin = path.join(tmpDir, process.platform === "win32" ? "powershell.exe" : "bash");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
fs.writeFileSync(fakeShellBin, "#!/bin/sh\n");
if (process.platform !== "win32") {
  fs.chmodSync(fakeClaudeBin, 0o755);
  fs.chmodSync(fakeShellBin, 0o755);
}

try {
  // 1. Node version gate & executable validation fail closed on unsupported/shell/missing inputs.
  assert.equal(meetsMinVersion("v22.14.0", MIN_NODE_VERSION), true);
  assert.equal(meetsMinVersion("v18.14.0", MIN_NODE_VERSION), true);
  assert.equal(meetsMinVersion("v18.13.9", MIN_NODE_VERSION), false);
  assert.equal(validateExecutablePath(fakeClaudeBin).ok, true);
  assert.equal(validateExecutablePath("claude").ok, false);
  assert.equal(validateExecutablePath(fakeShellBin).ok, false);
  assert.equal(validateExecutablePath(path.join(tmpDir, "missing-claude")).ok, false);

  // 2. Scoped environment preserves HOME, sets CLAUDE_CONFIG_DIR, strips CODETERM_* and conflicting secrets.
  const scopedIsolated = buildScopedSdkEnv(
    {
      HOME: "/home/owner",
      PATH: "/usr/bin",
      CODETERM_API_TOKEN: "host-token-secret",
      CLAUDECODE: "1",
      ANTHROPIC_API_KEY: "sk-ant-inherited-should-strip",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-inherited-should-strip",
    },
    { configDir: "/isolated/work", isolatedAccount: true, allowInheritedApiKey: false },
  );
  assert.equal(scopedIsolated.HOME, "/home/owner");
  assert.equal(scopedIsolated.CLAUDE_CONFIG_DIR, "/isolated/work");
  assert.equal(scopedIsolated.CODETERM_API_TOKEN, undefined);
  assert.equal(scopedIsolated.CLAUDECODE, undefined);
  assert.equal(scopedIsolated.ANTHROPIC_API_KEY, undefined);
  assert.equal(scopedIsolated.CLAUDE_CODE_OAUTH_TOKEN, undefined);

  // 3. Ambient ANTHROPIC_API_KEY alone NEVER produces verified billing or inference authority when Query.accountInfo() returns nothing.
  let probeClosed = 0;
  const ambientKeyMgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
      ANTHROPIC_API_KEY: "sk-ant-ambient-unverified",
    },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: () => makeProbeQuery({ accountInfo: null, onClose: () => { probeClosed++; } }),
      },
    }),
  });
  const ambientInit = await ambientKeyMgr.handle("initialize", { cwd: tmpDir });
  assert.equal(probeClosed, 1);
  assert.equal(ambientInit.account.billingMode, "unknown");
  assert.equal(ambientInit.account.sdkAuth, "missing");
  assert.equal(ambientInit.account.allowedForInference, false);
  await ambientKeyMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
  await assert.rejects(
    () => ambientKeyMgr.handle("turn/start", { prompt: "must refuse" }),
    (err: any) => err.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED,
  );

  // 4. Subscription selection refuses silent paid API billing even if an API key is active.
  const silentBillingGuard = evaluateAuthAndEntitlement({
    cliAuth: { status: "authenticated" },
    sdkAuth: { status: "authorized" },
    billingMode: "api",
    selectedBillingMethod: "subscription",
  });
  assert.equal(silentBillingGuard.allowedForInference, false);
  assert.equal(silentBillingGuard.entitlement, "blocked_unverified");
  assert.equal(classifyBillingMode({ subscriptionType: "pro" }), "subscription");
  assert.equal(classifyBillingMode({ apiKeySource: "user" }), "api");
  assert.equal(classifyBillingMode(null), "unknown");

  // 5. Unverified subscriber via real Query.accountInfo() blocks turn/start before any inference prompt is sent.
  const promptCalls: any[] = [];
  const subMgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner" },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: (arg: any) => {
          promptCalls.push(arg);
          return makeProbeQuery({
            accountInfo: { email: "sub@example.test", subscriptionType: "pro", tokenSource: "oauth" },
            commands: [{ name: "compact" }],
          });
        },
      },
    }),
  });
  const subInit = await subMgr.handle("initialize", { cwd: tmpDir });
  assert.equal(subInit.sessionCapabilities.compactCommand, "compact");
  assert.ok(!subInit.sessionCapabilities.compactCommand.includes("/"));
  assert.equal(subInit.account.billingMode, "subscription");
  assert.equal(subInit.account.cliAuth, "authenticated");
  assert.equal(subInit.account.skipLogin, true);
  assert.equal(subInit.account.entitlement, "blocked_unverified");
  assert.equal(subInit.account.allowedForInference, false);
  const subCommands = await subMgr.handle("commands/list");
  assert.deepEqual(subCommands.commands, [{ name: "compact" }]);
  assert.equal(promptCalls.length, 1); // Only the zero-prompt probe query ran.
  await subMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
  await assert.rejects(
    () => subMgr.handle("turn/start", { prompt: "hello" }),
    (err: any) => err.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED,
  );
  assert.equal(promptCalls.length, 1); // Zero inference query() calls fired!

  // 6. Fresh session uses UUIDv4 + `sessionId` (NO `resume`, NO `forkSession`) on turn 1,
  //    correlates provider `session_id`, and uses `resume` (NO `sessionId`, NO `forkSession`) on turn 2.
  const turnOptionsSeen: any[] = [];
  const emitted: any[] = [];
  const providerCorrelatedId = "11111111-2222-4333-8444-555555555555";
  const persistedTranscript = [
    { type: "user", uuid: "u-1", message: { content: "hi" } },
    { type: "assistant", uuid: "a-1", message: { content: [{ type: "text", text: "Hello from Haiku" }] } },
  ];
  const apiMgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
      DOMIOS_RUNTIME_BILLING_METHOD: "api",
    },
    nodeVersion: "v22.14.0",
    emit: (msg: any) => emitted.push(msg),
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        getSessionMessages: async (sessionId: string) => {
          if (sessionId === providerCorrelatedId) return persistedTranscript;
          return [];
        },
        forkSession: async (sourceId: string) => ({
          sessionId: sourceId === providerCorrelatedId ? "22222222-3333-4444-8555-666666666666" : "",
        }),
        query: ({ prompt, options }: any) => {
          if (options.persistSession === false) {
            return makeProbeQuery({
              accountInfo: { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" },
            });
          }
          turnOptionsSeen.push(options);
          const gen: any = (async function* () {
            const sid = options.resume || providerCorrelatedId;
            const iter = prompt[Symbol.asyncIterator]();
            const first = (await iter.next()).value;
            assert.equal(first.type, "user");
            assert.match(first.uuid, UUID_RE);
            yield { type: "system", subtype: "init", session_id: sid };
            yield { type: "user", isReplay: true, uuid: first.uuid, session_id: sid, parent_tool_use_id: null, message: first.message };
            yield { id: "m-1", text: `reply:${first.message.content[0].text}`, session_id: sid };
            yield { type: "result", subtype: "success", is_error: false, session_id: sid, usage: { input_tokens: 12, output_tokens: 5 }, total_cost_usd: 0.0001 };
          })();
          gen.setModel = async () => {};
          gen.interrupt = async () => {};
          gen.close = async () => {};
          return gen;
        },
      },
    }),
  });
  const apiInit = await apiMgr.handle("initialize", { cwd: tmpDir });
  assert.equal(apiInit.account.entitlement, "api_key_authorized");
  const started = await apiMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
  assert.match(started.threadId, UUID_RE);
  assert.ok(!started.threadId.startsWith("claude-sdk-"));

  // Fresh unpersisted session history is empty without calling getSessionMessages for an uncreated transcript.
  const emptyHist = await apiMgr.handle("session/history", { threadId: started.threadId });
  assert.deepEqual(emptyHist.items, []);

  // Turn 1: fresh session -> `sessionId` set, `resume` undefined, `forkSession` undefined.
  await apiMgr.handle("turn/start", { prompt: "first", sendId: "s-1" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(turnOptionsSeen.length, 1);
  assert.equal(turnOptionsSeen[0].sessionId, started.threadId);
  assert.equal(turnOptionsSeen[0].resume, undefined);
  assert.equal(turnOptionsSeen[0].forkSession, undefined);

  // Turn 2: persisted session -> `resume` set to correlated provider session_id, `sessionId` undefined, `forkSession` undefined.
  await apiMgr.handle("turn/start", { prompt: "second", sendId: "s-2" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(turnOptionsSeen.length, 2);
  assert.equal(turnOptionsSeen[1].resume, providerCorrelatedId);
  assert.equal(turnOptionsSeen[1].sessionId, undefined);
  assert.equal(turnOptionsSeen[1].forkSession, undefined);

  // Real session-bound history reads persisted transcript from sdk.getSessionMessages().
  const realHist = await apiMgr.handle("session/history", { threadId: providerCorrelatedId });
  assert.equal(realHist.items.length, 2);
  assert.equal(realHist.items[0].content, "hi");
  assert.equal(realHist.items[1].content, "Hello from Haiku");
  await assert.rejects(
    () => apiMgr.handle("session/history", { threadId: "foreign-session-id" }),
    (err: any) => err.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
  );

  // 7. Unproven session resume fails closed; proven session resume succeeds.
  await assert.rejects(
    () => apiMgr.handle("session/resume", { threadId: "99999999-9999-4999-8999-999999999999", cwd: tmpDir }),
    (err: any) => err.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE,
  );
  const resumed = await apiMgr.handle("session/resume", { threadId: providerCorrelatedId, cwd: tmpDir });
  assert.equal(resumed.threadId, providerCorrelatedId);

  // 8. Fork happens ONCE via real sdk.forkSession and never sets forkSession:true on subsequent turns.
  const forked = await apiMgr.handle("session/fork", { sourceThreadId: providerCorrelatedId, cwd: tmpDir });
  assert.equal(forked.threadId, "22222222-3333-4444-8555-666666666666");
  await apiMgr.handle("turn/start", { prompt: "after-fork", sendId: "s-3" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(turnOptionsSeen[2].resume, "22222222-3333-4444-8555-666666666666");
  assert.equal(turnOptionsSeen[2].forkSession, undefined);
  await apiMgr.handle("session/close");

  // 9. Deferred fork fallback (when sdk.forkSession is absent) sets forkSession:true ONLY on the first turn.
  const deferredTurnOpts: any[] = [];
  const deferredForkMgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
      DOMIOS_RUNTIME_BILLING_METHOD: "api",
    },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: ({ prompt, options }: any) => {
          if (options.persistSession === false) {
            return makeProbeQuery({ accountInfo: { apiKeySource: "user" } });
          }
          deferredTurnOpts.push(options);
          const gen: any = (async function* () {
            const first = (await prompt[Symbol.asyncIterator]().next()).value;
            yield { type: "user", isReplay: true, uuid: first.uuid, session_id: "33333333-4444-4555-8666-777777777777", parent_tool_use_id: null, message: first.message };
            yield { type: "result", subtype: "success", is_error: false, session_id: "33333333-4444-4555-8666-777777777777" };
          })();
          return gen;
        },
      },
    }),
  });
  await deferredForkMgr.handle("initialize", { cwd: tmpDir });
  await deferredForkMgr.handle("session/fork", { sourceThreadId: providerCorrelatedId, cwd: tmpDir });
  await deferredForkMgr.handle("turn/start", { prompt: "fork-turn-1" });
  await new Promise((r) => setTimeout(r, 20));
  await deferredForkMgr.handle("turn/start", { prompt: "fork-turn-2" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(deferredTurnOpts[0].resume, providerCorrelatedId);
  assert.equal(deferredTurnOpts[0].forkSession, true);
  assert.equal(deferredTurnOpts[1].resume, "33333333-4444-4555-8666-777777777777");
  assert.equal(deferredTurnOpts[1].forkSession, undefined);
  await deferredForkMgr.handle("session/close");

  // 10. Host-bound authority ignores untrusted RPC approval/billing params and strips ambient API keys under Subscription mode.
  const observedSubEnv: Record<string, string | undefined>[] = [];
  const hostBoundMgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
      ANTHROPIC_API_KEY: "sk-ant-ambient-must-not-bill",
      DOMIOS_RUNTIME_INSTALLATION_ID: "inst-host-1",
      DOMIOS_RUNTIME_ACCOUNT_ID: "default",
      DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
      DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL: "unverified",
    },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: ({ options }: any) => {
          observedSubEnv.push(options.env);
          return makeProbeQuery({
            accountInfo: { email: "sub@example.test", subscriptionType: "pro", tokenSource: "oauth" },
          });
        },
      },
    }),
  });
  const hostBoundInit = await hostBoundMgr.handle("initialize", {
    cwd: tmpDir,
    // Untrusted RPC params attempting to spoof approval, billing method, and API key inheritance must be ignored.
    subscriberApproval: "approved_verified",
    selectedBillingMethod: "api",
    allowInheritedApiKey: true,
    accountId: "spoofed",
    installationId: "spoofed-inst",
  });
  assert.equal(observedSubEnv.length, 1);
  assert.equal(observedSubEnv[0].ANTHROPIC_API_KEY, undefined);
  assert.equal(observedSubEnv[0].DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL, undefined);
  assert.equal(hostBoundInit.account.targetInstallationId, "inst-host-1");
  assert.equal(hostBoundInit.account.targetAccountId, "default");
  assert.equal(hostBoundInit.account.entitlement, "blocked_unverified");
  assert.equal(hostBoundInit.account.allowedForInference, false);
  await hostBoundMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
  await assert.rejects(
    () => hostBoundMgr.handle("turn/start", { prompt: "must not bill API" }),
    (err: any) => err.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED,
  );
  // Mismatched billing authority (host selected api vs observed subscription, or sso vs api) fails closed.
  const mismatchApi = evaluateAuthAndEntitlement({
    cliAuth: { status: "authenticated" },
    sdkAuth: { status: "authorized" },
    billingMode: "subscription",
    selectedBillingMethod: "api",
    subscriberApproval: "approved_verified",
  });
  assert.equal(mismatchApi.allowedForInference, false);
  const mismatchSso = evaluateAuthAndEntitlement({
    cliAuth: { status: "authenticated" },
    sdkAuth: { status: "authorized" },
    billingMode: "api",
    selectedBillingMethod: "sso",
  });
  assert.equal(mismatchSso.allowedForInference, false);
  // Missing explicit billing selection with observed API key is DENIED before inference.
  let unselectedInferenceCalls = 0;
  const unselectedApiMgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
    },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: ({ options }: any) => {
          if (options.persistSession !== false) unselectedInferenceCalls++;
          return makeProbeQuery({ accountInfo: { email: "api@example.test", apiKeySource: "user" } });
        },
      },
    }),
  });
  const unselectedInit = await unselectedApiMgr.handle("initialize", { cwd: tmpDir });
  assert.equal(unselectedInit.account.billingMode, "api");
  assert.equal(unselectedInit.account.skipLogin, true);
  assert.equal(unselectedInit.account.entitlement, "blocked_unverified");
  assert.equal(unselectedInit.account.allowedForInference, false);
  assert.match(String(unselectedInit.account.recoveryAction), /without repeating sign-in/i);
  await unselectedApiMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
  await assert.rejects(
    () => unselectedApiMgr.handle("turn/start", { prompt: "must not bill without selection" }),
    (err: any) => err.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED,
  );
  assert.equal(unselectedInferenceCalls, 0);

  // 11. Secret redaction & bounded transport framing.
  const secrets = collectSecrets({ ANTHROPIC_API_KEY: "sk-ant-secret-99999" });
  assert.equal(redactText("Error with sk-ant-secret-99999 inside", secrets), "Error with <redacted> inside");
  assert.ok(!redactText("Visit https://claude.ai/oauth/authorize?code=secret123&state=xyz", secrets).includes("secret123"));
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  output.on("data", (chunk) => lines.push(chunk.toString("utf8")));
  const transport = new BoundedJsonRpcTransport(input, output, { maxLineBytes: 512 });
  transport.onMessage((msg: any) => {
    transport.send({ jsonrpc: "2.0", id: msg.id, result: { echoed: msg.method } });
  });
  transport.start();
  input.write("{not-valid-json\n");
  input.write("x".repeat(600) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }) + "\n");
  await new Promise((r) => setTimeout(r, 20));
  const parsed = lines.join("").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(parsed[0].error.code, RPC_ERROR.PARSE_ERROR);
  assert.equal(parsed[1].error.code, RPC_ERROR.FRAME_TOO_LARGE);
  assert.equal(parsed[2].id, 1);
  input.end();

  // 12. I1–I6: attachments/images, same-turn AskUserQuestion, scoped permissions + deny precedence,
  //     live setSettings/compact, streaming partial/final dedupe + diffs + subagent + history + usage/rate limits.
  const imgFile = path.join(tmpDir, "sample.png");
  fs.writeFileSync(imgFile, Buffer.from("89504e470d0a1a0a", "hex"));
  const iFrames: any[] = [];
  let sawPromptBlocks: any[] = [];
  let sawQuestionDecision: any = null;
  let sawPermDecision: any = null;
  let sawDeniedToolDecision: any = null;
  let sawCompactCall = false;
  let compactOptions: any, turnOptions: any;
  let mgrRef: ClaudeSdkSessionManager | null = null;
  const fullMgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
      DOMIOS_RUNTIME_BILLING_METHOD: "api",
    },
    nodeVersion: "v22.14.0",
    controlTimeoutMs: 5000,
    emit: (frame: any) => {
      iFrames.push(frame);
      // Respond to server-to-client JSON-RPC requests immediately (and test duplicate reply no-op).
      if (frame.id && frame.method === "question/request" && mgrRef) {
        queueMicrotask(() => {
          assert.equal(
            mgrRef!.handleClientResponse(frame.id, {
              action: "answer",
              answers: { "q-1": ["Option A", "Custom note"], "q-2": "Exact token 42" },
            }),
            true,
          );
          assert.equal(mgrRef!.handleClientResponse(frame.id, { action: "cancel" }), false);
        });
      }
      if (frame.id && frame.method === "permission/request" && mgrRef) {
        queueMicrotask(() => {
          assert.equal(mgrRef!.handleClientResponse(frame.id, { decision: "allow_once" }), true);
          assert.equal(mgrRef!.handleClientResponse(frame.id, { decision: "reject_once" }), false);
        });
      }
    },
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        getSessionMessages: async () => [
          {
            type: "user",
            uuid: "u-img",
            message: {
              content: [
                { type: "text", text: "Inspect image" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } },
              ],
            },
          },
          {
            type: "assistant",
            uuid: "a-tool",
            message: {
              content: [
                { type: "thinking", thinking: "Checking file" },
                { type: "tool_use", id: "tu-1", name: "Edit", input: { file_path: "a.ts", old_string: "x=1", new_string: "x=2" } },
                { type: "tool_use", id: "tu-agent", name: "Agent", input: { description: "Run check", model: "haiku" } },
                { type: "text", text: "Done." },
              ],
            },
          },
          {
            type: "user",
            uuid: "u-res",
            tool_use_result: {
              filePath: "a.ts",
              structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-x=1", "+x=2"] }],
            },
            message: {
              content: [{ type: "tool_result", tool_use_id: "tu-1", content: "updated", is_error: false }],
            },
          },
        ],
        getSubagentMessages: async (_sessionId: string, subId: string) =>
          subId === "child-sub-1"
            ? [{ type: "assistant", uuid: "c-1", message: { content: [{ type: "text", text: "subagent ok" }] } }]
            : [],
        query: ({ prompt, options }: any) => {
          if (typeof prompt !== "string" && options.persistSession === false) {
            return makeProbeQuery({
              accountInfo: { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" },
              commands: [{ name: "compact", description: "Compact conversation" }, { name: "review", description: "Review changes" }],
            });
          }
          if (prompt === "/compact") {
            sawCompactCall = true;
            compactOptions = options;
            const cgen: any = (async function* () {
              // Foreign compact boundary must be ignored without mutating session.
              yield { type: "system", subtype: "compact_boundary", uuid: "cmp-foreign", session_id: "foreign-sess", compact_metadata: { post_tokens: 99 } };
              yield { type: "system", subtype: "compact_boundary", uuid: "cmp-1", session_id: providerCorrelatedId, compact_metadata: { post_tokens: 1200 } };
            })();
            cgen.close = async () => {};
            return cgen;
          }
          const gen: any = (async function* () {
            assert.ok(Array.isArray(options.disallowedTools) && options.disallowedTools.includes("Bash(rm *)"));
            turnOptions = options;
            const iter = prompt[Symbol.asyncIterator]();
            const first = (await iter.next()).value;
            sawPromptBlocks = first.message.content;
            yield { type: "system", subtype: "init", session_id: providerCorrelatedId, model: "claude-haiku-4-5", permissionMode: "default" };
            yield { type: "user", isReplay: true, uuid: first.uuid, session_id: providerCorrelatedId, parent_tool_use_id: null, message: first.message };
            // AskUserQuestion in same turn
            sawQuestionDecision = await options.canUseTool("AskUserQuestion", {
              questions: [
                { id: "q-1", header: "Features", question: "Which features?", options: [{ label: "Option A" }, { label: "Option B" }], multiSelect: true },
                { id: "q-2", header: "Token", question: "Secret token?", options: [], multiSelect: false },
              ],
            }, { toolUseID: "tu-q-1" });
            // Denied tool hits deny precedence without prompting
            sawDeniedToolDecision = await options.canUseTool("Bash", { command: "rm -rf /tmp/x" }, { toolUseID: "tu-deny-1" });
            // Allowed via interactive permission request with diff preview
            sawPermDecision = await options.canUseTool("Edit", { file_path: "a.ts", old_string: "x=1", new_string: "x=2" }, { toolUseID: "tu-edit-1" });
            // Streaming partial deltas + reconciled final assistant message (must not duplicate!)
            yield { type: "stream_event", event: { type: "message_start", message: { id: "msg-1", model: "claude-haiku-4-5", usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 10 } } } };
            yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } };
            yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } } };
            yield { type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } };
            yield { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Answer: " } } };
            yield { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Exact token 42" } } };
            yield {
              type: "assistant",
              message: {
                id: "msg-1",
                model: "claude-haiku-4-5",
                usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 55 },
                content: [
                  { type: "thinking", thinking: "Step 1" },
                  { type: "text", text: "Answer: Exact token 42" },
                  { type: "tool_use", id: "tu-edit-1", name: "Edit", input: { file_path: "a.ts", old_string: "x=1", new_string: "x=2" } },
                ],
              },
            };
            yield {
              type: "user",
              tool_use_result: { filePath: "a.ts", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-x=1", "+x=2"] }] },
              message: { content: [{ type: "tool_result", tool_use_id: "tu-edit-1", content: "ok", is_error: false }] },
            };
            yield { type: "system", subtype: "task_started", agent_id: "child-sub-1", description: "Check tests", model: "haiku" };
            yield { type: "system", subtype: "task_notification", agent_id: "child-sub-1", status: "completed", summary: "All good" };
            yield { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1800000000, status: "allowed" } };
            yield {
              type: "result",
              session_id: providerCorrelatedId,
              usage: { input_tokens: 100, output_tokens: 55, cache_read_input_tokens: 20, cache_creation_input_tokens: 10 },
              modelUsage: { "claude-haiku-4-5": { inputTokens: 100, outputTokens: 55, cacheReadInputTokens: 20, cacheCreationInputTokens: 10, costUSD: 0.0012, contextWindow: 200000 } },
              total_cost_usd: 0.0012,
            };
          })();
          gen.setModel = async () => {};
          gen.setPermissionMode = async () => {};
          gen.interrupt = async () => {};
          gen.close = async () => {};
          return gen;
        },
      },
    }),
  });
  mgrRef = fullMgr;
  await fullMgr.handle("initialize", { cwd: tmpDir });
  const iStart = await fullMgr.handle("session/start", {
    cwd: tmpDir,
    model: "sonnet",
    mode: "approval-required",
    disallowedTools: ["Bash(rm *)"],
  });
  assert.equal(iStart.commands.length, 2);
  // Switch model/effort/mode before first send on bound empty session; reject unsupported model without mutating.
  await assert.rejects(() => fullMgr.handle("session/setSettings", { model: "not-a-claude-model" }), (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS);
  const switched = await fullMgr.handle("session/setSettings", { model: "haiku", effort: "high", mode: "auto-accept-edits" });
  assert.equal(switched.model, "haiku");
  assert.equal(switched.effort, "high");
  assert.equal(switched.mode, "auto-accept-edits");

  // Prewrite rejection for unsupported image MIME.
  await assert.rejects(
    () => fullMgr.handle("turn/start", { prompt: "bad", attachments: [{ id: "bad", mimeType: "image/svg+xml", data: "PHN2Zz4=" }] }),
    (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
  );

  await fullMgr.handle("turn/start", {
    turnId: `${iStart.threadId}:turn:s-img`,
    sendId: "s-img",
    prompt: "Describe attached PNG",
    attachments: [{ id: "att-1", mimeType: "image/png", path: imgFile }],
  });

  // I1: Image block precedes text block cleanly in interactive streaming SDKUserMessage.
  assert.equal(sawPromptBlocks.length, 2);
  assert.equal(sawPromptBlocks[0].type, "image");
  assert.equal(sawPromptBlocks[0].source.media_type, "image/png");
  assert.equal(sawPromptBlocks[1].type, "text");
  // I2: Multi-select + custom text returned in same turn keyed by q.question.
  assert.equal(sawQuestionDecision.behavior, "allow");
  assert.deepEqual(sawQuestionDecision.updatedInput.answers, {
    "Which features?": "Option A, Custom note",
    "Secret token?": "Exact token 42",
  });
  // I3: Deny precedence blocked Bash(rm *) without prompting; Edit prompt included fileDiffs and allowed once.
  assert.equal(sawDeniedToolDecision.behavior, "deny");
  assert.equal(sawPermDecision.behavior, "allow");
  const permReqFrame = iFrames.find((f) => f.method === "permission/request");
  assert.ok(permReqFrame?.id);
  assert.equal(permReqFrame.params.action, "write");
  assert.equal(permReqFrame.params.fileDiffs[0].path, "a.ts");
  // I5 & I6: Streaming, subagent, context (input+cache excluding output), usage, rateLimits, history reload + subagent history.
  const ctxFrames = iFrames.filter((f) => f.method === "context/updated");
  assert.ok(ctxFrames.some((f) => f.params.used_tokens === 130 && f.params.window_tokens === 200000));
  const usageFrame = iFrames.find((f) => f.method === "usage/updated");
  assert.equal(usageFrame.params.usage.input_tokens, 130);
  assert.equal(usageFrame.params.usage.output_tokens, 55);
  assert.equal(usageFrame.params.usage.cache_read_tokens, 20);
  const rlFrame = iFrames.find((f) => f.method === "rateLimits/updated");
  assert.equal(rlFrame.params.rateLimits[0].window, "primary");
  assert.equal(rlFrame.params.rateLimits[0].usedPercent, 42);
  const histReload = await fullMgr.handle("session/history", { threadId: providerCorrelatedId });
  assert.ok(histReload.items.some((r: any) => r.type === "user" && r.attachments?.length === 1));
  assert.ok(histReload.items.some((r: any) => r.type === "thinking"));
  assert.ok(histReload.items.some((r: any) => r.type === "tool_call" && r.toolPairing === "paired" && r.fileDiffs?.length === 1));
  const histChild = histReload.items.find((r: any) => r.toolKind === "agent");
  assert.equal(histChild.toolInput.agent_binding_nonce, undefined);
  const subHist = await fullMgr.handle("session/history", { threadId: "child-sub-1" });
  assert.equal(subHist.items[0].content, "subagent ok");
  // I4: Real compaction emits own compact_boundary and ignores foreign compact_boundary.
  const compacted = await fullMgr.handle("session/compact");
  assert.equal(compacted.compacted, true);
  assert.equal(sawCompactCall, true);
  // Compaction reads the turn's prompt cache only when everything that shapes the prompt matches.
  for (const key of ["cwd", "effort", "disallowedTools", "allowedTools", "systemPrompt", "thinking", "settings"]) assert.deepEqual(compactOptions[key], turnOptions[key], key);
  assert.equal(compactOptions.resume, providerCorrelatedId);
  assert.equal((await compactOptions.canUseTool("Bash", {}, {})).behavior, "deny");
  const compactEvents = iFrames.filter((f) => f.method === "compaction/completed");
  assert.equal(compactEvents.length, 1);
  assert.equal(compactEvents[0].params.threadId, providerCorrelatedId);
  assert.equal(compactEvents[0].params.itemId, "cmp-1");
  await fullMgr.handle("session/close");

  // 13. Bounce fixtures: honest delivery, terminal failure/EOF, identical sends, plain-text streaming & mode fidelity.
  {
    const errFrames: any[] = [];
    let scenario = "throw";
    const seenUuids: string[] = [];
    const seenModes: string[] = [];
    let rejectAutoMode = false;
    let plainTextStreamClosedAfterResult = false;
    let bounceMgrRef: ClaudeSdkSessionManager | null = null;
    const bounceMgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        HOME: "/home/owner",
        DOMIOS_RUNTIME_BILLING_METHOD: "api",
      },
      nodeVersion: "v22.14.0",
      emit: (f: any) => {
        errFrames.push(f);
        if (f.id && f.method === "question/request" && bounceMgrRef) {
          queueMicrotask(() => {
            bounceMgrRef!.handleClientResponse(f.id, { action: "answer", answers: { "q-1": ["X", "Custom"] } });
          });
        }
      },
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: ({ prompt, options }: any) => {
            if (options.persistSession === false) {
              return makeProbeQuery({ accountInfo: { apiKeySource: "user" } });
            }
            seenModes.push(options.permissionMode);
            if (scenario === "throw") {
              throw new Error("spawn failed immediately");
            }
            const gen: any = (async function* () {
              const iter = prompt[Symbol.asyncIterator]();
              const first = (await iter.next()).value;
              seenUuids.push(first.uuid);
              if (scenario === "empty-eof") {
                return;
              }
              if (scenario === "init-only-eof") {
                yield { type: "system", subtype: "init", session_id: providerCorrelatedId };
                return;
              }
              if (scenario === "result-error") {
                yield { type: "user", isReplay: true, uuid: first.uuid, session_id: providerCorrelatedId, parent_tool_use_id: null, message: first.message };
                yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Model execution failed"], session_id: providerCorrelatedId };
                return;
              }
              if (scenario === "foreign-only") {
                yield { type: "user", isReplay: true, uuid: first.uuid, session_id: "foreign-sess", parent_tool_use_id: null, message: first.message };
                yield { type: "result", subtype: "success", is_error: false, session_id: "foreign-sess" };
                return;
              }
              if (scenario === "missing-session-only") {
                yield { type: "user", isReplay: true, uuid: first.uuid, parent_tool_use_id: null, message: first.message };
                yield { type: "result", subtype: "success", is_error: false };
                return;
              }
              if (scenario === "identical-with-foreign") {
                // Foreign session echo, foreign uuid, missing session_id, text-only echo, and foreign result must all be ignored.
                yield { type: "user", isReplay: true, uuid: first.uuid, session_id: "foreign-sess", parent_tool_use_id: null, message: first.message };
                yield { type: "result", subtype: "success", is_error: false, session_id: "foreign-sess" };
                yield { type: "user", isReplay: true, uuid: "foreign-uuid", session_id: providerCorrelatedId, parent_tool_use_id: null, message: first.message };
                yield { type: "user", isReplay: true, uuid: first.uuid, parent_tool_use_id: null, message: first.message };
                yield { type: "user", isReplay: true, session_id: providerCorrelatedId, parent_tool_use_id: null, message: first.message };
                yield { type: "user", isReplay: true, uuid: first.uuid, session_id: providerCorrelatedId, parent_tool_use_id: null, message: first.message };
                // Interactive AskUserQuestion on plain-text streaming turn (stream stays open until own result).
                let nextResolvedEarly = false;
                const keepAlive = iter.next().then((r: any) => { nextResolvedEarly = Boolean(r.done); return r; });
                const qRes = await options.canUseTool("AskUserQuestion", {
                  questions: [{ id: "q-1", header: "Pick", question: "Pick?", options: [{ label: "X" }], multiSelect: true }],
                }, { toolUseID: "tu-q-plain" });
                assert.equal(qRes.behavior, "allow");
                assert.equal(qRes.updatedInput.answers["Pick?"], "X, Custom");
                assert.equal(nextResolvedEarly, false, "interactive streaming input must stay open until terminal own result");
                yield { type: "result", subtype: "success", is_error: false, session_id: providerCorrelatedId };
                const closed = await keepAlive;
                plainTextStreamClosedAfterResult = closed.done === true;
              }
            })();
            gen.setPermissionMode = async (m: string) => {
              if (rejectAutoMode && m === "auto") throw new Error("auto mode unavailable for account");
            };
            gen.interrupt = async () => {};
            gen.close = async () => {};
            return gen;
          },
        },
      }),
    });
    bounceMgrRef = bounceMgr;
    await bounceMgr.handle("initialize", { cwd: tmpDir });
    await bounceMgr.handle("session/start", { cwd: tmpDir, model: "haiku", mode: "approval-required" });

    // Immediate query throw -> no user/delivered, not persisted.
    scenario = "throw";
    await assert.rejects(() => bounceMgr.handle("turn/start", { prompt: "hi", sendId: "b-1" }), (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR);
    assert.equal(errFrames.filter((f) => f.method === "user/delivered").length, 0);

    // Empty stream EOF -> no user/delivered, rejects.
    scenario = "empty-eof";
    await assert.rejects(() => bounceMgr.handle("turn/start", { prompt: "hi", sendId: "b-2" }), (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR);
    assert.equal(errFrames.filter((f) => f.method === "user/delivered").length, 0);

    // Init-only EOF -> no user/delivered, turn/completed is failed (never completed!), session not persisted.
    scenario = "init-only-eof";
    await assert.rejects(() => bounceMgr.handle("turn/start", { prompt: "hi", sendId: "b-3" }), (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR);
    assert.equal(errFrames.filter((f) => f.method === "user/delivered").length, 0);
    assert.equal(errFrames.filter((f) => f.method === "turn/completed").at(-1)?.params.status, "failed");
    assert.deepEqual((await bounceMgr.handle("session/history", { threadId: providerCorrelatedId })).items, []);

    // SDK result.is_error -> delivered once, terminal status remains failed (never completed).
    scenario = "result-error";
    const errTurn = await bounceMgr.handle("turn/start", { prompt: "trigger error", sendId: "b-4" });
    assert.equal(errTurn.status, "failed");
    assert.equal(errFrames.filter((f) => f.method === "turn/completed").at(-1)?.params.status, "failed");
    assert.equal(errFrames.filter((f) => f.method === "user/delivered").length, 1);

    // Mode fidelity: "auto" maps strictly to SDK "auto" (never "dontAsk"); "dontAsk" refused.
    await assert.rejects(() => bounceMgr.handle("session/setSettings", { mode: "dontAsk" }), (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS);
    const autoSet = await bounceMgr.handle("session/setSettings", { mode: "auto" });
    assert.equal(autoSet.mode, "auto");

    // Foreign-only and missing-session-only echoes with matching uuid stay unconfirmed, with zero session switch.
    const updatesBeforeForeign = errFrames.filter((f) => f.method === "session/updated").length;
    scenario = "foreign-only";
    await assert.rejects(() => bounceMgr.handle("turn/start", { prompt: "foreign only", sendId: "b-f1" }), (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR);
    assert.equal(bounceMgr.session.sessionId, providerCorrelatedId);
    assert.equal(errFrames.filter((f) => f.method === "session/updated").length, updatesBeforeForeign);
    assert.equal(errFrames.filter((f) => f.method === "user/delivered").length, 1);

    scenario = "missing-session-only";
    await assert.rejects(() => bounceMgr.handle("turn/start", { prompt: "missing session", sendId: "b-f2" }), (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR);
    assert.equal(bounceMgr.session.sessionId, providerCorrelatedId);
    assert.equal(errFrames.filter((f) => f.method === "session/updated").length, updatesBeforeForeign);
    assert.equal(errFrames.filter((f) => f.method === "user/delivered").length, 1);

    // Two identical successive plain-text sends -> distinct UUIDs, each delivers once with exact own threadId and itemId,
    // foreign echoes and foreign result are ignored without emitting foreign session/updated.
    scenario = "identical-with-foreign";
    const updatesBeforeIdentical = errFrames.filter((f) => f.method === "session/updated").length;
    const t5 = await bounceMgr.handle("turn/start", { prompt: "same text", sendId: "b-5" });
    const t6 = await bounceMgr.handle("turn/start", { prompt: "same text", sendId: "b-6" });
    assert.equal(t5.threadId, providerCorrelatedId);
    assert.equal(t6.threadId, providerCorrelatedId);
    assert.equal(bounceMgr.session.sessionId, providerCorrelatedId);
    assert.equal(errFrames.filter((f) => f.method === "session/updated").length, updatesBeforeIdentical);
    assert.ok(!errFrames.some((f) => f.method === "session/updated" && f.params?.sessionId === "foreign-sess"));
    assert.equal(seenModes.at(-1), "auto");
    assert.equal(plainTextStreamClosedAfterResult, true);
    const delivered = errFrames.filter((f) => f.method === "user/delivered");
    assert.equal(delivered.length, 3); // b-4, b-5, b-6
    assert.equal(delivered[1].params.threadId, providerCorrelatedId);
    assert.equal(delivered[2].params.threadId, providerCorrelatedId);
    assert.equal(delivered[1].params.itemId, seenUuids.at(-2));
    assert.equal(delivered[2].params.itemId, seenUuids.at(-1));
    assert.notEqual(delivered[1].params.itemId, delivered[2].params.itemId);
    assert.equal(delivered[1].params.sendId, "b-5");
    assert.equal(delivered[2].params.sendId, "b-6");
    // Live mode refusal leaves session mode unchanged; live interrupt aborts cleanly without approving.
    await bounceMgr.handle("session/setSettings", { mode: "approval-required" });
    rejectAutoMode = true;
    scenario = "live-interrupt";
    let interruptCalled = 0;
    const origLoader = bounceMgr.sdk;
    bounceMgr.sdk = {
      ...origLoader,
      query: ({ prompt, options }: any) => {
        const gen: any = (async function* () {
          const iter = prompt[Symbol.asyncIterator]();
          const first = (await iter.next()).value;
          yield { type: "user", isReplay: true, uuid: first.uuid, session_id: providerCorrelatedId, parent_tool_use_id: null, message: first.message };
          await new Promise<void>((resolve) => options.abortController.signal.addEventListener("abort", () => resolve(), { once: true }));
        })();
        gen.setPermissionMode = async (m: string) => {
          if (m === "auto") throw new Error("auto mode unavailable for account");
        };
        gen.interrupt = async () => { interruptCalled++; };
        gen.close = async () => {};
        return gen;
      },
    };
    const pendingTurn = bounceMgr.handle("turn/start", { prompt: "wait for interrupt", sendId: "b-7" });
    await new Promise((r) => setTimeout(r, 15));
    await assert.rejects(() => bounceMgr.handle("session/setSettings", { mode: "auto" }), (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS);
    assert.equal(bounceMgr.session.permissionMode, "default");
    const intRes = await bounceMgr.handle("turn/interrupt");
    assert.equal(intRes.interrupted, true);
    assert.equal(interruptCalled, 1);
    const endedTurn = await pendingTurn;
    assert.equal(endedTurn.status, "interrupted");
    assert.equal(errFrames.filter((f) => f.method === "turn/completed").at(-1)?.params.status, "interrupted");
    await bounceMgr.handle("session/close");
  }

  // 14. O1/O2/O4: preserveTabIdentity env gating, fork tool constraints, and isolated SDK rerank.
  {
    const baseEnv = {
      PATH: "/usr/bin",
      HOME: "/home/owner",
      CODETERM_API_URL: "http://127.0.0.1:7686",
      CODETERM_API_TOKEN: "tok-tab-1",
      CODETERM_TAB_ID: "tab-worker-1",
      CODETERM_TEAM_ID: "team-1",
      CODETERM_TASK_ID: "task-1",
      CODETERM_SESSION_BINDING_NONCE: "nonce-1",
      CODETERM_UNRELATED_INTERNAL: "drop-me",
      CLAUDECODE: "1",
      FORCE_CODE_TERMINAL: "1",
    };
    const isolatedEnv = buildScopedSdkEnv(baseEnv, { accountId: "default" });
    assert.equal(isolatedEnv.CODETERM_API_URL, undefined);
    assert.equal(isolatedEnv.CODETERM_API_TOKEN, undefined);
    assert.equal(isolatedEnv.CODETERM_TAB_ID, undefined);
    assert.equal(isolatedEnv.CLAUDECODE, undefined);
    assert.equal(isolatedEnv.FORCE_CODE_TERMINAL, undefined);

    const interactiveEnv = buildScopedSdkEnv(baseEnv, {
      accountId: "default",
      preserveTabIdentity: true,
    });
    assert.equal(interactiveEnv.CODETERM_API_URL, "http://127.0.0.1:7686");
    assert.equal(interactiveEnv.CODETERM_API_TOKEN, "tok-tab-1");
    assert.equal(interactiveEnv.CODETERM_TAB_ID, "tab-worker-1");
    assert.equal(interactiveEnv.CODETERM_TEAM_ID, "team-1");
    assert.equal(interactiveEnv.CODETERM_TASK_ID, "task-1");
    assert.equal(interactiveEnv.CODETERM_SESSION_BINDING_NONCE, "nonce-1");
    assert.equal(interactiveEnv.CODETERM_UNRELATED_INTERNAL, undefined);
    assert.equal(interactiveEnv.CLAUDECODE, undefined);
    assert.equal(interactiveEnv.FORCE_CODE_TERMINAL, undefined);

    // O4 isolated rerank: enforces persistSession=false, tools=[], disableAllHooks, strictMcpConfig,
    // empty settingSources, maxTurns=1, tmpdir cwd, strips CODETERM_*, denies all tools, never retries.
    let capturedRerankOptions: any = null;
    let rerankCalls = 0;
    const rerankOk = await runIsolatedRerank({
      prompt: "Rank candidates",
      model: "haiku",
      timeoutMs: 5000,
      nodeVersion: "v22.14.0",
      env: {
        ...baseEnv,
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_BILLING_METHOD: "api",
      },
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: ({ prompt, options }: any) => {
            rerankCalls++;
            if (typeof prompt !== "string") {
              return makeProbeQuery({
                accountInfo: { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" },
              });
            }
            capturedRerankOptions = options;
            const gen: any = (async function* () {
              const denyDecision = await options.canUseTool("Bash", { command: "echo hi" }, {});
              assert.equal(denyDecision.behavior, "deny");
              yield { type: "result", subtype: "success", result: '["id-2","id-1"]' };
            })();
            gen.close = async () => {};
            return gen;
          },
        },
      }),
    });
    assert.equal(rerankOk.ok, true);
    assert.equal(rerankOk.text, '["id-2","id-1"]');
    assert.equal(rerankCalls, 2); // 1 zero-prompt probe + 1 isolated inference query
    assert.equal(capturedRerankOptions.persistSession, false);
    assert.deepEqual(capturedRerankOptions.tools, []);
    assert.equal(capturedRerankOptions.permissionMode, "dontAsk");
    assert.deepEqual(capturedRerankOptions.settings, { disableAllHooks: true });
    assert.equal(capturedRerankOptions.strictMcpConfig, true);
    assert.deepEqual(capturedRerankOptions.mcpServers, {});
    assert.deepEqual(capturedRerankOptions.settingSources, []);
    assert.deepEqual(capturedRerankOptions.extraArgs, { "disable-slash-commands": null });
    assert.equal(capturedRerankOptions.maxTurns, 1);
    assert.equal(capturedRerankOptions.cwd, os.tmpdir());
    assert.equal(capturedRerankOptions.env.CODETERM_API_TOKEN, undefined);
    assert.equal(capturedRerankOptions.env.CODETERM_TAB_ID, undefined);

    // O4 fail-closed auth: unverified subscriber billing fails before any inference query (1 probe call only).
    let unverifiedCalls = 0;
    const rerankBlocked = await runIsolatedRerank({
      prompt: "Rank candidates",
      model: "haiku",
      timeoutMs: 5000,
      nodeVersion: "v22.14.0",
      env: {
        ...baseEnv,
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
      },
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: ({ prompt }: any) => {
            unverifiedCalls++;
            if (typeof prompt === "string") {
              throw new Error("Inference query must not execute when entitlement is unverified");
            }
            return makeProbeQuery({
              accountInfo: { email: "sub@example.test", subscriptionType: "max", tokenSource: "oauth" },
            });
          },
        },
      }),
    });
    assert.equal(rerankBlocked.ok, false);
    assert.equal(unverifiedCalls, 1);
  }

  // 15. P1/P2 packaged vendor SDK resolution: spaces in path, digest/version verification,
  //     forbidden platform packages, no ambient node_modules fallback, and Unix execute bit checks.
  {
    if (process.platform !== "win32") {
      const nonExec = path.join(tmpDir, "claude-noexec");
      fs.writeFileSync(nonExec, "#!/bin/sh\n");
      fs.chmodSync(nonExec, 0o644);
      const res = validateExecutablePath(nonExec);
      assert.equal(res.ok, false);
      assert.match(String(res.reason), /execute permissions/i);
    }

    const spacedHostDir = path.join(tmpDir, "Plugin Dir With Spaces", "sdk-host");
    const vendorDir = path.join(spacedHostDir, "vendor");
    fs.mkdirSync(vendorDir, { recursive: true });
    const bundlePath = path.join(vendorDir, VENDOR_BUNDLE_FILE);
    const manifestPath = path.join(vendorDir, VENDOR_MANIFEST_FILE);
    const bundleSrc = "export function query() { return 'packaged-ok'; }\r\n";
    fs.writeFileSync(bundlePath, bundleSrc, "utf8");
    const expectedSha = sha256Normalized(bundleSrc);
    const writeManifest = (overrides: Record<string, unknown> = {}) => {
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          schema: 1,
          package: "@anthropic-ai/claude-agent-sdk",
          version: PINNED_SDK_VERSION,
          entry: VENDOR_BUNDLE_FILE,
          sha256: expectedSha,
          minHostRuntimeVersion: MIN_NODE_VERSION,
          ...overrides,
        }),
      );
    };
    writeManifest();

    const verified = verifyVendorSdkBundle({ sdkHostDir: spacedHostDir });
    assert.equal(verified.ok, true);
    assert.equal(verified.manifest.sha256, expectedSha);

    const loaded = await createPackagedSdkLoader({ sdkHostDir: spacedHostDir })();
    assert.equal(loaded.version, PINNED_SDK_VERSION);
    assert.equal(loaded.digest, expectedSha);
    assert.equal(loaded.module.query(), "packaged-ok");

    // Tampered vendor bytes fail digest verification before import.
    fs.writeFileSync(bundlePath, "export function query() { return 'tampered'; }\n", "utf8");
    const tampered = verifyVendorSdkBundle({ sdkHostDir: spacedHostDir });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, "digest_mismatch");
    assert.match(tampered.reason, /update-system claude/);
    const rerankTampered = await runIsolatedRerank({
      prompt: "Rank",
      model: "haiku",
      timeoutMs: 5000,
      nodeVersion: "v22.14.0",
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      sdkLoader: createPackagedSdkLoader({ sdkHostDir: spacedHostDir }),
    });
    assert.equal(rerankTampered.ok, false);
    assert.match(String(rerankTampered.error), /integrity check failed/i);
    fs.writeFileSync(bundlePath, bundleSrc, "utf8");

    // Version mismatch fails closed.
    writeManifest({ version: "0.2.0" });
    const badVersion = verifyVendorSdkBundle({ sdkHostDir: spacedHostDir });
    assert.equal(badVersion.ok, false);
    assert.equal(badVersion.code, "version_mismatch");
    writeManifest();

    // Forbidden optional platform binary package directory fails closed.
    const forbiddenPkgDir = path.join(vendorDir, "claude-agent-sdk-linux-x64");
    fs.mkdirSync(forbiddenPkgDir, { recursive: true });
    const forbidden = verifyVendorSdkBundle({ sdkHostDir: spacedHostDir });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.code, "forbidden_platform_package");
    fs.rmSync(forbiddenPkgDir, { recursive: true, force: true });

    // Missing vendor directory fails closed without falling back to developer node_modules.
    fs.rmSync(vendorDir, { recursive: true, force: true });
    await assert.rejects(
      () => createPackagedSdkLoader({ sdkHostDir: spacedHostDir })(),
      (err: any) => err.sdkFailureCode === "vendor_missing" && /Developer node_modules/i.test(err.message),
    );
  }

  // 17. Prewrite -32011 refusal re-emits account/updated authority before throwing and preserves billingConfirmationRequired.
  {
    const raceEvents: any[] = [];
    const raceMgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner" },
      nodeVersion: "v22.14.0",
      emit: (msg: any) => raceEvents.push(msg),
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: () => makeProbeQuery({
            accountInfo: { email: "sub@example.test", subscriptionType: "pro", tokenSource: "oauth" },
          }),
        },
      }),
    });
    await raceMgr.handle("initialize", { cwd: tmpDir });
    await raceMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    raceEvents.length = 0;
    await assert.rejects(
      () => raceMgr.handle("turn/start", { prompt: "blocked race" }),
      (err: any) =>
        err.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED
        && err.rpcData?.kind === "auth_authority"
        && err.rpcData?.version === 1
        && err.rpcData?.entitlement === "blocked_unverified"
        && err.rpcData?.skipLogin === true
        && err.rpcData?.billingConfirmationRequired === false,
    );
    assert.ok(
      raceEvents.some((ev) => ev.method === "account/updated" && ev.params?.account?.entitlement === "blocked_unverified"),
      "turn/start refusal must emit account/updated before failing -32011",
    );

    const unconfirmedApi = evaluateAuthAndEntitlement({
      cliAuth: { status: "authenticated" },
      sdkAuth: { status: "authorized" },
      billingMode: "api",
      selectedBillingMethod: null,
    });
    assert.equal(unconfirmedApi.billingConfirmationRequired, true);
    assert.equal(unconfirmedApi.allowedForInference, false);
  }

  // 18. Native promptSuggestions lifecycle: off/non-owner suppression, stdin open post-result, single-query reuse across turns, bounded cleanup.
  {
    const defer = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
    const seenOpts: any[] = [], evs: any[] = [];
    let onCompleted: (() => void) | null = null, onHint: (() => void) | null = null;
    const sid = "33333333-4444-4555-8666-777777777777";
    const scripts: Array<{ turns: Array<{ items: any[]; gate?: ReturnType<typeof defer> }>; onClose: ReturnType<typeof defer>; promptEnded?: boolean }> = [];
    const suggMgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      emit: (msg: any) => { evs.push(msg); if (msg.method === "turn/completed") onCompleted?.(); if (msg.method === "prompt/suggestion") onHint?.(); },
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: ({ prompt, options }: any) => {
            seenOpts.push(options);
            if (options.persistSession === false) return makeProbeQuery({ accountInfo: { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" } });
            const sc = scripts.shift()!;
            sc.promptEnded = false;
            let closed = false;
            const gen: any = (async function* () {
              let idx = 0;
              for await (const first of prompt) {
                const turnSpec = sc.turns[idx++] || { items: [] };
                if (idx === 1) yield { type: "system", subtype: "init", session_id: sid };
                yield { type: "user", isReplay: true, uuid: first.uuid, session_id: sid, parent_tool_use_id: null, message: first.message };
                yield { id: `a-s-${idx}`, text: `Done ${idx}`, session_id: sid };
                yield { type: "result", subtype: "success", is_error: false, session_id: sid };
                if (turnSpec.gate) await turnSpec.gate.promise;
                for (const item of turnSpec.items) { if (closed) break; yield item; }
                if (closed) break;
              }
              sc.promptEnded = true;
            })();
            Object.assign(gen, { close: async () => { closed = true; sc.onClose.resolve(); }, interrupt: async () => {}, setModel: async () => {} });
            return gen;
          },
        },
      }),
    });
    await suggMgr.handle("initialize", { cwd: tmpDir });
    await suggMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    assert.equal(seenOpts[0].promptSuggestions, undefined);
    for (const extra of [{}, { promptSuggestions: false }, { promptSuggestions: true }]) {
      const done = defer(); onCompleted = done.resolve;
      scripts.push({ turns: [{ items: [{ type: "prompt_suggestion", session_id: sid, suggestion: "No" }] }], onClose: defer() });
      evs.length = 0;
      await suggMgr.handle("turn/start", { prompt: "off", sendId: `s-off-${seenOpts.length}`, ...extra });
      await done.promise;
      assert.equal(seenOpts.at(-1).promptSuggestions, undefined);
      assert.equal(evs.filter((e) => e.method === "prompt/suggestion").length, 0);
    }
    const gate1 = defer(), closedR = defer(), done1 = defer(), hint1 = defer(), done2 = defer(), hint2 = defer();
    const scR: any = { onClose: closedR, turns: [
      { gate: gate1, items: [
        { type: "prompt_suggestion", session_id: "99999999-9999-4999-8999-999999999999", suggestion: "Foreign" },
        { type: "prompt_suggestion", session_id: sid, suggestion: "Run focused tests" },
        { type: "prompt_suggestion", session_id: sid, suggestion: "Duplicate ignored" },
      ] },
      { items: [{ type: "prompt_suggestion", session_id: sid, suggestion: "Second turn hint" }] },
    ] };
    scripts.push(scR);
    const beforeQueries = seenOpts.length;
    evs.length = 0; onCompleted = done1.resolve; onHint = hint1.resolve;
    const t1 = await suggMgr.handle("turn/start", { prompt: "on-1", sendId: "s-on-1", promptSuggestions: true, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN, hostSuggestionDiagnostics: true });
    await done1.promise;
    assert.equal(seenOpts.length, beforeQueries + 1);
    assert.equal(seenOpts.at(-1).promptSuggestions, true);
    assert.equal(scR.promptEnded, false);
    gate1.resolve();
    await hint1.promise;
    assert.deepEqual(evs.filter((e) => e.method === "prompt/suggestion").map((e) => e.params), [{ threadId: sid, turnId: t1.turnId, suggestion: "Run focused tests" }]);
    onCompleted = done2.resolve; onHint = hint2.resolve;
    const t2 = await suggMgr.handle("turn/start", { prompt: "on-2", sendId: "s-on-2", promptSuggestions: true, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN, hostSuggestionDiagnostics: true });
    await done2.promise;
    await hint2.promise;
    assert.equal(seenOpts.length, beforeQueries + 1); // reused SAME owned sdk.query() for turn 2
    assert.deepEqual(evs.filter((e) => e.method === "prompt/suggestion").map((e) => e.params), [
      { threadId: sid, turnId: t1.turnId, suggestion: "Run focused tests" },
      { threadId: sid, turnId: t2.turnId, suggestion: "Second turn hint" },
    ]);
    await suggMgr.close();
    await closedR.promise;
  }

  console.log("sdk-host.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

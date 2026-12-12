import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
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
          if (typeof prompt !== "string") {
            return makeProbeQuery({
              accountInfo: { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" },
            });
          }
          turnOptionsSeen.push(options);
          const gen: any = (async function* () {
            yield { type: "system", subtype: "init", session_id: providerCorrelatedId };
            yield { id: "m-1", text: `reply:${prompt}`, session_id: providerCorrelatedId };
            yield { type: "result", session_id: providerCorrelatedId, usage: { input_tokens: 12, output_tokens: 5 }, total_cost_usd: 0.0001 };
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
          if (typeof prompt !== "string") {
            return makeProbeQuery({ accountInfo: { apiKeySource: "user" } });
          }
          deferredTurnOpts.push(options);
          const gen: any = (async function* () {
            yield { type: "result", session_id: "33333333-4444-4555-8666-777777777777" };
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
        query: ({ prompt }: any) => {
          if (typeof prompt === "string") unselectedInferenceCalls++;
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

  console.log("sdk-host.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

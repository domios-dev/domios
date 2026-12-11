import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  MIN_NODE_VERSION,
  PINNED_SDK_VERSION,
  buildScopedSdkEnv,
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

  // 2. Scoped environment preserves HOME, sets CLAUDE_CONFIG_DIR, strips CODETERM_* and conflicting secrets on isolated accounts.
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

  const scopedApi = buildScopedSdkEnv(
    { HOME: "/home/owner", ANTHROPIC_API_KEY: "sk-ant-explicit-key" },
    { configDir: "/isolated/console", isolatedAccount: false, allowInheritedApiKey: true, endpoint: "https://api.anthropic.com" },
  );
  assert.equal(scopedApi.ANTHROPIC_API_KEY, "sk-ant-explicit-key");
  assert.equal(scopedApi.ANTHROPIC_BASE_URL, "https://api.anthropic.com");

  // 3. Independent CLI/SDK/entitlement authority: skipLogin independent of SDK auth; unverified subscriber is blocked.
  const unverifiedSub = evaluateAuthAndEntitlement({
    cliAuth: { status: "authenticated" },
    sdkAuth: { status: "authorized" },
    billingMode: "subscription",
    subscriberApproval: "unverified",
    targetInstallationId: "inst-1",
    targetAccountId: "default",
    accountLabel: "owner@example.test",
  });
  assert.equal(unverifiedSub.skipLogin, true);
  assert.equal(unverifiedSub.entitlement, "blocked_unverified");
  assert.equal(unverifiedSub.allowedForInference, false);
  assert.match(unverifiedSub.recoveryAction ?? "", /blocked pending affirmative Anthropic authorization/i);

  const missingSdk = evaluateAuthAndEntitlement({
    cliAuth: { status: "authenticated" },
    sdkAuth: { status: "missing" },
    billingMode: "api",
    subscriberApproval: "unverified",
    targetInstallationId: "inst-1",
    targetAccountId: "default",
  });
  assert.equal(missingSdk.skipLogin, true);
  assert.equal(missingSdk.allowedForInference, false);

  // 4. Secret redaction never leaks API keys or OAuth tokens.
  const secrets = collectSecrets({ ANTHROPIC_API_KEY: "sk-ant-secret-99999" });
  assert.equal(redactText("Error with sk-ant-secret-99999 inside", secrets), "Error with <redacted> inside");

  // 5. SessionManager fails closed on old Node, missing SDK, and version mismatch (never falls back to raw CLI).
  const oldNodeMgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin },
    nodeVersion: "v16.20.0",
    sdkLoader: async () => ({ module: { query: () => ({}) }, version: PINNED_SDK_VERSION }),
  });
  await assert.rejects(() => oldNodeMgr.handle("initialize"), (err: any) => err.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE);

  const missingSdkMgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  });
  await assert.rejects(() => missingSdkMgr.handle("initialize"), (err: any) => err.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE);

  const mismatchSdkMgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => ({ module: { query: () => ({}) }, version: "0.2.0" }),
  });
  await assert.rejects(() => mismatchSdkMgr.handle("initialize"), (err: any) => err.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE);

  // 6. Unverified subscriber blocks turn/start before sdk.query() is ever called.
  let queryCalled = 0;
  const subMgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner" },
    nodeVersion: "v22.14.0",
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        accountInfo: async () => ({ loggedIn: true, email: "sub@example.test", subscriptionType: "pro", sdkAuthorized: true }),
        query: () => {
          queryCalled++;
          return (async function* () {})();
        },
      },
    }),
  });
  await subMgr.handle("initialize");
  await subMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
  await assert.rejects(
    () => subMgr.handle("turn/start", { prompt: "hello" }),
    (err: any) => err.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED,
  );
  assert.equal(queryCalled, 0);

  // 7. Cross-account / cross-installation / cross-profile resume is strictly refused.
  await assert.rejects(
    () => subMgr.handle("session/resume", { threadId: "t-1", cwd: tmpDir, expectedAccountId: "other-account" }),
    (err: any) => err.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
  );

  // 8. Authorized API key flow runs query, handles permission/question controls, setModel, interrupt, and clean close.
  const emitted: any[] = [];
  let setModelSeen: string | null = null;
  let interruptCalled = false;
  let capturedCanUseTool: any = null;
  const apiMgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
      ANTHROPIC_API_KEY: "sk-ant-valid-test-key",
    },
    nodeVersion: "v22.14.0",
    emit: (msg: any) => emitted.push(msg),
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        accountInfo: async () => ({ loggedIn: true, authMethod: "api_key", sdkAuthorized: true }),
        query: ({ options }: any) => {
          capturedCanUseTool = options.canUseTool;
          const gen = (async function* () {
            const perm = await options.canUseTool("Bash", { command: "echo ok" }, { signal: options.abortController.signal });
            assert.equal(perm.behavior, "allow");
            yield { id: "m-1", text: "Hello from Haiku" };
            yield { type: "result", usage: { input_tokens: 12, output_tokens: 5 }, total_cost_usd: 0.0001 };
          })();
          (gen as any).setModel = async (m: string) => {
            setModelSeen = m;
          };
          (gen as any).interrupt = async () => {
            interruptCalled = true;
          };
          return gen;
        },
      },
    }),
  });
  const initRes = await apiMgr.handle("initialize", { allowInheritedApiKey: true });
  assert.equal(initRes.sdkVersion, PINNED_SDK_VERSION);
  assert.equal(initRes.account.entitlement, "api_key_authorized");
  const started = await apiMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
  const turn = await apiMgr.handle("turn/start", { prompt: "hi", sendId: "send-1" });
  assert.equal(turn.threadId, started.threadId);
  await new Promise((r) => setTimeout(r, 20));
  const permFrame = emitted.find((e) => e.method === "permission/request");
  assert.ok(permFrame);
  assert.ok(capturedCanUseTool);
  await apiMgr.handle("session/setModel", { model: "sonnet" });
  assert.equal(setModelSeen, "sonnet");
  await apiMgr.handle("permission/respond", { requestId: permFrame.params.requestId, decision: { behavior: "allow" } });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(emitted.some((e) => e.method === "item/delta"));
  assert.ok(emitted.some((e) => e.method === "usage/updated"));
  assert.ok(emitted.some((e) => e.method === "turn/completed" && e.params.status === "completed"));
  await apiMgr.handle("session/close");
  assert.equal(apiMgr.pendingControls.size, 0);
  await assert.rejects(() => apiMgr.handle("account/read"), (err: any) => err.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE);
  assert.equal(interruptCalled, false);

  // 9. Bounded JSON-RPC stdio transport rejects malformed JSON and oversized frames without crashing.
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
  assert.equal(parsed[2].result.echoed, "ping");
  input.end();

  console.log("sdk-host.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

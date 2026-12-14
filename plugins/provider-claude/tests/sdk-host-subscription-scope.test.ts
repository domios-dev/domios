import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DIRECT_LOCAL_OWNER_ORIGIN,
  LIMITED_PEER_ORIGIN,
  OWNER_ORIGIN,
  OWNER_SUBSCRIPTION_SCOPE,
  PINNED_SDK_VERSION,
  buildScopedSdkEnv,
  evaluateAuthAndEntitlement,
} from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { runIsolatedRerank } from "../sdk-host/rerank.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-sdk-sub-scope-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\nexit 0\n");
if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);

function makeProbeQuery(accountInfo: Record<string, unknown>) {
  const q: any = (async function* () {})();
  q.initializationResult = async () => ({ commands: [] });
  q.supportedCommands = async () => [];
  q.accountInfo = async () => accountInfo;
  q.close = async () => {};
  return q;
}

const subAccount = {
  email: "owner@example.test",
  subscriptionType: "max",
  tokenSource: "oauth",
  authMethod: "oauth",
};

try {
  // 1. Owner turns run through the official SDK on the CLI's own subscription sign-in, which
  //    keeps HOME intact, and strips ambient API key + OAuth token env overrides.
  {
    const scopedEnv = buildScopedSdkEnv(
      {
        HOME: "/home/owner",
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-should-strip",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-should-strip",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      { selectedBillingMethod: "subscription", isolatedAccount: false },
    );
    assert.equal(scopedEnv.HOME, "/home/owner");
    assert.equal(scopedEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(scopedEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(scopedEnv.DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE, undefined);

    let turnQueries = 0;
    let capturedEnv: Record<string, string> | null = null;
    const manager = new ClaudeSdkSessionManager({
      nodeVersion: "v22.14.0",
      env: {
        HOME: tmpDir,
        PATH: process.env.PATH || "",
        ANTHROPIC_API_KEY: "sk-ant-ambient-leak",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-ambient-leak",
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
        DOMIOS_RUNTIME_ACCOUNT_ID: "default",
        DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      emit: () => {},
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: ({ prompt, options }: any) => {
            if (typeof prompt === "object" && prompt && Symbol.asyncIterator in prompt) {
              // Probe query has empty stream; real turn yields user message + assistant reply.
              const isProbe = options?.persistSession === false;
              if (isProbe) return makeProbeQuery(subAccount);
              turnQueries += 1;
              capturedEnv = options.env;
              const q: any = (async function* () {
                const iter = prompt[Symbol.asyncIterator]();
                const first = await iter.next();
                const { uuid: userUuid, session_id: sessionId } = first.value;
                assert.ok(userUuid && sessionId);
                yield { type: "system", subtype: "init", session_id: sessionId };
                yield { type: "user", session_id: sessionId, uuid: userUuid, message: { role: "user", content: "hello" } };
                yield {
                  type: "assistant",
                  session_id: sessionId,
                  uuid: "a-1",
                  message: { role: "assistant", content: [{ type: "text", text: "Hello from Claude." }] },
                };
                yield { type: "result", subtype: "success", session_id: sessionId, result: "Hello from Claude." };
              })();
              q.close = async () => {};
              q.accountInfo = async () => subAccount;
              return q;
            }
            return makeProbeQuery(subAccount);
          },
        },
      }),
    });

    const init = await manager.initialize({ cwd: tmpDir });
    assert.equal(init.account.billingMode, "subscription");
    assert.equal(init.account.entitlement, "not_required");
    assert.equal(init.account.allowedForInference, true);

    await manager.startSession({ cwd: tmpDir });

    // A turn without a host-stamped owner origin (a Neighbor message) MUST be rejected.
    await assert.rejects(
      () => manager.startTurn({
        prompt: "forged non-owner prompt",
        sendId: "send-non-owner",
        expectedScope: {
          installationId: "inst-local",
          accountId: "default",
          launchProfile: null,
          selectedBillingMethod: "subscription",
          subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
        },
      }),
      /only runs work that comes from its owner/i,
    );
    assert.equal(turnQueries, 0);

    // Mismatched expectedScope MUST fail closed before sdk.query().
    await assert.rejects(
      () => manager.startTurn({
        prompt: "mismatched account",
        sendId: "send-mismatch",
        hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
        expectedScope: {
          installationId: "inst-local",
          accountId: "other-account",
          launchProfile: null,
          selectedBillingMethod: "subscription",
          subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
        },
      }),
      /Turn scope mismatch/i,
    );
    assert.equal(turnQueries, 0);

    // Trusted direct local owner turn succeeds once with scoped env.
    const turn = await manager.startTurn({
      prompt: "hello",
      sendId: "send-owner-1",
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      expectedScope: {
        installationId: "inst-local",
        accountId: "default",
        launchProfile: null,
        selectedBillingMethod: "subscription",
        subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
      },
    });
    assert.equal(turn.status, "completed");
    assert.equal(turnQueries, 1);
    assert.equal(capturedEnv?.HOME, tmpDir);
    assert.equal(capturedEnv?.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedEnv?.CLAUDE_CODE_OAUTH_TOKEN, undefined);

    // Agent messages, briefs, schedules and the owner's machines carry the plain owner origin. A paired
    // machine with fewer rights may use the subscription too.
    for (const [index, hostTurnOrigin] of [OWNER_ORIGIN, LIMITED_PEER_ORIGIN].entries()) {
      const routed = await manager.startTurn({
        prompt: "routed brief",
        sendId: `send-routed-${index}`,
        hostTurnOrigin,
        expectedScope: {
          installationId: "inst-local",
          accountId: "default",
          launchProfile: null,
          selectedBillingMethod: "subscription",
          subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
        },
      });
      assert.equal(routed.status, "completed");
      assert.equal(turnQueries, 2 + index);
    }

    // Compaction is an owner control and needs the same host-stamped origin.
    await assert.rejects(() => manager.compactSession({}), /only runs work that comes from its owner/i);
    assert.equal(turnQueries, 3);

    await manager.close();
  }

  // 2. Conflicting custom ANTHROPIC_BASE_URL or invalid isolated CLAUDE_CONFIG_DIR fails closed.
  {
    const badEndpointManager = new ClaudeSdkSessionManager({
      nodeVersion: "v22.14.0",
      env: {
        HOME: tmpDir,
        ANTHROPIC_BASE_URL: "https://proxy.untrusted.invalid",
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
        DOMIOS_RUNTIME_ACCOUNT_ID: "default",
        DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      emit: () => {},
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: { query: () => makeProbeQuery(subAccount) },
      }),
    });
    const init = await badEndpointManager.initialize({ cwd: tmpDir });
    assert.equal(init.account.allowedForInference, false);
    assert.equal(init.account.entitlement, "blocked_unverified");
    assert.match(String(init.account.recoveryAction), /ANTHROPIC_BASE_URL/i);
    await badEndpointManager.close();

    const missingIsolatedDir = new ClaudeSdkSessionManager({
      nodeVersion: "v22.14.0",
      env: {
        HOME: tmpDir,
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
        DOMIOS_RUNTIME_ACCOUNT_ID: "work",
        DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      emit: () => {},
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: { query: () => makeProbeQuery(subAccount) },
      }),
    });
    const isolatedInit = await missingIsolatedDir.initialize({ cwd: tmpDir });
    assert.equal(isolatedInit.account.allowedForInference, false);
    assert.match(String(isolatedInit.account.recoveryAction), /CLAUDE_CONFIG_DIR/i);
    await missingIsolatedDir.close();
  }

  // 3. Seamless null persisted confirmation on an owner tab reaches sdk.query()
  //    once without synthesizing confirmation, strips secrets via effectiveBillingMethod, and
  //    rejects ambient secret conflicts, ambiguous signals, stale billing drift and tabs outside the owner scope.
  {
    const seamlessEnv = buildScopedSdkEnv(
      {
        HOME: "/home/owner",
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-strip-via-effective",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-strip-via-effective",
      },
      { selectedBillingMethod: null, effectiveBillingMethod: "subscription", isolatedAccount: false },
    );
    assert.equal(seamlessEnv.HOME, "/home/owner");
    assert.equal(seamlessEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(seamlessEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);

    let seamlessTurnQueries = 0;
    let seamlessCapturedEnv: Record<string, string> | null = null;
    const seamlessManager = new ClaudeSdkSessionManager({
      nodeVersion: "v22.14.0",
      env: {
        HOME: tmpDir,
        PATH: process.env.PATH || "",
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
        DOMIOS_RUNTIME_ACCOUNT_ID: "default",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      emit: () => {},
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: ({ prompt, options }: any) => {
            if (options?.persistSession === false) return makeProbeQuery(subAccount);
            seamlessTurnQueries += 1;
            seamlessCapturedEnv = options.env;
            const q: any = (async function* () {
              const iter = prompt[Symbol.asyncIterator]();
              const first = await iter.next();
              const { uuid: userUuid, session_id: sessionId } = first.value;
              assert.ok(userUuid && sessionId);
              yield { type: "system", subtype: "init", session_id: sessionId };
              yield { type: "user", session_id: sessionId, uuid: userUuid, message: { role: "user", content: "hi" } };
              yield {
                type: "assistant",
                session_id: sessionId,
                uuid: "a-seamless",
                message: { role: "assistant", content: [{ type: "text", text: "Seamless reply." }] },
              };
              yield { type: "result", subtype: "success", session_id: sessionId, result: "Seamless reply." };
            })();
            q.close = async () => {};
            q.accountInfo = async () => subAccount;
            return q;
          },
        },
      }),
    });

    const init = await seamlessManager.initialize({ cwd: tmpDir });
    assert.equal(init.account.billingMode, "subscription");
    assert.equal(init.account.confirmedBillingMethod, null);
    assert.equal(init.account.billingConfirmationRequired, false);
    assert.equal(init.account.entitlement, "not_required");
    assert.equal(init.account.allowedForInference, true);

    await seamlessManager.startSession({ cwd: tmpDir });

    // Stale expectedScope billing drift (e.g. host persisted "api" or "subscription") fails closed.
    await assert.rejects(
      () => seamlessManager.startTurn({
        prompt: "stale billing drift",
        sendId: "send-drift",
        hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
        expectedScope: {
          installationId: "inst-local",
          accountId: "default",
          launchProfile: null,
          selectedBillingMethod: "api",
          subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
        },
      }),
      /Turn scope mismatch/i,
    );
    assert.equal(seamlessTurnQueries, 0);

    // Non-owner turn without hostTurnOrigin fails closed.
    await assert.rejects(
      () => seamlessManager.startTurn({
        prompt: "non-owner on seamless",
        sendId: "send-non-owner-seamless",
        expectedScope: {
          installationId: "inst-local",
          accountId: "default",
          launchProfile: null,
          selectedBillingMethod: null,
          subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
        },
      }),
      /only runs work that comes from its owner/i,
    );
    assert.equal(seamlessTurnQueries, 0);

    // Legitimate direct local owner turn reaches sdk.query() once with null persisted billing preserved.
    const seamlessTurn = await seamlessManager.startTurn({
      prompt: "hi",
      sendId: "send-seamless-1",
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      expectedScope: {
        installationId: "inst-local",
        accountId: "default",
        launchProfile: null,
        selectedBillingMethod: null,
        subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
      },
    });
    assert.equal(seamlessTurn.status, "completed");
    assert.equal(seamlessTurnQueries, 1);
    assert.equal(seamlessCapturedEnv?.HOME, tmpDir);
    await seamlessManager.close();

    // Ambient conflicting API key on default account with null persisted confirmation is ambiguous and stays blocked.
    const ambientConflictManager = new ClaudeSdkSessionManager({
      nodeVersion: "v22.14.0",
      env: {
        HOME: tmpDir,
        ANTHROPIC_API_KEY: "sk-ant-ambient-conflict",
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
        DOMIOS_RUNTIME_ACCOUNT_ID: "default",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      emit: () => {},
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: { query: () => makeProbeQuery(subAccount) },
      }),
    });
    const conflictInit = await ambientConflictManager.initialize({ cwd: tmpDir });
    assert.equal(conflictInit.account.confirmedBillingMethod, null);
    assert.equal(conflictInit.account.billingConfirmationRequired, true);
    assert.equal(conflictInit.account.entitlement, "blocked_unverified");
    assert.equal(conflictInit.account.allowedForInference, false);
    await ambientConflictManager.close();

    // Ambiguous billing signals (both API key source and subscriptionType) fail closed.
    const ambiguous = evaluateAuthAndEntitlement({
      cliAuth: { status: "authenticated" },
      sdkAuth: { status: "authorized" },
      billingMode: "subscription",
      selectedBillingMethod: null,
      subscriptionScope: OWNER_SUBSCRIPTION_SCOPE,
      ambiguousBilling: true,
    });
    assert.equal(ambiguous.entitlement, "blocked_unverified");
    assert.equal(ambiguous.allowedForInference, false);

    // A tab outside the owner scope stays blocked whether confirmedBillingMethod is null or subscription.
    for (const selectedBillingMethod of [null, "subscription"]) {
      const outsideScope = evaluateAuthAndEntitlement({
        cliAuth: { status: "authenticated" },
        sdkAuth: { status: "authorized" },
        billingMode: "subscription",
        selectedBillingMethod,
        subscriptionScope: "none",
      });
      assert.equal(outsideScope.entitlement, "blocked_unverified");
      assert.equal(outsideScope.allowedForInference, false);
    }

    for (const { scope, ok } of [
      { scope: OWNER_SUBSCRIPTION_SCOPE, ok: true },
      { scope: "none", ok: false },
    ]) {
      let rerankTurns = 0;
      const rerank = await runIsolatedRerank({
        prompt: "Rank items",
        model: "haiku",
        timeoutMs: 5000,
        nodeVersion: "v22.14.0",
        env: {
          HOME: tmpDir,
          DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
          DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
          DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: scope,
        },
        sdkLoader: async () => ({
          version: PINNED_SDK_VERSION,
          module: {
            query: ({ prompt }: any) => {
              if (typeof prompt !== "string") return makeProbeQuery(subAccount);
              rerankTurns += 1;
              const q: any = (async function* () {
                yield { type: "result", subtype: "success", result: "[1]" };
              })();
              q.close = async () => {};
              return q;
            },
          },
        }),
      });
      assert.equal(rerank.ok, ok);
      assert.equal(rerankTurns, ok ? 1 : 0);
    }
  }

  // 4. Signed-out CLI probe (empty account object, loggedIn=false, or absence sentinels like
  //    apiKeySource:"none"/tokenSource:"none") reports cliAuth="signed_out", while unknown/failed
  //    probes stay cliAuth="unknown" and never grant inference.
  {
    for (const signedOutInfo of [
      {},
      { loggedIn: false },
      { apiKeySource: "none" },
      { tokenSource: "none" },
      { apiKeySource: "none", tokenSource: "none" },
      { apiKeySource: "NONE", tokenSource: "  ", organization: "none", subscriptionType: "none" },
    ]) {
      const signedOutMgr = new ClaudeSdkSessionManager({
        nodeVersion: "v22.14.0",
        env: {
          HOME: tmpDir,
          DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
          DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
          DOMIOS_RUNTIME_ACCOUNT_ID: "default",
          DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
        },
        emit: () => {},
        sdkLoader: async () => ({
          version: PINNED_SDK_VERSION,
          module: { query: () => makeProbeQuery(signedOutInfo) },
        }),
      });
      const init = await signedOutMgr.initialize({ cwd: tmpDir });
      assert.equal(init.account.cliAuth, "signed_out");
      assert.equal(init.account.billingMode, "unknown");
      assert.equal(init.account.skipLogin, false);
      assert.equal(init.account.allowedForInference, false);
      await signedOutMgr.close();
    }

    // Unknown or failed probes must NOT be treated as genuine logouts and must NOT grant inference.
    for (const unknownInfo of [
      null,
      { apiKeySource: "unknown" },
      { tokenSource: "unknown" },
      { loggedIn: true },
    ]) {
      const unknownMgr = new ClaudeSdkSessionManager({
        nodeVersion: "v22.14.0",
        env: {
          HOME: tmpDir,
          DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
          DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
          DOMIOS_RUNTIME_ACCOUNT_ID: "default",
          DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
        },
        emit: () => {},
        sdkLoader: async () => ({
          version: PINNED_SDK_VERSION,
          module: { query: () => makeProbeQuery(unknownInfo) },
        }),
      });
      const init = await unknownMgr.initialize({ cwd: tmpDir });
      assert.equal(init.account.cliAuth, "unknown");
      assert.equal(init.account.billingMode, "unknown");
      assert.equal(init.account.sdkAuth, "missing");
      assert.equal(init.account.allowedForInference, false);
      await unknownMgr.close();
    }

    // Real positive subscription proof accompanied by apiKeySource:"none" stays seamlessly ready.
    const subWithNoneApiKeyMgr = new ClaudeSdkSessionManager({
      nodeVersion: "v22.14.0",
      env: {
        HOME: tmpDir,
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
        DOMIOS_RUNTIME_ACCOUNT_ID: "default",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      emit: () => {},
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: () => makeProbeQuery({
            email: "owner@example.test",
            subscriptionType: "max",
            tokenSource: "oauth",
            apiKeySource: "none",
          }),
        },
      }),
    });
    const positiveInit = await subWithNoneApiKeyMgr.initialize({ cwd: tmpDir });
    assert.equal(positiveInit.account.cliAuth, "authenticated");
    assert.equal(positiveInit.account.sdkAuth, "authorized");
    assert.equal(positiveInit.account.billingMode, "subscription");
    assert.equal(positiveInit.account.confirmedBillingMethod, null);
    assert.equal(positiveInit.account.entitlement, "not_required");
    assert.equal(positiveInit.account.allowedForInference, true);
    await subWithNoneApiKeyMgr.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("sdk-host-subscription-scope.test.ts: all assertions passed");

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, OWNER_SUBSCRIPTION_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { accountAuthEvent } from "../src/runtimeAuth";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-account-choice-"));
const claude = path.join(home, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(claude, "#!/bin/sh\nexit 0\n");
if (process.platform !== "win32") fs.chmodSync(claude, 0o755);

type Account = Record<string, unknown>;
const KEY = "synthetic-key-value-0123456789abcdefghij";
const subscription: Account = { email: "me@example.test", subscriptionType: "max", tokenSource: "claude.ai", apiProvider: "firstParty" };
const keyAccount: Account = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
/** What the SDK reports: an environment key always wins when it is passed on. */
const keyWins = (env: NodeJS.ProcessEnv) => env.ANTHROPIC_API_KEY ? keyAccount : subscription;

function answerKey(answer?: "approved" | "rejected") {
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify(
    answer ? { customApiKeyResponses: { [answer]: [KEY.slice(-20)] } } : {},
  ));
}

async function open(env: Record<string, string>, account: (env: NodeJS.ProcessEnv) => Account | Error) {
  const turns: NodeJS.ProcessEnv[] = [];
  const manager = new ClaudeSdkSessionManager({
    nodeVersion: "v22.14.0",
    env: {
      HOME: home, USERPROFILE: home, DOMIOS_CLAUDE_EXECUTABLE: claude,
      DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE, ...env,
    },
    emit: () => {},
    sdkLoader: async () => ({ version: PINNED_SDK_VERSION, module: { query: ({ prompt, options }: any) => {
      const probe = options.persistSession === false;
      if (!probe) turns.push(options.env);
      const query: any = (async function* () {
        if (probe) return;
        const { value } = await prompt[Symbol.asyncIterator]().next();
        yield { type: "system", subtype: "init", session_id: value.session_id };
        yield { ...value, message: { role: "user", content: "hello" } };
        yield { type: "result", subtype: "success", session_id: value.session_id, result: "ok" };
      })();
      query.initializationResult = async () => ({ commands: [] });
      query.supportedCommands = async () => [];
      query.accountInfo = async () => {
        const result = account(options.env);
        if (result instanceof Error) throw result;
        return result;
      };
      query.close = async () => {};
      return query;
    } } }),
  } as any);
  const { account: state } = await manager.initialize({ cwd: home }) as any;
  await manager.startSession({ cwd: home });
  const send = (origin: string | null = DIRECT_LOCAL_OWNER_ORIGIN) =>
    manager.startTurn({ prompt: "hello", sendId: "send", ...(origin ? { hostTurnOrigin: origin } : {}) });
  return { state, send, turns, close: () => manager.close() };
}

try {
  // A subscription next to a key nobody answered for: ask, and never send on the key meanwhile.
  answerKey();
  const open1 = await open({ ANTHROPIC_API_KEY: KEY }, keyWins);
  assert.equal(open1.state.billingConfirmationRequired, true);
  await assert.rejects(open1.send(), /Choose which one/);
  assert.equal(open1.turns.length, 0);
  await open1.close();

  // A credential the CLI cannot name may be that key, so it asks as well.
  const unnamed = await open({ ANTHROPIC_API_KEY: KEY }, env => env.ANTHROPIC_API_KEY ? { tokenSource: "unknown" } : subscription);
  assert.equal(unnamed.state.billingConfirmationRequired, true);
  await assert.rejects(unnamed.send(), /Choose which one/);
  await unnamed.close();

  // The person's own answer in the CLI, or a remembered one in Domios, settles it without asking.
  for (const [answer, env, paid] of [
    ["approved", {}, true],
    ["rejected", {}, false],
    [undefined, { DOMIOS_RUNTIME_BILLING_METHOD: "api" }, true],
    [undefined, { DOMIOS_RUNTIME_BILLING_METHOD: "subscription" }, false],
  ] as const) {
    answerKey(answer);
    const tab = await open({ ANTHROPIC_API_KEY: KEY, ...env }, keyWins);
    assert.equal(tab.state.billingConfirmationRequired, false);
    await tab.send();
    assert.equal(tab.turns[0].ANTHROPIC_API_KEY, paid ? KEY : undefined);
    await tab.close();
  }

  // A chosen subscription never moves to paid access, whatever the CLI reports now.
  answerKey();
  for (const account of [{ apiKeySource: "apiKeyHelper" }, { apiProvider: "bedrock" }]) {
    const tab = await open({ DOMIOS_RUNTIME_BILLING_METHOD: "subscription" }, () => account);
    await assert.rejects(tab.send(), /separately paid/);
    assert.equal(tab.turns.length, 0);
    await tab.close();
  }

  // Every single sign-in the CLI already uses starts and sends silently, with its environment intact.
  const single: Array<[Record<string, string>, Account, string, string | null]> = [
    [{ ANTHROPIC_API_KEY: KEY }, keyAccount, "api", null],
    [{}, { apiKeySource: "apiKeyHelper" }, "api", null],
    [{}, { apiKeySource: "/login managed key", email: "me@example.test" }, "api", null],
    [{ ANTHROPIC_AUTH_TOKEN: "synthetic", ANTHROPIC_BASE_URL: "https://gateway.example.test" }, { tokenSource: "ANTHROPIC_AUTH_TOKEN" }, "api", null],
    [{ ANTHROPIC_BASE_URL: "https://proxy.example.test" }, subscription, "subscription", null],
    [{ CLAUDE_CODE_OAUTH_TOKEN: "synthetic" }, { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" }, "subscription", null],
    [{ CLAUDE_CODE_USE_BEDROCK: "1" }, { apiProvider: "bedrock" }, "unknown", "bedrock"],
    [{ CLAUDE_CODE_USE_VERTEX: "1" }, { apiProvider: "vertex" }, "unknown", "vertex"],
    [{ CLAUDE_CODE_USE_FOUNDRY: "1" }, { apiProvider: "foundry" }, "unknown", "foundry"],
    [{}, { apiProvider: "gateway" }, "unknown", "gateway"],
    [{}, { tokenSource: "something-new" }, "unknown", null],
  ];
  for (const [env, account, mode, provider] of single) {
    const tab = await open(env, () => account);
    assert.deepEqual([tab.state.allowedForInference, tab.state.billingMode, tab.state.apiProvider], [true, mode, provider]);
    const detail = JSON.parse(accountAuthEvent(tab.state).detail!);
    assert.deepEqual([detail.allowedForInference, detail.apiProvider], [true, provider]);
    await tab.send();
    for (const [name, value] of Object.entries(env)) assert.equal(tab.turns[0][name], value, name);
    // Someone else's message may not spend the owner's access.
    await assert.rejects(tab.send(null), /comes from its owner/);
    assert.equal(tab.turns.length, 1);
    await tab.close();
  }

  // A failed check is neither a sign-out nor permission to send.
  const offline = await open({}, () => new Error("offline"));
  assert.equal(offline.state.cliAuth, "unknown");
  await assert.rejects(offline.send(), /Couldn't check/);
  await offline.close();
  const signedOut = await open({}, () => ({ tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" }));
  assert.equal(signedOut.state.cliAuth, "signed_out");
  await signedOut.close();
  console.log("claude account choice: passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

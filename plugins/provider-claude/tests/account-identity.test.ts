import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildQueryCompatibilityFingerprint, compareQueryFingerprints } from "../sdk-host/controls.mjs";
import { DIRECT_LOCAL_OWNER_ORIGIN, OWNER_SUBSCRIPTION_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { runIsolatedRerank } from "../sdk-host/rerank.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { accountAuthEvent } from "../src/runtimeAuth";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-account-identity-"));
const claude = path.join(home, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(claude, "#!/bin/sh\nexit 0\n");
if (process.platform !== "win32") fs.chmodSync(claude, 0o755);

type Env = Record<string, string | undefined>;
type Account = Record<string, unknown>;
const K1 = "synthetic-first-key-0123456789abcdefghij";
const K2 = "synthetic-other-key-9876543210zyxwvutsrq";
const subscription: Account = { email: "me@example.test", organization: "Home", subscriptionType: "max", tokenSource: "claude.ai" };
const keyAccount: Account = { apiKeySource: "ANTHROPIC_API_KEY" };
const beside = (signIn: Account) => (env: Env) => env.ANTHROPIC_API_KEY ? keyAccount : signIn;

let probes = 0;
const sdk = (account: (env: Env) => Account, turns: Env[]) => async () => ({ version: PINNED_SDK_VERSION, module: { query: ({ prompt, options }: any) => {
  const probe = typeof prompt !== "string" && options.persistSession === false;
  if (probe) probes += 1; else turns.push(options.env);
  const query: any = (async function* () {
    if (probe) return;
    if (typeof prompt === "string") { yield { type: "result", subtype: "success", result: "ranked" }; return; }
    const { value } = await prompt[Symbol.asyncIterator]().next();
    yield { type: "system", subtype: "init", session_id: value.session_id };
    yield { ...value, message: { role: "user", content: "hello" } };
    yield { type: "result", subtype: "success", session_id: value.session_id, result: "ok" };
  })();
  const commands = [{ name: "opaque", description: "Opaque command", argumentHint: "" }];
  query.initializationResult = async () => ({ commands });
  query.supportedCommands = async () => commands;
  query.accountInfo = async () => account(options.env);
  query.close = async () => {};
  return query;
} } });

const baseEnv = {
  HOME: home, USERPROFILE: home, DOMIOS_CLAUDE_EXECUTABLE: claude, DOMIOS_RUNTIME_INSTALLATION_ID: "here",
  DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
};

async function open(env: Record<string, string>, account: (env: Env) => Account) {
  const turns: Env[] = [];
  const manager = new ClaudeSdkSessionManager({
    nodeVersion: "v22.14.0", env: { ...baseEnv, ...env }, emit: () => {}, sdkLoader: sdk(account, turns),
  } as any);
  const { account: state } = await manager.initialize({ cwd: home }) as any;
  await manager.startSession({ cwd: home });
  const send = () => manager.startTurn({ prompt: "hello", sendId: "send", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
  const { commands } = await manager.listCommands();
  return { state, send, turns, commands, read: (params: object) => manager.readAccount(params as any), close: () => manager.close() };
}

const failures: string[] = [];
async function rule(name: string, check: () => unknown) {
  try { await check(); } catch (error) { failures.push(`${name}: ${(error as Error).message.split("\n")[0]}`); }
}
const answerKey = (answers: object = {}) =>
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ customApiKeyResponses: answers }));
const remembered = (method: string, binding: string) =>
  ({ DOMIOS_RUNTIME_BILLING_METHOD: method, DOMIOS_RUNTIME_BILLING_BINDING: binding });

try {
  answerKey();
  await rule("a remembered answer belongs to this account and this key", async () => {
    const asked = await open({ ANTHROPIC_API_KEY: K1 }, beside(subscription));
    assert.equal(asked.state.billingConfirmationRequired, true);
    const paid = remembered("api", asked.state.billingSubject);
    const declined = remembered("subscription", `nokey:${asked.state.declinableKey}`);
    for (const [env, signIn, asks, sendsKey] of [
      [{ ANTHROPIC_API_KEY: K1, ...paid }, subscription, false, true],
      [{ ANTHROPIC_API_KEY: K2, ...paid }, subscription, true, false],
      [{ ANTHROPIC_API_KEY: K1, ...paid }, { ...subscription, email: "other@example.test" }, true, false],
      [{ ANTHROPIC_API_KEY: K1, ...paid }, { ...subscription, organization: "Work" }, true, false],
      [{ ANTHROPIC_API_KEY: K1, ...declined }, subscription, false, false],
      [{ ANTHROPIC_API_KEY: K2, ...declined }, subscription, false, false],
      [{ ANTHROPIC_API_KEY: K1, ...remembered("subscription", "sign-in") }, { ...subscription, email: "other@example.test" }, false, false],
      [{ ANTHROPIC_API_KEY: K1, ...remembered("api", "unbound") }, subscription, true, false],
      [{ ANTHROPIC_API_KEY: K1, ...remembered("api", "sign-in") }, subscription, true, false],
    ] as const) {
      const tab = await open(env as Record<string, string>, beside(signIn));
      assert.equal(tab.state.billingConfirmationRequired, asks, JSON.stringify(signIn));
      if (!asks) {
        await tab.send();
        assert.equal(Boolean(tab.turns[0].ANTHROPIC_API_KEY), sendsKey);
      }
      await tab.close();
    }
    await asked.close();
  });
  await rule("a key rejected in the CLI stays rejected over a remembered answer", async () => {
    const asked = await open({ ANTHROPIC_API_KEY: K1 }, beside(subscription));
    answerKey({ rejected: [K1.slice(-20)] });
    const tab = await open({ ANTHROPIC_API_KEY: K1, ...remembered("api", asked.state.billingSubject) }, beside(subscription));
    assert.equal(tab.state.billingMode, "subscription");
    await tab.send();
    assert.equal(tab.turns[0].ANTHROPIC_API_KEY, undefined);
    answerKey();
  });
  await rule("a declined key is not used after the sign-in is gone", async () => {
    const asked = await open({ ANTHROPIC_API_KEY: K1 }, beside(subscription));
    const tab = await open({ ANTHROPIC_API_KEY: K1, ...remembered("subscription", `nokey:${asked.state.declinableKey}`) }, beside({ loggedIn: false }));
    assert.deepEqual([tab.state.allowedForInference, tab.state.billingMode], [false, "api"]);
    const chosen = await open({ ANTHROPIC_API_KEY: K1, ...remembered("api", tab.state.billingSubject) }, beside({ loggedIn: false }));
    assert.equal(chosen.state.allowedForInference, true, "one answer is enough");
  });
  await rule("a subscription choice holds for every account and never turns into separately paid access", async () => {
    for (const account of [{ ...subscription, email: "other@example.test" }, { ...subscription, organization: "Work" }]) {
      const tab = await open(remembered("subscription", "sign-in"), () => account);
      assert.equal(tab.state.allowedForInference, true);
    }
    for (const account of [{ apiProvider: "bedrock" }, { apiProvider: "vertex" }, { apiKeySource: "apiKeyHelper" }]) {
      const tab = await open(remembered("subscription", "sign-in"), () => account);
      assert.deepEqual([tab.state.allowedForInference, tab.state.confirmedBillingMethod], [false, "subscription"], JSON.stringify(account));
      const chosen = await open(remembered("api", tab.state.billingSubject), () => account);
      assert.equal(chosen.state.allowedForInference, true, "one answer is enough");
    }
  });
  await rule("Console or organization sign-in beside an unanswered key is asked", async () => {
    for (const [signIn, mode] of [[{ apiKeySource: "/login managed key", email: "me@example.test" }, "api"], [{ tokenSource: "sso", email: "me@example.test" }, "sso"]] as const) {
      const tab = await open({ ANTHROPIC_API_KEY: K1 }, beside(signIn));
      assert.equal(tab.state.billingConfirmationRequired, true, mode);
      assert.equal(tab.state.signInBillingMode, mode);
      const kept = await open({ ANTHROPIC_API_KEY: K1, ...remembered(mode, `nokey:${tab.state.declinableKey}`) }, beside(signIn));
      await kept.send();
      assert.equal(kept.turns[0].ANTHROPIC_API_KEY, undefined);
    }
  });
  await rule("a token or a helper beside a subscription follows the CLI without a question", async () => {
    for (const [env, account] of [
      [{ ANTHROPIC_AUTH_TOKEN: "synthetic-token", ANTHROPIC_API_KEY: K1 }, { tokenSource: "ANTHROPIC_AUTH_TOKEN" }],
      [{}, { apiKeySource: "apiKeyHelper" }],
    ] as const) {
      const tab = await open(env as any, () => account);
      assert.deepEqual([tab.state.billingConfirmationRequired, tab.state.allowedForInference], [false, true]);
    }
  });
  await rule("identity tells organizations, gateway users, keys and endpoints apart, without the secret", async () => {
    const id = async (env: Record<string, string>, account: Account) => {
      const { state } = await open(env, () => account);
      const { accountLabel, organization, credentialFingerprint, apiProvider } = JSON.parse(accountAuthEvent(state).detail!);
      const text = JSON.stringify([accountLabel, organization, credentialFingerprint, apiProvider]);
      for (const value of Object.values(env)) assert(!JSON.stringify(state).includes(value) && !text.includes(value.slice(-20)), "no secret leaves the host");
      return text;
    };
    const seen = [
      await id({}, subscription),
      await id({}, { ...subscription, organization: "Work" }),
      await id({}, { apiProvider: "gateway", email: "a@example.test" }),
      await id({}, { apiProvider: "gateway", email: "b@example.test" }),
      await id({ ANTHROPIC_API_KEY: K1 }, keyAccount),
      await id({ ANTHROPIC_API_KEY: K2 }, keyAccount),
      await id({ ANTHROPIC_BASE_URL: "https://one.example.test/opaque" }, subscription),
      await id({ ANTHROPIC_BASE_URL: "https://two.example.test/opaque" }, subscription),
    ];
    assert.equal(new Set(seen).size, seen.length);
    assert.equal(await id({ ANTHROPIC_API_KEY: K1 }, keyAccount), seen[4]);
  });
  await rule("a warm query never serves another cloud, organization or key", () => {
    const of = (auth: object) => buildQueryCompatibilityFingerprint({ session: null, auth, launchScope: {}, scopedEnv: {} } as any);
    const live = { billingMode: "unknown", apiProvider: "bedrock", organization: "Home", credentialFingerprint: "one" };
    assert.equal(compareQueryFingerprints(of(live), of({ ...live })).ok, true);
    for (const changed of [{ apiProvider: "vertex" }, { organization: "Work" }, { credentialFingerprint: "two" }]) {
      assert.equal(compareQueryFingerprints(of(live), of({ ...live, ...changed })).ok, false, JSON.stringify(changed));
    }
  });
  await rule("ranking runs only on the access that was confirmed", async () => {
    for (const [method, account, allowed] of [
      ["api", subscription, false], ["api", { apiProvider: "bedrock" }, false], ["sso", subscription, false],
      ["subscription", { apiProvider: "vertex" }, false], ["subscription", subscription, true],
    ] as const) {
      const turns: Env[] = [];
      const result = await runIsolatedRerank({
        prompt: "rank", nodeVersion: "v22.14.0", sdkLoader: sdk(() => account, turns),
        env: { ...baseEnv, ...remembered(method, "sign-in") },
      } as any);
      assert.deepEqual([result.ok, turns.length], [allowed, Number(allowed)], `${method} ${JSON.stringify(account)}`);
    }
  });
  await rule("ranking sends text to a custom address only when the chats were confirmed on it", async () => {
    const address = { ANTHROPIC_BASE_URL: "https://one.example.test/opaque" };
    const account = { apiKeySource: "/login managed key", email: "me@example.test" };
    const chat = await open(address, () => account);
    for (const [method, binding, allowed] of [["subscription", "sign-in", false], ["api", "sign-in", false], ["api", chat.state.billingSubject, true]] as const) {
      const turns: Env[] = [];
      const result = await runIsolatedRerank({
        prompt: "rank", nodeVersion: "v22.14.0", sdkLoader: sdk(() => account, turns),
        env: { ...baseEnv, ...address, ...remembered(method, binding) },
      } as any);
      assert.deepEqual([result.ok, turns.length], [allowed, Number(allowed)], `${method} ${binding}`);
    }
  });
  await rule("tabs that start together share one account check, and a failed one stays a failed check", async () => {
    const first = await open({ ANTHROPIC_API_KEY: K1 }, beside(subscription));
    const detail = JSON.parse(accountAuthEvent(first.state).detail!);
    const share = (shared: object, env: Record<string, string> = { ANTHROPIC_API_KEY: K1 }) =>
      open({ ...env, DOMIOS_RUNTIME_ACCOUNT_CHECK: JSON.stringify(shared) }, () => ({ email: "own@example.test", subscriptionType: "max" }));
    probes = 0;
    const second = await share(detail);
    assert.equal(probes, 0, "the others start no process of their own");
    assert.equal(second.commands.length, 1);
    assert.deepEqual(second.commands, first.commands);
    assert.deepEqual({ ...second.state, recoveryAction: null }, { ...first.state, recoveryAction: null });
    const otherKey = await share(detail, { ANTHROPIC_API_KEY: K2 });
    assert.equal(otherKey.state.accountLabel, "own@example.test", "another key is checked for itself");
    for (const env of [{ ANTHROPIC_BASE_URL: "https://one.example.test/opaque" }, { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-token" },
      { CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_VERTEX: "1" }, { CLAUDE_CODE_USE_FOUNDRY: "1" }]) {
      const other = await share(detail, { ANTHROPIC_API_KEY: K1, ...env });
      assert.equal(other.state.accountLabel, "own@example.test", Object.keys(env)[0]);
    }
    const failed = await share({ failed: true });
    assert.deepEqual([failed.state.cliAuth, failed.state.allowedForInference], ["unknown", false]);
  });
  await rule("a check that reaches nothing leaves a working account in place only when asked to", async () => {
    let reachable = true;
    const tab = await open({}, () => { if (!reachable) throw new Error("offline"); return subscription; });
    reachable = false;
    for (const sharedCheck of [undefined, { failed: true }]) {
      assert.equal((await tab.read({ keepOnFailure: true, sharedCheck })).allowedForInference, true);
    }
    assert.equal((await tab.read({})).cliAuth, "unknown");
    assert.equal((await tab.read({ keepOnFailure: true })).cliAuth, "unknown", "an account that did not work is not brought back");
  });
  if (failures.length) { console.error(failures.join("\n")); process.exitCode = 1; } else console.log("claude account identity: passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

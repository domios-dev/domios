import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACCOUNT_SECRET_ENVS, classifyAccountProbe, normalizeBillingMethod } from "./environment.mjs";

const API_KEY_ENV = "ANTHROPIC_API_KEY";
const AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";
const SETUP_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
const BASE_URL_ENV = "ANTHROPIC_BASE_URL";
const PAID_ENVS = [API_KEY_ENV, "CLAUDE_API_KEY", AUTH_TOKEN_ENV];
const STORED_KEY_TAIL = 20;
const DECIDING_ENV = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CONFIG_DIR$|AWS_|CLOUD_ML_|GOOGLE_|VERTEX_|AZURE_)/;
/** The answer travels to a starting process in its environment, which Windows limits. */
const MAX_SHARED_CHARS = 20_000;
const MAX_SHORT_COMMANDS = 150;

/** An answer given by signing in inside Domios, not yet tied to an account. */
const SIGN_IN_BINDING = "sign-in";
/** An answer that keeps the sign-in and leaves this exact key unused. */
const DECLINED_PREFIX = "nokey:";

function envValue(env, name) {
  for (const [key, value] of Object.entries(env || {})) {
    if (key.toUpperCase() === name && typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function homeDir(env) {
  return envValue(env, process.platform === "win32" ? "USERPROFILE" : "HOME") || os.homedir();
}

function readJson(fsPort, file) {
  try {
    return JSON.parse(fsPort.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Claude Code asks once, in a terminal, whether an API key from the environment may be used and keeps
 * the answer by key tail. The SDK never asks and always uses the key, so the answer is read here.
 */
export function readKeyAnswer({ env = {}, configDir = null, fsPort = fs } = {}) {
  const key = envValue(env, API_KEY_ENV);
  if (!key) return null;
  const answers = readJson(fsPort, path.join(configDir || homeDir(env), ".claude.json"))?.customApiKeyResponses;
  const tail = key.slice(-STORED_KEY_TAIL);
  if (Array.isArray(answers?.rejected) && answers.rejected.includes(tail)) return "rejected";
  if (Array.isArray(answers?.approved) && answers.approved.includes(tail)) return "approved";
  return null;
}

/** One-way and tied to this installation, so it can be stored and compared but never reversed. */
function fingerprint(scope, parts) {
  if (parts.every((part) => !part)) return null;
  return createHmac("sha256", `domios-account:${scope.installationId || ""}`)
    .update(JSON.stringify(parts.map((part) => part || "")))
    .digest("hex")
    .slice(0, 32);
}

function keysFingerprint(env, scope) {
  return scope.isolatedAccount ? null : fingerprint(scope, PAID_ENVS.map((name) => envValue(env, name)));
}

/** Tells apart access the CLI reports without a name: raw keys, setup tokens and custom endpoints. */
function credentialFingerprint({ env, scope, fsPort, info, useSubscription }) {
  const settings = readJson(fsPort, path.join(scope.configDir || path.join(homeDir(env), ".claude"), "settings.json"))?.env;
  const effective = { ...env, ...(settings && typeof settings === "object" ? settings : {}) };
  const { billingMode, accountLabel } = classifyAccountProbe(info, true);
  const source = [info?.apiKeySource, info?.tokenSource].map((field) => String(field ?? "").trim().toUpperCase());
  let secret = null;
  if (!accountLabel) {
    const named = [API_KEY_ENV, AUTH_TOKEN_ENV, SETUP_TOKEN_ENV].find((name) => source.includes(name));
    if (named) secret = envValue(effective, named);
    else if (billingMode === "unknown" && !useSubscription) secret = envValue(effective, AUTH_TOKEN_ENV) || envValue(effective, API_KEY_ENV);
  }
  return fingerprint(scope, [secret, envValue(effective, BASE_URL_ENV)]);
}

/**
 * Follows the sign-in the installed CLI would use. Only a sign-in next to an API key the person never
 * answered for stays open, because using that key would start costing money unasked.
 */
export async function resolveAccountChoice({ env, scope, fsPort = fs, probe, signal }) {
  const checkAccount = async (useSubscription) => {
    signal?.throwIfAborted();
    const info = await probe(useSubscription);
    signal?.throwIfAborted();
    return info;
  };
  const declinableKey = keysFingerprint(env, scope);
  const selected = normalizeBillingMethod(scope.selectedBillingMethod);
  const binding = scope.billingBinding || SIGN_IN_BINDING;
  const askable = !scope.isolatedAccount && envValue(env, API_KEY_ENV) !== null && envValue(env, AUTH_TOKEN_ENV) === null;
  const answer = askable ? readKeyAnswer({ env, configDir: scope.configDir, fsPort }) : null;
  // A subscription choice covers every account of this person and leaves every key unused.
  const keepsSignIn = selected === "subscription"
    || (Boolean(selected) && declinableKey !== null && binding === `${DECLINED_PREFIX}${declinableKey}`);
  const declined = answer === "rejected" || keepsSignIn;

  const settle = (info, signIn, useSubscription, choiceRequired = false) => {
    const account = classifyAccountProbe(info, Boolean(info));
    const behind = classifyAccountProbe(signIn, Boolean(signIn));
    // Without a subject an answer can only mean "leave the key unused", so it cannot start using it.
    const billingSubject = signIn && !(useSubscription && declinableKey)
      ? fingerprint(scope, [declinableKey, envValue(env, BASE_URL_ENV), behind.apiProvider, behind.accountLabel, behind.organization, "subject"])
      : null;
    const applies = keepsSignIn || binding === billingSubject
      || (binding === SIGN_IN_BINDING && declinableKey === null);
    return {
      info,
      useSubscription,
      choiceRequired,
      ...account,
      selectedBillingMethod: applies ? selected : null,
      billingSubject,
      declinableKey,
      signInBillingMode: choiceRequired ? (behind.billingMode === "unknown" ? "subscription" : behind.billingMode) : null,
      credentialFingerprint: info ? credentialFingerprint({ env, scope, fsPort, info, useSubscription }) : null,
    };
  };

  if (declined) {
    const info = await checkAccount(true);
    if (selected === "subscription" && answer !== "rejected" && declinableKey
      && classifyAccountProbe(info, Boolean(info)).cliStatus === "signed_out") {
      const paid = await checkAccount(false);
      // Only the key is left. The choice stays with the subscription, so this asks and uses nothing.
      if (paid && classifyAccountProbe(paid, true).billingMode !== "unknown") return settle(paid, askable ? info : paid, false);
    }
    return settle(info, info, true);
  }
  if (!askable) {
    const info = await checkAccount(false);
    return settle(info, info, false);
  }
  const signIn = await checkAccount(true);
  const info = signIn ? await checkAccount(false) : null;
  if (!info) return settle(null, null, false);
  const settled = settle(info, signIn, false);
  const source = String(info.apiKeySource ?? "").trim().toUpperCase();
  const usesEnvironmentKey = settled.billingMode !== "subscription" && !settled.apiProvider
    && String(info.tokenSource ?? "").trim().toUpperCase() !== "APIKEYHELPER"
    && ["", "UNKNOWN", API_KEY_ENV].includes(source);
  if (answer === "approved" || settled.selectedBillingMethod || !usesEnvironmentKey) return settled;
  // A key set in Claude's own settings is still reported here; that is not another sign-in.
  const signedIn = classifyAccountProbe(signIn, true).cliStatus === "authenticated"
    && String(signIn.apiKeySource ?? "").trim().toUpperCase() !== API_KEY_ENV;
  return signedIn ? settle(info, signIn, false, true) : settled;
}

/** Everything in the environment that decides which account, cloud or address a process uses. */
function accessEnvironment(env, scope) {
  const deciding = Object.entries(env)
    .map(([name, value]) => [name.toUpperCase(), value])
    .filter(([name, value]) => value && (DECIDING_ENV.test(name) || ACCOUNT_SECRET_ENVS.includes(name)))
    .sort(([left], [right]) => (left < right ? -1 : 1));
  return fingerprint(scope, [homeDir(env), scope.configDir, scope.endpoint, String(Boolean(scope.isolatedAccount)),
    scope.selectedBillingMethod, scope.billingBinding, scope.subscriptionScope, JSON.stringify(deciding)]);
}

/** What other tabs of the same account need besides the account itself to start without a process. */
export function sharedCheckFields(env, scope, commands) {
  const whole = { environment: accessEnvironment(env, scope), commands };
  return JSON.stringify(whole).length <= MAX_SHARED_CHARS ? whole
    : { ...whole, commands: commands.slice(0, MAX_SHORT_COMMANDS).map(({ name }) => ({ name, description: "" })) };
}

/**
 * Takes over the answer of a check another tab of the same account just finished. `undefined` means
 * this process has other credentials and must check for itself; `null` means that check failed.
 */
export function adoptSharedCheck({ env, scope, shared }) {
  if (!shared || typeof shared !== "object") return undefined;
  if (shared.failed === true) return null;
  if (shared.shared?.environment !== accessEnvironment(env, scope)) return undefined;
  const declinableKey = shared.declinableKey ?? null;
  return {
    info: null,
    useSubscription: declinableKey !== null && !shared.billingSubject,
    choiceRequired: shared.billingConfirmationRequired === true,
    billingMode: shared.billingMode ?? "unknown",
    apiProvider: shared.apiProvider ?? null,
    accountLabel: shared.accountLabel ?? null,
    organization: shared.organization ?? null,
    cliStatus: shared.cliAuth,
    sdkStatus: shared.sdkAuth,
    selectedBillingMethod: normalizeBillingMethod(shared.confirmedBillingMethod),
    billingSubject: shared.billingSubject ?? null,
    declinableKey,
    signInBillingMode: shared.signInBillingMode ?? null,
    credentialFingerprint: shared.credentialFingerprint ?? null,
    commands: Array.isArray(shared.shared.commands) ? shared.shared.commands : [],
  };
}

/** The check another tab finished while this process was about to start. */
export function sharedCheckFromEnv(env) {
  try {
    return JSON.parse(env.DOMIOS_RUNTIME_ACCOUNT_CHECK);
  } catch {
    return null;
  }
}

/** The account as the host reports it, without anything that could reveal a credential. */
export function accountIdentityFields(choice) {
  return {
    organization: choice?.organization ?? null,
    credentialFingerprint: choice?.credentialFingerprint ?? null,
    billingSubject: choice?.billingSubject ?? null,
    declinableKey: choice?.declinableKey ?? null,
    signInBillingMode: choice?.signInBillingMode ?? null,
  };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MIN_NODE_VERSION,
  PINNED_SDK_PACKAGE,
  PINNED_SDK_VERSION,
  buildScopedSdkEnv,
  classifyAccountProbe,
  evaluateAuthAndEntitlement,
  meetsMinVersion,
  normalizeBillingMethod,
  normalizeSubscriptionScope,
  claudeExecutable,
  validateExecutablePath,
  validateScopedConfigDir,
} from "./environment.mjs";
import { collectSecrets, redactText } from "./protocol.mjs";
import { resolveAccountChoice } from "./accountChoice.mjs";
import { defaultSdkLoader } from "./runtimeResolution.mjs";
import { validateRequestedModel } from "./controls.mjs";

const MAX_STDIN_BYTES = 256 * 1024;
const MIN_TIMEOUT_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;

function emptyPromptStream(signal) {
  return {
    async *[Symbol.asyncIterator]() {
      if (signal?.aborted) return;
      await new Promise((resolve) => {
        if (!signal) {
          resolve();
          return;
        }
        signal.addEventListener("abort", resolve, { once: true });
      });
    },
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function isolatedSdkOptions({ cwd, executablePath, env, abortController, model = undefined }) {
  return {
    cwd,
    ...(model ? { model } : {}),
    persistSession: false,
    tools: [],
    permissionMode: "dontAsk",
    settings: { disableAllHooks: true },
    settingsDelivery: "argv",
    strictMcpConfig: true,
    mcpServers: {},
    settingSources: [],
    extraArgs: { "disable-slash-commands": null },
    maxTurns: 1,
    ...claudeExecutable(executablePath),
    env,
    abortController,
    canUseTool: async () => ({
      behavior: "deny",
      message: "Tools are disabled for isolated memory reranking",
    }),
  };
}

async function probeAccount(sdk, { cwd, executablePath, env, timeoutMs }) {
  const controller = new AbortController();
  const handle = sdk.query({
    prompt: emptyPromptStream(controller.signal),
    options: isolatedSdkOptions({ cwd, executablePath, env, abortController: controller }),
  });
  try {
    if (typeof handle?.accountInfo === "function") {
      return await withTimeout(handle.accountInfo(), Math.min(timeoutMs, PROBE_TIMEOUT_MS), "Query.accountInfo");
    }
    return null;
  } finally {
    controller.abort();
    if (typeof handle?.close === "function") {
      try {
        await handle.close();
      } catch {
        // Bounded teardown ignores close errors.
      }
    }
  }
}

function extractAssistantText(msg) {
  const content = msg?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

export async function runIsolatedRerank({
  prompt,
  model = "haiku",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  nodeVersion = process.version,
  fsPort = fs,
  sdkLoader = null,
} = {}) {
  const secrets = collectSecrets(env);
  const fail = (error, extra = {}) => ({
    ok: false,
    error: redactText(String(error || "Isolated Claude SDK rerank failed"), secrets),
    ...extra,
  });

  if (typeof prompt !== "string" || !prompt.trim()) {
    return fail("Rerank prompt is empty");
  }
  if (!meetsMinVersion(nodeVersion, MIN_NODE_VERSION)) {
    return fail(`Node ${nodeVersion} does not satisfy minimum required >= ${MIN_NODE_VERSION}`);
  }

  const expectedPackage = env.DOMIOS_SDK_PACKAGE || PINNED_SDK_PACKAGE;
  const expectedVersion = env.DOMIOS_SDK_PINNED_VERSION || PINNED_SDK_VERSION;
  const execCheck = validateExecutablePath(env.DOMIOS_CLAUDE_EXECUTABLE || "", fsPort);
  if (!execCheck.ok) {
    return fail(execCheck.reason);
  }

  const checkedModel = validateRequestedModel(model || "haiku");
  if (!checkedModel.ok) {
    return fail(checkedModel.reason);
  }

  const loader = sdkLoader || defaultSdkLoader(expectedPackage, {
    expectedVersion,
    minNodeVersion: MIN_NODE_VERSION,
    fsPort,
  });
  let loaded;
  try {
    loaded = await loader();
  } catch (error) {
    const detail = error instanceof Error && error.message
      ? error.message
      : `Pinned SDK ${expectedPackage}@${expectedVersion} is unavailable`;
    return fail(`${detail}; raw CLI fallback is forbidden`);
  }
  const sdk = loaded?.module;
  const sdkVer = loaded?.version;
  if (!sdk || typeof sdk.query !== "function") {
    return fail(`Loaded ${expectedPackage} does not expose query()`);
  }
  if (sdkVer && expectedVersion && sdkVer !== expectedVersion) {
    return fail(`SDK version mismatch: expected ${expectedVersion}, found ${sdkVer}`);
  }

  const accountId = env.DOMIOS_RUNTIME_ACCOUNT_ID || "default";
  const installationId = env.DOMIOS_RUNTIME_INSTALLATION_ID || null;
  const configDir = env.CLAUDE_CONFIG_DIR || null;
  const endpoint = env.ANTHROPIC_BASE_URL || null;
  const selectedBillingMethod = normalizeBillingMethod(env.DOMIOS_RUNTIME_BILLING_METHOD);
  const subscriptionScope = normalizeSubscriptionScope(env.DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE);
  const configDirCheck = validateScopedConfigDir(configDir, accountId !== "default");

  const scope = {
    installationId,
    accountId,
    configDir,
    endpoint,
    isolatedAccount: accountId !== "default",
    allowInheritedApiKey: false,
    selectedBillingMethod,
    billingBinding: env.DOMIOS_RUNTIME_BILLING_BINDING || null,
    // Background ranking never spends on a key nobody confirmed.
    useSubscription: selectedBillingMethod !== "api",
    preserveTabIdentity: false,
  };
  const scopedEnv = buildScopedSdkEnv(env, scope);
  const isolatedCwd = os.tmpdir();
  const boundedTimeout = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS),
  );

  let choice = null;
  try {
    choice = await resolveAccountChoice({
      env,
      scope,
      fsPort,
      probe: (useSubscription) => probeAccount(sdk, {
        cwd: isolatedCwd,
        executablePath: execCheck.path,
        env: buildScopedSdkEnv(env, { ...scope, useSubscription: useSubscription || scope.useSubscription }),
        timeoutMs: boundedTimeout,
      }),
    });
  } catch {
    choice = null;
  }

  const {
    billingMode,
    apiProvider,
    accountLabel,
    cliStatus,
    sdkStatus,
  } = choice ?? classifyAccountProbe(null, false);

  const auth = evaluateAuthAndEntitlement({
    cliAuth: { status: cliStatus },
    sdkAuth: { status: sdkStatus },
    billingMode,
    apiProvider,
    selectedBillingMethod: choice?.selectedBillingMethod ?? null,
    subscriptionScope,
    configDirConflict: configDirCheck.ok ? null : configDirCheck.reason,
    targetInstallationId: installationId,
    targetAccountId: accountId,
    accountLabel,
  });

  // Ranking runs without asking anyone, so only the exact access the owner confirmed may serve it.
  const confirmed = apiProvider
    ? null
    : billingMode === "subscription" ? selectedBillingMethod ?? "subscription" : choice?.selectedBillingMethod;
  // Text goes to a custom address only when the person's chats were confirmed on that same address.
  const trustedAddress = endpoint === null || (choice?.billingSubject ?? null) === scope.billingBinding;
  if (!auth.allowedForInference || confirmed !== billingMode || !trustedAddress) {
    return fail(
      auth.recoveryAction || "Isolated Claude SDK rerank blocked until billing and entitlement authority are verified",
      { billingMode: auth.billingMode, entitlement: auth.entitlement },
    );
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, boundedTimeout);

  let handle = null;
  let resultText = "";
  let fallbackAssistantText = "";
  let sawResult = false;
  let resultError = null;
  let modelUsage = null;
  try {
    handle = sdk.query({
      prompt,
      options: isolatedSdkOptions({
        cwd: isolatedCwd,
        executablePath: execCheck.path,
        env: scopedEnv,
        abortController: controller,
        model: checkedModel.model,
      }),
    });
    for await (const msg of handle) {
      if (timedOut) break;
      if (!msg || typeof msg !== "object") continue;
      if (msg.type === "assistant") {
        const text = extractAssistantText(msg);
        if (text) fallbackAssistantText = text;
      } else if (msg.type === "result") {
        sawResult = true;
        if (msg.modelUsage && typeof msg.modelUsage === "object") {
          modelUsage = msg.modelUsage;
        }
        if (msg.is_error === true || (typeof msg.subtype === "string" && msg.subtype.startsWith("error"))) {
          resultError = typeof msg.result === "string" && msg.result.trim()
            ? msg.result.trim()
            : (Array.isArray(msg.errors) && typeof msg.errors[0] === "string"
                ? msg.errors[0]
                : "Claude SDK rerank returned an error result");
        } else if (typeof msg.result === "string") {
          resultText = msg.result;
        }
        break;
      }
    }
  } catch (error) {
    if (timedOut) {
      return fail(`Isolated Claude SDK rerank timed out after ${boundedTimeout}ms`, { billingMode });
    }
    return fail(error instanceof Error ? error.message : String(error), { billingMode });
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (typeof handle?.close === "function") {
      try {
        await handle.close();
      } catch {
        // Bounded teardown ignores close errors.
      }
    }
  }

  if (timedOut) {
    return fail(`Isolated Claude SDK rerank timed out after ${boundedTimeout}ms`, { billingMode });
  }
  if (resultError) {
    return fail(resultError, { billingMode });
  }
  const finalText = (resultText || fallbackAssistantText).trim();
  if (!sawResult || !finalText) {
    return fail("Isolated Claude SDK rerank ended without a valid result", { billingMode });
  }
  return {
    ok: true,
    text: redactText(finalText, secrets),
    billingMode,
    ...(modelUsage ? { modelUsage } : {}),
  };
}

async function readBoundedStdin(stream = process.stdin) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      throw new Error("Rerank request exceeds input byte limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  try {
    const raw = await readBoundedStdin();
    const payload = JSON.parse(raw);
    const result = await runIsolatedRerank({
      prompt: payload?.prompt,
      model: payload?.model,
      timeoutMs: payload?.timeoutMs,
      env: process.env,
      nodeVersion: process.version,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    const secrets = collectSecrets(process.env);
    const message = redactText(error instanceof Error ? error.message : String(error), secrets);
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exit(1);
  }
}

const isEntrypoint = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main();
}

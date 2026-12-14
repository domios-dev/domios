import fs from "node:fs";
import path from "node:path";

export const PINNED_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const PINNED_SDK_VERSION = "0.3.321";
export const MIN_NODE_VERSION = "18.14.0";

const DISALLOWED_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "cmd",
  "powershell",
  "pwsh",
]);

const API_KEY_BILLING_ENVS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
];

const CONFLICTING_SECRET_ENVS = [
  ...API_KEY_BILLING_ENVS,
  "CLAUDE_CODE_OAUTH_TOKEN",
];

const EXCLUDED_RUNTIME_ENVS = [
  "CLAUDECODE",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODETERM_CLAUDE_PROCESS_REGISTRY_DIR",
  "FORCE_CODE_TERMINAL",
];

// Host-composed tab/task identity vars needed by interactive agents calling `domios` CLI.
// Isolated probes and one-shot rerankers never opt into `preserveTabIdentity`.
const INTERACTIVE_TAB_IDENTITY_ENVS = new Set([
  "CODETERM_TAB_ID",
  "CODETERM_PLAN_ID",
  "CODETERM_TASK_ID",
  "CODETERM_ATTEMPT_ID",
  "CODETERM_ROLE",
  "CODETERM_TEAM_ID",
  "CODETERM_PARENT_TAB_ID",
  "CODETERM_WORKER_ID",
  "CODETERM_SESSION_BINDING_NONCE",
  "CODETERM_SHELL_NONCE",
  "CODETERM_API_URL",
  "CODETERM_API_PORT",
  "CODETERM_API_TOKEN",
  "CODETERM_LAUNCH_FILE",
  "CODETERM_SOCKET_PATH",
  "CODETERM_PAD_DIR",
  "CODETERM_LANE_BASE",
  "CODETERM_CLI_PATH",
  "CODETERM_RUNTIME_AGENT",
  "CODETERM_CLI_EXCEPTION_SCOPE",
  "CODETERM_VERSION",
]);

export function normalizeBillingMethod(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return null;
  if (["subscription", "claudeai", "claude.ai", "oauth", "pro", "max", "team"].includes(value)) {
    return "subscription";
  }
  if (["console", "api", "api_key", "apikey"].includes(value)) {
    return "api";
  }
  if (["sso", "enterprise_sso"].includes(value)) {
    return "sso";
  }
  return null;
}

export function parseSemver(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(raw ?? "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function meetsMinVersion(actualRaw, minRaw) {
  const actual = parseSemver(actualRaw);
  const min = parseSemver(minRaw);
  if (!actual || !min) return false;
  for (let i = 0; i < 3; i++) {
    if (actual[i] > min[i]) return true;
    if (actual[i] < min[i]) return false;
  }
  return true;
}

// Node.js started .cmd files itself until a security fix in these versions; a launcher worked there as it is.
const NODE_WITH_BATCH_FIX = { 18: "18.20.2", 20: "20.12.2", 21: "21.7.3" };

function startsBatchFiles(nodeVersion) {
  const [major] = parseSemver(nodeVersion) ?? [];
  if (major === undefined || major > 21) return false;
  const fixed = NODE_WITH_BATCH_FIX[major];
  return !fixed || !meetsMinVersion(nodeVersion, fixed);
}

// Only a program that gets exactly the launcher's arguments is the agent itself, not a version manager.
// The SDK runs only .js and .mjs as scripts, so a .cjs target could not start.
const LAUNCHER_TARGET = /"%(?:~dp0|dp0%)[\\/]*([^"%:]+\.(?:exe|m?js))"[ \t]+%\*/gi;
const BATCH_COMMENT = /^[\s@]*(?:rem\b|::).*$/gim;

function isShell(file) {
  return DISALLOWED_SHELLS.has(path.basename(file).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, ""));
}

// npm installs Claude on Windows as a .cmd launcher, which Node cannot start without a shell: use what it
// runs, but only a program that is really below the launcher's own folder.
function launcherTarget(launcher, fsPort) {
  const text = String(fsPort.readFileSync(launcher, "utf8")).slice(0, 8192).replace(BATCH_COMMENT, "");
  for (const [, relative] of text.matchAll(LAUNCHER_TARGET)) {
    const parts = relative.split(/[\\/]+/);
    if (parts.includes("..")) continue;
    const target = path.join(path.dirname(launcher), ...parts);
    if (path.basename(target).toLowerCase() === "node.exe" || isShell(target)) continue;
    try {
      const real = fsPort.realpathSync(target);
      const inside = path.relative(fsPort.realpathSync(path.dirname(launcher)), real);
      if (inside.split(path.sep)[0] === ".." || path.isAbsolute(inside) || isShell(real)) continue;
      if (fsPort.statSync(real).isFile()) return target;
    } catch {
      // Try the launcher's next candidate.
    }
  }
  return null;
}

/** Starts Claude from this path; a script runs on the host's own Node.js, as PATH may have none or an old one. */
export function claudeExecutable(executablePath) {
  return { pathToClaudeCodeExecutable: executablePath, executable: process.execPath };
}

export function validateExecutablePath(execPath, fsPort = fs, platform = process.platform, nodeVersion = process.versions.node) {
  if (typeof execPath !== "string" || !execPath.trim()) {
    return { ok: false, reason: "Claude executable path is missing" };
  }
  const normalized = execPath.trim();
  if (!path.isAbsolute(normalized)) {
    return { ok: false, reason: "Claude executable path must be absolute" };
  }
  if (isShell(normalized)) {
    return { ok: false, reason: "Claude executable cannot be a shell wrapper" };
  }
  try {
    const stat = fsPort.statSync(normalized);
    if (!stat.isFile()) {
      return { ok: false, reason: "Claude executable path is not a regular file" };
    }
    if (platform !== "win32" && typeof stat.mode === "number" && (stat.mode & 0o111) === 0) {
      return {
        ok: false,
        reason: `Claude executable lacks execute permissions (${normalized}); run chmod +x or reinstall Claude Code`,
      };
    }
    if (platform === "win32" && /\.(?:cmd|bat)$/i.test(normalized)) {
      const target = launcherTarget(normalized, fsPort) ?? (startsBatchFiles(nodeVersion) ? normalized : null);
      return target
        ? { ok: true, path: target }
        : { ok: false, reason: `Domios can't start Claude Code from ${normalized}, because that file only points to another program. Install Claude Code with Anthropic's own installer or npm, then try again.` };
    }
    // npm links `claude` to a script whose first line looks for Node.js on PATH.
    if (platform !== "win32" && typeof fsPort.realpathSync === "function") {
      const target = fsPort.realpathSync(normalized);
      if (/\.m?js$/i.test(target)) return { ok: true, path: target };
    }
  } catch {
    return { ok: false, reason: "Claude executable path does not exist or is unreadable" };
  }
  return { ok: true, path: normalized };
}

export const OWNER_SUBSCRIPTION_SCOPE = "owner";
export const DIRECT_LOCAL_OWNER_ORIGIN = "direct_local_owner";
export const OWNER_ORIGIN = "owner";

export function isOwnerOrigin(origin) {
  return origin === DIRECT_LOCAL_OWNER_ORIGIN || origin === OWNER_ORIGIN;
}

export function normalizeSubscriptionScope(raw) {
  return typeof raw === "string" && raw.trim() === OWNER_SUBSCRIPTION_SCOPE
    ? OWNER_SUBSCRIPTION_SCOPE
    : "none";
}

export function validateScopedConfigDir(configDir, isolatedAccount = false) {
  const trimmed = typeof configDir === "string" ? configDir.trim() : "";
  if (!trimmed) {
    if (isolatedAccount) {
      return {
        ok: false,
        configDir: null,
        reason: "Isolated account requires an absolute CLAUDE_CONFIG_DIR scope.",
      };
    }
    return { ok: true, configDir: null };
  }
  if (!path.isAbsolute(trimmed)) {
    return {
      ok: false,
      configDir: null,
      reason: "CLAUDE_CONFIG_DIR must be an absolute path.",
    };
  }
  return { ok: true, configDir: trimmed };
}

export function validateSubscriptionEndpoint(endpoint) {
  const trimmed = typeof endpoint === "string" ? endpoint.trim() : "";
  if (!trimmed) return { ok: true };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "api.anthropic.com") {
      return { ok: true };
    }
  } catch {
    // Invalid URL fails closed below.
  }
  return {
    ok: false,
    reason:
      "Subscription mode cannot run against a custom ANTHROPIC_BASE_URL; remove the override or switch explicitly to Console.",
  };
}

export function hasConflictingAmbientSecrets(hostEnv = {}) {
  for (const [key, value] of Object.entries(hostEnv || {})) {
    if (typeof value !== "string" || !value.trim()) continue;
    const upper = key.toUpperCase();
    if (CONFLICTING_SECRET_ENVS.some((name) => name.toUpperCase() === upper)) {
      return true;
    }
  }
  return false;
}

const ACCOUNT_ABSENCE_SENTINELS = new Set([
  "",
  "none",
  "null",
  "undefined",
  "unauthenticated",
  "signed_out",
]);

const ACCOUNT_UNKNOWN_SENTINELS = new Set(["unknown"]);

/** Normalizes SDK account metadata strings, treating absence and unknown sentinels as empty. */
export function normalizeAccountField(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (ACCOUNT_ABSENCE_SENTINELS.has(lower) || ACCOUNT_UNKNOWN_SENTINELS.has(lower)) {
    return "";
  }
  return trimmed;
}

export function hasUnknownAccountSentinel(accountInfo = null) {
  if (!accountInfo || typeof accountInfo !== "object") return false;
  for (const field of [
    accountInfo.apiKeySource,
    accountInfo.tokenSource,
    accountInfo.authMethod,
    accountInfo.subscriptionType,
    accountInfo.organization,
    accountInfo.email,
  ]) {
    if (typeof field === "string" && ACCOUNT_UNKNOWN_SENTINELS.has(field.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function hasAmbiguousBillingSignals(accountInfo = null) {
  if (!accountInfo || typeof accountInfo !== "object") return false;
  const apiKeySource = normalizeAccountField(accountInfo.apiKeySource).toLowerCase();
  const tokenSource = normalizeAccountField(accountInfo.tokenSource).toLowerCase();
  const authMethod = normalizeAccountField(accountInfo.authMethod).toLowerCase();
  const subscriptionType = normalizeAccountField(accountInfo.subscriptionType);

  const hasApi = Boolean(
    apiKeySource
    || tokenSource === "api_key"
    || tokenSource === "console"
    || tokenSource === "anthropic_api_key"
    || authMethod === "api_key"
    || authMethod === "console",
  );
  const hasSso = Boolean(
    tokenSource === "sso"
    || tokenSource === "enterprise_sso"
    || authMethod === "sso"
    || authMethod === "enterprise_sso",
  );
  const hasSub = Boolean(
    subscriptionType
    || tokenSource === "oauth"
    || tokenSource === "claudeai"
    || tokenSource === "claude.ai"
    || authMethod === "oauth"
    || authMethod === "claudeai"
    || authMethod === "subscription",
  );
  return Number(hasApi) + Number(hasSso) + Number(hasSub) > 1;
}

/**
 * Classifies a `Query.accountInfo()` probe result into normalized CLI/SDK auth
 * and billing signals. Absence sentinels (e.g. `apiKeySource: "none"`) never count
 * as authentication proof, while unknown or failed probes remain `"unknown"`.
 */
export function classifyAccountProbe(info, probeVerified) {
  const verified = Boolean(probeVerified && info && typeof info === "object");
  const billingMode = verified ? classifyBillingMode(info) : "unknown";
  const ambiguousBilling = verified && hasAmbiguousBillingSignals(info);
  const unknownSentinel = verified && hasUnknownAccountSentinel(info);
  const accountLabel =
    verified && typeof info.email === "string" && info.email.trim().includes("@")
      ? info.email.trim()
      : null;
  const normalizedOrg = verified ? normalizeAccountField(info.organization) : "";
  const normalizedApiKeySource = verified ? normalizeAccountField(info.apiKeySource) : "";
  const normalizedTokenSource = verified ? normalizeAccountField(info.tokenSource) : "";
  const hasAccountProof = Boolean(
    verified
    && info.loggedIn !== false
    && (accountLabel || billingMode !== "unknown" || normalizedOrg || normalizedApiKeySource || normalizedTokenSource),
  );
  const cliStatus = hasAccountProof
    ? "authenticated"
    : verified && info.loggedIn === false
      ? "signed_out"
      : (verified && !unknownSentinel && info.loggedIn !== true)
        ? "signed_out"
        : "unknown";
  const sdkStatus = hasAccountProof && billingMode !== "unknown" && !ambiguousBilling
    ? "authorized"
    : "missing";
  return { billingMode, ambiguousBilling, accountLabel, hasAccountProof, cliStatus, sdkStatus };
}

function parsePromptSuggestionToggle(value) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  return null;
}

function readEnvPromptSuggestionToggle(env) {
  let toggle = null;
  for (const [name, value] of Object.entries(env || {})) {
    if (name.toUpperCase() !== "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION") continue;
    const parsed = parsePromptSuggestionToggle(value);
    if (parsed === false) return false;
    if (parsed !== null) toggle = parsed;
  }
  return toggle;
}

function readSettingsPromptSuggestionToggle(filePath, fsPort) {
  if (!filePath || typeof fsPort?.readFileSync !== "function") return null;
  try {
    const raw = fsPort.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    let toggle = parsePromptSuggestionToggle(parsed.promptSuggestionEnabled);
    if (parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)) {
      const envToggle = readEnvPromptSuggestionToggle(parsed.env);
      if (envToggle !== null) toggle = envToggle;
    }
    return toggle;
  } catch {
    return null;
  }
}

function resolveUserClaudeConfigDir(env) {
  const explicit = typeof env?.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR.trim() : "";
  if (explicit) return explicit;
  const home = (typeof env?.HOME === "string" && env.HOME.trim())
    || (typeof env?.USERPROFILE === "string" && env.USERPROFILE.trim())
    || "";
  return home ? path.join(home, ".claude") : null;
}

function resolveManagedClaudeSettingsPath(env, platform) {
  if (platform === "win32") {
    const programFiles = (typeof env?.ProgramFiles === "string" && env.ProgramFiles.trim())
      || "C:\\Program Files";
    return path.join(programFiles, "ClaudeCode", "managed-settings.json");
  }
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode/managed-settings.json";
  }
  return "/etc/claude-code/managed-settings.json";
}

export function sdkPromptSuggestionsOptedOut(
  env,
  { cwd = "", fsPort = fs, platform = process.platform } = {},
) {
  let enabled = true;
  const userConfigDir = resolveUserClaudeConfigDir(env);
  const projectRoot = typeof cwd === "string" ? cwd.trim() : "";
  const settingsPaths = [
    userConfigDir ? path.join(userConfigDir, "settings.json") : null,
    projectRoot ? path.join(projectRoot, ".claude", "settings.json") : null,
    projectRoot ? path.join(projectRoot, ".claude", "settings.local.json") : null,
  ];
  for (const filePath of settingsPaths) {
    const toggle = readSettingsPromptSuggestionToggle(filePath, fsPort);
    if (toggle !== null) enabled = toggle;
  }
  const envToggle = readEnvPromptSuggestionToggle(env);
  if (envToggle !== null) enabled = envToggle;
  const managedToggle = readSettingsPromptSuggestionToggle(
    resolveManagedClaudeSettingsPath(env, platform),
    fsPort,
  );
  if (managedToggle !== null) enabled = managedToggle;
  return !enabled;
}

// Scope explicit opt-in strictly to eligible direct-owner queries so Claude Code does not
// auto-pause native suggestions near usage limits while preserving all provider opt-outs.
export function applySdkPromptSuggestionsEnv(scopedEnv, promptSuggestionsEnabled) {
  if (!promptSuggestionsEnabled) return scopedEnv;
  const out = {};
  for (const [key, value] of Object.entries(scopedEnv || {})) {
    if (key.toUpperCase() === "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION") continue;
    out[key] = value;
  }
  out.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = "true";
  return out;
}

export function buildScopedSdkEnv(hostEnv = process.env, scope = {}) {
  const out = {};
  const selectedMethod = normalizeBillingMethod(scope.selectedBillingMethod);
  const effectiveMethod = normalizeBillingMethod(scope.effectiveBillingMethod) ?? selectedMethod;
  const stripSubscriptionSecrets =
    selectedMethod === "subscription" || effectiveMethod === "subscription";
  for (const [key, value] of Object.entries(hostEnv || {})) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("DOMIOS_RUNTIME_") || upper.startsWith("DOMIOS_SDK_")) {
      continue;
    }
    if (upper.startsWith("CODETERM_")) {
      if (!(scope.preserveTabIdentity === true && INTERACTIVE_TAB_IDENTITY_ENVS.has(upper))) {
        continue;
      }
    }
    if (EXCLUDED_RUNTIME_ENVS.some((name) => name.toUpperCase() === upper)) continue;
    // Subscription inference must rely strictly on the installed CLI's own sign-in, never ambient keys or token env overrides.
    if (
      stripSubscriptionSecrets
      && (API_KEY_BILLING_ENVS.some((name) => name.toUpperCase() === upper)
        || CONFLICTING_SECRET_ENVS.some((name) => name.toUpperCase() === upper))
    ) {
      continue;
    }
    if (scope.isolatedAccount && !scope.allowInheritedApiKey && CONFLICTING_SECRET_ENVS.some((name) => name.toUpperCase() === upper)) {
      continue;
    }
    if (upper === "ENABLE_CLAUDEAI_MCP_SERVERS" && scope.connectors !== true) continue;
    out[key] = value;
  }
  // claude.ai connectors reach the person's mail and documents: only a turn of their own chat gets them.
  if (scope.connectors !== true) out.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  // Keep HOME intact per docs/user/providers-claude.md and scope CLAUDE_CONFIG_DIR per launch.
  if (typeof scope.configDir === "string" && scope.configDir.trim()) {
    out.CLAUDE_CONFIG_DIR = scope.configDir.trim();
  }
  if (typeof scope.endpoint === "string" && scope.endpoint.trim()) {
    out.ANTHROPIC_BASE_URL = scope.endpoint.trim();
  }
  out.CLAUDE_CODE_AUTO_CONNECT_IDE = "0";
  out.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = "1";
  return out;
}

/**
 * Classifies billing strictly from verified SDK `Query.accountInfo()` fields
 * (`apiKeySource`, `tokenSource`, `subscriptionType`, `authMethod`).
 * Never infers paid API billing from ambient environment variables alone.
 */
export function classifyBillingMode(accountInfo = null) {
  if (!accountInfo || typeof accountInfo !== "object") {
    return "unknown";
  }
  const apiKeySource = normalizeAccountField(accountInfo.apiKeySource).toLowerCase();
  const tokenSource = normalizeAccountField(accountInfo.tokenSource).toLowerCase();
  const authMethod = normalizeAccountField(accountInfo.authMethod).toLowerCase();
  const subscriptionType = normalizeAccountField(accountInfo.subscriptionType);

  if (
    apiKeySource
    || tokenSource === "api_key"
    || tokenSource === "console"
    || tokenSource === "anthropic_api_key"
    || authMethod === "api_key"
    || authMethod === "console"
  ) {
    return "api";
  }
  if (
    tokenSource === "sso"
    || tokenSource === "enterprise_sso"
    || authMethod === "sso"
    || authMethod === "enterprise_sso"
  ) {
    return "sso";
  }
  if (
    subscriptionType
    || tokenSource === "oauth"
    || tokenSource === "claudeai"
    || tokenSource === "claude.ai"
    || authMethod === "oauth"
    || authMethod === "claudeai"
    || authMethod === "subscription"
  ) {
    return "subscription";
  }
  return "unknown";
}

export function evaluateAuthAndEntitlement({
  cliAuth = { status: "unknown" },
  sdkAuth = { status: "unknown" },
  billingMode = "unknown",
  selectedBillingMethod = null,
  subscriptionScope = "none",
  configDirConflict = null,
  endpointConflict = null,
  ambientSecretConflict = false,
  ambiguousBilling = false,
  targetInstallationId = null,
  targetAccountId = "default",
  accountLabel = null,
} = {}) {
  const cliAuthenticated = cliAuth.status === "authenticated";
  const skipLogin = cliAuthenticated;
  const normalizedSelection = normalizeBillingMethod(selectedBillingMethod);
  const normalizedScope = normalizeSubscriptionScope(subscriptionScope);

  if (configDirConflict) {
    return {
      targetInstallationId,
      targetAccountId,
      accountLabel,
      billingMode,
      confirmedBillingMethod: normalizedSelection,
      billingConfirmationRequired: false,
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: "blocked_unverified",
      allowedForInference: false,
      skipLogin,
      recoveryAction: configDirConflict,
    };
  }

  if (ambiguousBilling) {
    return {
      targetInstallationId,
      targetAccountId,
      accountLabel,
      billingMode,
      confirmedBillingMethod: normalizedSelection,
      billingConfirmationRequired: cliAuthenticated && !normalizedSelection,
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: "blocked_unverified",
      allowedForInference: false,
      skipLogin,
      recoveryAction:
        "Account reported conflicting billing signals; remove conflicting credentials or explicitly confirm the billing method.",
    };
  }

  // Never silently switch a subscriber selection onto paid API billing.
  if (normalizedSelection === "subscription" && billingMode === "api") {
    return {
      targetInstallationId,
      targetAccountId,
      accountLabel,
      billingMode,
      confirmedBillingMethod: normalizedSelection,
      billingConfirmationRequired: false,
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: "blocked_unverified",
      allowedForInference: false,
      skipLogin,
      recoveryAction:
        "Account selected Subscription mode, but an API key is active; refusing silent paid API billing. Switch explicitly to Console or remove conflicting API key.",
    };
  }

  // Fail closed whenever the observed billing mode disagrees with the host-selected billing method.
  if (normalizedSelection && billingMode !== "unknown" && normalizedSelection !== billingMode) {
    return {
      targetInstallationId,
      targetAccountId,
      accountLabel,
      billingMode,
      confirmedBillingMethod: normalizedSelection,
      billingConfirmationRequired: false,
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: "blocked_unverified",
      allowedForInference: false,
      skipLogin,
      recoveryAction: `Selected billing method '${normalizedSelection}' does not match observed '${billingMode}' account authority; refusing inference.`,
    };
  }

  if (billingMode === "subscription") {
    if (endpointConflict) {
      return {
        targetInstallationId,
        targetAccountId,
        accountLabel,
        billingMode,
        confirmedBillingMethod: normalizedSelection,
        billingConfirmationRequired: false,
        cliAuth: cliAuth.status,
        sdkAuth: sdkAuth.status,
        entitlement: "blocked_unverified",
        allowedForInference: false,
        skipLogin,
        recoveryAction: endpointConflict,
      };
    }
    if (normalizedScope === OWNER_SUBSCRIPTION_SCOPE) {
      if (!normalizedSelection && ambientSecretConflict) {
        return {
          targetInstallationId,
          targetAccountId,
          accountLabel,
          billingMode,
          confirmedBillingMethod: null,
          billingConfirmationRequired: cliAuthenticated,
          cliAuth: cliAuth.status,
          sdkAuth: sdkAuth.status,
          entitlement: "blocked_unverified",
          allowedForInference: false,
          skipLogin,
          recoveryAction:
            "Conflicting API key or token environment variable is present alongside a subscription sign-in; remove the override or explicitly confirm the billing method.",
        };
      }
      const sdkReady = cliAuthenticated && sdkAuth.status === "authorized";
      return {
        targetInstallationId,
        targetAccountId,
        accountLabel,
        billingMode,
        confirmedBillingMethod: normalizedSelection,
        billingConfirmationRequired: false,
        cliAuth: cliAuth.status,
        sdkAuth: sdkAuth.status,
        entitlement: sdkReady ? "not_required" : "unknown",
        allowedForInference: sdkReady,
        skipLogin,
        recoveryAction: sdkReady
          ? null
          : "CLI is authenticated, but Claude SDK runtime access is absent. Verify the pinned Claude Agent SDK installation without re-running sign-in.",
      };
    }
    return {
      targetInstallationId,
      targetAccountId,
      accountLabel,
      billingMode,
      confirmedBillingMethod: normalizedSelection,
      billingConfirmationRequired: false,
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: "blocked_unverified",
      allowedForInference: false,
      skipLogin,
      recoveryAction: "This tab does not work for the owner, so it cannot use the owner's Claude subscription.",
    };
  }

  if (billingMode === "api" || billingMode === "sso") {
    if (!normalizedSelection) {
      return {
        targetInstallationId,
        targetAccountId,
        accountLabel,
        billingMode,
        confirmedBillingMethod: null,
        billingConfirmationRequired: cliAuthenticated,
        cliAuth: cliAuth.status,
        sdkAuth: sdkAuth.status,
        entitlement: "blocked_unverified",
        allowedForInference: false,
        skipLogin,
        recoveryAction: cliAuthenticated
          ? "CLI is already authenticated for this installation and profile; explicitly confirm the billing method (Console/API, SSO, or Subscription) without repeating sign-in."
          : "No explicit billing method is selected for this account; choose Console/API, SSO, or Subscription before starting inference.",
      };
    }
    if (sdkAuth.status === "authorized") {
      return {
        targetInstallationId,
        targetAccountId,
        accountLabel,
        billingMode,
        confirmedBillingMethod: normalizedSelection,
        billingConfirmationRequired: false,
        cliAuth: cliAuth.status,
        sdkAuth: sdkAuth.status,
        entitlement: billingMode === "api" ? "api_key_authorized" : "verified",
        allowedForInference: true,
        skipLogin,
        recoveryAction: null,
      };
    }
    return {
      targetInstallationId,
      targetAccountId,
      accountLabel,
      billingMode,
      confirmedBillingMethod: normalizedSelection,
      billingConfirmationRequired: false,
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: "unknown",
      allowedForInference: false,
      skipLogin,
      recoveryAction: cliAuthenticated
        ? "CLI is already authenticated, but SDK authorization could not be verified via Query.accountInfo(). Check SDK runtime prerequisites without starting another sign-in loop."
        : "Complete approved provider sign-in for this target installation and profile.",
    };
  }

  return {
    targetInstallationId,
    targetAccountId,
    accountLabel,
    billingMode: "unknown",
    confirmedBillingMethod: normalizedSelection,
    billingConfirmationRequired: false,
    cliAuth: cliAuth.status,
    sdkAuth: sdkAuth.status,
    entitlement: "unknown",
    allowedForInference: false,
    skipLogin,
    recoveryAction: cliAuthenticated
      ? "Account authentication is present, but verified SDK billing authority could not be confirmed. Confirm account billing mode before starting a turn."
      : "Sign in through an approved provider flow on this target installation.",
  };
}

export function buildAuthAuthorityErrorData(auth, blockedOverride = false) {
  return {
    kind: "auth_authority",
    version: 1,
    targetInstallationId: auth.targetInstallationId ?? null,
    targetAccount: auth.targetAccountId ?? null,
    accountLabel: auth.accountLabel ?? null,
    billingMode: auth.billingMode,
    confirmedBillingMethod: auth.confirmedBillingMethod ?? null,
    billingConfirmationRequired: Boolean(auth.billingConfirmationRequired),
    cliAuth: auth.cliAuth,
    sdkAuth: auth.sdkAuth,
    entitlement: blockedOverride ? "blocked_unverified" : auth.entitlement,
    skipLogin: Boolean(auth.skipLogin),
    allowedForInference: false,
  };
}

const SESSION_SCOPE_KEYS = [
  "installationId",
  "accountId",
  "launchProfile",
  "configDir",
  "endpoint",
  "ambientSecretConflict",
  "selectedBillingMethod",
  "subscriptionScope",
];

const EXPECTED_SCOPE_KEYS = [
  "installationId",
  "accountId",
  "launchProfile",
  "selectedBillingMethod",
  "subscriptionScope",
];

export function validateTurnScopeAndAuthority({
  launchScope,
  sessionScope,
  params = {},
  auth,
  fallbackReason,
}) {
  if (!sessionScope || SESSION_SCOPE_KEYS.some((key) => sessionScope[key] !== launchScope[key])) {
    return {
      ok: false,
      emitAccountUpdate: false,
      message: "Session scope no longer matches the launch authority; refusing inference.",
      data: buildAuthAuthorityErrorData(auth, true),
    };
  }
  if (params.expectedScope !== undefined && params.expectedScope !== null) {
    if (typeof params.expectedScope !== "object" || Array.isArray(params.expectedScope)) {
      return {
        ok: false,
        emitAccountUpdate: false,
        message: "Invalid turn scope verification payload; refusing inference.",
        data: buildAuthAuthorityErrorData(auth, true),
      };
    }
    const expected = params.expectedScope;
    for (const key of EXPECTED_SCOPE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(expected, key) && (expected[key] ?? null) !== (launchScope[key] ?? null)) {
        return {
          ok: false,
          emitAccountUpdate: false,
          message: `Turn scope mismatch on ${key}; refusing inference.`,
          data: buildAuthAuthorityErrorData(auth, true),
        };
      }
    }
  }
  if (!auth.allowedForInference) {
    return {
      ok: false,
      emitAccountUpdate: true,
      message: auth.recoveryAction || fallbackReason,
      data: buildAuthAuthorityErrorData(auth, false),
    };
  }
  if (auth.billingMode === "subscription") {
    const billingAllowed =
      launchScope.selectedBillingMethod === null || launchScope.selectedBillingMethod === "subscription";
    if (
      launchScope.subscriptionScope !== OWNER_SUBSCRIPTION_SCOPE
      || !billingAllowed
      || (launchScope.selectedBillingMethod === null && launchScope.ambientSecretConflict)
      || launchScope.configDirConflict
      || launchScope.endpointConflict
      || auth.cliAuth !== "authenticated"
      || auth.sdkAuth !== "authorized"
      || auth.entitlement !== "not_required"
      || !isOwnerOrigin(params.hostTurnOrigin)
    ) {
      return {
        ok: false,
        emitAccountUpdate: false,
        message: "The Claude subscription only runs work that comes from its owner.",
        data: buildAuthAuthorityErrorData(auth, true),
      };
    }
  }
  return { ok: true };
}

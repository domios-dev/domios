import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PINNED_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const PINNED_SDK_VERSION = "0.3.347";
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

export const ACCOUNT_SECRET_ENVS = [
  ...API_KEY_BILLING_ENVS,
  "CLAUDE_CODE_OAUTH_TOKEN",
];

const EXTERNAL_API_PROVIDERS = new Set([
  "bedrock", "vertex", "foundry", "anthropicAws", "anthropicGoogleCloud", "mantle", "gateway",
]);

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

// Only a program that gets exactly the launcher's arguments is the agent itself, not a version manager.
// The SDK runs only .js and .mjs as scripts, so a .cjs target could not start.
const LAUNCHER_TARGET = /"%(?:~dp0|dp0%)[\\/]*([^"%:]+\.(?:exe|m?js))"[ \t]+%\*/gi;
const BATCH_COMMENT = /^[\s@]*(?:rem\b|::).*$/gim;

function isShell(file) {
  return DISALLOWED_SHELLS.has(path.basename(file).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, ""));
}

// npm installs Claude on Windows as a .cmd launcher. Starting it would hand the arguments to cmd.exe, so
// use what it runs, but only a program that is really below the launcher's own folder.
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

export function validateExecutablePath(execPath, fsPort = fs, platform = process.platform) {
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
      const target = launcherTarget(normalized, fsPort);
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
/** A paired machine without full access: may use the subscription, but nothing else of the owner's. */
export const LIMITED_PEER_ORIGIN = "limited_peer";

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

/** The cloud or gateway the CLI sends to instead of Anthropic; its sign-in lives outside Claude. */
export function externalApiProvider(accountInfo = null) {
  const provider = accountInfo?.apiProvider;
  return EXTERNAL_API_PROVIDERS.has(provider) ? provider : null;
}

/**
 * Classifies a `Query.accountInfo()` probe result. A sign-in the CLI reports but Domios cannot name
 * stays usable with billing mode `"unknown"`; only a failed probe is unknown access.
 */
export function classifyAccountProbe(info, probeVerified) {
  const verified = Boolean(probeVerified && info && typeof info === "object");
  if (!verified) {
    return { billingMode: "unknown", apiProvider: null, accountLabel: null, organization: null, hasAccountProof: false, cliStatus: "unknown", sdkStatus: "missing" };
  }
  const apiProvider = externalApiProvider(info);
  const billingMode = apiProvider ? "unknown" : classifyBillingMode(info);
  const ownsFields = !apiProvider || apiProvider === "gateway";
  const organization = ownsFields ? normalizeAccountField(info.organization) || null : null;
  const accountLabel = ownsFields && typeof info.email === "string" && info.email.trim().includes("@")
    ? info.email.trim()
    : null;
  const reported = [info.email, info.organization, info.subscriptionType, info.tokenSource, info.apiKeySource, info.authMethod]
    .some((field) => typeof field === "string" && !ACCOUNT_ABSENCE_SENTINELS.has(field.trim().toLowerCase()));
  const hasAccountProof = info.loggedIn !== false && (Boolean(apiProvider) || info.loggedIn === true || reported);
  return {
    billingMode,
    apiProvider,
    accountLabel,
    organization,
    hasAccountProof,
    cliStatus: hasAccountProof ? "authenticated" : "signed_out",
    sdkStatus: hasAccountProof ? "authorized" : "missing",
  };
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

function readClaudeSettings(filePath, fsPort) {
  if (!filePath || typeof fsPort?.readFileSync !== "function") return null;
  try {
    const raw = fsPort.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readSettingsPromptSuggestionToggle(filePath, fsPort) {
  const settings = readClaudeSettings(filePath, fsPort);
  const env = settings?.env;
  const envToggle = env && typeof env === "object" && !Array.isArray(env)
    ? readEnvPromptSuggestionToggle(env)
    : null;
  return envToggle ?? parsePromptSuggestionToggle(settings?.promptSuggestionEnabled);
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

function repositoryLocalSettings(cwd, home, fsPort, platform) {
  if (!cwd || platform === "win32" || typeof fsPort.lstatSync !== "function") return null;
  const uid = process.getuid?.();
  for (let dir = path.resolve(cwd); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (dir === home) return null;
    const gitEntry = path.join(dir, ".git");
    let git;
    try {
      git = fsPort.lstatSync(gitEntry, { throwIfNoEntry: false });
    } catch {
      return null;
    }
    if (!git) continue;
    try {
      if (git.uid !== uid || fsPort.lstatSync(dir).uid !== uid) return null;
      let root = dir;
      if (git.isFile()) {
        const gitDir = /^gitdir: (.+)/.exec(fsPort.readFileSync(gitEntry, "utf8"))?.[1].trim();
        if (!gitDir) return null;
        const metadata = path.resolve(dir, gitDir);
        const commonFile = path.join(metadata, "commondir");
        if (fsPort.lstatSync(commonFile, { throwIfNoEntry: false })) {
          const commonDir = fsPort.readFileSync(commonFile, "utf8").trim();
          const common = path.resolve(metadata, commonDir);
          if (path.basename(common) !== ".git" || fsPort.lstatSync(common).uid !== uid) return null;
          root = path.dirname(common);
        }
      } else if (!git.isDirectory()) {
        return null;
      }
      const settingsDir = path.join(root, ".claude");
      if (root === home || root === path.resolve(cwd) || fsPort.lstatSync(root).uid !== uid
        || fsPort.lstatSync(settingsDir).uid !== uid) return null;
      return path.join(settingsDir, "settings.local.json");
    } catch {
      return null;
    }
  }
  return null;
}

export function applySdkArtifactEnv(scopedEnv, { cwd, fsPort = fs, platform = process.platform } = {}) {
  const out = { ...scopedEnv };
  let disabledByEnv = false;
  for (const [key, value] of Object.entries(scopedEnv)) {
    if (key.toUpperCase() !== "CLAUDE_CODE_ARTIFACT") continue;
    disabledByEnv ||= value === "0";
    delete out[key];
  }
  if (disabledByEnv) return { ...out, CLAUDE_CODE_ARTIFACT: "0" };

  const home = scopedEnv.HOME || scopedEnv.USERPROFILE || os.homedir();
  const userDir = resolveUserClaudeConfigDir(scopedEnv) ?? path.join(home, ".claude");
  const projectDir = cwd ? path.join(cwd, ".claude") : null;
  const settingsPaths = [
    resolveManagedClaudeSettingsPath(scopedEnv, platform),
    repositoryLocalSettings(cwd, path.resolve(home), fsPort, platform),
    projectDir ? path.join(projectDir, "settings.local.json") : null,
    projectDir ? path.join(projectDir, "settings.json") : null,
    path.join(userDir, "settings.json"),
  ];
  for (const file of settingsPaths) {
    const enabled = readClaudeSettings(file, fsPort)?.enableArtifact;
    if (typeof enabled === "boolean") {
      return { ...out, CLAUDE_CODE_ARTIFACT: enabled ? "1" : "0" };
    }
  }
  return { ...out, CLAUDE_CODE_ARTIFACT: "1" };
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
  const stripApiKeys = scope.useSubscription === true
    || normalizeBillingMethod(scope.effectiveBillingMethod) === "subscription";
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
    // A subscription turn can never reach an API key; a setup token is that subscription and stays.
    if (stripApiKeys && API_KEY_BILLING_ENVS.includes(upper)) continue;
    if (scope.isolatedAccount && !scope.allowInheritedApiKey && ACCOUNT_SECRET_ENVS.includes(upper)) continue;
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
    || tokenSource === "anthropic_auth_token"
    || tokenSource === "apikeyhelper"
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
    || tokenSource === "claude_code_oauth_token"
    || authMethod === "oauth"
    || authMethod === "claudeai"
    || authMethod === "subscription"
  ) {
    return "subscription";
  }
  return "unknown";
}

export const ACCOUNT_CHOICE_REQUIRED =
  "Claude has both a subscription sign-in and an API key on this computer. Choose which one Domios should use.";
export const ACCOUNT_CHECK_FAILED = "Couldn't check your Claude account. Domios tries again by itself.";
export const ACCOUNT_SIGNED_OUT = "You're signed out of Claude. Sign in here or in your terminal.";
export const SUBSCRIPTION_NOW_PAID =
  "Domios was set to use your Claude subscription, but Claude now uses separately paid access.";
export const BILLING_CHANGED =
  "Claude is now paid for in another way than you chose. Choose which one Domios should use.";
export const NOT_OWNER_SCOPE = "This tab doesn't work for you, so it can't use your Claude account.";

/** Follows the CLI's own sign-in; blocks only where a person would be charged or crossed without choosing. */
export function evaluateAuthAndEntitlement({
  cliAuth = { status: "unknown" },
  sdkAuth = { status: "unknown" },
  billingMode = "unknown",
  apiProvider = null,
  selectedBillingMethod = null,
  subscriptionScope = "none",
  configDirConflict = null,
  choiceRequired = false,
  targetInstallationId = null,
  targetAccountId = "default",
  accountLabel = null,
  identity = {},
} = {}) {
  const signedIn = cliAuth.status === "authenticated";
  const selected = normalizeBillingMethod(selectedBillingMethod);
  const ownerScope = normalizeSubscriptionScope(subscriptionScope) === OWNER_SUBSCRIPTION_SCOPE;
  const paidAs = apiProvider ? "api" : billingMode;
  const base = {
    targetInstallationId,
    targetAccountId,
    accountLabel,
    ...identity,
    billingMode,
    apiProvider,
    confirmedBillingMethod: selected,
    billingConfirmationRequired: false,
    cliAuth: cliAuth.status,
    sdkAuth: sdkAuth.status,
    skipLogin: signedIn,
  };
  const blocked = (recoveryAction, extra = {}) => ({
    ...base, entitlement: "blocked_unverified", allowedForInference: false, recoveryAction, ...extra,
  });

  if (configDirConflict) return blocked(configDirConflict);
  if (!signedIn || sdkAuth.status !== "authorized") {
    return blocked(cliAuth.status === "signed_out" ? ACCOUNT_SIGNED_OUT : ACCOUNT_CHECK_FAILED, { entitlement: "unknown" });
  }
  if (!ownerScope && (billingMode === "subscription" || selected !== billingMode)) return blocked(NOT_OWNER_SCOPE);
  if (choiceRequired && !selected) return blocked(ACCOUNT_CHOICE_REQUIRED, { billingConfirmationRequired: true });
  if (selected && paidAs !== "unknown" && paidAs !== selected) {
    return blocked(selected === "subscription" ? SUBSCRIPTION_NOW_PAID : BILLING_CHANGED);
  }
  return {
    ...base,
    entitlement: billingMode === "api" ? "api_key_authorized" : billingMode === "sso" ? "verified" : "not_required",
    allowedForInference: true,
    recoveryAction: null,
  };
}

export function buildAuthAuthorityErrorData(auth, blockedOverride = false) {
  return {
    kind: "auth_authority",
    version: 1,
    targetInstallationId: auth.targetInstallationId ?? null,
    targetAccount: auth.targetAccountId ?? null,
    accountLabel: auth.accountLabel ?? null,
    organization: auth.organization ?? null,
    credentialFingerprint: auth.credentialFingerprint ?? null,
    billingSubject: auth.billingSubject ?? null,
    declinableKey: auth.declinableKey ?? null,
    signInBillingMode: auth.signInBillingMode ?? null,
    billingMode: auth.billingMode,
    apiProvider: auth.apiProvider ?? null,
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
      // The daemon sends no method when its stored answer is about another account or key.
      if (key === "selectedBillingMethod" && (expected[key] ?? null) === null) continue;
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
  // Work from someone else may only use access the owner explicitly confirmed, and never a subscription.
  const confirmedForOthers = auth.billingMode !== "subscription" && auth.confirmedBillingMethod === auth.billingMode;
  const limitedPeer = params.hostTurnOrigin === LIMITED_PEER_ORIGIN;
  if (!confirmedForOthers
    && (launchScope.subscriptionScope !== OWNER_SUBSCRIPTION_SCOPE || !(isOwnerOrigin(params.hostTurnOrigin) || limitedPeer))) {
    return {
      ok: false,
      emitAccountUpdate: false,
      message: "Your Claude account only runs work that comes from its owner.",
      data: buildAuthAuthorityErrorData(auth, true),
    };
  }
  // The daemon checks this when the message arrives; the account may have changed while it waited.
  const paidAs = auth.apiProvider ? "api" : auth.billingMode;
  if (limitedPeer && (paidAs === "api" || paidAs === "sso") && auth.confirmedBillingMethod !== paidAs) {
    return {
      ok: false,
      emitAccountUpdate: false,
      message: "This work comes from another computer with limited access. The owner must first confirm that it may use separately paid access.",
      data: buildAuthAuthorityErrorData(auth, true),
    };
  }
  return { ok: true };
}

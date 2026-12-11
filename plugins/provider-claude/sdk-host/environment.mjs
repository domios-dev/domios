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

const CONFLICTING_SECRET_ENVS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

const EXCLUDED_RUNTIME_ENVS = [
  "CLAUDECODE",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODETERM_CLAUDE_PROCESS_REGISTRY_DIR",
];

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

export function validateExecutablePath(execPath, fsPort = fs) {
  if (typeof execPath !== "string" || !execPath.trim()) {
    return { ok: false, reason: "Claude executable path is missing" };
  }
  const normalized = execPath.trim();
  if (!path.isAbsolute(normalized)) {
    return { ok: false, reason: "Claude executable path must be absolute" };
  }
  const base = path.basename(normalized).toLowerCase().replace(/\.exe$/, "");
  if (DISALLOWED_SHELLS.has(base)) {
    return { ok: false, reason: "Claude executable cannot be a shell wrapper" };
  }
  try {
    const stat = fsPort.statSync(normalized);
    if (!stat.isFile()) {
      return { ok: false, reason: "Claude executable path is not a regular file" };
    }
  } catch {
    return { ok: false, reason: "Claude executable path does not exist or is unreadable" };
  }
  return { ok: true, path: normalized };
}

export function buildScopedSdkEnv(hostEnv = process.env, scope = {}) {
  const out = {};
  for (const [key, value] of Object.entries(hostEnv || {})) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("CODETERM_")) continue;
    if (EXCLUDED_RUNTIME_ENVS.some((name) => name.toUpperCase() === upper)) continue;
    if (scope.isolatedAccount && !scope.allowInheritedApiKey && CONFLICTING_SECRET_ENVS.some((name) => name.toUpperCase() === upper)) {
      continue;
    }
    out[key] = value;
  }
  // Keep HOME intact per docs/user/providers-claude.md and scope CLAUDE_CONFIG_DIR per launch.
  if (typeof scope.configDir === "string" && scope.configDir.trim()) {
    out.CLAUDE_CONFIG_DIR = scope.configDir.trim();
  }
  if (typeof scope.endpoint === "string" && scope.endpoint.trim()) {
    out.ANTHROPIC_BASE_URL = scope.endpoint.trim();
  }
  out.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  out.CLAUDE_CODE_AUTO_CONNECT_IDE = "0";
  out.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = "1";
  return out;
}

export function classifyBillingMode(raw = {}) {
  const authMethod = String(raw.authMethod ?? raw.tokenSource ?? "").toLowerCase();
  const subscriptionType = String(raw.subscriptionType ?? "").trim();
  if (authMethod === "api_key" || authMethod === "console" || authMethod === "anthropic_api_key") {
    return "api";
  }
  if (authMethod === "sso" || authMethod === "enterprise_sso") {
    return "sso";
  }
  if (subscriptionType || authMethod === "oauth" || authMethod === "claudeai" || authMethod === "subscription") {
    return "subscription";
  }
  return "unknown";
}

export function evaluateAuthAndEntitlement({
  cliAuth = { status: "unknown" },
  sdkAuth = { status: "unknown" },
  billingMode = "unknown",
  subscriberApproval = "unverified",
  targetInstallationId = null,
  targetAccountId = "default",
  accountLabel = null,
} = {}) {
  const cliAuthenticated = cliAuth.status === "authenticated";
  const skipLogin = cliAuthenticated;

  if (billingMode === "subscription") {
    if (subscriberApproval !== "approved_verified") {
      return {
        targetInstallationId,
        targetAccountId,
        accountLabel,
        billingMode,
        cliAuth: cliAuth.status,
        sdkAuth: sdkAuth.status,
        entitlement: "blocked_unverified",
        allowedForInference: false,
        skipLogin,
        recoveryAction: cliAuthenticated
          ? "CLI is already signed in; subscriber SDK use is blocked pending affirmative Anthropic authorization. Configure an approved Anthropic Console API key or wait for verified subscriber entitlement."
          : "Sign in with an approved method; subscriber SDK turns remain blocked until affirmative Anthropic authorization is verified.",
      };
    }
    const sdkReady = sdkAuth.status === "authorized";
    return {
      targetInstallationId,
      targetAccountId,
      accountLabel,
      billingMode,
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: sdkReady ? "verified" : "unknown",
      allowedForInference: sdkReady,
      skipLogin,
      recoveryAction: sdkReady
        ? null
        : "CLI is authenticated, but Claude SDK runtime access is absent. Verify the pinned Claude Agent SDK installation without re-running sign-in.",
    };
  }

  if (billingMode === "api" || billingMode === "sso") {
    if (sdkAuth.status === "authorized") {
      return {
        targetInstallationId,
        targetAccountId,
        accountLabel,
        billingMode,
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
      cliAuth: cliAuth.status,
      sdkAuth: sdkAuth.status,
      entitlement: "unknown",
      allowedForInference: false,
      skipLogin,
      recoveryAction: cliAuthenticated
        ? "CLI is already authenticated, but SDK authorization is unavailable for this target profile. Check SDK runtime prerequisites without starting another sign-in loop."
        : "Complete approved provider sign-in for this target installation and profile.",
    };
  }

  return {
    targetInstallationId,
    targetAccountId,
    accountLabel,
    billingMode: "unknown",
    cliAuth: cliAuth.status,
    sdkAuth: sdkAuth.status,
    entitlement: "unknown",
    allowedForInference: false,
    skipLogin,
    recoveryAction: cliAuthenticated
      ? "Account authentication is present, but billing authority is unverified. Confirm account billing mode before starting a turn."
      : "Sign in through an approved provider flow on this target installation.",
  };
}

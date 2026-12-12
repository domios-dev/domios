import type { AgentEvent } from "@codeterm/plugin-sdk";

export type AuthCheckState = "authenticated" | "signed_out" | "unknown";
export type SdkAuthCheckState = "authorized" | "missing" | "unknown";
export type EntitlementState = "verified" | "blocked_unverified" | "api_key_authorized" | "not_required" | "unknown";
export type ClaudeBillingMode = "subscription" | "api" | "unknown";

export interface ClaudeAuthAuthorityView {
  targetInstallationId: string | null;
  targetAccountId: string | null;
  accountLabel: string | null;
  billingMode: ClaudeBillingMode;
  cliAuth: AuthCheckState;
  sdkAuth: SdkAuthCheckState;
  entitlement: EntitlementState;
  skipLogin: boolean;
  allowedForInference: boolean;
  recoveryAction: string | null;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeBillingMode(value: unknown): ClaudeBillingMode {
  if (value === "subscription" || value === "api") return value;
  return "unknown";
}

function normalizeCliAuth(value: unknown): AuthCheckState {
  if (value === "authenticated" || value === "signed_out") return value;
  return "unknown";
}

function normalizeSdkAuth(value: unknown): SdkAuthCheckState {
  if (value === "authorized" || value === "missing") return value;
  return "unknown";
}

function normalizeEntitlement(value: unknown): EntitlementState {
  if (
    value === "verified"
    || value === "blocked_unverified"
    || value === "api_key_authorized"
    || value === "not_required"
  ) {
    return value;
  }
  return "unknown";
}

export function extractAuthAuthority(value: unknown): ClaudeAuthAuthorityView {
  const root = asObject(value);
  const src = root.account && typeof root.account === "object" ? asObject(root.account) : root;
  const billingMode = normalizeBillingMode(src.billingMode);
  const cliAuth = normalizeCliAuth(src.cliAuth);
  const sdkAuth = normalizeSdkAuth(src.sdkAuth);
  let entitlement = normalizeEntitlement(src.entitlement);

  // Never translate subscriber login into verified SDK entitlement without explicit approval.
  if (billingMode === "subscription" && entitlement !== "verified") {
    entitlement = "blocked_unverified";
  }

  const skipLogin = cliAuth === "authenticated";
  const allowedForInference =
    (billingMode === "api" && sdkAuth === "authorized" && entitlement === "api_key_authorized")
    || (billingMode === "subscription" && sdkAuth === "authorized" && entitlement === "verified");

  const recoveryAction = asText(src.recoveryAction) ?? (
    !allowedForInference
      ? entitlement === "blocked_unverified"
        ? "Claude subscriber SDK entitlement is unverified; wait for provider approval or switch explicitly to an approved Console API key."
        : sdkAuth === "missing"
          ? "CLI sign-in is present, but SDK authorization is missing; configure an approved SDK credential without repeating CLI login."
          : cliAuth === "signed_out"
            ? "Sign in with Claude through the approved provider flow."
            : null
      : null
  );

  return {
    targetInstallationId: asText(src.targetInstallationId),
    targetAccountId: asText(src.targetAccountId),
    accountLabel: asText(src.accountLabel),
    billingMode,
    cliAuth,
    sdkAuth,
    entitlement,
    skipLogin,
    allowedForInference,
    recoveryAction,
  };
}

export function accountAuthEvent(value: unknown): Extract<AgentEvent, { kind: "auth" }> {
  const authority = extractAuthAuthority(value);
  if (authority.cliAuth === "signed_out") {
    return {
      kind: "auth",
      state: "signedOut",
      billingMode: authority.billingMode,
      ...(authority.recoveryAction ? { detail: authority.recoveryAction } : {}),
    };
  }
  if (authority.cliAuth === "authenticated") {
    return {
      kind: "auth",
      state: "signedIn",
      billingMode: authority.billingMode,
      ...(authority.recoveryAction ? { detail: authority.recoveryAction } : {}),
    };
  }
  return {
    kind: "auth",
    state: "unknown",
    billingMode: authority.billingMode,
    ...(authority.recoveryAction ? { detail: authority.recoveryAction } : {}),
  };
}

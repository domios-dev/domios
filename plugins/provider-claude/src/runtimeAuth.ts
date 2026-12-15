import type { AgentEvent } from "@codeterm/plugin-sdk";

export type AuthCheckState = "authenticated" | "signed_out" | "unknown";
export type SdkAuthCheckState = "authorized" | "missing" | "unknown";
export type EntitlementState = "verified" | "blocked_unverified" | "api_key_authorized" | "not_required" | "unknown";
export type ClaudeBillingMode = "subscription" | "api" | "sso" | "unknown";

export interface ClaudeAuthAuthorityView {
  targetInstallationId: string | null;
  targetAccountId: string | null;
  accountLabel: string | null;
  organization: string | null;
  /** One-way; tells raw keys, setup tokens and custom endpoints apart. */
  credentialFingerprint: string | null;
  /** The accounts and keys a billing answer is about. */
  billingSubject: string | null;
  declinableKey: string | null;
  signInBillingMode: string | null;
  billingMode: ClaudeBillingMode;
  /** Cloud or gateway the CLI sends to instead of Anthropic. */
  apiProvider: string | null;
  confirmedBillingMethod: Exclude<ClaudeBillingMode, "unknown"> | null;
  billingConfirmationRequired: boolean;
  cliAuth: AuthCheckState;
  sdkAuth: SdkAuthCheckState;
  entitlement: EntitlementState;
  skipLogin: boolean;
  allowedForInference: boolean;
  /** Lets tabs that start at the same moment take over this check instead of running their own. */
  shared?: { environment: string; commands: unknown[] };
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
  if (value === "subscription" || value === "api" || value === "sso") return value;
  return "unknown";
}

function normalizeConfirmedBillingMethod(value: unknown): Exclude<ClaudeBillingMode, "unknown"> | null {
  if (value === "subscription" || value === "api" || value === "sso") return value;
  return null;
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
  const confirmedBillingMethod = normalizeConfirmedBillingMethod(src.confirmedBillingMethod);
  const cliAuth = normalizeCliAuth(src.cliAuth);
  const sdkAuth = normalizeSdkAuth(src.sdkAuth);
  let entitlement = normalizeEntitlement(src.entitlement);

  // Only the host scope can report a subscription as ready (`not_required`); sign-in alone never does.
  if (billingMode === "subscription" && entitlement !== "not_required") {
    entitlement = "blocked_unverified";
  }

  const skipLogin = cliAuth === "authenticated";
  const billingConfirmationRequired =
    src.billingConfirmationRequired === true;
  const allowedForInference =
    !billingConfirmationRequired
    && (
      (billingMode === "api" && sdkAuth === "authorized" && entitlement === "api_key_authorized")
      || (billingMode === "sso" && sdkAuth === "authorized" && entitlement === "verified")
      || (
        billingMode === "subscription"
        && cliAuth === "authenticated"
        && sdkAuth === "authorized"
        && entitlement === "not_required"
      )
      || (billingMode === "unknown" && cliAuth === "authenticated" && sdkAuth === "authorized" && entitlement === "not_required")
    );

  const recoveryAction = asText(src.recoveryAction) ?? (
    !allowedForInference
      ? entitlement === "blocked_unverified"
        ? "This Claude account can't be used here. Open Account settings to choose another one."
        : cliAuth === "signed_out"
          ? "You're signed out of Claude. Sign in here or in your terminal."
          : "Couldn't check your Claude account. Domios tries again by itself."
      : null
  );

  const shared = asObject(src.shared);
  const environment = asText(shared.environment);
  return {
    targetInstallationId: asText(src.targetInstallationId),
    targetAccountId: asText(src.targetAccountId),
    accountLabel: asText(src.accountLabel),
    organization: asText(src.organization),
    credentialFingerprint: asText(src.credentialFingerprint),
    billingSubject: asText(src.billingSubject),
    declinableKey: asText(src.declinableKey),
    signInBillingMode: asText(src.signInBillingMode),
    billingMode,
    apiProvider: asText(src.apiProvider),
    confirmedBillingMethod,
    billingConfirmationRequired,
    cliAuth,
    sdkAuth,
    entitlement,
    skipLogin,
    allowedForInference,
    ...(environment ? { shared: { environment, commands: Array.isArray(shared.commands) ? shared.commands : [] } } : {}),
    recoveryAction,
  };
}

function structuredAuthAuthorityDetail(authority: ClaudeAuthAuthorityView): string {
  return JSON.stringify({
    kind: "auth_authority",
    version: 1,
    targetInstallationId: authority.targetInstallationId,
    targetAccount: authority.targetAccountId,
    accountLabel: authority.accountLabel,
    organization: authority.organization,
    credentialFingerprint: authority.credentialFingerprint,
    billingSubject: authority.billingSubject,
    declinableKey: authority.declinableKey,
    signInBillingMode: authority.signInBillingMode,
    billingMode: authority.billingMode,
    apiProvider: authority.apiProvider,
    confirmedBillingMethod: authority.confirmedBillingMethod,
    billingConfirmationRequired: authority.billingConfirmationRequired,
    cliAuth: authority.cliAuth,
    sdkAuth: authority.sdkAuth,
    entitlement: authority.entitlement,
    skipLogin: authority.skipLogin,
    allowedForInference: authority.allowedForInference,
    ...(authority.shared ? { shared: authority.shared } : {}),
  });
}

export function accountAuthEvent(value: unknown): Extract<AgentEvent, { kind: "auth" }> {
  const authority = extractAuthAuthority(value);
  const billingMode = authority.billingMode === "sso" ? "unknown" : authority.billingMode;
  const detail = structuredAuthAuthorityDetail(authority);
  if (authority.cliAuth === "signed_out") {
    return {
      kind: "auth",
      state: "signedOut",
      billingMode,
      detail,
    };
  }
  if (authority.cliAuth === "authenticated") {
    return {
      kind: "auth",
      state: "signedIn",
      billingMode,
      detail,
    };
  }
  return {
    kind: "auth",
    state: "unknown",
    billingMode,
    detail,
  };
}

import { t, msg } from "../../i18n";
export type AccountIdentity = Omit<import("../../../gen/CloudAccountIdentity").CloudAccountIdentity, "photo_url"> & Partial<Pick<import("../../../gen/CloudAccountIdentity").CloudAccountIdentity, "photo_url">>;
export type SignInStage = import("../../../gen/SignInStage").SignInStage;
export type SignInError = import("../../../gen/AccountError").AccountError;
export type TargetMismatch = import("../../../gen/TargetMismatch").TargetMismatch;
export type SignInFailure = import("../../../gen/SignInFailure").SignInFailure;
export type AccountStatus = Omit<Partial<import("../../../gen/AccountStatus").AccountStatus>, "identity" | "pending" | "target_mismatch"> & {
  identity: AccountIdentity | null;
  login_attempt_id?: string | null;
  pending: import("../../../gen/AccountStatus").AccountStatus["pending"];
  target_mismatch?: import("../../../gen/AccountStatus").AccountStatus["target_mismatch"] | null;
  cloud_machines_enabled?: boolean;
};
export type AccountModel =
  | { kind: "signed_out"; sessionRevoked?: boolean; targetMismatch?: string }
  | { kind: "pending" }
  | { kind: "signed_in"; identity: AccountIdentity; sessionOnly?: boolean }
  | { kind: "error"; message: string; failure?: SignInFailure };
export const SESSION_REVOKED_MESSAGE = msg("This machine was signed out from your account");

export function accountModel(status: AccountStatus): AccountModel {
  if (status.identity) return { kind: "signed_in", identity: status.identity, ...(status.session_only ? { sessionOnly: true } : {}) };
  if (!status.pending && status.last_sign_in_failure && status.last_sign_in_failure.error !== "cancelled") {
    return { kind: "error", message: signInFailureMessage(status.last_sign_in_failure), failure: status.last_sign_in_failure };
  }
  return { kind: "signed_out", ...(status.session_revoked ? { sessionRevoked: true } : {}), ...(status.target_mismatch ? { targetMismatch: status.target_mismatch.reason } : {}) };
}
export function accountInitials(name: string): string {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : name.slice(0, 2)).toUpperCase();
}
export function accountFailure(_error: unknown): AccountModel {
  return { kind: "error", message: t("Could not update your account. Try again.") };
}
export function signInFailureMessage(failure: SignInFailure): string {
  if (failure.error === "cancelled") return t("Sign-in was canceled. Try signing in again.");
  if (failure.error === "timeout") return t("Sign-in timed out. Try signing in again.");
  if (failure.error === "transport") return t("Domios could not connect to complete sign-in. Check your connection and try again.");
  const messages: Record<SignInStage, string> = {
    preparation: "Sign-in is unavailable. Update Domios and try again.",
    browser: "Domios could not open the sign-in page. Try signing in again.",
    callback: "Domios did not receive a valid sign-in result. Try signing in again.",
    redemption: "Domios could not finish verifying your sign-in. Try signing in again.",
    credential_save: "Domios could not keep your sign-in session. Try signing in again.",
    publication: "Domios could not finish signing you in. Try signing in again.",
  };
  return messages[failure.stage] ?? t("Domios could not finish signing you in. Try again.");
}


export type LoginHint = Partial<import("../../../gen/LoginHint").LoginHint>;
export type AccountLoginDetails = { attempt_id: string; url: string | null; browser_failed: boolean };
export function isCurrentAccountRefresh(request: number, current: number, aborted: boolean): boolean {
  return !aborted && request === current;
}
export function currentLoginDetails(status: AccountStatus, details: AccountLoginDetails | null): AccountLoginDetails | null {
  return status.pending && status.login_attempt_id && details?.attempt_id === status.login_attempt_id ? details : null;
}
export function accountLoginPath(hint?: LoginHint): string {
  const query = new URLSearchParams();
  if (hint?.provider) query.set("provider", hint.provider);
  if (hint?.mode) query.set("mode", hint.mode);
  return `/api/account/login${query.size ? `?${query}` : ""}`;
}

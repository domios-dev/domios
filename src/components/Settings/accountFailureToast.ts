import type { ErrorOperation } from "../../lib/errorOperations";
import type { Notice } from "../../lib/notices";
import { describeError } from "../../lib/describeError";
import type { SignInFailure } from "./accountModel";
import { NoBillingCustomer, SubscriptionServiceUnavailable } from "./accountPlanModel";
import { signInFailureToastMessage } from "./useAccount";
import { t } from "../../i18n";



function copyDetailsAction(raw: string) {
  return {
    label: t("Copy details"),
    run: async () => {
      try {
        await navigator.clipboard.writeText(raw);
      } catch {
        return;
      }
    },
  };
}

export function signInFailureToast(failure: SignInFailure, retry: () => void | Promise<void>): Notice {
  const details = describeError(failure, { operation: "signing in" });
  return { kind: "toast", id: "account-sign-in-failure",
    title: t("Sign-in could not be completed"),
    detail: signInFailureToastMessage(failure),
    severity: "Warning",
    tabId: null,
    workspaceId: null,
    actions: [copyDetailsAction(details.raw), { label: t("Retry"), run: retry }] };
}

export function billingFailureToast(
  error: unknown,
  operation: ErrorOperation,
  planStatus: string | undefined,
  retry: () => void | Promise<void>,
): Notice {
  const details = describeError(error, { operation });
  if (error instanceof NoBillingCustomer) return { kind: "toast", id: "account-billing-action-failure",
    title: t("No paid subscription to manage"), detail: error.message, severity: "Warning",
    tabId: null, workspaceId: null, actions: [] };
  if (error instanceof SubscriptionServiceUnavailable) return { kind: "toast", id: "account-billing-action-failure",
    title: t("Subscription service unavailable"),
    detail: t("The subscription service is unavailable right now. Try again later."),
    severity: "Warning",
    tabId: null,
    workspaceId: null,
    actions: [...(details.raw ? [copyDetailsAction(details.raw)] : []), { label: t("Retry"), run: retry }] };
  const normalized = details.raw.toLowerCase().replace(/[_-]+/g, " ");
  const unavailable = planStatus === "unavailable" ||
    /billing.{0,40}unavailable|subscription.{0,40}unavailable|functions? url|billing.{0,40}not configured/.test(normalized);
  return { kind: "toast", id: "account-billing-action-failure",
    title: unavailable ? t("Subscription management unavailable") : details.title,
    detail: unavailable ? t("Subscription management is unavailable in this build.") : details.cause,
    severity: "Warning",
    tabId: null,
    workspaceId: null,
    actions: [
      ...(details.raw ? [copyDetailsAction(details.raw)] : []),
      ...(!unavailable ? [{ label: t("Retry"), run: retry }] : []),
    ] };
}

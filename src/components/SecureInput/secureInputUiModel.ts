import type {
  SecureInputKind,
  SecureInputRequestView,
} from "./SecureInputRequestCard";
import { t, msg } from "../../i18n";

export const PLAIN_CHAT_CODE_HINT =
  msg("Waiting for a verification code — enter it in the secure field below instead of chat.");

export function requestBelongsToTab(
  request: SecureInputRequestView,
  tabId: string,
): boolean {
  if (!tabId) return false;
  // Peer-initiated remote requests carry the remote peer's tab IDs and must stay in the owner host.
  if (request.isRemote && request.requesterPeerId) return false;
  if (request.requesterTabId === tabId) return true;
  if (request.consumer.type === "provider_login") {
    return request.consumer.tab_id === tabId;
  }
  if (request.consumer.type === "provider_key") {
    return request.consumer.tab_id === tabId;
  }
  return false;
}

/** A refused request that nobody refused: the value was entered and its delivery failed. */
export function isFailedSecureInputDelivery(request: SecureInputRequestView): boolean {
  return (
    request.status === "refused" &&
    request.refusalCode !== "owner_refused" &&
    request.refusalCode !== "requester_cancelled"
  );
}

/** Mirrors the host: a sign-in step or a name that already exists needs a new agent request. */
export function canRetrySecureInput(request: SecureInputRequestView): boolean {
  return (
    isFailedSecureInputDelivery(request) &&
    !request.retriedAs &&
    request.consumer.type !== "provider_login" &&
    request.refusalCode !== "already_exists"
  );
}

export function isVisibleSecureInputRequest(
  request: SecureInputRequestView,
  dismissedIds: ReadonlySet<string>,
): boolean {
  return (
    request.status === "pending" ||
    request.status === "submitting" ||
    (!dismissedIds.has(request.requestId) &&
      (request.status === "delivered" ||
        request.status === "uncertain" ||
        (isFailedSecureInputDelivery(request) && !request.retriedAs)))
  );
}

export function selectTabSecureInputRequests(
  requests: readonly SecureInputRequestView[],
  tabId: string,
  dismissedIds: ReadonlySet<string>,
): SecureInputRequestView[] {
  return requests.filter(
    (req) =>
      requestBelongsToTab(req, tabId) &&
      isVisibleSecureInputRequest(req, dismissedIds),
  );
}

export function selectGlobalFloatingSecureInputRequests(
  requests: readonly SecureInputRequestView[],
  dockedTabIds: ReadonlySet<string>,
  dismissedIds: ReadonlySet<string>,
): SecureInputRequestView[] {
  return requests.filter((req) => {
    if (!isVisibleSecureInputRequest(req, dismissedIds)) return false;
    for (const tabId of dockedTabIds) {
      if (requestBelongsToTab(req, tabId)) return false;
    }
    return true;
  });
}

export function primaryPendingSecureInputForTab(
  requests: readonly SecureInputRequestView[],
  tabId: string,
): SecureInputRequestView | null {
  return (
    requests.find(
      (req) => req.status === "pending" && requestBelongsToTab(req, tabId),
    ) ?? null
  );
}

export function secureInputKindNoun(
  kind: SecureInputKind,
): "code" | "password" | "token" | "key" {
  switch (kind) {
    case "code":
      return "code";
    case "password":
      return "password";
    case "token":
      return "token";
    case "key":
      return "key";
  }
}

export function secureInputComposerPlaceholder(
  pending: SecureInputRequestView | null,
): string | null {
  if (!pending || pending.status !== "pending") return null;
  // A plugin's "token" slot holds any opaque value, so it is not called a token.
  const noun = pending.kind === "token" && pending.consumer.type === "plugin_input"
    ? "value"
    : secureInputKindNoun(pending.kind);
  return t("Enter the {noun} in the secure field above. Don't paste it here.", { noun });
}

export function shouldShowPlainChatCodeHint(
  pending: SecureInputRequestView | null,
): boolean {
  return (
    pending !== null &&
    pending.status === "pending" &&
    pending.kind === "code" &&
    pending.awaitingOwnerStart !== true
  );
}

export function isVerifiedOfficialHttpsUrl(
  rawUrl: string | null | undefined,
  expectedHost?: string | null,
): boolean {
  if (!rawUrl || rawUrl.length > 4096) return false;
  if (/[\s\x00-\x1f\x7f]/.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname) return false;
    if (expectedHost && parsed.hostname.toLowerCase() !== expectedHost.toLowerCase()) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

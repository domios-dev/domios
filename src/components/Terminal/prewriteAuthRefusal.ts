import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import { isGeneralAgent } from "../../lib/roleKind";
import type { Tab } from "../../lib/types";

const PREWRITE_AUTH_PREFIX = "runtime_auth_refused:";
const RECHECK_ACCESS_PREFIX = "recheck_access:";
const AUTH_AUTHORITY_BLOCKED = "auth_authority_blocked";
const DEFAULT_AUTH_BLOCKED_MESSAGE =
  "Message was not sent because account access is currently blocked.";

export function accountRecheckBinding(tabId: string, tab: Tab | null | undefined, state: AgentRuntimeState | null | undefined) {
  const binding = state?.loginBinding;
  const providerId = tab?.agent_type;
  if (!state || !binding || !providerId || binding.tabId !== tabId || binding.providerId !== providerId || !binding.account
    || !binding.nonce || binding.nonce !== tab?.session_binding_nonce
    || !binding.sessionId || binding.sessionId !== tab?.agent_session_id || binding.epoch !== state.epoch) return;
  return {
    key: JSON.stringify([tabId, providerId, binding.installationId, binding.account, binding.sessionId, binding.nonce, binding.epoch]),
    eligible: isGeneralAgent(tab) && !tabId.startsWith("mesh:") && !tab?.remote_peer_id && !tab?.remote_tab_id
      && state.state === "loaded" && state.authAuthority?.billingMode === "subscription",
  };
}

function extractErrorText(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return reason.message;
  if (reason && typeof reason === "object" && "message" in reason && typeof reason.message === "string") {
    return reason.message;
  }
  return "";
}

/** Proven zero-write auth/scope refusal emitted before any frame reached the runtime. */
export function isProvenPrewriteAuthRefusal(reason: unknown): boolean {
  const message = extractErrorText(reason);
  if (!message || message.includes("admission_unknown:")) return false;
  return message.includes(PREWRITE_AUTH_PREFIX) || message.includes(AUTH_AUTHORITY_BLOCKED);
}

function prewriteAuthDetail(message: string): string {
  const index = message.indexOf(PREWRITE_AUTH_PREFIX);
  return index < 0 ? "" : message.slice(index + PREWRITE_AUTH_PREFIX.length).trim();
}

export function isAccountRecheckRefusal(reason: unknown): boolean {
  return isProvenPrewriteAuthRefusal(reason)
    && prewriteAuthDetail(extractErrorText(reason)).startsWith(RECHECK_ACCESS_PREFIX);
}

/** Extracts the real provider/host refusal detail for display beside the composer. */
export function formatPrewriteAuthRefusal(reason: unknown): string {
  const message = extractErrorText(reason).trim();
  const detail = prewriteAuthDetail(message);
  if (detail.startsWith(RECHECK_ACCESS_PREFIX)) {
    return detail.slice(RECHECK_ACCESS_PREFIX.length).trim() || DEFAULT_AUTH_BLOCKED_MESSAGE;
  }
  if (detail) return detail;
  if (message.includes(AUTH_AUTHORITY_BLOCKED)) {
    return DEFAULT_AUTH_BLOCKED_MESSAGE;
  }
  return message || DEFAULT_AUTH_BLOCKED_MESSAGE;
}

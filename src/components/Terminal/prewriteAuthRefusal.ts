import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import { isGeneralAgent } from "../../lib/roleKind";
import type { Tab } from "../../lib/types";

const PREWRITE_AUTH_PREFIX = "runtime_auth_refused:";
const ACCESS_CODES = { access_sign_in: "signIn", access_temporary: "temporary", access_settings: "settings" } as const;
export type AccountAccessKind = typeof ACCESS_CODES[keyof typeof ACCESS_CODES];
export type AccountAccessIssue = { kind: AccountAccessKind; key: string; startedAt: number };
export type AccountAccessResult = AccountAccessKind | "ready" | "stopped";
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
    key: JSON.stringify([tabId, providerId, binding.installationId, binding.account, binding.sessionId, binding.nonce, binding.epoch, tab?.agent_runtime_config?.launchProfile]),
    eligible: isGeneralAgent(tab) && !tabId.startsWith("mesh:") && !tab?.remote_peer_id && !tab?.remote_tab_id
      && !tab?.managed && !tab?.neighbor_authority,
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

export function accountAccessKind(reason: unknown): AccountAccessKind | undefined {
  if (!isProvenPrewriteAuthRefusal(reason)) return;
  const code = prewriteAuthDetail(extractErrorText(reason)).split(":", 1)[0];
  if (Object.prototype.hasOwnProperty.call(ACCESS_CODES, code)) return ACCESS_CODES[code as keyof typeof ACCESS_CODES];
}

/** Extracts the real provider/host refusal detail for display beside the composer. */
export function formatPrewriteAuthRefusal(reason: unknown): string {
  const message = extractErrorText(reason).trim();
  const detail = prewriteAuthDetail(message);
  if (accountAccessKind(reason)) {
    return detail.slice(detail.indexOf(":") + 1).trim() || DEFAULT_AUTH_BLOCKED_MESSAGE;
  }
  if (detail) return detail;
  if (message.includes(AUTH_AUTHORITY_BLOCKED)) {
    return DEFAULT_AUTH_BLOCKED_MESSAGE;
  }
  return message || DEFAULT_AUTH_BLOCKED_MESSAGE;
}

type AccessClock = { now: () => number; schedule: (action: () => void, delay: number) => () => void };
const browserAccessClock: AccessClock = {
  now: () => performance.now(),
  schedule: (action, delay) => { const timer = setTimeout(action, delay); return () => clearTimeout(timer); },
};

function whileAccessActive<T>(operation: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const stop = () => resolve(undefined);
    if (signal.aborted) resolve(undefined);
    else signal.addEventListener("abort", stop, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export async function recoverTemporaryAccess(
  startedAt: number,
  owner: AbortSignal,
  check: () => Promise<AccountAccessResult>,
  reportChecking: () => void,
  clock: AccessClock = browserAccessClock,
): Promise<AccountAccessResult> {
  const remaining = startedAt + 60_000 - clock.now();
  if (owner.aborted) return "stopped";
  if (remaining <= 0) return "settings";
  const lifetime = new AbortController();
  const cancel = () => lifetime.abort();
  owner.addEventListener("abort", cancel, { once: true });
  const deadline = clock.schedule(cancel, remaining);
  try {
    for (let attempt = 1; attempt < 15 && !lifetime.signal.aborted; attempt++) {
      let stopWaiting = () => {};
      await whileAccessActive(new Promise<void>(resolve => {
        stopWaiting = clock.schedule(resolve, Math.min(250 * 2 ** (attempt - 1), 4000));
      }), lifetime.signal);
      stopWaiting();
      if (lifetime.signal.aborted || clock.now() >= startedAt + 60_000) break;
      if (clock.now() - startedAt >= 750) reportChecking();
      const result = await whileAccessActive(check(), lifetime.signal);
      if (lifetime.signal.aborted || clock.now() >= startedAt + 60_000) break;
      if (result && result !== "temporary") return result;
    }
    return owner.aborted ? "stopped" : "settings";
  } catch {
    return owner.aborted ? "stopped" : "settings";
  } finally {
    deadline();
    owner.removeEventListener("abort", cancel);
  }
}

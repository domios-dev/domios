import { msg } from "../../i18n";
import type { DeliverySend } from "./chatDeliveryModel";
import { deliveryState, isWaitingForRemotePeer } from "./chatDeliveryModel";

export const REMOTE_CHAT_CHANGED_ERROR = msg("Not sent: the chat has changed since");

export interface RemoteWaitAuthority {
  account: string | null;
  peerPublicKey: string;
  pairedAt: string;
  tabId: string;
  providerId: string | null;
  sessionId: string | null;
  bindingNonce: string | null;
}

export type RemoteWaitAuthorityVerdict =
  | "match"
  | "pending_identity"
  | "foreign_identity"
  | "conversation_changed";

export interface WebLockManager {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export function remoteFlushLockName(tabId: string): string {
  return `domios:remote-send-flush:${tabId}`;
}

export function resolveWebLocks(override?: WebLockManager | null): WebLockManager | null {
  if (override !== undefined) return override;
  const locks = (globalThis as { navigator?: { locks?: WebLockManager } }).navigator?.locks;
  return locks && typeof locks.request === "function" ? locks : null;
}

export function buildRemoteWaitAuthority(
  peerIdentity: { account: string | null; peerPublicKey: string; pairedAt: string } | null | undefined,
  tabId: string,
  tab: { agent_type?: string | null; session_binding_nonce?: string | null } | null | undefined,
  agentSessionId: string | null | undefined,
): RemoteWaitAuthority | null {
  if (!peerIdentity || !peerIdentity.peerPublicKey) return null;
  return {
    account: peerIdentity.account,
    peerPublicKey: peerIdentity.peerPublicKey,
    pairedAt: peerIdentity.pairedAt,
    tabId,
    providerId: tab?.agent_type ?? null,
    sessionId: agentSessionId ?? null,
    bindingNonce: tab?.session_binding_nonce ?? null,
  };
}

/** Strict authority check for automatic flushing: when in doubt, never send by itself. */
export function classifyRemoteWaitAuthority(
  saved: RemoteWaitAuthority | undefined,
  current: RemoteWaitAuthority | null | undefined,
): RemoteWaitAuthorityVerdict {
  if (!current) return "pending_identity";
  if (!saved || !saved.peerPublicKey) return "conversation_changed";
  if (
    saved.account !== current.account
    || saved.peerPublicKey !== current.peerPublicKey
    || saved.pairedAt !== current.pairedAt
    || saved.tabId !== current.tabId
  ) {
    return "foreign_identity";
  }
  if (!saved.providerId || !current.providerId || saved.providerId !== current.providerId) {
    return "conversation_changed";
  }
  // Without a bound session (or across restarts), the original non-null launch nonce must match.
  if (!saved.bindingNonce || !current.bindingNonce || saved.bindingNonce !== current.bindingNonce) {
    return "conversation_changed";
  }
  if (saved.sessionId !== current.sessionId) {
    return "conversation_changed";
  }
  return "match";
}

/** Waiting/unwritten remote records from another account, peer key, or pairing are dropped from this view. */
export function isForeignRemoteWait(
  send: Pick<DeliverySend, "remoteAuthority" | "status" | "echo">,
  current: RemoteWaitAuthority | null | undefined,
): boolean {
  if (!send.remoteAuthority || !current || send.status || send.echo) return false;
  return classifyRemoteWaitAuthority(send.remoteAuthority, current) === "foreign_identity";
}

export type RemoteFlushHeadAction =
  | { kind: "idle" }
  | { kind: "barrier" }
  | { kind: "settle_changed"; send: DeliverySend }
  | { kind: "flush"; send: DeliverySend };

export function nextRemoteFlushAction(
  sends: readonly DeliverySend[],
  options: {
    currentAuthority: RemoteWaitAuthority | null | undefined;
    hasWebLock: boolean;
    isClaimed: (send: DeliverySend) => boolean;
  },
): RemoteFlushHeadAction {
  const { currentAuthority, hasWebLock, isClaimed } = options;
  for (const send of sends) {
    if (send.dismissed || deliveryState(send) === "delivered") continue;
    if (isForeignRemoteWait(send, currentAuthority)) continue;
    if (send.remotePreparing || isClaimed(send) || deliveryState(send) === "sending") return { kind: "barrier" };
    if (!isWaitingForRemotePeer(send)) continue;
    const verdict = classifyRemoteWaitAuthority(send.remoteAuthority, currentAuthority);
    if (verdict === "pending_identity") return { kind: "barrier" };
    if (verdict === "foreign_identity") continue;
    if (verdict === "conversation_changed") return { kind: "settle_changed", send };
    if (!hasWebLock && send.ownedLocally !== true) return { kind: "barrier" };
    return { kind: "flush", send };
  }
  return { kind: "idle" };
}

/** True when any earlier non-settled record (uploading, claimed, or waiting) precedes `beforeSendId`. */
export function hasEarlierRemoteQueueBarrier(
  sends: readonly DeliverySend[],
  beforeSendId: string | undefined,
  isClaimed: (send: DeliverySend) => boolean,
  currentAuthority?: RemoteWaitAuthority | null,
): boolean {
  for (const send of sends) {
    if (beforeSendId !== undefined && send.id === beforeSendId) break;
    if (send.dismissed) continue;
    if (isForeignRemoteWait(send, currentAuthority)) continue;
    const state = deliveryState(send);
    if (state === "delivered" || state === "failed" || state === "uncertain") continue;
    if (send.remotePreparing || isWaitingForRemotePeer(send) || isClaimed(send) || state === "sending") return true;
  }
  return false;
}

import { useLayoutEffect, useRef } from "react";
import type { NormalizedChatMessage as ChatMessage, TranscriptAuthority } from "@codeterm/chat-core";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import type { Tab } from "../../lib/types";
import type { ChatAttachmentState } from "./chatSessionAuthority";

export interface SwitchHandoffState {
  active: boolean;
  sourceSessionId: string | null;
  archiveCount: number;
}

interface HeldSwitchWindow<E extends { msg: ChatMessage }> {
  tabId: string;
  sourceSessionId: string;
  sourceNonce: string | null;
  sourceArchiveCount: number;
  targetNonce: string | null;
  resetToken: number;
  sessionKey: string;
  allMessages: ChatMessage[];
  enrichedMessages: E[];
}

export function switchHandoffForTab(
  tab: Pick<Tab, "agent_booting" | "context_epoch_archives"> | null | undefined,
): SwitchHandoffState {
  const archives = tab?.context_epoch_archives;
  const last = archives?.[archives.length - 1];
  const active = Boolean(tab?.agent_booting && last?.boundary === "provider_handoff" && last.session_id);
  return { active, sourceSessionId: active ? last!.session_id : null, archiveCount: archives?.length ?? 0 };
}

function appendOptimisticSends<T>(held: T[], live: T[], msgOf: (item: T) => ChatMessage): T[] {
  if (live.length === 0) return held;
  const seen = new Set(held.map((item) => msgOf(item).id));
  const sends = live.filter((item) => {
    const msg = msgOf(item);
    return msg.type === "user" && msg.sourceSessionId == null && !seen.has(msg.id);
  });
  return sends.length > 0 ? [...held, ...sends] : held;
}

export function useProviderSwitchHold<E extends { msg: ChatMessage }>(input: {
  tabId: string; agentSessionId: string | null; windowKey: string; sessionBindingNonce: string | null | undefined;
  switchHandoff?: SwitchHandoffState | null; resetToken: number; committedRows: readonly ChatMessage[];
  allMessages: ChatMessage[]; enrichedMessages: E[]; snapshotReady: boolean; windowAuthority: TranscriptAuthority | null; attachmentState: ChatAttachmentState;
}) {
  const { tabId, agentSessionId, windowKey, sessionBindingNonce, switchHandoff, resetToken, committedRows, allMessages, enrichedMessages, snapshotReady, windowAuthority, attachmentState } = input;
  const isRemote = parseCompositeTabId(tabId) !== null;
  const nonce = sessionBindingNonce ?? null;
  const heldRef = useRef<HeldSwitchWindow<E> | null>(null);
  const windowAuthorityMatches = windowAuthority != null
    && windowAuthority.sourceSessionId === agentSessionId
    && windowAuthority.sessionBindingNonce === nonce;
  const hasCurrentAuthorityRows = committedRows.length > 0 && (snapshotReady || windowAuthorityMatches);
  const attaching = !snapshotReady && attachmentState !== "failed" && attachmentState !== "awaiting_session";
  const matches = (held: HeldSwitchWindow<E> | null) => Boolean(
    !isRemote && held && held.tabId === tabId && held.resetToken === resetToken
    && switchHandoff?.active && switchHandoff.sourceSessionId === held.sourceSessionId
    && switchHandoff.archiveCount > held.sourceArchiveCount
    && (nonce === held.sourceNonce || held.targetNonce === null || nonce === held.targetNonce)
    && !hasCurrentAuthorityRows && attaching,
  );
  useLayoutEffect(() => {
    if (isRemote) { heldRef.current = null; return; }
    if (heldRef.current && (heldRef.current.tabId !== tabId || heldRef.current.resetToken !== resetToken)) heldRef.current = null;
    if (hasCurrentAuthorityRows && agentSessionId != null) {
      const ids = new Set(committedRows.map((row) => row.id));
      const snapEnriched = enrichedMessages.filter((entry) => ids.has(entry.msg.id));
      if (snapEnriched.length > 0) {
        heldRef.current = {
          tabId, sourceSessionId: agentSessionId, sourceNonce: nonce, sourceArchiveCount: switchHandoff?.archiveCount ?? 0,
          targetNonce: null, resetToken, sessionKey: windowKey,
          allMessages: allMessages.filter((row) => ids.has(row.id)), enrichedMessages: snapEnriched,
        };
      }
      return;
    }
    const active = heldRef.current;
    if (!matches(active)) { heldRef.current = null; return; }
    if (active && active.targetNonce === null && nonce !== null && nonce !== active.sourceNonce) {
      heldRef.current = { ...active, targetNonce: nonce };
    }
  }, [isRemote, tabId, agentSessionId, windowKey, nonce, switchHandoff?.active, switchHandoff?.sourceSessionId, switchHandoff?.archiveCount, resetToken, committedRows, hasCurrentAuthorityRows, allMessages, enrichedMessages, snapshotReady, attachmentState]);

  const held = heldRef.current;
  if (!matches(held) || !held) {
    return { allMessages, enrichedMessages, holdingSwitchWindow: false, displaySessionKey: windowKey };
  }
  return {
    allMessages: appendOptimisticSends(held.allMessages, allMessages, (row) => row),
    enrichedMessages: appendOptimisticSends(held.enrichedMessages, enrichedMessages, (entry) => entry.msg),
    holdingSwitchWindow: true,
    displaySessionKey: held.sessionKey,
  };
}

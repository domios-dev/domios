import { useEffect, useRef, useState } from "react";
import type { NormalizedChatMessage as ChatMessage } from "@codeterm/chat-core";
import { preferProviderSwitchStatus } from "../Sidebar/providerSwitchStatusModel";
import type { ProviderSwitchStatus } from "../Sidebar/tabProviderMenu";
import { fetchProviderSwitchStatus, subscribeProviderSwitchStatus } from "../../lib/providerSwitchObserver";
import type { ChatAttachmentState } from "./chatSessionAuthority";

type SwitchPhase = "pending" | "running" | "completed" | "failed";
const MAX_TERMINAL_OPS = 32;

interface HeldSwitchSnapshot<E extends { msg: ChatMessage }> {
  operationId: string;
  phase: SwitchPhase;
  sourceWindowKey: string;
  sourceNonce: string | null;
  leftSource: boolean;
  transitionNonce: string | null;
  terminalAuthority: string | null;
  sessionKey: string;
  allMessages: ChatMessage[];
  enrichedMessages: E[];
}

function snapshotCommitted<E extends { msg: ChatMessage }>(
  committedRows: readonly ChatMessage[],
  allMessages: ChatMessage[],
  enrichedMessages: E[],
): { allMessages: ChatMessage[]; enrichedMessages: E[] } {
  const ids = new Set(committedRows.map((row) => row.id));
  return {
    allMessages: allMessages.filter((row) => ids.has(row.id)),
    enrichedMessages: enrichedMessages.filter((entry) => ids.has(entry.msg.id)),
  };
}

function appendUnique<T>(held: T[], live: T[], idOf: (item: T) => string): T[] {
  if (live.length === 0) return held;
  const seen = new Set(held.map(idOf));
  const extra = live.filter((item) => !seen.has(idOf(item)));
  return extra.length > 0 ? [...held, ...extra] : held;
}

export function useProviderSwitchHold<E extends { msg: ChatMessage }>(input: {
  tabId: string;
  windowKey: string;
  sessionBindingNonce: string | null | undefined;
  active: boolean;
  resetToken: number;
  hasTranscriptAuthority: boolean;
  committedRows: readonly ChatMessage[];
  allMessages: ChatMessage[];
  enrichedMessages: E[];
  snapshotReady: boolean;
  attachmentState: ChatAttachmentState;
}) {
  const { tabId, windowKey, sessionBindingNonce, active, resetToken, hasTranscriptAuthority, committedRows, allMessages, enrichedMessages, snapshotReady, attachmentState } = input;
  const nonce = sessionBindingNonce ?? null;
  const authorityKey = `${windowKey}|${nonce ?? ""}`;
  const [, bump] = useState(0);
  const heldRef = useRef<HeldSwitchSnapshot<E> | null>(null);
  const opRef = useRef<ProviderSwitchStatus | null>(null);
  const terminalOpsRef = useRef(new Set<string>());
  const reconcileSeqRef = useRef(0);
  const scopeRef = useRef({ tabId, resetToken });

  if (scopeRef.current.tabId !== tabId) {
    scopeRef.current = { tabId, resetToken };
    heldRef.current = null;
    opRef.current = null;
    terminalOpsRef.current.clear();
    reconcileSeqRef.current += 1;
  } else if (scopeRef.current.resetToken !== resetToken) {
    scopeRef.current.resetToken = resetToken;
    heldRef.current = null;
  }

  const latestRef = useRef({ windowKey, nonce, committedRows, allMessages, enrichedMessages });
  latestRef.current = { windowKey, nonce, committedRows, allMessages, enrichedMessages };

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const rememberTerminal = (operationId: string) => {
      terminalOpsRef.current.add(operationId);
      if (terminalOpsRef.current.size > MAX_TERMINAL_OPS) {
        const oldest = terminalOpsRef.current.values().next().value;
        if (oldest !== undefined) terminalOpsRef.current.delete(oldest);
      }
    };
    const applyStatus = (incoming: ProviderSwitchStatus) => {
      if (!alive || incoming.tab_id !== tabId || terminalOpsRef.current.has(incoming.operation_id)) return;
      const current = opRef.current;
      const preferred = preferProviderSwitchStatus(current?.operation_id === incoming.operation_id ? current : undefined, incoming);
      const phase = preferred.phase === "pending" || preferred.phase === "running"
        || preferred.phase === "completed" || preferred.phase === "failed" ? preferred.phase : null;
      if (!phase) return;
      if (phase === "completed" || phase === "failed") {
        rememberTerminal(preferred.operation_id);
        if (opRef.current?.operation_id === preferred.operation_id) opRef.current = null;
        if (heldRef.current?.operationId === preferred.operation_id) {
          heldRef.current = { ...heldRef.current, phase };
          bump((n) => n + 1);
        }
        return;
      }
      if (current && current.operation_id !== preferred.operation_id) {
        rememberTerminal(current.operation_id);
        reconcileSeqRef.current += 1;
      }
      opRef.current = preferred;
      if (heldRef.current?.operationId !== preferred.operation_id) {
        const latest = latestRef.current;
        const snap = snapshotCommitted(latest.committedRows, latest.allMessages, latest.enrichedMessages);
        if (snap.enrichedMessages.length > 0) {
          heldRef.current = {
            operationId: preferred.operation_id, phase,
            sourceWindowKey: latest.windowKey, sourceNonce: latest.nonce,
            leftSource: false, transitionNonce: null, terminalAuthority: null,
            sessionKey: latest.windowKey, ...snap,
          };
        }
      } else {
        heldRef.current = { ...heldRef.current, phase };
      }
    };
    const sub = subscribeProviderSwitchStatus(tabId, applyStatus, () => {
      const activeOp = opRef.current;
      if (!activeOp || terminalOpsRef.current.has(activeOp.operation_id)) return;
      const expectedId = activeOp.operation_id;
      const seq = ++reconcileSeqRef.current;
      void fetchProviderSwitchStatus(tabId, expectedId).then((status) => {
        if (!alive || reconcileSeqRef.current !== seq || opRef.current?.operation_id !== expectedId) return;
        if (status) applyStatus(status);
      }).catch(() => undefined);
    });
    return () => { alive = false; reconcileSeqRef.current += 1; sub.stop(); };
  }, [active, tabId]);

  const live = { allMessages, enrichedMessages, holdingSwitchWindow: false, displaySessionKey: windowKey };
  const held = heldRef.current;
  if (!held) return live;
  const drop = () => { heldRef.current = null; return live; };

  const hasCommitted = committedRows.length > 0;
  const onSource = windowKey === held.sourceWindowKey && nonce === held.sourceNonce;
  if (!onSource) held.leftSource = true;
  if (!held.leftSource && onSource && !hasCommitted && !hasTranscriptAuthority) return drop();

  if (held.phase === "pending" || held.phase === "running") {
    if (nonce !== held.sourceNonce) held.transitionNonce = nonce;
    if (hasCommitted) {
      const snap = snapshotCommitted(committedRows, allMessages, enrichedMessages);
      if (snap.enrichedMessages.length > 0) heldRef.current = { ...held, sessionKey: windowKey, ...snap };
      return live;
    }
  } else {
    if (hasCommitted) return drop();
    const attachedSettled = attachmentState === "failed"
      || (snapshotReady && (attachmentState === "attached" || attachmentState === "awaiting_store"));
    if (held.phase === "failed") {
      const leftSwitch = (nonce !== held.sourceNonce && nonce !== held.transitionNonce)
        || (held.sourceNonce === null && windowKey !== held.sourceWindowKey);
      const settledEmptySource = attachmentState === "awaiting_session" && nonce === held.sourceNonce;
      if (leftSwitch || attachedSettled || settledEmptySource) return drop();
    } else {
      if (held.terminalAuthority === null) held.terminalAuthority = authorityKey;
      if (held.terminalAuthority !== authorityKey || attachedSettled || attachmentState === "awaiting_session") return drop();
    }
  }

  return {
    allMessages: appendUnique(held.allMessages, allMessages, (row) => row.id),
    enrichedMessages: appendUnique(held.enrichedMessages, enrichedMessages, (entry) => entry.msg.id),
    holdingSwitchWindow: true,
    displaySessionKey: held.sessionKey,
  };
}

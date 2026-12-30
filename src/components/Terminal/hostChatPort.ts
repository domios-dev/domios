import { HostTranscriptUnavailableError, type HostTranscriptChange, type HostTranscriptPageResult, type HostTranscriptPort, type HostTranscriptRead } from "@codeterm/chat-core";
import { invoke, listen } from "../../lib/bridge";
import { readChatHistoryPage } from "./chatHistorySearch";

interface StartReply {
  transcript?: HostTranscriptRead;
  subscription_id?: string | null;
  source_session_id?: string | null;
  session_binding_nonce?: string | null;
}
interface Lease { id: string; release: () => void }
export interface HostChatPort extends HostTranscriptPort {
  around(id: string, epoch: string, signal: AbortSignal): Promise<HostTranscriptPageResult>;
}
let subscriptionSequence = 0;

export function createHostChatPort(tabId: string, sessionId: string | null, bindingNonce: string | null): HostChatPort {
  const leases = new WeakMap<AbortSignal, Lease>();
  const stop = (subscriptionId: string) => { void invoke("chat_stop", { tabId, subscriptionId }).catch(() => {}); };
  const targetPage = async (id: string, epoch: string, kind: "before" | "after" | "around", signal: AbortSignal) => {
    const reply = await readChatHistoryPage(signal, signal => invoke<{ transcript?: HostTranscriptPageResult }>("chat_page", {
      tabId, epoch, target: { kind, id }, signal,
    }));
    signal.throwIfAborted();
    if (!reply.transcript) throw new Error("Chat history reply has no host transcript");
    if (reply.transcript.kind === "page" && reply.transcript.page.epoch !== epoch) return { kind: "unavailable", reason: "epoch_changed" } as const;
    return reply.transcript;
  };
  const adjacentPage = async (id: string, epoch: string, kind: "before" | "after", signal: AbortSignal) => {
    const result = await targetPage(id, epoch, kind, signal);
    if (result.kind === "unavailable") throw new HostTranscriptUnavailableError(result.reason);
    return result.page;
  };
  return {
    async subscribe(changed, signal) {
      const id = globalThis.crypto?.randomUUID?.() ?? `${tabId}-host-reader-${++subscriptionSequence}`;
      let released = false;
      const unlisten = await listen<{ tab_id: string; transcript_change?: HostTranscriptChange }>(`tab-chat-msg-${tabId}`, event => {
        if (!signal.aborted && event.payload.tab_id === tabId && event.payload.transcript_change) changed(event.payload.transcript_change);
      });
      const release = () => {
        if (released) return;
        released = true;
        leases.delete(signal);
        signal.removeEventListener("abort", release);
        unlisten(); stop(id);
      };
      const lease = { id, release };
      leases.set(signal, lease);
      if (signal.aborted) release();
      else signal.addEventListener("abort", release, { once: true });
      return release;
    },
    async page(signal, known) {
      const lease = leases.get(signal);
      if (!lease || signal.aborted) throw new Error("Chat reader is not subscribed");
      const reply = await readChatHistoryPage(signal, signal => invoke<StartReply>("chat_start", {
        tabId, agentSessionId: sessionId, subscriptionId: lease.id, ...(known ? { knownCut: known } : {}), signal,
      }).then(reply => {
        if (signal.aborted) stop(lease.id);
        return reply;
      }));
      signal.throwIfAborted();
      if (reply.subscription_id !== lease.id || reply.source_session_id !== sessionId
        || (reply.session_binding_nonce ?? null) !== bindingNonce || !reply.transcript) {
        lease.release();
        throw new Error("Chat attachment does not belong to this reader");
      }
      return reply.transcript;
    },
    async backfill(before, epoch, signal, beforeId) {
      if (beforeId) return adjacentPage(beforeId, epoch, "before", signal);
      const reply = await readChatHistoryPage(signal, signal => invoke<{ transcript?: HostTranscriptRead }>("chat_backfill", {
        tabId, beforeOffset: before, offsetKind: "items", signal,
      }));
      signal.throwIfAborted();
      if (reply.transcript?.kind !== "page") throw new Error("Chat history reply has no host page");
      if (reply.transcript.page.epoch !== epoch) throw new HostTranscriptUnavailableError("epoch_changed");
      return reply.transcript.page;
    },
    newer: (id, epoch, signal) => adjacentPage(id, epoch, "after", signal),
    around: (id, epoch, signal) => targetPage(id, epoch, "around", signal),
  };
}

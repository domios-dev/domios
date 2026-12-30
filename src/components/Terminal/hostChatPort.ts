import { HostTranscriptUnavailableError, type HostTranscriptPageResult, type HostTranscriptPort, type HostTranscriptRead } from "@codeterm/chat-core";
import { invoke } from "../../lib/bridge";
import { readChatHistoryPage } from "./chatHistorySearch";
import { subscribeHostChatEvents } from "./hostChatEvents";
import { isInterruptedChatRead } from "./chatStartFlight";
import { RetryableMuxError } from "../../lib/streamMux";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { remoteChatFailure } from "../../lib/remoteChatState";
import { setRemoteChatFailure } from "../../lib/remoteChatStatus";
import { publishRemoteTransportState } from "../../lib/remoteTabTransportState";

interface StartReply {
  transcript?: HostTranscriptRead;
  subscription_id?: string | null;
  pending?: boolean;
}
interface Lease { id: string; release: () => void }
export interface HostChatPort extends HostTranscriptPort {
  around(id: string, epoch: string, signal: AbortSignal): Promise<HostTranscriptPageResult>;
}
let subscriptionSequence = 0;

export function createHostChatPort(tabId: string): HostChatPort {
  const remote = parseCompositeTabId(tabId);
  const leases = new WeakMap<AbortSignal, Lease>();
  const stop = (subscriptionId: string) => { void invoke("chat_stop", { tabId, subscriptionId }).catch(() => {}); };
  const targetPage = async (id: string, epoch: string, kind: "before" | "after" | "around", signal: AbortSignal): Promise<HostTranscriptPageResult> => {
    const reply = await readChatHistoryPage(signal, signal => invoke<{ transcript?: HostTranscriptPageResult }>("chat_page", {
      tabId, epoch, target: { kind, id }, hostTranscript: true, signal,
    }));
    signal.throwIfAborted();
    if (!reply.transcript) throw new Error("Chat history reply has no host transcript");
    if (reply.transcript.kind === "page" && reply.transcript.page.epoch !== epoch) return { kind: "unavailable", reason: "epoch_changed" };
    return reply.transcript;
  };
  const adjacentPage = async (id: string, epoch: string, kind: "before" | "after", signal: AbortSignal) => {
    const result = await targetPage(id, epoch, kind, signal);
    if (result.kind === "unavailable") throw new HostTranscriptUnavailableError(result.reason, result.detail);
    return result.page;
  };
  return {
    isInterruptedRead: isInterruptedChatRead,
    isCarrierInterruptedRead: error => error instanceof RetryableMuxError,
    onReadFailure(error) { if (remote) setRemoteChatFailure(tabId, remoteChatFailure(error)); },
    onReadSuccess() {
      if (remote) { setRemoteChatFailure(tabId); publishRemoteTransportState(tabId, "chat", "available"); }
    },
    async subscribe(changed, signal, recover) {
      const id = globalThis.crypto?.randomUUID?.() ?? `${tabId}-host-reader-${++subscriptionSequence}`;
      let released = false;
      const unlisten = await subscribeHostChatEvents(tabId, changed, signal, recover);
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
        tabId, subscriptionId: lease.id, hostTranscript: true, ...(known ? { knownCut: known } : {}), signal,
      }).then(reply => {
        if (signal.aborted) stop(lease.id);
        return reply;
      }));
      signal.throwIfAborted();
      if (reply.subscription_id !== lease.id) {
        lease.release();
        throw new Error("Chat attachment does not belong to this reader");
      }
      if (!reply.transcript) {
        lease.release();
        throw Object.assign(new Error("version_unsupported: Remote host does not support this chat transcript version"), {
          status: 426,
          code: "version_unsupported",
        });
      }
      return { ...reply.transcript, pending: reply.pending === true };
    },
    async backfill(before, epoch, signal, beforeId) {
      if (beforeId) return adjacentPage(beforeId, epoch, "before", signal);
      const reply = await readChatHistoryPage(signal, signal => invoke<{ transcript?: HostTranscriptRead }>("chat_backfill", {
        tabId, beforeOffset: before, offsetKind: "items", hostTranscript: true, signal,
      }));
      signal.throwIfAborted();
      if (reply.transcript?.kind === "unavailable") throw new HostTranscriptUnavailableError(reply.transcript.reason, reply.transcript.detail);
      if (reply.transcript?.kind !== "page") throw new Error("Chat history reply has no host page");
      if (reply.transcript.page.epoch !== epoch) throw new HostTranscriptUnavailableError("epoch_changed");
      return reply.transcript.page;
    },
    newer: (id, epoch, signal) => adjacentPage(id, epoch, "after", signal),
    around: (id, epoch, signal) => targetPage(id, epoch, "around", signal),
  };
}

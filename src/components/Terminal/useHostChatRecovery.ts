import { useEffect } from "react";
import { currentEventStreamId, EVENT_STREAM_APPLICATION_READY, EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { peerEventRail } from "../../lib/peerEventRail";
import { onResync } from "../../lib/resync";
import { resyncRequiresTranscriptRecovery } from "../../lib/resyncModel";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { onRemotePeerOnline } from "../../lib/remoteChatStatus";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { CHAT_REATTACHED_EVENT } from "./chatReattach";
import { subscribeHostChatEvents } from "./hostChatEvents";
import type { HostChatSessionReader } from "./useHostChatReader";

/** Recovery owns no row data or host lease and survives a failed attachment releasing its lease. */
export function useHostChatRecovery(tabId: string, session: HostChatSessionReader, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const lifetime = new AbortController(), remote = parseCompositeTabId(tabId);
    let stopStream: (() => void) | undefined, registering = false;
    let remoteReconcilePending = false;
    const registerControl = () => {
      if (registering || stopStream || lifetime.signal.aborted) return;
      registering = true;
      void subscribeHostChatEvents(tabId, change => {
        session.current()?.recoverChange(change);
      }, lifetime.signal, (loss, carrier) => recover(loss, carrier)).then(stop => {
        if (lifetime.signal.aborted) stop(); else stopStream = stop;
      }).catch(() => {}).finally(() => { registering = false; });
    };
    const recover = (loss = true, carrier?: string) => {
      if (lifetime.signal.aborted) return;
      const reader = session.current();
      if (remote && reader?.snapshot().phase === "attaching") remoteReconcilePending = true;
      else reader?.refresh(loss, carrier);
      registerControl();
    };
    const manual = (event: Event) => {
      if ((event as CustomEvent<{ tabId?: string }>).detail?.tabId !== tabId) return;
      const reader = session.current();
      if (reader) void reader.attach(); else session.open();
      registerControl();
    };
    const stops = [onResync(reason => recover(resyncRequiresTranscriptRecovery(reason)))];
    stops.push(session.subscribe(() => {
      if (!remoteReconcilePending) return;
      const phase = session.current()?.snapshot().phase;
      if (phase === "attached" || phase === "pending" || phase === "failed") {
        remoteReconcilePending = false;
        if (phase === "failed") recover();
      }
    }));
    if (remote) {
      stops.push(onRemotePeerOnline(remote.peerId, recover));
      stops.push(peerEventRail.observe(remote.peerId, event => { if (event.type === "reconcile") recover(); }));
    }
    window.addEventListener(CHAT_REATTACHED_EVENT, manual);
    const ready = () => recover(false, currentEventStreamId() ?? undefined);
    window.addEventListener(EVENT_STREAM_READY, ready);
    window.addEventListener(EVENT_STREAM_APPLICATION_READY, ready);
    window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, ready);
    registerControl();
    return () => {
      lifetime.abort(); stopStream?.(); stops.forEach(stop => stop());
      window.removeEventListener(CHAT_REATTACHED_EVENT, manual);
      window.removeEventListener(EVENT_STREAM_READY, ready);
      window.removeEventListener(EVENT_STREAM_APPLICATION_READY, ready);
      window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, ready);
    };
  }, [tabId, session, enabled]);
}

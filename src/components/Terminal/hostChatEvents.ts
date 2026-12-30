import type { HostTranscriptChange } from "@codeterm/chat-core";
import { listen } from "../../lib/bridge";
import { currentEventStreamId, EVENT_STREAM_APPLICATION_READY, EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { onRemoteTabEventSignal } from "../../lib/remoteTabEvents";
import { onResync } from "../../lib/resync";
import { resyncRequiresTranscriptRecovery } from "../../lib/resyncModel";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { waitHostChatCarrier } from "./hostChatCarrier";

interface Reader {
  changed: (change: HostTranscriptChange) => void;
  recover: (loss?: boolean, carrier?: string) => void;
}
interface Stream {
  readers: Set<Reader>;
  ready: Promise<void>;
  stop: (() => void) | null;
  stopRecovery: () => void;
}
const streams = new Map<string, Stream>();

export async function subscribeHostChatEvents(tabId: string, changed: Reader["changed"], signal: AbortSignal, recover: Reader["recover"]): Promise<() => void> {
  signal.throwIfAborted();
  let stream = streams.get(tabId);
  const first = stream == null;
  if (!stream) {
    stream = { readers: new Set(), ready: Promise.resolve(), stop: null, stopRecovery: () => {} };
    streams.set(tabId, stream);
  }
  const owned = stream, reader = { changed, recover };
  owned.readers.add(reader);
  const release = () => {
    signal.removeEventListener("abort", release);
    owned.readers.delete(reader);
    if (owned.readers.size || streams.get(tabId) !== owned) return;
    streams.delete(tabId);
    owned.stopRecovery(); owned.stop?.(); owned.stop = null;
  };
  signal.addEventListener("abort", release, { once: true });
  if (first) {
    const recoverReaders = (loss = true, carrier?: string) => { for (const reader of [...owned.readers]) reader.recover(loss, carrier); };
    if (parseCompositeTabId(tabId)) {
      owned.stopRecovery = onRemoteTabEventSignal(`tab-chat-msg-${tabId}`, value => { if (value === "resync") recoverReaders(); });
    } else {
      const stopResync = onResync(reason => recoverReaders(resyncRequiresTranscriptRecovery(reason)));
      const ready = () => recoverReaders(false, currentEventStreamId() ?? undefined);
      if (typeof window !== "undefined") {
        window.addEventListener(EVENT_STREAM_READY, ready);
        window.addEventListener(EVENT_STREAM_APPLICATION_READY, ready);
        window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, ready);
      }
      owned.stopRecovery = () => {
        stopResync();
        if (typeof window !== "undefined") {
          window.removeEventListener(EVENT_STREAM_READY, ready);
          window.removeEventListener(EVENT_STREAM_APPLICATION_READY, ready);
          window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, ready);
        }
      };
    }
    owned.ready = listen<{ tab_id: string; transcript_change?: HostTranscriptChange }>(`tab-chat-msg-${tabId}`, event => {
      if (event.payload.tab_id !== tabId || !event.payload.transcript_change) return;
      for (const reader of [...owned.readers]) reader.changed(event.payload.transcript_change);
    }).then(stop => {
      if (streams.get(tabId) !== owned) stop();
      else owned.stop = stop;
    }).catch(error => {
      if (streams.get(tabId) === owned) streams.delete(tabId);
      owned.stopRecovery();
      throw error;
    });
  }
  try {
    await owned.ready; await waitHostChatCarrier(tabId, signal); signal.throwIfAborted();
    if (!parseCompositeTabId(tabId)) {
      const carrier = currentEventStreamId();
      if (carrier != null) recover(false, carrier);
    }
    return release;
  }
  catch (error) { release(); throw error; }
}

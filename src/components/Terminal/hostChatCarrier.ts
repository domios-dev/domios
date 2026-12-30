import { withLinkedSignal } from "../../lib/abortLink";
import { currentEventStreamId, EVENT_STREAM_APPLICATION_READY, EVENT_STREAM_READY, hasEventStreamApplicationFrame } from "../../lib/eventStreamReady";
import { hasLiveRemoteTabEventStream, resumeRemoteTabEvents } from "../../lib/remoteTabEvents";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { onRemoteTransportState } from "../../lib/remoteTabTransportState";
import { REST_READ_TIMEOUT_MS } from "../../lib/restTimeoutPolicy";

export function waitHostChatCarrier(tabId: string, lifetime: AbortSignal): Promise<void> {
  return withLinkedSignal([lifetime], signal => new Promise<void>((resolve, reject) => {
    const remote = parseCompositeTabId(tabId);
    let stop = () => {};
    const cleanup = () => { stop(); signal.removeEventListener("abort", aborted); };
    const aborted = () => { cleanup(); reject(signal.reason); };
    const ready = () => remote ? hasLiveRemoteTabEventStream(tabId) : currentEventStreamId() != null || hasEventStreamApplicationFrame();
    const check = () => { if (!ready()) return; cleanup(); resolve(); };
    if (signal.aborted) { aborted(); return; }
    signal.addEventListener("abort", aborted, { once: true });
    if (remote) stop = onRemoteTransportState(value => {
      if (value.ordinaryTabId === tabId && value.channel === "chat" && value.availability === "available") check();
    });
    else {
      window.addEventListener(EVENT_STREAM_READY, check);
      window.addEventListener(EVENT_STREAM_APPLICATION_READY, check);
      stop = () => {
        window.removeEventListener(EVENT_STREAM_READY, check);
        window.removeEventListener(EVENT_STREAM_APPLICATION_READY, check);
      };
    }
    check();
    if (remote && !ready()) resumeRemoteTabEvents(remote.peerId);
  }), REST_READ_TIMEOUT_MS);
}

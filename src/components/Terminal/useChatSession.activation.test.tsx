import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { HostTranscriptChange, HostTranscriptRow } from "@codeterm/chat-core";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  DEFAULT_HOST_EPOCH,
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartChanges,
  hostStartPage,
} from "./hostTranscript.testSupport";

const dom = new Window({ url: "http://localhost/" });
for (const [key, value] of Object.entries({ window: dom, document: dom.document,
  navigator: dom.navigator, HTMLElement: dom.HTMLElement, Event: dom.Event, CustomEvent: dom.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true })) {
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

async function main() {
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");
  const handlers = new Map<string, (event: { payload: unknown }) => void>();
  bridge.__setListenForTest((async (event: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(event, handler);
    return () => { handlers.delete(event); };
  }) as never);
  const { RetryableMuxError } = await import("../../lib/streamMux");
  const { TERMINAL_VIEWER_RECONNECTED_EVENT } = await import("../../lib/terminalViewerEvents");
  setEventStreamId("fixture-stream");
  clearHostChatPictures();

  const epoch = DEFAULT_HOST_EPOCH;
  let revision = 1;
  let nextSeq = 2;
  let rows: HostTranscriptRow[] = [hostRow("initial", 1, "initial")];
  const journal: HostTranscriptChange[] = [];
  let fullPages = 0;
  let carrierStalled = false;
  const catchups: Array<{ epoch: string; revision: number }> = [];

  bridge.__setInvokeForTest((async (command: string, args: Record<string, unknown>) => {
    if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
    if (command === "chat_start") {
      const known = args.knownCut as { epoch: string; revision: number } | undefined;
      if (known) {
        catchups.push(known);
        if (carrierStalled) throw new RetryableMuxError("/api/tabs/activation/chat-raw/start", "Mux carrier stopped delivering");
        const missed = journal.filter(entry => entry.revision > known.revision);
        return hostStartChanges(args.subscriptionId, epoch, revision, missed);
      }
      fullPages++;
      if (carrierStalled) throw new RetryableMuxError("/api/tabs/activation/chat-raw/start", "Mux carrier stopped delivering");
      return hostStartPage(args.subscriptionId, hostPage([...rows], { epoch, revision }));
    }
    return {};
  }) as never);

  let shown: string[] = [];
  let shownError: string | null = null;
  function Harness({ active }: { active: boolean }) {
    const session = useChatSession({ tabId: "activation", agentSessionId: "own-session",
      sessionBindingNonce: "own-nonce", active, retainAttachment: true, live: active });
    shown = session.allMessages.map(message => message.id);
    shownError = session.error;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = async (active: boolean) => {
    await act(async () => {
      root.render(createElement(Harness, { active }));
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const append = (id: string, deliver: boolean) => {
    const nextRow = hostRow(id, nextSeq++, id);
    rows = [...rows, nextRow];
    revision += 1;
    const change = hostChange(revision, { epoch, upserts: [nextRow] });
    journal.push(change);
    if (deliver) handlers.get("tab-chat-msg-activation")?.({ payload: hostChatEvent("activation", change) });
  };
  try {
    await render(true);
    assert.deepEqual(shown, ["initial"]);
    assert.equal(catchups.length, 0, "initial attachment already reconciles");
    assert.equal(fullPages, 1);

    await render(false);
    await act(async () => { append("hidden-delivered", true); append("hidden-lost", false); });
    assert.deepEqual(shown, ["initial"], "hidden rendering stays held");

    await render(true);
    assert.deepEqual(catchups, [{ epoch, revision: 2 }], "activation reads once from the last adopted cut");
    assert.deepEqual(shown, ["initial", "hidden-delivered", "hidden-lost"]);
    assert.equal(fullPages, 1, "activation catches up without a full page replacement");

    await render(true);
    assert.equal(catchups.length, 1, "ordinary render is not activation");
    console.log("PASS hidden final event reconciles on activation from the committed cut");

    await act(async () => { append("gap-lost", false); append("after-gap", true); });
    assert.deepEqual(catchups, [{ epoch, revision: 2 }], "a proven gap uses a full page instead of incremental catchup");
    assert.deepEqual(shown, ["initial", "hidden-delivered", "hidden-lost", "gap-lost", "after-gap"]);
    assert.equal(fullPages, 2);
    console.log("PASS revision gap repairs without remounting or losing missed rows");

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => append("background-lost", false));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.deepEqual(catchups, [{ epoch, revision: 2 }, { epoch, revision: 5 }]);
    assert.equal(shown[shown.length - 1], "background-lost");
    assert.equal(fullPages, 2);
    console.log("PASS window visibility return reconciles the selected tab");

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => append("phone-background", false));
    carrierStalled = true;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(catchups.length, 3, "return reads once from the committed cut");
    assert.equal(shownError, null, "a read lost with its carrier is not a chat error");
    assert.equal(shown[shown.length - 1], "background-lost");

    carrierStalled = false;
    await act(async () => window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT)));
    assert.equal(shown.filter(id => id === "phone-background").length, 1);
    assert.equal(shown[shown.length - 1], "phone-background");
    await act(async () => window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT)));
    assert.equal(shown.filter(id => id === "phone-background").length, 1, "a repeated catch-up adds no duplicate rows");
    console.log("PASS a read lost with a stalled carrier catches up once the event stream reconnects");
  } finally {
    await act(async () => root.unmount());
    bridge.__setInvokeForTest(null);
    bridge.__setListenForTest(null);
    clearHostChatPictures();
    setEventStreamId(null);
    await dom.happyDOM.abort();
    dom.close();
  }
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });

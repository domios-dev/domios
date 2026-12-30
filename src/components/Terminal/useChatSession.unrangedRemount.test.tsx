import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { HOST_LOADED_ROW_LIMIT, type HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartPage,
} from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";

const browser = new Window({ url: "http://localhost/" });
Object.defineProperties(globalThis, {
  window: { configurable: true, value: browser },
  document: { configurable: true, value: browser.document },
  navigator: { configurable: true, value: browser.navigator },
  Event: { configurable: true, value: browser.Event },
  CustomEvent: { configurable: true, value: browser.CustomEvent },
  IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
});

async function scenario(source: string, unbound = false) {
  clearHostChatPictures();
  setEventStreamId("fixture-stream");
  const session = unbound ? null : source;
  let handler: ((event: { payload: unknown }) => void) | undefined;
  let epoch = `epoch-${source}`;
  let revision = 1;
  let snapshot: HostTranscriptRow[] = [];
  let nonce = "nonce";
  let starts = 0;
  let stops = 0;
  __setListenForTest(async (name, callback) => {
    if (name !== `tab-chat-msg-${source}`) return () => {};
    handler = callback as typeof handler;
    return () => { handler = undefined; };
  });
  const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
    if (command === "chat_stop") { stops++; return; }
    if (command === "chat_start") {
      starts++;
      return hostStartPage(args?.subscriptionId, hostPage(snapshot, { epoch, revision }));
    }
    return {};
  };
  __setInvokeForTest(invoke as Parameters<typeof __setInvokeForTest>[0]);
  const host = document.createElement("main");
  document.body.append(host);
  function Harness() {
    const chat = useChatSession({ tabId: source, agentSessionId: session,
      sessionBindingNonce: nonce, allowUnboundAuthority: unbound });
    return createElement("output", null, JSON.stringify(chat.allMessages.map((row) => row.content)));
  }
  const mount = async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
      await Promise.resolve();
    });
    return root;
  };
  const total = HOST_LOADED_ROW_LIMIT + 100;
  const rows: HostTranscriptRow[] = Array.from({ length: total }, (_, index) =>
    hostRow(`row-${index}`, index, `row-${index}`),
  );
  const rendered = () => JSON.parse(host.textContent ?? "[]") as string[];
  const expected = rows.slice(-HOST_LOADED_ROW_LIMIT).map((row) => row.content);

  let root = await mount();
  await act(async () => {
    for (const row of rows) {
      revision += 1;
      handler?.({ payload: hostChatEvent(source, hostChange(revision, { epoch, upserts: [row] })) });
    }
  });
  assert.deepEqual(rendered(), expected);
  await act(async () => root.unmount());
  assert.equal(handler, undefined);

  // Remount with current host page retains bounded history cleanly.
  snapshot = rows;
  root = await mount();
  assert.deepEqual(rendered(), expected, `${source}: remount changed retained history`);
  await act(async () => root.unmount());

  clearHostChatPictures();
  root = await mount();
  assert.deepEqual(rendered(), expected, `${source}: cold snapshot replay changed retained history`);
  await act(async () => root.unmount());

  // Remount + live append advances the bounded window by one row.
  root = await mount();
  await act(async () => {
    revision += 1;
    handler?.({
      payload: hostChatEvent(source, hostChange(revision, {
        epoch,
        upserts: [hostRow("new-epoch", total, "new-epoch")],
      })),
    });
  });
  assert.deepEqual(rendered(), [...expected.slice(1), "new-epoch"], `${source}: live append after remount lost retained history`);
  await act(async () => root.unmount());

  // Binding rotation opens a clean epoch with no leaked rows.
  nonce = "rotated";
  epoch = `epoch-${source}-rotated`;
  revision = 1;
  snapshot = [];
  root = await mount();
  assert.deepEqual(rendered(), [], `${source}: prior binding leaked into a new authority`);
  await act(async () => root.unmount());
  assert.equal(starts, 5);
  assert.equal(stops, 5);
  host.remove();
}

async function main() {
  try {
    await scenario("structured-sse");
    await scenario("structured-rpc");
    await scenario("chat-backend", true);
  } finally {
    clearHostChatPictures();
    setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    await browser.happyDOM.abort();
  }
  console.log("Unranged remount, replay, authority rotation and retention passed");
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });

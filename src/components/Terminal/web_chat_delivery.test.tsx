import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { afterEach, expect, finish, it, vi } from "../../test/standaloneTest";

interface StreamHarness {
  controllers: Map<string, (frame: unknown) => void>;
  requests: string[];
}

interface MountedChat {
  host: HTMLDivElement;
  root: Root;
}

let bridge: typeof import("../../lib/bridge");
let webApi: typeof import("../../lib/webApi");
let webEvents: typeof import("../../lib/webEvents");
let eventStreamReady: typeof import("../../lib/eventStreamReady");
let hostChatPictures: typeof import("./hostChatPictures");
let hostTranscript: typeof import("./hostTranscript.testSupport");
let useChatSession: typeof import("./useChatSession")["useChatSession"];

// The origin mux outlives one harness, so channels keep using the stream opened first.
let mux: ReadableStreamDefaultController<Uint8Array> | undefined;

function installStream(): StreamHarness {
  const requests: string[] = [];
  const controllers = new Map<string, (frame: unknown) => void>();
  const encode = (frame: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/api/stream-mux/")) {
      if (init?.method === "POST") {
        const opened = JSON.parse(String(init.body)) as { channel: string; path: string };
        const channelUrl = new URL(opened.path, url).href;
        requests.push(channelUrl);
        mux!.enqueue(encode({ channel: opened.channel, open: true, status: 200, headers: [["content-type", "text/event-stream"]] }));
        const deliver = (frame: unknown) => {
          mux!.enqueue(encode({ channel: opened.channel, chunk: `data: ${JSON.stringify(frame)}

`, enc: "utf8" }));
        };
        controllers.set(channelUrl, deliver);
        if (opened.path === "/api/events/stream" || opened.path.includes("path=%2Fapi%2Fevents%2Fstream")) {
          deliver({ event_type: "placement-stream-ready", data: { stream_id: `stream-${requests.length}` } });
        }
        return Response.json({ accepted: true }, { status: 202 });
      }
      return Response.json({ ok: true });
    }
    return new Response(new ReadableStream<Uint8Array>({
      start(next) {
        if (url.pathname === "/api/stream-mux") mux = next;
        else {
          requests.push(String(input));
          controllers.set(String(input), (frame) => next.enqueue(encode(frame)));
        }
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  });
  return { controllers, requests };
}

function emitChat(
  stream: StreamHarness,
  eventTabId: string,
  payloadTabId: string,
  content: string,
  streamUrl = stream.requests[0],
): void {
  const frame = {
    boot: "web-chat-boot",
    seq: 1,
    event_type: `tab-chat-msg-${eventTabId}`,
    data: hostTranscript.hostChatEvent(
      payloadTabId,
      hostTranscript.hostChange(2, {
        epoch: "web-chat-epoch",
        upserts: [hostTranscript.hostRow(`${eventTabId}-message`, 1, content, { type: "assistant", timestamp: "1" })],
      }),
    ),
  };
  const deliver = stream.controllers.get(streamUrl);
  expect(deliver !== undefined).toBe(true);
  deliver!(frame);
}

async function mountChat(tabId: string): Promise<MountedChat> {
  let resolveStart!: () => void;
  const started = new Promise<void>((resolve) => { resolveStart = resolve; });
  bridge.__setInvokeForTest(async (command, args) => {
    if (command === "chat_start") {
      resolveStart();
      return hostTranscript.hostStartPage(
        String(args?.subscriptionId ?? ""),
        hostTranscript.hostPage([], { epoch: "web-chat-epoch", revision: 1 }),
      ) as never;
    }
    if (command === "chat_send_status") return [] as never;
    return {} as never;
  });

  function Harness() {
    const chat = useChatSession({
      tabId,
      agentSessionId: "session-1",
      sessionBindingNonce: "binding-1",
    });
    return <output aria-label="Conversation">{chat.enrichedMessages.map(({ msg }) => msg.content).join("|")}</output>;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<Harness />);
    await started;
    await Promise.resolve();
    await Promise.resolve();
  });
  return { host, root };
}

async function settleDelivery(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function main(): Promise<void> {
  const chatWindow = new Window({ url: "http://codeterm.test/" });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: chatWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: chatWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: chatWindow.navigator });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: chatWindow.localStorage });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: chatWindow.sessionStorage });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: chatWindow.HTMLElement });
  Object.defineProperty(globalThis, "Node", { configurable: true, value: chatWindow.Node });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: chatWindow.Event });
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: chatWindow.CustomEvent });

  bridge = await import("../../lib/bridge");
  webApi = await import("../../lib/webApi");
  webEvents = await import("../../lib/webEvents");
  eventStreamReady = await import("../../lib/eventStreamReady");
  hostChatPictures = await import("./hostChatPictures");
  hostTranscript = await import("./hostTranscript.testSupport");
  ({ useChatSession } = await import("./useChatSession"));

  afterEach(async () => {
    bridge.__setInvokeForTest(null);
    bridge.__setListenForTest(null);
    sessionStorage.clear();
    webEvents.__resetWebEventsForTest();
    hostChatPictures.clearHostChatPictures();
    eventStreamReady.setEventStreamId(null);
    webApi.clearRelayTarget();
    localStorage.clear();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("renders a local-tab message delivered by the web SSE listen branch", async () => {
    webApi.setTokenFor(webApi.selfHost(), "local-token");
    const stream = installStream();
    const mounted = await mountChat("local-tab");

    expect(stream.requests[0]).toBe("http://codeterm.test/api/events/stream");
    emitChat(stream, "local-tab", "local-tab", "local web arrival");
    await settleDelivery();

    expect(mounted.host.textContent).toContain("local web arrival");
    await act(async () => mounted.root.unmount());
  });

  it("renders a peer-tab message through the web mesh-dropdown relay stream", async () => {
    webApi.setTokenFor(webApi.selfHost(), "local-token");
    webApi.setRelayTarget("peer-a", "Peer A");
    const stream = installStream();
    const mounted = await mountChat("peer-local-tab");

    expect(stream.requests[0]).toContain("/api/mesh/relay-stream?peer=peer-a&path=%2Fapi%2Fevents%2Fstream");
    emitChat(stream, "peer-local-tab", "peer-local-tab", "relay web arrival");
    await settleDelivery();

    expect(mounted.host.textContent).toContain("relay web arrival");
    await act(async () => mounted.root.unmount());
  });

  it("renders an attached composite-tab message through subscribeRemoteTabEvent", async () => {
    webApi.setTokenFor(webApi.selfHost(), "local-token");
    const stream = installStream();
    const mounted = await mountChat("mesh:peer-b/remote-tab");

    const remoteStreams = stream.requests.filter((url) => url.includes("peer=peer-b"));
    expect(remoteStreams.length).toBe(1);
    expect(remoteStreams[0]).toContain("tab=mesh%3Apeer-b%2Fremote-tab");
    emitChat(stream, "remote-tab", "remote-tab", "attached mesh arrival", remoteStreams[0]);
    await settleDelivery();

    expect(mounted.host.textContent).toContain("attached mesh arrival");
    await act(async () => mounted.root.unmount());
  });

  it("keeps a local desktop listener on the Tauri branch", () => {
    expect(bridge.localListenBranch(false)).toBe("web");
    expect(bridge.localListenBranch(true)).toBe("web");
  });

  finish();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

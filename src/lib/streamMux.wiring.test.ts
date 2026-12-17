import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGIN = window.location.origin;
const PEERS = 4;
const TABS_PER_PEER = 3;
const peerId = (index: number) => `928b06dd-1234-4567-890a-12345678900${index}`;
const remoteTab = (peer: number, tab: number) => `mesh:${peerId(peer)}/tab-${tab}`;

interface Channel { channel: string; path: string }

function fakeDaemon() {
  const longLived: Array<{ path: string; signal: AbortSignal | null | undefined }> = [];
  const opened: Channel[] = [];
  const released: string[] = [];
  const rpcs: Array<{ channel: string; method: string; path: string }> = [];
  let wire!: (frame: unknown) => void;
  const heads = new Set<string>();
  const push = (value: unknown) => {
    const frame = value as { channel: string; open?: boolean; content_type?: string; event?: string; data?: unknown; end?: unknown };
    const head = () => {
      if (heads.has(frame.channel)) return;
      heads.add(frame.channel);
      wire({ channel: frame.channel, open: true, status: 200, headers: [["content-type", frame.content_type ?? "text/event-stream"]] });
    };
    if (frame.open) { head(); return; }
    if ("data" in frame) {
      head();
      const event = frame.event ? "event: " + frame.event + "\n" : "";
      wire({ channel: frame.channel, chunk: event + "data: " + JSON.stringify(frame.data) + "\n\n", enc: "utf8" });
    } else wire(frame);
  };
  let drop!: () => void;
  // A stalled carrier stays open and its session keeps acknowledging posts, but nothing reaches the page.
  let stalled = false;
  type RpcHandler = (rpc: { channel: string; method: string; path: string }, finish: () => void) => Promise<Response> | Response | void;
  let rpcHandler: RpcHandler | undefined;
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    if (url.pathname === "/api/stream-mux") {
      longLived.push({ path: url.pathname + url.search, signal: init.signal });
      if (url.pathname !== "/api/stream-mux") return new Response("unexpected stream", { status: 500 });
      stalled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          drop = () => controller.error(new Error("fixture mux loss"));
          wire = (frame) => { if (!stalled) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)); };
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (method === "POST" && url.pathname.endsWith("/channels")) {
      opened.push(JSON.parse(String(init.body)) as Channel);
      return Response.json({ accepted: true }, { status: 202 });
    }
    if (method === "DELETE") {
      released.push(url.pathname.split("/").pop()!);
      return Response.json({ ok: true, closed: true });
    }
    const parts = url.pathname.split("/");
    if (method === "POST" && parts[2] === "stream-mux" && parts[4] === "requests") {
      const channel = parts[5];
      const headers = new Headers(init.headers);
      const rpc = { channel, method: headers.get("X-Domios-Mux-Method")!, path: headers.get("X-Domios-Mux-Path")! };
      rpcs.push(rpc);
      const finish = () => {
        wire({ channel, open: true, status: 200, headers: [["content-type", "application/json"]] });
        const answer = rpc.path === "/api/mesh/relay-to" ? { ok: true, status: 200, data: { data: channel } } : { data: channel };
        wire({ channel, chunk: JSON.stringify(answer), enc: "utf8" });
        wire({ channel, end: { reason: "eof" } });
      };
      if (rpcHandler) {
        const handled = await rpcHandler(rpc, finish);
        if (handled) return handled;
      }
      // Early frames precede the ack, as on the real daemon.
      finish();
      return Response.json({ accepted: true }, { status: 202 });
    }
    return new Response("UI request bypassed the mux", { status: 500 });
  });
  return {
    fetch, longLived, opened, released, rpcs,
    drop: () => drop(), stall: () => { stalled = true; }, resume: () => { stalled = false; }, push,
    onRpc: (handler?: RpcHandler) => { rpcHandler = handler; },
  };
}

async function boot() {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  sessionStorage.setItem("codeterm-web-output-boot", "boot");
  const daemon = fakeDaemon();
  vi.stubGlobal("fetch", daemon.fetch);
  const bootstrap = await import("./daemonBootstrap");
  const remoteEvents = await import("./remoteTabEvents");
  const output = await import("./outputStream");
  const base = bootstrap.configureDaemonTransport({ origin: ORIGIN, token: "fixture" });
  remoteEvents.bindRemoteTabEventsTransport(base);
  output.bindOutputStreamTransport(base);
  return { daemon, remoteEvents, output };
}

const last = <T,>(items: T[]): T => items[items.length - 1];
const channelFor = (opened: Channel[], match: (path: URL) => boolean) =>
  last(opened.filter(({ path }) => match(new URL(path, ORIGIN)))).channel;

afterEach(async () => { (await import("./streamMux")).__resetStreamMuxesForTest(); vi.unstubAllGlobals(); });

describe("one multiplexed stream per origin", () => {
  it("events, agent-run and surface reconnect through one mux with exact event and byte cursors", async () => {
    const { daemon } = await boot();
    const webEvents = await import("./webEvents");
    const { baseDaemonTransport } = await import("./daemonBootstrap");
    const { subscribeAgentRunOutput } = await import("../components/AgentRun/agentRunOutput");
    const { createHttpSseSurfaceTransport } = await import("../components/Surface/httpSseSurfaceTransport");
    const eventPayloads: unknown[] = [];
    const agentOutput: string[] = [];
    const states: unknown[] = [];
    const resyncs: string[] = [];
    const { onResync } = await import("./resync");
    const stopResync = onResync(reason => resyncs.push(reason));
    const stopEvents = webEvents.webListen("fixture", ({ payload }) => eventPayloads.push(payload));
    const abort = new AbortController();
    const stopAgent = subscribeAgentRunOutput(baseDaemonTransport(), "agent", abort.signal, {
      output: text => agentOutput.push(text), connected() {}, ended() {},
    });
    const stopSurface = createHttpSseSurfaceTransport({ baseUrl: ORIGIN, token: "fixture", tabId: "surface", retrySignal: () => () => {} })
      .connect({ w: 640, h: 480, dpr: 2 }, { open() {}, state: value => states.push(value), frame() {}, notice() {} }, "viewer", "target");
    try {
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(3));
      expect(daemon.longLived).toHaveLength(1);
      const eventChannel = channelFor(daemon.opened, url => url.pathname === "/api/events/stream");
      const agentChannel = channelFor(daemon.opened, url => url.pathname === "/api/tabs/agent/output/stream");
      const surfaceChannel = channelFor(daemon.opened, url => url.pathname === "/api/surfaces/surface/stream");
      for (const channel of [eventChannel, agentChannel, surfaceChannel]) daemon.push({ channel, open: true, content_type: "text/event-stream" });
      daemon.push({ channel: eventChannel, data: { boot: "boot", seq: 1, prev_seq: null, event_type: "fixture", data: "first" } });
      daemon.push({ channel: eventChannel, data: { boot: "boot", seq: 3, prev_seq: 1, event_type: "fixture", data: "after-private" } });
      daemon.push({ channel: agentChannel, data: { output: "雪", offset: 3 } });
      daemon.push({ channel: surfaceChannel, event: "state", data: { owner: "fixture" } });
      await vi.waitFor(() => expect(eventPayloads).toEqual(["first", "after-private"]));
      await vi.waitFor(() => expect(agentOutput).toEqual(["雪"]));
      await vi.waitFor(() => expect(states).toEqual([{ owner: "fixture" }]));
      expect(webEvents.webEventSeqGaps()).toBe(0);
      // The receive loop announces its reconnect wait before it accepts a wake.
      const { TERMINAL_VIEWER_DISCONNECTED_EVENT } = await import("./terminalViewerEvents");
      const disconnected = new Promise<void>(resolve => window.addEventListener(TERMINAL_VIEWER_DISCONNECTED_EVENT, () => resolve(), { once: true }));
      daemon.drop();
      await disconnected;
      webEvents.wakeWebEvents();
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(6));
      expect(daemon.longLived).toHaveLength(2);
      expect(daemon.longLived.every(({ path }) => new URL(path, ORIGIN).pathname === "/api/stream-mux")).toBe(true);
      const resumedEvents = last(daemon.opened.filter(({ path }) => new URL(path, ORIGIN).pathname === "/api/events/stream"));
      const resumedAgent = last(daemon.opened.filter(({ path }) => new URL(path, ORIGIN).pathname === "/api/tabs/agent/output/stream"));
      const resumedSurface = last(daemon.opened.filter(({ path }) => new URL(path, ORIGIN).pathname === "/api/surfaces/surface/stream"));
      expect(new URL(resumedEvents.path, ORIGIN).searchParams.get("since")).toBe("boot:3");
      expect(new URL(resumedAgent.path, ORIGIN).searchParams.get("from")).toBe("3");
      expect(resumedSurface.path).toBe(daemon.opened.find(({ channel }) => channel === surfaceChannel)!.path);
      daemon.push({ channel: resumedEvents.channel, data: { boot: "boot", seq: 3, prev_seq: 1, event_type: "fixture", data: "duplicate" } });
      daemon.push({ channel: resumedEvents.channel, data: { boot: "boot", seq: 5, prev_seq: 3, event_type: "fixture", data: "resumed" } });
      daemon.push({ channel: resumedAgent.channel, data: { output: "!", offset: 4 } });
      await vi.waitFor(() => expect(eventPayloads).toEqual(["first", "after-private", "resumed"]));
      await vi.waitFor(() => expect(agentOutput).toEqual(["雪", "!"]));
      expect(webEvents.webEventSeqGaps()).toBe(0);
      expect(resyncs).toEqual([]);
      daemon.push({ channel: resumedEvents.channel, data: { boot: "boot", seq: 9, prev_seq: 8, event_type: "fixture", data: "real-loss" } });
      await vi.waitFor(() => expect(webEvents.webEventSeqGaps()).toBe(1));
      expect(resyncs).toEqual(["overflow"]);
    } finally {
      stopResync();
      stopEvents();
      webEvents.__resetWebEventsForTest();
      stopAgent();
      abort.abort();
      stopSurface();
    }
  });

  it("a carrier that stops delivering after a resume is replaced and the shared event stream resumes from its cursor", async () => {
    const { daemon } = await boot();
    const webEvents = await import("./webEvents");
    const { verifyStreamMuxes } = await import("./streamMux");
    const { CARRIER_PROOF_MS } = await import("./streamMuxModel");
    const { baseDaemonTransport } = await import("./daemonBootstrap");
    const { TERMINAL_VIEWER_DISCONNECTED_EVENT } = await import("./terminalViewerEvents");
    const payloads: unknown[] = [];
    const stopEvents = webEvents.webListen("fixture", ({ payload }) => payloads.push(payload));
    // Another consumer of the shared event connection, as the frontend-update runtime is.
    const stopShared = baseDaemonTransport().subscribe("/api/events/stream", () => {});
    try {
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(1));
      const first = daemon.opened[0].channel;
      daemon.push({ channel: first, open: true, content_type: "text/event-stream" });
      daemon.push({ channel: first, data: { boot: "boot", seq: 1, prev_seq: null, event_type: "fixture", data: "before" } });
      await vi.waitFor(() => expect(payloads).toEqual(["before"]));

      const healthyProof = verifyStreamMuxes(ORIGIN);
      await vi.waitFor(() => expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(1));
      expect(await healthyProof).toBe(true);
      expect(daemon.longLived).toHaveLength(1);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);

      daemon.stall();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const disconnected = new Promise<void>(resolve => window.addEventListener(TERMINAL_VIEWER_DISCONNECTED_EVENT, () => resolve(), { once: true }));
      const failedProof = verifyStreamMuxes(ORIGIN);
      const sameCarrierProof = verifyStreamMuxes(ORIGIN);
      expect(await verifyStreamMuxes("http://other-origin.invalid")).toBe(false);
      await vi.advanceTimersByTimeAsync(CARRIER_PROOF_MS - 1);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(2);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await failedProof).toBe(false);
      expect(await sameCarrierProof).toBe(false);
      vi.useRealTimers();
      await disconnected;
      expect(daemon.longLived[0].signal?.aborted).toBe(true);

      webEvents.wakeWebEvents();
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(2));
      expect(daemon.longLived).toHaveLength(2);
      const resumed = last(daemon.opened);
      expect(new URL(resumed.path, ORIGIN).searchParams.get("since")).toBe("boot:1");
      daemon.push({ channel: resumed.channel, open: true, content_type: "text/event-stream" });
      daemon.push({ channel: resumed.channel, data: { boot: "boot", seq: 2, prev_seq: 1, event_type: "fixture", data: "after" } });
      await vi.waitFor(() => expect(payloads).toEqual(["before", "after"]));
    } finally {
      vi.useRealTimers();
      stopShared();
      stopEvents();
      webEvents.__resetWebEventsForTest();
    }
  });

  it("closing an origin settles an outstanding carrier proof and cancels its health read", async () => {
    const { daemon } = await boot();
    const { baseDaemonTransport } = await import("./daemonBootstrap");
    const { verifyStreamMuxes, __resetStreamMuxesForTest } = await import("./streamMux");
    const stop = baseDaemonTransport().subscribe("/api/events/stream", () => {});
    try {
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(1));
      daemon.stall();
      const proof = verifyStreamMuxes(ORIGIN);
      await vi.waitFor(() => expect(daemon.rpcs).toHaveLength(1));
      __resetStreamMuxesForTest();
      expect(await proof).toBe(false);
      expect(daemon.longLived[0].signal?.aborted).toBe(true);
      expect(await verifyStreamMuxes(ORIGIN)).toBe(false);
    } finally { stop(); }
  });

  it("buffered unrelated frames cannot prove a suspect carrier", async () => {
    const { daemon } = await boot();
    const { baseDaemonTransport } = await import("./daemonBootstrap");
    const { verifyStreamMuxes, streamMuxDiagnostics } = await import("./streamMux");
    const received = vi.fn();
    const stop = baseDaemonTransport().subscribe("/api/events/stream", received);
    try {
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(1));
      daemon.stall();
      const proof = verifyStreamMuxes(ORIGIN);
      await vi.waitFor(() => expect(daemon.rpcs).toHaveLength(1));
      daemon.resume();
      daemon.push({ channel: daemon.opened[0].channel, data: { event_type: "fixture", data: "buffered" } });
      await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
      expect(streamMuxDiagnostics()[0].carrier).toBe("proving");
      daemon.push({ channel: daemon.rpcs[0].channel, open: true, content_type: "application/json" });
      expect(await proof).toBe(true);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
    } finally { stop(); }
  });

  it("a late proof deadline gives queued probe delivery a task before replacing the carrier", async () => {
    const { daemon } = await boot();
    const { baseDaemonTransport } = await import("./daemonBootstrap");
    const { verifyStreamMuxes } = await import("./streamMux");
    const { CARRIER_PROOF_MS } = await import("./streamMuxModel");
    const stop = baseDaemonTransport().subscribe("/api/events/stream", () => {});
    try {
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(1));
      daemon.stall();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const proof = verifyStreamMuxes(ORIGIN);
      await vi.advanceTimersByTimeAsync(CARRIER_PROOF_MS - 1);
      vi.setSystemTime(Date.now() + 2000);
      await vi.advanceTimersByTimeAsync(1);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
      daemon.resume();
      daemon.push({ channel: daemon.rpcs[0].channel, open: true, content_type: "application/json" });
      await vi.advanceTimersByTimeAsync(0);
      expect(await proof).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(daemon.longLived).toHaveLength(1);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
    } finally { vi.useRealTimers(); stop(); }
  });

  it("does not replace a healthy carrier while 64 occupied requests keep the health probe unsent, then proves the same carrier on release", async () => {
    const { daemon } = await boot();
    const webEvents = await import("./webEvents");
    const { baseDaemonTransport } = await import("./daemonBootstrap");
    const { streamMuxDiagnostics, verifyStreamMuxes } = await import("./streamMux");
    const payloads: unknown[] = [];
    const stopEvents = webEvents.webListen("fixture", ({ payload }) => payloads.push(payload));
    const held: Array<() => void> = [];
    daemon.onRpc((rpc, finish) => {
      if (rpc.path.startsWith("/api/tabs/held-")) {
        held.push(finish);
        return Response.json({ accepted: true }, { status: 202 });
      }
      return undefined;
    });
    try {
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(1));
      const eventChannel = daemon.opened[0].channel;
      daemon.push({ channel: eventChannel, open: true, content_type: "text/event-stream" });
      daemon.push({ channel: eventChannel, data: { boot: "boot", seq: 1, prev_seq: null, event_type: "fixture", data: "before" } });
      await vi.waitFor(() => expect(payloads).toEqual(["before"]));

      for (let i = 0; i < 64; i++) {
        void baseDaemonTransport().localJson("POST", `/api/tabs/held-${i}/send`, { i }, { timeoutMs: null }).catch(() => {});
      }
      await vi.waitFor(() => expect(held).toHaveLength(64));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const proof = verifyStreamMuxes(ORIGIN);
      const coalesced = verifyStreamMuxes(ORIGIN);
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(0);
      expect(streamMuxDiagnostics()[0].carrier).toBe("queued");

      // Advance well past both CARRIER_PROOF_MS (5s) and REST_READ_TIMEOUT_MS (30s): unsent probe must not replace.
      await vi.advanceTimersByTimeAsync(35_000);
      expect(daemon.longLived).toHaveLength(1);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(0);
      expect(streamMuxDiagnostics()[0].carrier).toBe("queued");

      // Unrelated SSE channel continues delivering on the exact same carrier during local wait.
      daemon.push({ channel: eventChannel, data: { boot: "boot", seq: 2, prev_seq: 1, event_type: "fixture", data: "during-wait" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(payloads).toEqual(["before", "during-wait"]);

      // Releasing one occupied request admits the queued probe and proves the same carrier.
      held.shift()!();
      expect(await proof).toBe(true);
      expect(await coalesced).toBe(true);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(1);
      expect(daemon.longLived).toHaveLength(1);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
      expect(streamMuxDiagnostics()[0].carrier).toBe("trusted");
    } finally {
      vi.useRealTimers();
      for (const release of held) release();
      stopEvents();
      webEvents.__resetWebEventsForTest();
    }
  });

  it("does not replace a healthy carrier while 4 control POSTs hold the health probe unsent, and still recovers dispatched silence with mutation uncertainty", async () => {
    const { daemon } = await boot();
    const webEvents = await import("./webEvents");
    const { baseDaemonTransport } = await import("./daemonBootstrap");
    const { CARRIER_PROOF_MS } = await import("./streamMuxModel");
    const { createStreamMux, OutcomeUnknown, streamMuxDiagnostics, verifyStreamMuxes } = await import("./streamMux");
    const payloads: unknown[] = [];
    const stopEvents = webEvents.webListen("fixture", ({ payload }) => payloads.push(payload));
    const ackGates: Array<() => void> = [];
    daemon.onRpc((rpc, finish) => {
      if (rpc.path.startsWith("/api/tabs/post-")) {
        return new Promise<Response>(resolve => {
          ackGates.push(() => {
            finish();
            resolve(Response.json({ accepted: true }, { status: 202 }));
          });
        });
      }
      if (rpc.path === "/api/tabs/mutation/chat-send") {
        return new Promise<Response>(resolve => {
          ackGates.push(() => resolve(Response.json({ accepted: true }, { status: 202 })));
        });
      }
      return undefined;
    });
    try {
      await vi.waitFor(() => expect(daemon.opened).toHaveLength(1));
      const eventChannel = daemon.opened[0].channel;
      daemon.push({ channel: eventChannel, open: true, content_type: "text/event-stream" });
      daemon.push({ channel: eventChannel, data: { boot: "boot", seq: 1, prev_seq: null, event_type: "fixture", data: "before" } });
      await vi.waitFor(() => expect(payloads).toEqual(["before"]));

      // Foreign-origin request is rejected before touching the carrier.
      const callsBefore = daemon.fetch.mock.calls.length;
      const isolated = createStreamMux(() => baseDaemonTransport(), daemon.fetch);
      await expect(isolated.fetch("http://foreign.invalid/api/health")).rejects.toThrow("Mux requires its own daemon origin");
      expect(daemon.fetch.mock.calls.length).toBe(callsBefore);
      isolated.close();

      // Hold all 4 control POST slots so /api/health cannot dispatch.
      for (let i = 0; i < 4; i++) {
        void baseDaemonTransport().localJson("POST", `/api/tabs/post-${i}/send`, { i }, { timeoutMs: null }).catch(() => {});
      }
      await vi.waitFor(() => expect(ackGates).toHaveLength(4));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const healthyProof = verifyStreamMuxes(ORIGIN);
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(0);
      expect(streamMuxDiagnostics()[0].carrier).toBe("queued");

      await vi.advanceTimersByTimeAsync(35_000);
      expect(daemon.longLived).toHaveLength(1);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
      daemon.push({ channel: eventChannel, data: { boot: "boot", seq: 2, prev_seq: 1, event_type: "fixture", data: "sse-alive" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(payloads).toEqual(["before", "sse-alive"]);

      // Releasing one control POST admits the health probe and proves the same carrier.
      ackGates.shift()!();
      expect(await healthyProof).toBe(true);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(1);
      expect(daemon.longLived).toHaveLength(1);

      // Now refill the 4th control POST slot with a mutation; wait unsent, then stall and release one POST so probe dispatches into silence.
      const mutation = baseDaemonTransport().localJson("POST", "/api/tabs/mutation/chat-send", { text: "once" }, { timeoutMs: null }).catch(error => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(ackGates).toHaveLength(4);

      const silentProof = verifyStreamMuxes(ORIGIN);
      await vi.advanceTimersByTimeAsync(CARRIER_PROOF_MS * 2);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(1);

      daemon.stall();
      ackGates.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/health")).toHaveLength(2);
      expect(streamMuxDiagnostics()[0].carrier).toBe("proving");

      await vi.advanceTimersByTimeAsync(CARRIER_PROOF_MS - 1);
      expect(daemon.longLived[0].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await silentProof).toBe(false);
      expect(daemon.longLived[0].signal?.aborted).toBe(true);
      expect(await mutation).toBeInstanceOf(OutcomeUnknown);
      expect(daemon.rpcs.filter(({ path }) => path === "/api/tabs/mutation/chat-send")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      for (const release of ackGates) release();
      stopEvents();
      webEvents.__resetWebEventsForTest();
    }
  });

  it("N peers x M remote tabs plus a local terminal hold exactly one long-lived connection", async () => {
    const { daemon, remoteEvents, output } = await boot();
    const { peerEventRail } = await import("./peerEventRail");
    const stops: Array<() => void> = [];
    const chat: unknown[] = [];
    for (let peer = 0; peer < PEERS; peer++) {
      stops.push(peerEventRail.subscribe(peerId(peer), "paired-link", () => {}));
      for (let tab = 0; tab < TABS_PER_PEER; tab++) {
        const id = remoteTab(peer, tab);
        stops.push(remoteEvents.subscribeRemoteTabEvent(`tab-chat-msg-${id}`, ({ payload }) => { chat.push(payload); })!);
        stops.push(remoteEvents.subscribeRemoteTabEvent(`agent-runtime-state:${id}`, () => {})!);
        stops.push(remoteEvents.subscribeRemoteTabEvent(`pty-resize-owner-changed:${id}`, () => {})!);
        stops.push(output.subscribeTabOutput(id, { onOutput() {}, onTruncated() {}, onEnded() {} }));
      }
    }
    const localOutput = vi.fn();
    stops.push(output.subscribeTabOutput("local-tab", { onOutput: localOutput, onTruncated() {}, onEnded() {} }, {}, "local-tab"));

    const remoteChannels = PEERS * (TABS_PER_PEER * 2 + 1);
    await vi.waitFor(() => expect(daemon.opened.length).toBe(remoteChannels + 1));
    expect(daemon.longLived.map(({ path }) => new URL(path, ORIGIN).pathname)).toEqual(["/api/stream-mux"]);
    expect(daemon.opened.filter(({ path }) => {
      const params = new URL(path, ORIGIN).searchParams;
      return params.get("scope") === "peer" && !params.has("tab");
    })).toHaveLength(PEERS);

    const target = remoteTab(1, 2);
    const eventsChannel = channelFor(daemon.opened, (url) => url.searchParams.get("tab") === target
      && url.searchParams.get("path") === "/api/events/stream");
    daemon.push({ channel: eventsChannel, open: true, content_type: "text/event-stream" });
    daemon.push({ channel: eventsChannel, data: { boot: "peer-boot", seq: 7, event_type: "tab-chat-msg-tab-2", data: { delta: "hi" } } });
    const localChannel = channelFor(daemon.opened, (url) => url.pathname === "/api/output/stream");
    daemon.push({ channel: localChannel, open: true, content_type: "text/event-stream" });
    daemon.push({ channel: localChannel, data: { tab_id: "local-tab", pty_id: "local-tab", boot: "boot", offset: 1, b64: "QQ" } });
    await vi.waitFor(() => expect(chat).toEqual([{ delta: "hi", tab_id: target }]));
    await vi.waitFor(() => expect(localOutput).toHaveBeenCalledWith("A"));
    expect(remoteEvents.remoteTabEventSubscriptionSnapshot(`tab-chat-msg-${target}`)?.cursor).toBe("peer-boot:7");

    const before = daemon.opened.length;
    daemon.push({ channel: eventsChannel, end: { reason: "eof" } });
    await vi.waitFor(() => expect(daemon.opened.length).toBe(before + 1));
    const resumed = new URL(last(daemon.opened).path, ORIGIN);
    expect(resumed.searchParams.get("tab")).toBe(target);
    expect(resumed.searchParams.get("since")).toBe("peer-boot:7");
    expect(daemon.longLived).toHaveLength(1);

    for (const stop of stops) stop();
    output.resetOutputStream();
    expect(daemon.longLived[0].signal?.aborted).toBe(false);
    expect(daemon.longLived).toHaveLength(1);
  });

  it("N peers x M remote tabs x K previews plus events answer over one long-lived connection", async () => {
    const { daemon, remoteEvents } = await boot();
    const { daemonTransportForPeer, baseDaemonTransport } = await import("./daemonBootstrap");
    const webEvents = await import("./webEvents");
    const stops = [webEvents.webListen("fixture", () => {})];
    for (let peer = 0; peer < PEERS; peer++) {
      for (let tab = 0; tab < TABS_PER_PEER; tab++) {
        stops.push(remoteEvents.subscribeRemoteTabEvent(`tab-chat-msg-${remoteTab(peer, tab)}`, () => {})!);
      }
    }
    const previews = 24;
    const reads = Array.from({ length: previews }, (_, index) => baseDaemonTransport()
      .json<{ data: string }>("POST", `/api/tabs/local/preview/read`, { path: `card-${index}.png`, kind: "image" }));
    const peerReads = Array.from({ length: PEERS }, (_, peer) => daemonTransportForPeer(peerId(peer))
      .json<{ data: string }>("GET", "/api/tabs"));
    const answers = await Promise.all([...reads, ...peerReads]);
    expect(answers.every(answer => typeof answer.data === "string")).toBe(true);
    expect(daemon.rpcs.filter(({ path }) => path === "/api/mesh/relay-to")).toHaveLength(PEERS);
    expect(daemon.rpcs.filter(({ path }) => path.endsWith("/preview/read"))).toHaveLength(previews);
    expect(daemon.longLived.map(({ path }) => new URL(path, ORIGIN).pathname)).toEqual(["/api/stream-mux"]);
    for (const stop of stops) stop();
    webEvents.__resetWebEventsForTest();
  });

  it("closing one remote tab releases only its channels and keeps the shared stream", async () => {
    const { daemon, remoteEvents, output } = await boot();
    const keep = remoteTab(0, 0);
    const close = remoteTab(1, 0);
    const keepStops = [
      remoteEvents.subscribeRemoteTabEvent(`tab-chat-msg-${keep}`, () => {})!,
      output.subscribeTabOutput(keep, { onOutput() {}, onTruncated() {}, onEnded() {} }),
    ];
    const closeStops = [
      remoteEvents.subscribeRemoteTabEvent(`tab-chat-msg-${close}`, () => {})!,
      output.subscribeTabOutput(close, { onOutput() {}, onTruncated() {}, onEnded() {} }),
    ];
    await vi.waitFor(() => expect(daemon.opened).toHaveLength(4));
    const closing = daemon.opened.filter(({ path }) => new URL(path, ORIGIN).searchParams.get("tab") === close).map(({ channel }) => channel);
    for (const stop of closeStops) stop();
    await vi.waitFor(() => expect(daemon.released.sort()).toEqual([...closing].sort()));
    expect(daemon.longLived).toHaveLength(1);
    expect(daemon.longLived[0].signal?.aborted).toBe(false);
    for (const stop of keepStops) stop();
    expect(daemon.longLived[0].signal?.aborted).toBe(false);
    output.resetOutputStream();
  });

  it("opening a local terminal tab rides the shared stream instead of a new connection", async () => {
    const { daemon, output } = await boot();
    const written = vi.fn();
    const stop = output.subscribeTabOutput("terminal-tab", { onOutput: written, onTruncated() {}, onEnded() {} }, {}, "terminal-tab");
    await vi.waitFor(() => expect(daemon.opened).toHaveLength(1));
    expect(new URL(daemon.opened[0].path, ORIGIN).pathname).toBe("/api/output/stream");
    expect(daemon.longLived.map(({ path }) => new URL(path, ORIGIN).pathname)).toEqual(["/api/stream-mux"]);
    daemon.push({ channel: daemon.opened[0].channel, data: { tab_id: "terminal-tab", pty_id: "terminal-tab", boot: "boot", offset: 2, b64: "T0s" } });
    await vi.waitFor(() => expect(written).toHaveBeenCalledWith("OK"));
    stop();
    output.resetOutputStream();
  });
});

describe("WebSocket mux carrier", () => {
  interface FakeSocket extends Pick<WebSocket, "onopen" | "onmessage" | "onerror" | "onclose" | "close"> {
    url: string;
    closed: boolean;
    sendFrame: (frame: unknown) => void;
    drop: (code?: number) => void;
  }

  function createWsFixture(opts: { ticketStatus?: number } = {}) {
    const tickets: Array<{ session: string; auth: string | null; clientId: string | null }> = [];
    const credits: number[] = [];
    const sockets: FakeSocket[] = [];
    const opened: Channel[] = [];
    const rpcs: Array<{ channel: string; method: string; path: string }> = [];
    let stalled = false;
    let activeSocket: FakeSocket | null = null;

    const webSocket = (url: string): FakeSocket => {
      const sock: FakeSocket = {
        url,
        closed: false,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        close() { sock.closed = true; },
        sendFrame(frame) {
          if (!sock.closed && !stalled) sock.onmessage?.call(sock as unknown as WebSocket, { data: JSON.stringify(frame) } as MessageEvent);
        },
        drop(code = 1006) {
          sock.closed = true;
          sock.onclose?.call(sock as unknown as WebSocket, { wasClean: false, code } as CloseEvent);
        },
      };
      sockets.push(sock);
      activeSocket = sock;
      queueMicrotask(() => { if (!sock.closed) sock.onopen?.call(sock as unknown as WebSocket, new Event("open")); });
      return sock;
    };

    const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      if (method === "POST" && url.pathname === "/api/stream-mux/ws-ticket") {
        const body = JSON.parse(String(init.body)) as { session: string };
        tickets.push({
          session: body.session,
          auth: headers.get("Authorization"),
          clientId: headers.get("X-CodeTerm-Client-Id"),
        });
        if (opts.ticketStatus && opts.ticketStatus !== 200) {
          return new Response("refused", { status: opts.ticketStatus });
        }
        return Response.json({ ticket: `ticket-${tickets.length}` });
      }
      if (method === "POST" && url.pathname.endsWith("/credit")) {
        const body = JSON.parse(String(init.body)) as { received: number };
        credits.push(body.received);
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && url.pathname.endsWith("/channels")) {
        opened.push(JSON.parse(String(init.body)) as Channel);
        return Response.json({ accepted: true }, { status: 202 });
      }
      if (method === "DELETE") {
        return Response.json({ accepted: true, closed: true });
      }
      const parts = url.pathname.split("/");
      if (method === "POST" && parts[2] === "stream-mux" && parts[4] === "requests") {
        const channel = parts[5];
        const rpc = { channel, method: headers.get("X-Domios-Mux-Method")!, path: headers.get("X-Domios-Mux-Path")! };
        rpcs.push(rpc);
        if (rpc.path === "/api/bulk-read") {
          activeSocket?.sendFrame({ channel, open: true, status: 200, headers: [["content-type", "application/json"]] });
          activeSocket?.sendFrame({ channel, chunk: "{\"ok\":true}", enc: "utf8", credit: 256 * 1024 });
          activeSocket?.sendFrame({ channel, end: { reason: "eof" } });
        } else if (rpc.path === "/api/json-frame") {
          activeSocket?.sendFrame({ channel, open: true, status: 200, headers: [["content-type", "application/json"]] });
          activeSocket?.sendFrame({ channel, json: { ok: true, text: "雪\n" }, credit: 256 * 1024 });
          activeSocket?.sendFrame({ channel, end: { reason: "eof" } });
        } else {
          activeSocket?.sendFrame({ channel, open: true, status: 200, headers: [["content-type", "application/json"]] });
          activeSocket?.sendFrame({ channel, chunk: JSON.stringify({ ok: true, path: rpc.path }), enc: "utf8" });
          activeSocket?.sendFrame({ channel, end: { reason: "eof" } });
        }
        return Response.json({ accepted: true }, { status: 202 });
      }
      return new Response("unexpected route " + url.pathname, { status: 500 });
    });

    return {
      fetch,
      webSocket,
      tickets,
      credits,
      sockets,
      opened,
      rpcs,
      current: () => activeSocket!,
      stall: () => { stalled = true; },
      resume: () => { stalled = false; },
    };
  }

  it("authenticates via single-use ws-ticket, delivers events/RPCs, posts bulk credit, and replaces stalled sockets", async () => {
    const fixture = createWsFixture();
    const { withStreamMux, streamMuxDiagnostics, verifyStreamMuxes } = await import("./streamMux");
    const { CARRIER_PROOF_MS } = await import("./streamMuxModel");
    const client = withStreamMux({
      origin: "http://127.0.0.1:7686",
      token: "ws-secret",
      muxCarrier: "ws",
      fetch: fixture.fetch,
      webSocket: fixture.webSocket,
    });
    const received: unknown[] = [];
    const stop = client.subscribe("/api/events/stream", (_name, data) => { received.push(data); });
    try {
      await vi.waitFor(() => expect(fixture.opened).toHaveLength(1));
      expect(fixture.tickets).toHaveLength(1);
      expect(fixture.tickets[0].auth).toBe("Bearer ws-secret");
      expect(fixture.tickets[0].clientId).toBeTruthy();
      expect(fixture.sockets).toHaveLength(1);
      const wsUrl = new URL(fixture.sockets[0].url);
      expect(wsUrl.protocol).toBe("ws:");
      expect(wsUrl.pathname).toBe("/api/stream-mux/ws");
      expect(wsUrl.searchParams.get("session")).toBe(fixture.tickets[0].session);
      expect(wsUrl.searchParams.get("ticket")).toBe("ticket-1");
      expect(streamMuxDiagnostics()[0]).toMatchObject({ carrierKind: "ws", connected: true });

      const channel = fixture.opened[0].channel;
      fixture.current().sendFrame({ channel, open: true, status: 200, headers: [["content-type", "text/event-stream"]] });
      fixture.current().sendFrame({ channel, chunk: `data: ${JSON.stringify({ event_type: "workspace-app-event", data: { seq: 1 } })}\n\n`, enc: "utf8" });
      await vi.waitFor(() => expect(received).toEqual([{ seq: 1 }]));

      // Bulk credited response posts cumulative credit back over POST /credit.
      expect(await client.json("GET", "/api/bulk-read")).toEqual({ ok: true });
      await vi.waitFor(() => expect(fixture.credits).toEqual([256 * 1024]));

      // Healthy proof succeeds without replacing socket.
      expect(await verifyStreamMuxes("http://127.0.0.1:7686")).toBe(true);
      expect(fixture.sockets).toHaveLength(1);

      // Stalled socket fails proof at deadline and closes the old socket.
      fixture.stall();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const proof = verifyStreamMuxes("http://127.0.0.1:7686");
      await vi.advanceTimersByTimeAsync(CARRIER_PROOF_MS);
      expect(await proof).toBe(false);
      vi.useRealTimers();
      expect(fixture.sockets[0].closed).toBe(true);
    } finally {
      vi.useRealTimers();
      stop();
    }
  });

  it("a whole JSON body frame is parsed once for JSON readers and still reads as text", async () => {
    const fixture = createWsFixture();
    const { withStreamMux } = await import("./streamMux");
    const client = withStreamMux({
      origin: "http://127.0.0.1:7686", token: "ws-secret", muxCarrier: "ws", fetch: fixture.fetch, webSocket: fixture.webSocket,
    });
    const body = { ok: true, text: "雪\n" };
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await client.json("GET", "/api/json-frame")).toEqual(body);
      expect(parse.mock.calls.some(([text]) => text === JSON.stringify(body)), "the body text is never re-parsed").toBe(false);
      await vi.waitFor(() => expect(fixture.credits).toEqual([256 * 1024]));
      const request = client.request!;
      expect(await (await request("/api/json-frame")).json()).toEqual(body);
      const response = await request("/api/json-frame");
      expect(JSON.parse(await response.text())).toEqual(body);
      expect(await client.json("GET", "/api/other")).toEqual({ ok: true, path: "/api/other" });
    } finally {
      parse.mockRestore();
    }
  });

  it("refuses 401/403 ticket auth errors immediately without opening a WebSocket or retrying", async () => {
    for (const status of [401, 403]) {
      const fixture = createWsFixture({ ticketStatus: status });
      const { withStreamMux, __resetStreamMuxesForTest } = await import("./streamMux");
      const client = withStreamMux({
        origin: "http://127.0.0.1:7686",
        token: "bad-token",
        muxCarrier: "ws",
        fetch: fixture.fetch,
        webSocket: fixture.webSocket,
      });
      await expect(client.json("GET", "/api/health")).rejects.toMatchObject({ status });
      expect(fixture.tickets).toHaveLength(1);
      expect(fixture.sockets).toHaveLength(0);
      __resetStreamMuxesForTest();
    }
  });

  it("bounds hung SSE carrier open, hung WS carrier open, hung stream channel open, and queued liveness proof", async () => {
    const { CARRIER_OPEN_TIMEOUT_MS, CARRIER_PROOF_QUEUE_MS } = await import("./streamMuxModel");
    const { withStreamMux, verifyStreamMuxes, streamMuxDiagnostics, __resetStreamMuxesForTest } = await import("./streamMux");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // 1. Hung SSE carrier open times out at CARRIER_OPEN_TIMEOUT_MS, releases current, and opens a fresh carrier.
      let sseOpens = 0;
      const sseClient = withStreamMux({
        origin: "http://hung-sse.fixture",
        token: "tok",
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/stream-mux") {
            sseOpens++;
            if (sseOpens === 1) {
              return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
              });
            }
            return new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { "Content-Type": "text/event-stream" } });
          }
          return Response.json({ accepted: true }, { status: 202 });
        },
      });
      const sseReq = sseClient.json("GET", "/api/health", undefined, { timeoutMs: null }).catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(sseOpens).toBe(1);
      await vi.advanceTimersByTimeAsync(CARRIER_OPEN_TIMEOUT_MS + 5_000);
      expect(sseOpens).toBeGreaterThanOrEqual(2);
      __resetStreamMuxesForTest();
      await sseReq;

      // 2. Hung WS carrier open (socket never fires onopen) times out at CARRIER_OPEN_TIMEOUT_MS and opens a fresh socket.
      let wsCreated = 0;
      let wsClosedFirst = false;
      const wsClient = withStreamMux({
        origin: "http://hung-ws.fixture",
        token: "tok",
        muxCarrier: "ws",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/stream-mux/ws-ticket") return Response.json({ ticket: `t-${wsCreated + 1}` });
          return Response.json({ accepted: true }, { status: 202 });
        },
        webSocket: () => {
          const idx = ++wsCreated;
          const sock = {
            onopen: null as (() => void) | null,
            onmessage: null,
            onerror: null,
            onclose: null,
            close() { if (idx === 1) wsClosedFirst = true; },
          };
          if (idx >= 2) queueMicrotask(() => sock.onopen?.());
          return sock;
        },
      });
      const wsReq = wsClient.json("GET", "/api/health", undefined, { timeoutMs: null }).catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(wsCreated).toBe(1);
      await vi.advanceTimersByTimeAsync(CARRIER_OPEN_TIMEOUT_MS + 5_000);
      expect(wsClosedFirst).toBe(true);
      expect(wsCreated).toBeGreaterThanOrEqual(2);
      __resetStreamMuxesForTest();
      await wsReq;

      // 3. Hung mux stream channel open (no open frame) rejects at CARRIER_OPEN_TIMEOUT_MS.
      let carrierCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const streamClient = withStreamMux({
        origin: "http://hung-channel.fixture",
        token: "tok",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/stream-mux") {
            return new Response(new ReadableStream<Uint8Array>({ start(c) { carrierCtrl = c; } }), { headers: { "Content-Type": "text/event-stream" } });
          }
          return Response.json({ accepted: true }, { status: 202 });
        },
      });
      let streamEndReason: string | undefined;
      let streamEndName: string | undefined;
      const stopSub = streamClient.subscribe("/api/events/stream", () => {}, {
        raw: true,
        onEnd(end) {
          streamEndReason = end.reason;
          streamEndName = end.error instanceof Error ? end.error.name : undefined;
        },
      });
      await vi.advanceTimersByTimeAsync(CARRIER_OPEN_TIMEOUT_MS - 1);
      expect(streamEndReason).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(streamEndReason).toBe("error");
      expect(streamEndName).toBe("TimeoutError");
      stopSub();
      // An opened stream channel does NOT time out after CARRIER_OPEN_TIMEOUT_MS.
      let openEndReason: string | undefined;
      const openedIds: string[] = [];
      __resetStreamMuxesForTest();
      const openClient = withStreamMux({
        origin: "http://open-channel.fixture",
        token: "tok",
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/stream-mux") {
            return new Response(new ReadableStream<Uint8Array>({ start(c) { carrierCtrl = c; } }), { headers: { "Content-Type": "text/event-stream" } });
          }
          if (url.pathname.endsWith("/channels")) {
            const parsed = JSON.parse(String(init?.body)) as { channel: string };
            openedIds.push(parsed.channel);
            queueMicrotask(() => {
              carrierCtrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ channel: parsed.channel, open: true, status: 200, headers: [["content-type", "text/event-stream"]] })}\n\n`));
            });
          }
          return Response.json({ accepted: true }, { status: 202 });
        },
      });
      const stopOpen = openClient.subscribe("/api/events/stream", () => {}, {
        raw: true,
        onEnd(end) { openEndReason = end.reason; },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(openedIds).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(CARRIER_OPEN_TIMEOUT_MS * 2);
      expect(openEndReason).toBeUndefined();
      stopOpen();
      __resetStreamMuxesForTest();

      // 4. Queued liveness proof behind 4 hung control POSTs stays non-destructive past 35s, then settles false at CARRIER_PROOF_QUEUE_MS.
      const stuckClient = withStreamMux({
        origin: "http://queued-proof.fixture",
        token: "tok",
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/stream-mux") {
            return new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { "Content-Type": "text/event-stream" } });
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          });
        },
      });
      for (let i = 0; i < 4; i++) {
        void stuckClient.localJson("POST", `/api/tabs/stuck-${i}/send`, { i }, { timeoutMs: null }).catch(() => {});
      }
      await vi.advanceTimersByTimeAsync(0);
      const proof = verifyStreamMuxes("http://queued-proof.fixture");
      await vi.advanceTimersByTimeAsync(35_000);
      expect(streamMuxDiagnostics().find(d => d.origin === "http://queued-proof.fixture")?.carrier).toBe("queued");
      await vi.advanceTimersByTimeAsync(CARRIER_PROOF_QUEUE_MS - 35_000);
      expect(await proof).toBe(false);
      expect(streamMuxDiagnostics().find(d => d.origin === "http://queued-proof.fixture")?.carrier).toBe("trusted");
    } finally {
      vi.useRealTimers();
      __resetStreamMuxesForTest();
    }
  });
});



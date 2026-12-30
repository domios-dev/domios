import { reconcilePageSelection } from "../store/multiplexer/pageSelection";
import { fireResync, onResync } from "./resync";
import { createDelayedMessageFeed } from "../components/Terminal/delayedMessageFeed";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { useSurfaceDecl } from "../components/Surface/useSurfaceDecl";
import { blueprintSolutionsApi } from "../components/Jobs/blueprintSolutions";
import type { SurfaceDeclLookup } from "../components/Surface/surfaceRenderPlan";
import { configureDaemonTransport } from "./daemonBootstrap";
import { __setInvokeForTest, __setListenForTest } from "./bridge";
import { useChatSession } from "../components/Terminal/useChatSession";
import { useAgentRuntimeState } from "../components/Terminal/useAgentRuntimeState";
import { useWakeOnOpen } from "../components/Terminal/useWakeOnOpen";
import { RestoreStatePanel } from "../components/Terminal/RestoreStatePanel";
import { chatBodyView } from "../components/Terminal/chatBodyVisibility";
import { ChatSetupState } from "../components/Terminal/ChatSetupState";
import { clearHostChatPictures } from "../components/Terminal/hostChatPictures";
import { setEventStreamId } from "./eventStreamReady";
import { hostBackfillPage, hostPage, hostStartPage, seedHostPicture } from "../components/Terminal/hostTranscript.testSupport";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetStreamMuxesForTest, MuxDeadlineError, OutcomeUnknown, RetryableMuxError, streamMuxDiagnostics, withStreamMux } from "./streamMux";
import { MUX_CAPACITY_WAIT, MUX_REQUEST_TIMEOUT, type MuxRequestInit } from "./streamMuxRequestModel";
import type { TransportOptions } from "./transportClient";
import { restoreStageView } from "./restoreStageView";
import { resumeRemoteTabEvents } from "./remoteTabEvents";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "./terminalViewerEvents";
import type { AgentRuntimeState } from "./agentRuntimeState";
import type { Tab } from "./types";

interface Posted { id: string; session: string; path: string; method: string; init: RequestInit }

function fixture(onGatewayState?: (available: boolean) => void, origin = "http://mux.fixture") {
  const posted: Posted[] = [], deleted: string[] = [], sessions: string[] = [], credits: Array<{ session: string; received: number }> = [];
  let refuseMux = 0, failCredits = 0;
  const waiting: Array<(post: Posted) => void> = [];
  const cancellations: Array<(id: string) => void> = [];
  let cursor = 0, deleteCursor = 0;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let reply: (post: Posted) => Promise<Response> = async () => Response.json({ accepted: true }, { status: 202 });
  const fetch: NonNullable<TransportOptions["fetch"]> = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/stream-mux") {
      sessions.push(url.searchParams.get("session")!);
      if (refuseMux) return new Response("unauthorized", { status: refuseMux });
      return new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }), { headers: { "Content-Type": "text/event-stream" } });
    }
    const parts = url.pathname.split("/");
    if (parts[4] === "credit") {
      credits.push({ session: parts[3], received: (JSON.parse(String(init.body)) as { received: number }).received });
      if (failCredits > 0) { failCredits--; return new Response("busy", { status: 503 }); }
      return new Response(null, { status: 204 });
    }
    if (init.method === "DELETE") {
      deleted.push(parts[5]); cancellations.shift()?.(parts[5]);
      return Response.json({ accepted: true });
    }
    const headers = new Headers(init.headers);
    const channel = parts[4] === "channels" ? JSON.parse(String(init.body)) as { channel: string; path: string } : null;
    const post = { id: channel?.channel ?? parts[5], session: parts[3], path: channel?.path ?? headers.get("X-Domios-Mux-Path")!,
      method: channel ? "GET" : headers.get("X-Domios-Mux-Method")!, init };
    posted.push(post); waiting.shift()?.(post);
    return reply(post);
  };
  const client = withStreamMux({ origin, token: "fixture-token", fetch, onGatewayState });
  const push = (value: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
  return {
    client, posted, deleted, sessions, credits, push, fetch,
    refuse(status: number) { refuseMux = status; },
    failCredits(count: number) { failCredits = count; },
    head(post: Posted, status = 200, headers: [string, string][] = [["content-type", "application/json"]]) { push({ channel: post.id, open: true, status, headers }); },
    text(post: Posted, chunk: string) { push({ channel: post.id, chunk, enc: "utf8" }); },
    end(post: Posted) { push({ channel: post.id, end: { reason: "eof" } }); },
    drop() { controller.error(new Error("mux lost")); },
    reply(value: typeof reply) { reply = value; },
    next(): Promise<Posted> { const post = posted[cursor++]; return post ? Promise.resolve(post) : new Promise(resolve => waiting.push(resolve)); },
    cancelled(): Promise<string> { const id = deleted[deleteCursor++]; return id ? Promise.resolve(id) : new Promise(resolve => cancellations.push(resolve)); },
  };
}

afterEach(() => { __resetStreamMuxesForTest(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("RPC responses over one mux", () => {
  it("registers before posting and delivers a complete response that arrived before its ack", async () => {
    const f = fixture(); let accept!: (response: Response) => void;
    f.reply(() => new Promise(resolve => { accept = resolve; }));
    const response = f.client.localJson("GET", "/api/fixture");
    const post = await f.next();
    f.head(post); f.text(post, '{"snow":"雪"}'); f.end(post);
    accept(Response.json({ accepted: true }, { status: 202 }));
    expect(await response).toEqual({ snow: "雪" });
    expect(f.sessions).toHaveLength(1);
    expect(new Headers(post.init.headers).get("Authorization")).toBe("Bearer fixture-token");
  });

  it("preserves status, headers, startup refusal bodies, and exact binary bytes", async () => {
    const f = fixture();
    const response = f.client.request!("/api/fixture"); const post = await f.next();
    f.head(post, 503, [["content-type", "application/json"], ["etag", "version"]]);
    f.text(post, '{"detail":"cold"}'); f.end(post);
    const received = await response;
    expect(received.status).toBe(503); expect(received.headers.get("etag")).toBe("version");
    expect(await received.json()).toEqual({ detail: "cold" });
    const binary = f.client.request!("/api/binary"); const next = await f.next();
    f.head(next, 200, [["content-type", "application/octet-stream"]]);
    f.push({ channel: next.id, chunk: "AP8=", enc: "base64" }); f.end(next);
    expect([...new Uint8Array(await (await binary).arrayBuffer())]).toEqual([0, 255]);
    expect(f.sessions).toHaveLength(1);
  });

  it("classifies an ack network failure as mutation uncertainty without any carrier replay", async () => {
    const f = fixture(); f.reply(async () => { throw new TypeError("ack lost"); });
    await expect(f.client.localJson("POST", "/api/tabs/t/chat-send", { client_token: "own" })).rejects.toBeInstanceOf(OutcomeUnknown);
    expect(f.posted).toHaveLength(1);
  });

  it.each(["GET", "POST"])("fails an acknowledged %s on session loss without reposting it", async method => {
    const f = fixture();
    const response = f.client.request!("/api/fixture", { method }); const post = await f.next();
    f.head(post); const received = await response;
    const body = received.text();
    const rejected = expect(body).rejects.toBeInstanceOf(method === "GET" ? RetryableMuxError : OutcomeUnknown);
    f.drop(); await rejected; expect(f.posted).toHaveLength(1);
  });

  it.each(["GET", "POST"])("cancels or detaches %s after its original POST settles", async method => {
    const f = fixture(), aborter = new AbortController();
    const response = f.client.request!("/api/fixture", { method, signal: aborter.signal }); const post = await f.next();
    f.head(post); const received = await response;
    const body = received.text();
    const rejected = method === "GET" ? expect(body).rejects.toMatchObject({ name: "AbortError" }) : expect(body).rejects.toBeInstanceOf(OutcomeUnknown);
    aborter.abort(); await rejected;
    expect(await f.cancelled()).toBe(post.id); expect(f.posted).toHaveLength(1);
    expect(new Headers(post.init.headers).get("X-Domios-Mux-Cancellable")).toBe(method === "GET" ? "1" : null);
  });

  it("reposts a proven 410 once after reopening, for exactly one mutation dispatch", async () => {
    const f = fixture(); let dispatched = 0;
    f.reply(async post => {
      if (f.posted.length === 1) return new Response("closed", { status: 410 });
      dispatched++; f.head(post); f.text(post, '{"ok":true}'); f.end(post);
      return Response.json({ accepted: true }, { status: 202 });
    });
    expect(await f.client.localJson("POST", "/api/tabs/t/chat-send", { client_token: "own" })).toEqual({ ok: true });
    expect(f.posted).toHaveLength(2); expect(dispatched).toBe(1); expect(f.sessions).toHaveLength(2);
    expect(f.posted[0].session).not.toBe(f.posted[1].session);
    expect(f.posted[0].init.body).toBe(f.posted[1].init.body);
  });

  it("keeps a non-stream deadline active after the response head until end", async () => {
    vi.useFakeTimers(); const f = fixture();
    const init: MuxRequestInit = { [MUX_REQUEST_TIMEOUT]: 10 };
    const response = f.client.request!("/api/fixture", init); const post = await f.next();
    f.head(post); const received = await response;
    const rejected = expect(received.text()).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(10); await rejected;
    expect(await f.cancelled()).toBe(post.id);
  });
});

describe("mux bulk credit and credential refusal", () => {
  it("credits received bulk bytes coarsely and cumulatively, including frames for requests it no longer tracks", async () => {
    const f = fixture();
    const response = f.client.request!("/api/fixture"); const post = await f.next();
    f.head(post, 200, [["content-type", "application/octet-stream"]]);
    const cost = 64 * 1024;
    for (let i = 0; i < 6; i++) f.push({ channel: post.id, chunk: "AA==", enc: "base64", credit: cost });
    for (let i = 0; i < 2; i++) f.push({ channel: "a-cancelled-request", chunk: "AA==", enc: "base64", credit: cost });
    f.push({ channel: post.id, chunk: "AA==", enc: "base64" });
    f.end(post);
    await (await response).arrayBuffer();
    await vi.waitFor(() => expect(f.credits.map(c => c.received)).toEqual([4 * cost, 8 * cost]));
    expect(new Set(f.credits.map(c => c.session))).toEqual(new Set([f.sessions[0]]));
  });

  it("re-posts a refused credit without waiting for another frame, so a closed window cannot wedge", async () => {
    const f = fixture();
    f.failCredits(1);
    const response = f.client.request!("/api/fixture"); const post = await f.next();
    f.head(post, 200, [["content-type", "application/octet-stream"]]);
    const cost = 64 * 1024;
    for (let i = 0; i < 4; i++) f.push({ channel: post.id, chunk: "AA==", enc: "base64", credit: cost });
    await vi.waitFor(() => expect(f.credits.map(c => c.received)).toEqual([4 * cost, 4 * cost]));
    f.end(post);
    await (await response).arrayBuffer();
  });

  it("fails waiting requests with the 401 instead of reconnecting forever", async () => {
    const f = fixture();
    f.refuse(401);
    await expect(f.client.localJson("GET", "/api/workspaces")).rejects.toMatchObject({ name: "WebApiError", status: 401 });
    expect(f.sessions).toHaveLength(1);
    expect(f.posted).toHaveLength(0);
  });
});


it("attaches a declared large snapshot received before acknowledgement and repeats overflow resync safely", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const f = fixture();
  let accept!: (response: Response) => void;
  f.reply(post => post.path.endsWith("/chat-raw/start") ? new Promise(resolve => { accept = resolve; })
    : Promise.resolve(Response.json({ accepted: true }, { status: 202 })));
  __setListenForTest(async () => () => {});
  __setInvokeForTest((async (command: string, args: Record<string, unknown>) => command === "chat_start"
    ? f.client.localJson("POST", "/api/tabs/large/chat-raw/start", args) : []) as never);
  clearHostChatPictures();
  setEventStreamId("fixture-stream");
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let latest: ReturnType<typeof useChatSession> | undefined;
  let failed = false;
  function Probe() {
    latest = useChatSession({ tabId: "large", agentSessionId: "own", sessionBindingNonce: "nonce", active: true });
    failed ||= latest.attachmentState === "failed";
    const view = chatBodyView({ snapshotReady: latest.snapshotReady, hasTranscript: latest.allMessages.length > 0,
      chatLoading: latest.loading, attachmentError: latest.attachmentState === "failed" ? latest.error : null,
      unavailable: latest.transcriptUnavailable, bootView: { kind: "none" } });
    return createElement(ChatSetupState, { tab: null, providerName: "Fixture", view, onRetry: latest.retry });
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    const content = "x".repeat(820_000);
    for (let round = 0; round < 2; round++) {
      const post = await f.next();
      const body = JSON.stringify(hostStartPage(
        JSON.parse(String(post.init.body)).subscriptionId,
        hostPage([{ id: "answer", seq: 1, type: "assistant", content }], { epoch: "epoch-large", revision: round + 1 }),
      ));
      f.head(post, 200, [["content-type", "application/json"], ["content-length", String(new TextEncoder().encode(body).byteLength)]]);
      for (let index = 0; index < body.length; index += 16 * 1024) f.text(post, body.slice(index, index + 16 * 1024));
      f.end(post);
      const barrier = f.client.localJson("GET", "/api/fixture/barrier");
      const marker = await f.next();
      f.head(marker); f.text(marker, "{}"); f.end(marker);
      await act(async () => { await barrier; accept(Response.json({ accepted: true }, { status: 202 })); });
      expect(latest?.attachmentState).toBe("attached");
      expect(latest?.allMessages[0]?.content.length).toBe(820_000);
      expect(failed).toBe(false);
      expect(host.querySelector('[aria-label="Chat connection failed"]')).toBeNull();
      if (round === 0) {
        const { fireResync } = await import("./resync");
        await act(async () => fireResync("overflow"));
      }
    }
  } finally {
    await act(async () => root.unmount()); host.remove();
    __setInvokeForTest(null); __setListenForTest(null); clearHostChatPictures(); setEventStreamId(null);
  }
});

it("classifies chat_start acknowledgement loss as a retryable read, including a relayed read", async () => {
  const f = fixture(); f.reply(async () => { throw new TypeError("ack lost"); });
  await expect(f.client.localJson("POST", "/api/tabs/t/chat-raw/start", {})).rejects.toBeInstanceOf(RetryableMuxError);
  await expect(f.client.localJson("POST", "/api/mesh/relay-to", { method: "POST", path: "/api/tabs/t/chat-raw/start", body: {} })).rejects.toBeInstanceOf(RetryableMuxError);
});

it("keeps a cold remote wake restoring and admits one older read per settled attachment across reconnects", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const f = fixture(undefined, window.location.origin);
  vi.stubGlobal("fetch", f.fetch);
  configureDaemonTransport({ origin: window.location.origin, token: "cold-chat-fixture" });
  __setListenForTest(async () => () => {});
  clearHostChatPictures();

  const tabId = "mesh:peer/cold";
  const coldEpoch = "epoch-cold-remote";
  const loading: AgentRuntimeState = { state: "loaded", epoch: 2, history: "loading", historyPages: 1 };
  const complete: AgentRuntimeState = { ...loading, history: "complete", historyPages: 2 };
  const tab: Tab = { id: tabId, title: "Fixture", tab_type: "Terminal", pty_id: null, cwd: null,
    frozen: true, agent_type: "fixture", session_bound: true, agent_session_id: "own", session_binding_nonce: "nonce" };
  const pathOf = (post: Posted): string => post.path === "/api/mesh/relay-to"
    ? JSON.parse(String(post.init.body)).path : post.path ?? "";
  const olderPosts = () => f.posted.filter(post => pathOf(post).endsWith("/chat-raw/page"));
  const isEventStream = (post: Posted) => post.path?.startsWith("/api/mesh/relay-stream?");
  const nextPost = async (label: string, matches: (post: Posted) => boolean) => {
    const deadline = AbortSignal.timeout(5_000);
    let rejectDeadline!: () => void;
    const expired = new Promise<never>((_, reject) => {
      rejectDeadline = () => reject(new Error(`Missing ${label}. Posted: ${f.posted.map(pathOf).join(", ")}`));
      deadline.addEventListener("abort", rejectDeadline, { once: true });
    });
    try {
      while (true) {
        const post = await Promise.race([f.next(), expired]);
        if (matches(post)) return post;
      }
    } finally {
      deadline.removeEventListener("abort", rejectDeadline);
    }
  };
  const nextPath = (suffix: string) => nextPost(suffix, post => pathOf(post).endsWith(suffix));
  const finish = (post: Posted, data: unknown) => {
    f.head(post);
    f.text(post, JSON.stringify(post.path === "/api/mesh/relay-to" ? { ok: true, status: 200, data } : data));
    f.end(post);
  };
  f.reply(async post => {
    if (pathOf(post).endsWith("/wake")) throw new TypeError("wake acknowledgement lost");
    if (post.path && !isEventStream(post) && !/chat-raw\/(start|page)$/.test(pathOf(post))) finish(post, []);
    return Response.json({ accepted: true }, { status: 202 });
  });
  const runtimeEvent = (post: Posted, seq: number, state: AgentRuntimeState) => {
    f.text(post, `data: ${JSON.stringify({ event_type: "agent-runtime-state", boot: "peer-boot", seq,
      data: { tab_id: "cold", session_binding_nonce: "nonce", state } })}\n\n`);
  };

  const message = (content: string, seq: number) => ({ id: content, content, type: "assistant" as const, seq });
  // Runtime history is not page authority. Keep a prior picture while the host explicitly awaits binding.
  const tail = Array.from({ length: 10 }, (_, index) => message(`tail-${index}`, index + 1));
  seedHostPicture(tabId, "own", "nonce", hostPage(tail, { epoch: coldEpoch, revision: 1,
    start: 1, end: tail.length + 1, older: "complete" }));
  const snapshot = (post: Posted) => finish(post, hostStartPage(
    JSON.parse(String(post.init.body)).body.subscriptionId,
    hostPage(tail, { epoch: coldEpoch, revision: 1, start: 1, end: tail.length + 1, older: "available" }),
  ));
  const backfill = (post: Posted, content: string) => finish(post, hostBackfillPage(
    hostPage([message(content, 0)], { epoch: coldEpoch, revision: 1, start: 0, end: 1, older: "complete" }),
  ));

  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  function Probe({ current, projected }: { current: Tab; projected: AgentRuntimeState }) {
    const wake = useWakeOnOpen(current, true);
    const runtime = useAgentRuntimeState(tabId, "nonce", projected);
    const chat = useChatSession({ tabId, agentSessionId: "own", sessionBindingNonce: "nonce",
      active: !current.frozen, history: runtime.state?.history });
    return createElement("section", null,
      current.frozen ? createElement(RestoreStatePanel, { view: restoreStageView(current, wake) }) : null,
      createElement("button", { disabled: chat.backfillLoading || !chat.canBackfillOlder,
        onClick: () => void chat.loadOlder() }, "Load previous"),
      createElement("output", null, chat.canBackfillOlder ? "more" : "end"),
      ...chat.allMessages.map(row => createElement("p", { key: row.id }, row.content)));
  }
  const render = (current: Tab, projected: AgentRuntimeState) => act(async () => root.render(createElement(Probe, { current, projected })));
  const rendered = () => [...host.querySelectorAll("p")].map(row => row.textContent);
  const button = () => host.querySelector("button")!;

  try {
    await render(tab, loading);
    const wakes = f.posted.filter(post => pathOf(post).endsWith("/wake"));
    expect(wakes).toHaveLength(1);
    expect(await f.cancelled()).toBe(wakes[0].id);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="progressbar"]')).not.toBeNull();
    const runtimeStream = await nextPost("remote runtime stream", isEventStream);
    await act(async () => f.head(runtimeStream, 200, [["content-type", "text/event-stream"]]));

    const awake: Tab = { ...tab, frozen: false, boot_stage: "agent_ready" };
    await render(awake, loading);
    // daemonBootstrap shares this acknowledged /events/stream carrier across runtime and chat consumers.
    const chatStream = runtimeStream;
    const cold = await nextPath("/chat-raw/start");
    await act(async () => finish(cold, { ...hostStartPage(
      JSON.parse(String(cold.init.body)).body.subscriptionId,
      hostPage([], { epoch: "awaiting-binding", revision: 0, start: 0, end: 0, older: "complete" }),
    ), pending: true }));
    expect(rendered()).toEqual(tail.map(row => row.content));
    expect(button().disabled).toBe(true);
    expect(olderPosts()).toHaveLength(0);

    await act(async () => runtimeEvent(runtimeStream, 1, complete));
    expect(f.posted.filter(post => pathOf(post).endsWith("/chat-raw/start"))).toHaveLength(1);
    expect(rendered()).toEqual(tail.map(row => row.content));
    await act(async () => f.text(chatStream, `data: ${JSON.stringify({
      event_type: "tab-chat-msg-cold", boot: "peer-boot", seq: 2,
      data: { tab_id: "cold", transcript_change: { epoch: coldEpoch, revision: 1, upserts: [], appends: [], removals: [] } },
    })}\n\n`));
    const settled = await nextPath("/chat-raw/start");
    expect(f.posted.filter(isEventStream)).toHaveLength(1);
    for (let seq = 3; seq <= 4; seq++) {
      await act(async () => {
        runtimeEvent(runtimeStream, seq, loading);
        window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT));
      });
    }
    await render(awake, { ...loading, historyPages: 0 });
    expect(olderPosts()).toHaveLength(0);
    await act(async () => snapshot(settled));
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    const superseded = await nextPath("/chat-raw/page");
    expect(JSON.parse(String(superseded.init.body)).body.target).toEqual({ kind: "before", id: "tail-0" });
    expect(olderPosts()).toHaveLength(1);
    expect(new Headers(superseded.init.headers).get("X-Domios-Mux-Cancellable")).toBe("1");
    expect(button().disabled).toBe(true);

    await act(async () => { resumeRemoteTabEvents(); resumeRemoteTabEvents(); });
    expect(f.posted.filter(post => pathOf(post).endsWith("/chat-raw/start"))).toHaveLength(2);
    expect(f.deleted).not.toContain(superseded.id);

    await act(async () => fireResync("overflow"));
    const replacement = await nextPath("/chat-raw/start");
    expect(await f.cancelled()).toBe(superseded.id);
    expect(button().disabled).toBe(false);
    await act(async () => snapshot(replacement));
    await act(async () => button().click());
    const active = await nextPath("/chat-raw/page");
    expect(JSON.parse(String(active.init.body)).body.target).toEqual({ kind: "before", id: "tail-0" });
    expect(olderPosts()).toHaveLength(2);

    await act(async () => backfill(superseded, "stale"));
    expect(rendered()).toEqual(tail.map(row => row.content));
    expect(button().disabled).toBe(true);
    await act(async () => backfill(active, "older"));
    expect(rendered()).toEqual(["older", ...tail.map(row => row.content)]);
    expect(host.querySelector("output")?.textContent).toBe("end");
    expect(olderPosts()).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setListenForTest(null);
    clearHostChatPictures();
  }
});

it("reports the overflowing request's bytes and limit instead of the aggregate session total", async () => {
  const f = fixture();
  const other = f.client.request!("/api/paused"); const paused = await f.next();
  f.head(paused); const unread = await other;
  for (let index = 0; index < 4; index++) f.text(paused, "p".repeat(64 * 1024));
  const response = f.client.request!("/api/fixture"); const post = await f.next();
  f.head(post); const received = await response;
  for (let index = 0; index < 9; index++) f.text(post, "x".repeat(64 * 1024));
  const barrier = f.client.localJson("GET", "/api/fixture/barrier"); const marker = await f.next();
  f.head(marker); f.text(marker, "{}"); f.end(marker); await barrier;
  await expect(received.text()).rejects.toThrow(/per-request.*589824.*524288/);
  await unread.body?.cancel();
});
it("keeps the aggregate buffer bounded even when a response advertises a larger body", async () => {
  const f = fixture();
  const response = f.client.request!("/api/fixture"); const post = await f.next();
  f.head(post, 200, [["content-type", "application/json"], ["content-length", String(8 * 1024 * 1024)]]);
  const received = await response;
  for (let index = 0; index < 65; index++) f.text(post, "x".repeat(64 * 1024));
  const barrier = f.client.localJson("GET", "/api/fixture/barrier"); const marker = await f.next();
  f.head(marker); f.text(marker, "{}"); f.end(marker); await barrier;
  await expect(received.text()).rejects.toThrow(/session.*4259840.*4194304/);
});


it("coalesces the two composer feeds across a wake burst instead of filling all 64 RPC slots", async () => {
  const f = fixture();
  f.reply(async post => {
    if (post.path.endsWith("/stop")) { f.head(post); f.text(post, '{"ok":true}'); f.end(post); }
    return Response.json({ accepted: true }, { status: 202 });
  });
  let loads = 0;
  const feeds = Array.from({ length: 16 }, (_, index) => createDelayedMessageFeed(`tab-${index >> 1}`, {
    load: (tab, signal?: AbortSignal) => { loads++; return f.client.localJson("GET", `/api/tabs/${tab}/${index % 2 ? "system-heartbeats" : "delayed-messages"}`, undefined, { signal }); },
    publish: () => {}, subscribe: async () => () => {},
  }));
  try {
    for (let index = 0; index < 16; index++) await f.next();
    for (let event = 0; event < 3; event++) for (const feed of feeds) void feed.wake();
    expect(loads).toBe(16);
    await expect(f.client.localJson("POST", "/api/tabs/active/stop")).resolves.toEqual({ ok: true });
  } finally { for (const feed of feeds) feed.dispose(); }
});

it("reserves admission for foreground chat_start and user actions under a background-read flood", async () => {
  const f = fixture();
  f.reply(async post => {
    if (post.method !== "GET") { f.head(post); f.text(post, '{"ok":true}'); f.end(post); }
    return Response.json({ accepted: true }, { status: 202 });
  });
  const reads = Array.from({ length: 64 }, (_, index) => f.client.localJson("GET", `/api/tabs/t-${index}/delayed-messages`).catch(error => error));
  await f.next();
  for (const [method, path] of [["POST", "chat-raw/start"], ["POST", "stop"], ["POST", "chat-send"], ["POST", "prompt/respond"], ["POST", "approve"], ["DELETE", "close"]]) {
    await expect(f.client.localJson(method, `/api/tabs/active/${path}`, {})).resolves.toEqual({ ok: true });
  }
  expect(reads).toHaveLength(64);
});

it("keeps a carrier POST slot for Stop before background acknowledgements return", async () => {
  const f = fixture();
  const accepts: Array<(response: Response) => void> = [];
  f.reply(post => {
    if (post.path.endsWith("/stop")) { f.head(post); f.text(post, '{}'); f.end(post); return Promise.resolve(Response.json({ accepted: true }, { status: 202 })); }
    return new Promise(resolve => accepts.push(resolve));
  });
  for (let index = 0; index < 4; index++) void f.client.localJson("GET", `/api/read-${index}`).catch(() => {});
  try {
    for (let index = 0; index < 3; index++) await f.next();
    const stop = f.client.localJson("POST", "/api/tabs/active/stop").catch(error => error);
    expect((await f.next()).path).toBe("/api/tabs/active/stop");
    expect(await stop).toEqual({});
  } finally { for (const accept of accepts) accept(Response.json({ accepted: true }, { status: 202 })); }
});

it("queues an action at the 64-request wire limit without replaying any posted mutation", async () => {
  const f = fixture();
  f.reply(async post => {
    if (post.path.endsWith("/stop")) { f.head(post); f.text(post, '{"ok":true}'); f.end(post); }
    return Response.json({ accepted: true }, { status: 202 });
  });
  for (let index = 0; index < 64; index++) void f.client.localJson("POST", `/api/tabs/t-${index}/send`, { token: index }).catch(() => {});
  let first!: Posted;
  for (let index = 0; index < 64; index++) { const post = await f.next(); if (index === 0) first = post; }
  const stop = f.client.localJson("POST", "/api/tabs/active/stop").catch(error => error);
  f.head(first); f.text(first, '{}'); f.end(first);
  expect(await stop).toEqual({ ok: true });
  expect(f.posted.filter(post => post.path.endsWith("/stop"))).toHaveLength(1);
  expect(f.posted.filter(post => post.path.endsWith("/send"))).toHaveLength(64);
});

it("does not declare the healthy browser gateway unavailable for a local admission refusal", async () => {
  const gateway = vi.fn(); const f = fixture(gateway);
  for (let index = 0; index < 64; index++) void f.client.localJson("GET", `/api/read-${index}`).catch(() => {});
  await f.next();
  const controller = new AbortController();
  let capacityWait!: () => void;
  const waitObserved = new Promise<void>(resolve => { capacityWait = resolve; });
  const init: MuxRequestInit = { signal: controller.signal, [MUX_CAPACITY_WAIT]: capacityWait };
  const waiting = f.client.request!("/api/one-more-read", init).catch(error => error);
  await waitObserved;
  expect(streamMuxDiagnostics()[0].waitingReads).toBeGreaterThan(0);
  controller.abort();
  expect(await waiting).toMatchObject({name:"AbortError"});
  expect(gateway.mock.calls.some(([available]) => available === false)).toBe(false);
});

it.each([200, 503])("admits a read by default on released capacity; dispatched HTTP %s settles without replay", async (status) => {
  const f = fixture();
  const attempts = vi.fn(() => f.client.localJson("GET", "/api/mesh/peers"));
  f.reply(async post => {
    if (post.path === "/api/mesh/peers") {
      f.head(post, status); f.text(post, '{"paired":[]}'); f.end(post);
    }
    return Response.json({ accepted: true }, { status: 202 });
  });
  for (let index = 0; index < 48; index++) void f.client.localJson("GET", `/api/read-${index}`).catch(() => {});
  const first = await f.next();
  const result = attempts().catch(error => error);
  expect(attempts).toHaveBeenCalledTimes(1);
  expect(f.posted.some(post => post.path === "/api/mesh/peers")).toBe(false);
  f.head(first); f.text(first, '{}'); f.end(first);
  const settled = await result;
  if (status === 200) expect(settled).toEqual({paired:[]});
  else expect(settled).toMatchObject({status:503});
  expect(attempts).toHaveBeenCalledTimes(1);
  expect(f.posted.filter(post => post.path === "/api/mesh/peers")).toHaveLength(1);
});

it("cancels catalogue reads and unblocks visible Browser surface lookup under held ordinary reads with bounded priority and Stop headroom", async () => {
  const f = fixture(undefined, window.location.origin);
  vi.stubGlobal("fetch", f.fetch);
  configureDaemonTransport({ origin: window.location.origin, token: "fixture-token" });
  for (const kind of ["list", "document"] as const) {
    const controller = new AbortController();
    const result = blueprintSolutionsApi[kind]("owned", controller.signal).catch(error => error);
    const post = await f.next();
    expect(post.path).toBe(kind === "list" ? "/api/automation/blueprints/solutions/list" : "/api/mem/items/owned");
    expect(new Headers(post.init.headers).get("X-Domios-Mux-Cancellable")).toBe("1");
    controller.abort();
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(await f.cancelled()).toBe(post.id);
  }
  __setListenForTest(async () => () => {});
  let answerSurfaces = true;
  const heldSurfaces: Posted[] = [];
  f.reply(async post => {
    if (post.path === "/api/surfaces") {
      if (answerSurfaces) {
        f.head(post); f.text(post, JSON.stringify({declared:[{plugin_id:"browser",surface_id:"browser",renderer:"stream",runtime:"browser"}],open:[]})); f.end(post);
      } else {
        heldSurfaces.push(post);
      }
    } else if (post.path.endsWith("/stop")) {
      f.head(post); f.text(post, '{"ok":true}'); f.end(post);
    }
    return Response.json({accepted:true},{status:202});
  });
  for (let index=0;index<48;index++) void f.client.localJson("GET",`/api/read-${index}`).catch(()=>{});
  for (let index=0;index<48;index++) await f.next();
  let lookup: SurfaceDeclLookup = {status:"loading"};
  function Probe() { lookup=useSurfaceDecl(undefined,"browser","browser",0,null); return null; }
  const root=createRoot(document.createElement("div"));
  try {
    await act(async()=>root.render(createElement(Probe)));
    expect(lookup).toMatchObject({status:"ready",declared:{runtime:"browser"}});
    const surfacePosts = f.posted.filter(post=>post.path==="/api/surfaces");
    expect(surfacePosts).toHaveLength(1);
    expect(new Headers(surfacePosts[0].init.headers).get("X-Domios-Mux-Cancellable")).toBe("1");
    expect(streamMuxDiagnostics()[0]).toMatchObject({requests:48,waitingReads:0});

    // Saturate the bounded 8-slot visible-read reserve while all 48 ordinary reads remain held.
    answerSurfaces = false;
    for (let index=0;index<8;index++) void f.client.localJson("GET","/api/surfaces").catch(()=>{});
    for (let index=0;index<8;index++) expect((await f.next()).path).toBe("/api/surfaces");
    expect(streamMuxDiagnostics()[0]).toMatchObject({requests:56,waitingReads:0});

    // A 9th visible read waits cleanly and remains cancellable without dispatching.
    const cancelExtra = new AbortController();
    let waited!: () => void;
    const waitObserved = new Promise<void>(resolve => { waited = resolve; });
    const extra = f.client.request!("/api/surfaces", { signal: cancelExtra.signal, [MUX_CAPACITY_WAIT]: waited } as MuxRequestInit).catch(error => error);
    await waitObserved;
    expect(streamMuxDiagnostics()[0]).toMatchObject({requests:56,waitingReads:1});
    cancelExtra.abort();
    expect(await extra).toMatchObject({name:"AbortError"});
    expect(streamMuxDiagnostics()[0].waitingReads).toBe(0);

    // Stop still dispatches and succeeds immediately despite 48 ordinary + 8 visible held reads.
    await expect(f.client.localJson("POST","/api/tabs/active/stop",{})).resolves.toEqual({ok:true});

    // Another waiting visible read wakes once one held visible read completes (ordinary reads still held).
    let wokeWait!: () => void;
    const wokeObserved = new Promise<void>(resolve => { wokeWait = resolve; });
    const queuedVisible = f.client.request!("/api/surfaces", { [MUX_CAPACITY_WAIT]: wokeWait } as MuxRequestInit);
    await wokeObserved;
    answerSurfaces = true;
    const released = heldSurfaces.shift()!;
    f.head(released); f.text(released, '{"declared":[],"open":[]}'); f.end(released);
    const wokeResponse = await queuedVisible;
    expect(await wokeResponse.json()).toMatchObject({declared:[{runtime:"browser"}]});
  } finally { await act(async()=>root.unmount()); __setListenForTest(null); }
});

it("keeps the fourth carrier POST slot reserved for Stop ahead of visible surface reads", async () => {
  const f = fixture();
  const accepts: Array<(response: Response) => void> = [];
  f.reply(post => {
    if (post.path.endsWith("/stop")) {
      f.head(post); f.text(post, '{"ok":true}'); f.end(post);
      return Promise.resolve(Response.json({ accepted: true }, { status: 202 }));
    }
    return new Promise(resolve => accepts.push(resolve));
  });
  for (let index = 0; index < 4; index++) void f.client.localJson("GET", "/api/surfaces").catch(() => {});
  try {
    for (let index = 0; index < 3; index++) expect((await f.next()).path).toBe("/api/surfaces");
    const stop = f.client.localJson("POST", "/api/tabs/active/stop", {}).catch(error => error);
    expect((await f.next()).path).toBe("/api/tabs/active/stop");
    expect(await stop).toEqual({ ok: true });
    expect(f.posted.filter(post => post.path === "/api/surfaces")).toHaveLength(3);
  } finally { for (const accept of accepts) accept(Response.json({ accepted: true }, { status: 202 })); }
});

it("expires an undispatched queued action as safe to retry without later sending it", async () => {
  vi.useFakeTimers(); const f = fixture();
  f.reply(async post => {
    if (post.path.endsWith("/witness")) { f.head(post); f.text(post, '{}'); f.end(post); }
    return Response.json({ accepted: true }, { status: 202 });
  });
  for (let index = 0; index < 64; index++) void f.client.localJson("POST", `/api/tabs/t-${index}/send`, {}).catch(() => {});
  let first!: Posted;
  for (let index = 0; index < 64; index++) { const post = await f.next(); if (!index) first = post; }
  const expired = f.client.localJson("POST", "/api/tabs/active/stop", {}, { timeoutMs: 10 }).catch(error => error);
  await vi.advanceTimersByTimeAsync(10);
  expect(await expired).toMatchObject({ code: "client_capacity", dispatched: false });
  f.head(first); f.text(first, '{}'); f.end(first);
  await expect(f.client.localJson("POST", "/api/witness", {})).resolves.toEqual({});
  expect(f.posted.some(post => post.path.endsWith("/stop"))).toBe(false);
});

it("bounds a signal-less capacity wait without dispatching after its deadline", async () => {
  vi.useFakeTimers(); const f = fixture();
  for (let index = 0; index < 48; index++) void f.client.request!(`/api/held-${index}`, { [MUX_REQUEST_TIMEOUT]: null } as MuxRequestInit).catch(() => {});
  const first = await f.next();
  const result = f.client.request!("/api/bounded-wait").catch(error => error);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toBeInstanceOf(MuxDeadlineError);
  expect(await result).toMatchObject({ dispatched: false, code: "request_timeout" });
  expect(streamMuxDiagnostics()[0].waitingReads).toBe(0);
  f.head(first); f.text(first, '{}'); f.end(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.posted.some(post => post.path === "/api/bounded-wait")).toBe(false);
});

it("keeps the same deadline budget when a waiting read is admitted", async () => {
  vi.useFakeTimers(); const f = fixture();
  for (let index = 0; index < 48; index++) void f.client.request!(`/api/held-${index}`, { [MUX_REQUEST_TIMEOUT]: null } as MuxRequestInit).catch(() => {});
  const first = await f.next();
  const result = f.client.request!("/api/budget", { [MUX_REQUEST_TIMEOUT]: 10 } as MuxRequestInit).catch(error => error);
  await vi.advanceTimersByTimeAsync(9);
  f.head(first); f.text(first, '{}'); f.end(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.posted.some(post => post.path === "/api/budget")).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toMatchObject({ name: "TimeoutError" });
});

it("closes an admission waiter as retryable without reporting the gateway down", async () => {
  const f = fixture();
  for (let index = 0; index < 48; index++) void f.client.request!(`/api/held-${index}`).catch(() => {});
  await f.next();
  const gateway = vi.fn();
  const client = withStreamMux({ origin: "http://mux.fixture", token: "fixture-token", fetch: f.fetch, onGatewayState: gateway });
  let waiting!: () => void;
  const started = new Promise<void>(resolve => { waiting = resolve; });
  const result = client.request!("/api/waiting", { [MUX_CAPACITY_WAIT]: waiting } as MuxRequestInit).catch(error => error);
  await started;
  __resetStreamMuxesForTest();
  expect(await result).toBeInstanceOf(RetryableMuxError);
  expect(await result).toMatchObject({ dispatched: false });
  expect(gateway).not.toHaveBeenCalledWith(false);
});

it("admits queued reads in FIFO order while retaining the read bound", async () => {
  const f = fixture();
  for (let index = 0; index < 48; index++) void f.client.request!(`/api/held-${index}`).catch(() => {});
  const held = [];
  for (let index = 0; index < 48; index++) held.push(await f.next());
  const complete = (post: Posted) => { f.head(post); f.text(post, '{}'); f.end(post); };
  const results = Array.from({ length: 16 }, (_, index) => f.client.localJson("GET", `/api/fifo-${index}`));
  for (let index = 0; index < 16; index++) {
    complete(held[index]);
    const next = await f.next();
    expect(next.path).toBe(`/api/fifo-${index}`);
    expect(streamMuxDiagnostics()[0].requests).toBeLessThanOrEqual(48);
  }
  f.posted.filter(post => post.path.startsWith("/api/fifo-")).forEach(complete);
  await Promise.all(results);
});

it("a queued read deadline remains a timeout and never becomes a client capacity error", async () => {
  vi.useFakeTimers(); const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.reply(async () => { await gate; return Response.json({accepted:true},{status:202}); });
  for (let index=0;index<4;index++) void f.client.localJson("POST",`/api/held-write-${index}`,{}).catch(()=>{});
  for (let index=0;index<4;index++) await f.next();
  const result=f.client.localJson("GET","/api/surfaces",undefined,{timeoutMs:10}).catch(error=>error);
  await vi.advanceTimersByTimeAsync(10);
  expect(await result).toMatchObject({name:"TimeoutError"});
  expect(f.posted.some(post=>post.path==="/api/surfaces")).toBe(false);
  release();
});

it("keeps a passive browser single-flight while another browser switches shared selection and causes resync", async () => {
  // Two isolated browser transports reach one shared selection model through separate origin aliases.
  const a = fixture(undefined, "http://client-a.fixture"), b = fixture(undefined, "http://client-b.fixture");
  const workspaces = [{ id: "w", tabs: ["own", "other"] }];
  let selection = { active_workspace_id: "w", focused_tab_id: "own", activeTabIds: { w: "own" } };
  let passive = selection;
  const server = { select(tab: string) {
    selection = { ...selection, focused_tab_id: tab, activeTabIds: { w: tab } };
    passive = reconcilePageSelection(passive, selection, workspaces, true) as typeof passive;
  } };
  a.reply(async post => {
    server.select(JSON.parse(String(post.init.body)).tab);
    a.head(post); a.text(post, '{}'); a.end(post);
    return Response.json({ accepted: true }, { status: 202 });
  });
  let pending = 0, maximum = 0, loads = 0;
  const feeds = ["delayed-messages", "system-heartbeats"].map(path => createDelayedMessageFeed("own", {
    load: async (tab, signal) => {
      loads++; pending++; maximum = Math.max(maximum, pending);
      try { return await b.client.localJson("GET", `/api/tabs/${tab}/${path}`, undefined, { signal }); }
      finally { pending--; }
    }, publish: () => {}, subscribe: async () => () => {},
  }));
  const stopResync = onResync(() => { for (const feed of feeds) void feed.wake(); });
  try {
    const first = [await b.next(), await b.next()];
    for (let index = 0; index < 32; index++) {
      await a.client.localJson("POST", "/api/shared-selection", { tab: index % 2 ? "own" : "other" });
      fireResync(index % 2 ? "overflow" : "wake");
      for (const feed of feeds) void feed.wake();
    }
    expect(passive.focused_tab_id).toBe("own");
    expect(b.posted).toHaveLength(2); expect(loads).toBe(2); expect(maximum).toBe(2);
    for (const post of first) { b.head(post); b.text(post, '[]'); b.end(post); }
    await b.next(); await b.next();
    expect(loads).toBe(4); expect(pending).toBe(2); expect(maximum).toBe(2);
  } finally { stopResync(); for (const feed of feeds) feed.dispose(); }
});

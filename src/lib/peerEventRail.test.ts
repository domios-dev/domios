import { expect, finish, it } from "../test/standaloneTest";
import { createPeerEventRail, peerRailBackoffMode, type PeerEvent } from "./peerEventRail";
import { REMOTE_SILENCE_TIMEOUT_MS } from "./remoteChannelRecovery";
import type { TransportClient } from "./transportClient";

it("shares a link, resumes its cursor and reconciles once after each replay", () => {
  const calls: Parameters<TransportClient["subscribe"]>[] = [];
  const subscribe: TransportClient["subscribe"] = (...args) => { calls.push(args); return () => {}; };
  const rail = createPeerEventRail(() => ({ subscribe }) as TransportClient);
  const events: PeerEvent[] = [];
  const stop = rail.subscribe("peer", "key-one", event => events.push(event));
  const stopOther = rail.subscribe("peer", "key-one", () => {});
  expect(calls.length).toBe(1);
  const params = new URL(calls[0][0], "http://local").searchParams;
  expect(params.get("peer")).toBe("peer");
  expect(params.get("scope")).toBe("peer");
  expect(params.has("tab")).toBe(false);
  const receive = (kind: string, data: unknown, boot?: string, seq?: number) =>
    calls[calls.length - 1][1]("message", { event_type: kind, data, boot, seq });
  const status = { tab_id: "second", status: "Working" };
  receive("peer-replay-complete", null, "boot-a", 1);
  receive("tab-status-changed", status, "boot-a", 2);
  receive("tab-status-changed", status, "boot-a", 2);
  receive("appearance-committed", { event: "e1", machine: "peer", proposal: "p1", undo: false }, "boot-a", 3);
  receive("config-changed", {}, "boot-a", 4);
  receive("provider-cli-started", { provider: "claude" }, "boot-a", 5);
  receive("provider-cli-completed", { provider: "claude", operation: "install", tab_id: "installer", summary: "installed", success: true }, "boot-a", 6);
  receive("provider-cli-update-available", { provider: "codex" }, "boot-a", 7);
  receive("cron-run-finished", {}, "boot-a", 8);
  expect(events).toEqual([
    { type: "reconcile" },
    { type: "tab-status-changed", data: status },
    { type: "appearance-committed", data: { event: "e1", machine: "peer", proposal: "p1", undo: false } },
    { type: "config-changed" },
    { type: "provider-cli-started", data: { provider: "claude" } },
    { type: "provider-cli-completed", data: { provider: "claude", operation: "install", tab_id: "installer", summary: "installed", success: true } },
    { type: "provider-cli-update-available", data: { provider: "codex" } },
    { type: "cron-run-finished" },
  ]);
  calls[0][2]?.onEnd?.({ reason: "eof" });
  expect(calls.length).toBe(2);
  expect(new URL(calls[1][0], "http://local").searchParams.get("since")).toBe("boot-a:8");
  receive("overflow", { boot: "boot-b", next_seq: 4 });
  receive("mux-state-changed", {}, "boot-b", 4);
  receive("peer-replay-complete", null, "boot-b", 5);
  receive("peer-replay-complete", null, "boot-b", 5);
  expect(events.slice(8)).toEqual([{ type: "reconcile" }]);
  calls[1][2]?.onEnd?.({ reason: "eof" });
  expect(new URL(calls[2][0], "http://local").searchParams.get("since")).toBe("boot-b:5");
  const stopNew = rail.subscribe("peer", "key-two", () => {});
  expect(calls[2][2]?.signal?.aborted).toBe(true);
  expect(new URL(calls[3][0], "http://local").searchParams.has("since")).toBe(false);
  stop();
  stopOther();
  expect(calls[3][2]?.signal?.aborted).toBe(false);
  stopNew();
});


it("invalidates an admitted rail closed before its replay boundary", () => {
  const calls: Parameters<TransportClient["subscribe"]>[] = [];
  const subscribe: TransportClient["subscribe"] = (...args) => { calls.push(args); return () => {}; };
  const rail = createPeerEventRail(() => ({ subscribe }) as TransportClient);
  const events: PeerEvent[] = [];
  const stop = rail.subscribe("peer", "key", event => events.push(event));
  calls[0][2]?.onReady?.();
  calls[0][2]?.onEnd?.({ reason: "eof" });
  expect(events).toEqual([{ type: "invalidate" }]);
  stop();
});

it("backs off exponentially with jitter on 401 refusal, refreshes credentials before retry, and blocks tight resume loops", async () => {
  let clock = 1_000;
  let nextHandle = 0;
  const timers = new Map<number, { dueAt: number; callback: () => void }>();
  const scheduler = {
    schedule(callback: () => void, timeoutMs: number) {
      const id = ++nextHandle;
      timers.set(id, { dueAt: clock + timeoutMs, callback });
      return id;
    },
    cancel(handle: unknown) {
      timers.delete(handle as number);
    },
  };
  const advance = async (ms: number) => {
    clock += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.dueAt <= clock) {
        timers.delete(id);
        timer.callback();
      }
    }
    await Promise.resolve();
    await Promise.resolve();
  };

  const calls: Parameters<TransportClient["subscribe"]>[] = [];
  const subscribe: TransportClient["subscribe"] = (...args) => { calls.push(args); return () => {}; };
  let refreshes = 0;
  const rail = createPeerEventRail(() => ({ subscribe }) as TransportClient, {
    now: () => clock,
    random: () => 1,
    scheduler,
    firstMs: 1_000,
    capMs: 30_000,
    refreshCooldownMs: 5_000,
    refreshCredentials: async () => { refreshes += 1; },
  });

  const stop = rail.subscribe("ubunta", "link-1", () => {});
  expect(calls.length).toBe(1);

  calls[0][2]?.onEnd?.({ reason: "http", status: 401 });
  // Repeated resume() calls during backoff must never storm immediately.
  for (let i = 0; i < 10; i++) rail.resume("ubunta");
  expect(calls.length).toBe(1);

  await advance(999);
  expect(calls.length).toBe(1);
  await advance(1);
  expect(refreshes).toBe(1);
  expect(calls.length).toBe(2);

  // Second 401 doubles backoff to 2000ms, respects refresh cooldown, and survives an early timer wakeup.
  calls[1][2]?.onEnd?.({ reason: "http", status: 401 });
  rail.resume("ubunta");
  const earlyTimer = [...timers.entries()][0];
  timers.delete(earlyTimer[0]);
  clock += 1_990;
  earlyTimer[1].callback();
  await Promise.resolve();
  expect(calls.length).toBe(2);
  await advance(10);
  expect(refreshes).toBe(1);
  expect(calls.length).toBe(3);

  // Successful replay resets backoff back to 1000ms.
  calls[2][1]("message", { event_type: "peer-replay-complete", boot: "boot-a", seq: 1, data: null });
  calls[2][2]?.onEnd?.({ reason: "http", status: 503, retryAfterMs: 4_000 });
  await advance(3_999);
  expect(calls.length).toBe(3);
  await advance(1);
  expect(refreshes).toBe(2);
  expect(calls.length).toBe(4);
  stop();
});

it("preserves explicit focus flag on workspace-app-open-link peer frames and fails closed when absent", () => {
  const calls: Parameters<TransportClient["subscribe"]>[] = [];
  const subscribe: TransportClient["subscribe"] = (...args) => { calls.push(args); return () => {}; };
  const rail = createPeerEventRail(() => ({ subscribe }) as TransportClient);
  const events: PeerEvent[] = [];
  const stop = rail.subscribe("peer", "key-open-link", event => events.push(event));
  const receive = (kind: string, data: unknown, seq: number) =>
    calls[0][1]("message", { event_type: kind, data, boot: "boot-a", seq });
  const instance = {
    app_id: "surface:tab-b",
    slug: "browser",
    workspace_id: "ws-1",
    title: "Browser",
    saved: true,
    source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-b" },
    serve_url: "",
    controller_tab_id: "tab-agent",
    revision: 1,
    created_at: 1,
  };
  receive("peer-replay-complete", null, 1);
  receive("workspace-app-open-link", { delivery_id: "", app_id: "surface:tab-b", workspace_id: "ws-1", slug: "browser", reused: false, focus: false, instance }, 2);
  receive("workspace-app-open-link", { delivery_id: "", app_id: "surface:tab-b", workspace_id: "ws-1", slug: "browser", reused: true, focus: true, instance }, 3);
  receive("workspace-app-open-link", { delivery_id: "", app_id: "surface:tab-b", workspace_id: "ws-1", slug: "browser", reused: true, instance }, 4);
  const openLinks = events.filter((ev): ev is Extract<PeerEvent, { type: "workspace-app-open-link" }> => ev.type === "workspace-app-open-link");
  expect(openLinks.map((ev) => ev.data.focus)).toEqual([false, true, false]);
  stop();
});

it("applies bounded backoff to every parked end, shortens non-auth pauses on wake, and keeps 401/403/426 blocked", async () => {
  expect(peerRailBackoffMode({ reason: "http", status: 500 })).toBe("transport");
  expect(peerRailBackoffMode({ reason: "http", status: 502 })).toBe("transport");
  expect(peerRailBackoffMode({ reason: "http", status: 503 })).toBe("transport");
  expect(peerRailBackoffMode({ reason: "http", status: 504 })).toBe("transport");
  expect(peerRailBackoffMode({ reason: "error" })).toBe("transport");
  expect(peerRailBackoffMode({ reason: "capacity" })).toBe("transport");
  expect(peerRailBackoffMode({ reason: "eof" })).toBe("transport");
  expect(peerRailBackoffMode({ reason: "http", status: 401 })).toBe("refusal");
  expect(peerRailBackoffMode({ reason: "http", status: 403 })).toBe("refusal");
  expect(peerRailBackoffMode({ reason: "http", status: 426 })).toBe("refusal");

  let clock = 5_000;
  let nextHandle = 0;
  const timers = new Map<number, { dueAt: number; callback: () => void }>();
  const scheduler = {
    now: () => clock,
    schedule(callback: () => void, timeoutMs: number) {
      const id = ++nextHandle;
      timers.set(id, { dueAt: clock + timeoutMs, callback });
      return id;
    },
    cancel(handle: unknown) {
      timers.delete(handle as number);
    },
  };
  const advance = async (ms: number) => {
    clock += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.dueAt <= clock) {
        timers.delete(id);
        timer.callback();
      }
    }
    await Promise.resolve();
    await Promise.resolve();
  };

  const calls: Parameters<TransportClient["subscribe"]>[] = [];
  const subscribe: TransportClient["subscribe"] = (...args) => { calls.push(args); return () => {}; };
  let refreshes = 0;
  const rail = createPeerEventRail(() => ({ subscribe }) as TransportClient, {
    now: () => clock,
    random: () => 1,
    scheduler,
    firstMs: 1_000,
    capMs: 30_000,
    refreshCredentials: async () => { refreshes += 1; },
  });

  const stop = rail.subscribe("blackstar", "link-504", () => {});
  expect(calls.length).toBe(1);

  // HTTP 502 (and 500/504/capacity/zero-progress eof) never parks forever: schedules bounded backoff.
  calls[0][2]?.onEnd?.({ reason: "http", status: 502 });
  expect(rail.resume("blackstar")).toBe(false);
  expect(calls.length).toBe(1);
  await advance(999);
  expect(calls.length).toBe(1);
  await advance(1);
  expect(calls.length).toBe(2);
  expect(refreshes).toBe(0);

  // Zero-progress eof also schedules bounded retry (2000ms); wake shortens immediately.
  calls[1][2]?.onEnd?.({ reason: "eof" });
  expect(rail.resume("blackstar")).toBe(false);
  expect(rail.resume("blackstar", { wake: true })).toBe(true);
  expect(calls.length).toBe(3);

  // HTTP 503 respects backoff on plain resume, but explicit wake shortens it immediately.
  calls[2][2]?.onEnd?.({ reason: "http", status: 503, retryAfterMs: 10_000 });
  expect(rail.resume("blackstar")).toBe(false);
  expect(rail.resume("blackstar", { wake: true })).toBe(true);
  expect(calls.length).toBe(4);

  // 401/403/426 refusals still block explicit wake until backoff expires.
  calls[3][2]?.onEnd?.({ reason: "http", status: 401 });
  expect(rail.resume("blackstar", { wake: true })).toBe(false);
  expect(calls.length).toBe(4);
  await advance(1_000);
  expect(calls.length).toBe(5);
  expect(refreshes).toBe(1);
  stop();
});

it("treats an open rail silent past 30s as dead immediately on wake even when browser timers were frozen", async () => {
  let clock = 10_000;
  let nextHandle = 0;
  const timers = new Map<number, { dueAt: number; callback: () => void }>();
  const scheduler = {
    now: () => clock,
    schedule(callback: () => void, timeoutMs: number) {
      const id = ++nextHandle;
      timers.set(id, { dueAt: clock + timeoutMs, callback });
      return id;
    },
    cancel(handle: unknown) {
      timers.delete(handle as number);
    },
  };

  const calls: Parameters<TransportClient["subscribe"]>[] = [];
  const subscribe: TransportClient["subscribe"] = (...args) => { calls.push(args); return () => {}; };
  const events: PeerEvent[] = [];
  const rail = createPeerEventRail(() => ({ subscribe }) as TransportClient, {
    now: () => clock,
    random: () => 1,
    scheduler,
    firstMs: 1_000,
    capMs: 30_000,
  });

  const stop = rail.subscribe("rog", "link-wake", event => events.push(event));
  calls[0][2]?.onReady?.();
  calls[0][1]("message", { event_type: "peer-replay-complete", boot: "boot-a", seq: 2, data: null });
  expect(events).toEqual([{ type: "reconcile" }]);

  // Fresh open rail (only 5s silent) stays untouched on wake.
  clock += 5_000;
  expect(rail.resume("rog", { wake: true })).toBe(false);
  expect(calls.length).toBe(1);

  // Mobile OS freezes timers for 40s (no timer callback fires): wake detects silence >= 30s and reconnects immediately.
  clock += REMOTE_SILENCE_TIMEOUT_MS + 10_000;
  expect(rail.resume("rog", { wake: true })).toBe(true);
  expect(calls[0][2]?.signal?.aborted).toBe(true);
  expect(calls.length).toBe(2);
  expect(new URL(calls[1][0], "http://local").searchParams.get("since")).toBe("boot-a:2");
  calls[1][1]("message", { event_type: "peer-replay-complete", boot: "boot-a", seq: 3, data: null });
  expect(events).toEqual([{ type: "reconcile" }, { type: "invalidate" }, { type: "reconcile" }]);
  stop();
});

void it("forwards a held-queue condition change for its exact remote tab", () => {
  const calls: Parameters<TransportClient["subscribe"]>[] = [];
  const subscribe: TransportClient["subscribe"] = (...args) => { calls.push(args); return () => {}; };
  const rail = createPeerEventRail(() => ({ subscribe }) as TransportClient);
  const events: PeerEvent[] = [];
  const stop = rail.subscribe("peer", "key", event => events.push(event));
  calls[0][1]("message", { event_type: "peer-replay-complete", boot: "boot", seq: 1, data: null });
  calls[0][1]("message", { event_type: "chat-send-queue-changed", boot: "boot", seq: 2, data: { tab_id: "target" } });
  calls[0][1]("message", { event_type: "chat-send-queue-changed", boot: "boot", seq: 3, data: { tab_id: 7 } });
  expect(events).toEqual([{ type: "reconcile" }, { type: "chat-send-queue-changed", data: { tab_id: "target" } }]);
  stop();
});

finish();

import { describe, expect, it, vi } from "vitest";
import readPostCases from "../../tests/fixtures/mux-read-post.json";
import { createMuxReadCapacity, EMPTY_MUX_POSTS, initialMuxRequest, MUX_READ_CAPACITY, MUX_READ_LIMIT, MUX_REQUEST_LIMIT, MUX_VISIBLE_READ_LIMIT, muxPostEnqueue, muxPostRemove, muxPostStart, muxPostTraffic, muxRequestAdmission, muxRequestPolicy, muxRequestPriority, muxRequestWireLimit, readWhenMuxCapacityAvailable, requestWhenMuxCapacityAvailable, transitionMuxRequest } from "./streamMuxRequestModel";

it.each([["GET", "/api/surfaces"], ["POST", "/api/tabs/t/preview/read"]])("an idempotent %s waits for admission without dispatching until release", async (method, path) => {
  const capacity = createMuxReadCapacity();
  let available = false;
  let waited!: () => void;
  const waiting = new Promise<void>(resolve => { waited = resolve; });
  const dispatched = vi.fn(() => "read result");
  const request = vi.fn(async () => {
    if (!available) throw { [MUX_READ_CAPACITY]: capacity.capture() };
    return dispatched();
  });
  const result = requestWhenMuxCapacityAvailable(muxRequestPolicy(method, path), request, undefined, waited);
  await waiting;
  expect(capacity.waiting()).toBe(1);
  expect(dispatched).not.toHaveBeenCalled();
  available = true;
  capacity.released();
  expect(await result).toBe("read result");
  expect(dispatched).toHaveBeenCalledTimes(1);
  expect(capacity.waiting()).toBe(0);
});

it("a write refuses admission without waiting or replaying after release", async () => {
  const capacity = createMuxReadCapacity();
  const refusal = { code: "client_capacity", dispatched: false, [MUX_READ_CAPACITY]: capacity.capture() };
  const request = vi.fn(async () => { throw refusal; });
  await expect(requestWhenMuxCapacityAvailable(muxRequestPolicy("POST", "/api/tabs/t/send"), request)).rejects.toBe(refusal);
  capacity.released();
  expect(request).toHaveBeenCalledTimes(1);
  expect(capacity.waiting()).toBe(0);
});

it("cancelling an admission waiter releases it and never dispatches later", async () => {
  const capacity = createMuxReadCapacity();
  const controller = new AbortController();
  let waited!: () => void;
  const waiting = new Promise<void>(resolve => { waited = resolve; });
  const request = vi.fn(async () => { throw { [MUX_READ_CAPACITY]: capacity.capture() }; });
  const result = requestWhenMuxCapacityAvailable(muxRequestPolicy("GET", "/api/surfaces"), request, controller.signal, waited).catch(error => error);
  await waiting;
  expect(capacity.waiting()).toBe(1);
  controller.abort();
  expect(await result).toMatchObject({ name: "AbortError" });
  expect(capacity.waiting()).toBe(0);
  capacity.released();
  expect(request).toHaveBeenCalledTimes(1);
});

it("capacity waiters handle a release before registration, cancellation and origin closure", async () => {
  const capacity = createMuxReadCapacity();
  const late = capacity.capture();
  capacity.released();
  await late();
  const controller = new AbortController();
  const cancelled = capacity.capture()(controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({name:"AbortError"});
  const closed = capacity.capture();
  capacity.close(new Error("origin ended"));
  await expect(closed()).rejects.toThrow("origin ended");
});

it("opted-in reads wait for each capacity release and stop on dispatched failures", async () => {
  const capacity = createMuxReadCapacity();
  let attempts = 0;
  let refused!: () => void;
  const firstRefusal = new Promise<void>(resolve => { refused = resolve; });
  const read = async () => {
    attempts++;
    if (attempts === 1) { refused(); throw {[MUX_READ_CAPACITY]:capacity.capture()}; }
    throw new Error("dispatched failure");
  };
  const result = readWhenMuxCapacityAvailable(read,new AbortController().signal).catch(error=>error);
  await firstRefusal;
  expect(attempts).toBe(1);
  capacity.released();
  expect(await result).toMatchObject({message:"dispatched failure"});
  capacity.released();
  expect(attempts).toBe(2);
});

describe("mux request outcomes", () => {
  it("permits one repost only after a proven stale-session refusal", () => {
    let state = initialMuxRequest(false);
    state = transitionMuxRequest(state, { type: "posted" }).state;
    let step = transitionMuxRequest(state, { type: "refused", status: 410 });
    expect(step.action).toBe("reopen");
    expect(step.state.phase).toBe("registered");
    step = transitionMuxRequest(transitionMuxRequest(step.state, { type: "posted" }).state, { type: "refused", status: 410 });
    expect(step.action).toBe("not-dispatched");
    expect(step.state.phase).toBe("lost");
  });

  it("never reposts an uncertain mutation, including failure before its ack", () => {
    for (const acked of [false, true]) {
      let state = transitionMuxRequest(initialMuxRequest(false), { type: "posted" }).state;
      if (acked) state = transitionMuxRequest(state, { type: "acked" }).state;
      const step = transitionMuxRequest(state, { type: "lost" });
      expect(step.action).toBe("outcome-unknown");
      expect(step.state.phase).toBe("lost");
    }
    const read = transitionMuxRequest(initialMuxRequest(true), { type: "posted" }).state;
    expect(transitionMuxRequest(read, { type: "lost" }).action).toBe("retryable");
    const mutation = transitionMuxRequest(initialMuxRequest(false), { type: "posted" }).state;
    expect(transitionMuxRequest(mutation, { type: "refused", status: 500 }).action).toBe("outcome-unknown");
  });

  it("holds early response frames until the ack, including an entire early response", () => {
    let state = transitionMuxRequest(initialMuxRequest(true), { type: "posted" }).state;
    for (const stage of ["head", "body", "done"] as const) {
      const step = transitionMuxRequest(state, { type: "frame", stage });
      expect(step.action).toBe("buffer");
      expect(step.state.phase).toBe("posted");
      state = step.state;
    }
    const ack = transitionMuxRequest(state, { type: "acked" });
    expect(ack.state.phase).toBe("done");
    expect(ack.action).toBe("deliver");
  });

  it("cancels a read and detaches a posted mutation; terminal events are inert", () => {
    for (const [read, action] of [[true, "cancel-read"], [false, "detach-mutation"]] as const) {
      const posted = transitionMuxRequest(initialMuxRequest(read), { type: "posted" }).state;
      const cancelled = transitionMuxRequest(posted, { type: "cancel" });
      expect(cancelled.action).toBe(action);
      expect(transitionMuxRequest(cancelled.state, { type: "lost" }).action).toBe("none");
    }
    expect(transitionMuxRequest(initialMuxRequest(false), { type: "cancel" }).action).toBe("none");
  });
});

describe("mux POST admission", () => {
  it("keeps interactive POST slots available while uploads wait for their ack", () => {
    let state = EMPTY_MUX_POSTS;
    for (const id of ["a", "b", "c", "d"]) state = muxPostEnqueue(state, id, muxPostTraffic("interactive", true));
    let step = muxPostStart(state); state = step.state;
    expect(step.ids).toEqual(["a", "b"]);
    state = muxPostEnqueue(state, "send", "interactive");
    step = muxPostStart(state); state = step.state;
    expect(step.ids).toEqual(["send"]);
    state = muxPostRemove(state, "a");
    expect(muxPostStart(state).ids).toEqual(["c"]);
  });

  it("bounds the interactive burst so bulk makes progress", () => {
    let state = EMPTY_MUX_POSTS;
    for (let i = 0; i < 16; i++) state = muxPostEnqueue(state, String(i), "interactive");
    state = muxPostEnqueue(state, "bulk", "bulk");
    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      const step = muxPostStart(state); state = step.state; order.push(...step.ids);
      for (const id of step.ids) state = muxPostRemove(state, id);
    }
    expect(order.indexOf("bulk")).toBeLessThanOrEqual(8);
  });

  it("reserves bounded admission for visible reads while keeping foreground and stream headroom", () => {
    expect(muxRequestAdmission(false, "bulk", 256, MUX_READ_LIMIT, MUX_READ_LIMIT)).toBe(false);
    expect(muxRequestAdmission(false, "interactive", 256, MUX_READ_LIMIT, MUX_READ_LIMIT)).toBe(false);
    expect(muxRequestAdmission(false, "interactive", 256, MUX_READ_LIMIT, MUX_READ_LIMIT, "visible")).toBe(true);
    expect(muxRequestAdmission(false, "interactive", 256, MUX_VISIBLE_READ_LIMIT - 1, MUX_READ_LIMIT, "visible")).toBe(true);
    expect(muxRequestAdmission(false, "interactive", 256, MUX_VISIBLE_READ_LIMIT, MUX_READ_LIMIT, "visible")).toBe(false);
    expect(muxRequestAdmission(false, "interactive", 256, MUX_REQUEST_LIMIT, MUX_READ_LIMIT, "foreground")).toBe(true);
    expect(muxRequestAdmission(false, "interactive", 0, MUX_REQUEST_LIMIT, MUX_READ_LIMIT)).toBe(false);
    expect(muxRequestAdmission(true, "bulk", 256, 0, 0)).toBe(false);
    expect(muxRequestWireLimit("normal")).toBe(MUX_READ_LIMIT);
    expect(muxRequestWireLimit("visible")).toBe(MUX_VISIBLE_READ_LIMIT);
    expect(muxRequestWireLimit("foreground")).toBe(MUX_REQUEST_LIMIT);
  });

  it("prioritizes visible reads ahead of normal reads while reserving the fourth POST slot for foreground and preserving normal interactive and bulk fairness", () => {
    let state = EMPTY_MUX_POSTS;
    for (const id of ["i1", "i2", "i3"]) state = muxPostEnqueue(state, id, "interactive", "normal");
    state = muxPostEnqueue(state, "v1", "interactive", "visible");
    state = muxPostEnqueue(state, "v2", "interactive", "visible");
    state = muxPostEnqueue(state, "v3", "interactive", "visible");
    state = muxPostEnqueue(state, "v4", "interactive", "visible");
    let step = muxPostStart(state); state = step.state;
    expect(step.ids).toEqual(["v1", "v2", "v3"]);
    expect(state.active.size).toBe(3);
    state = muxPostEnqueue(state, "stop", "interactive", "foreground");
    step = muxPostStart(state); state = step.state;
    expect(step.ids).toEqual(["stop"]);

    // With normal interactive waiting, no bulk, and a replenished visible queue, normal interactive gets bounded service.
    let noBulk = EMPTY_MUX_POSTS;
    noBulk = muxPostEnqueue(noBulk, "plan", "interactive", "normal");
    noBulk = muxPostEnqueue(noBulk, "health", "interactive", "normal");
    const noBulkOrder: string[] = [];
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 3; i++) noBulk = muxPostEnqueue(noBulk, `vis-${round}-${i}`, "interactive", "visible");
      const next = muxPostStart(noBulk); noBulk = next.state; noBulkOrder.push(...next.ids);
      for (const id of next.ids) noBulk = muxPostRemove(noBulk, id);
    }
    expect(noBulkOrder.indexOf("plan")).toBeGreaterThan(0);
    expect(noBulkOrder.indexOf("plan")).toBeLessThanOrEqual(4);
    expect(noBulkOrder.indexOf("health")).toBeGreaterThan(noBulkOrder.indexOf("plan"));
    expect(noBulkOrder.indexOf("health")).toBeLessThanOrEqual(9);

    // With both normal interactive and bulk waiting under a replenished visible queue, both make bounded progress.
    let mixed = EMPTY_MUX_POSTS;
    mixed = muxPostEnqueue(mixed, "state", "interactive", "normal");
    mixed = muxPostEnqueue(mixed, "bulk", "bulk", "normal");
    const mixedOrder: string[] = [];
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 3; i++) mixed = muxPostEnqueue(mixed, `vis-${round}-${i}`, "interactive", "visible");
      const next = muxPostStart(mixed); mixed = next.state; mixedOrder.push(...next.ids);
      for (const id of next.ids) mixed = muxPostRemove(mixed, id);
    }
    expect(mixedOrder.indexOf("state")).toBeGreaterThan(0);
    expect(mixedOrder.indexOf("state")).toBeLessThanOrEqual(4);
    expect(mixedOrder.indexOf("bulk")).toBeGreaterThan(0);
    expect(mixedOrder.indexOf("bulk")).toBeLessThanOrEqual(8);

    // With only bulk waiting under a visible burst, bulk still makes bounded progress.
    let fair = EMPTY_MUX_POSTS;
    for (let i = 0; i < 16; i++) fair = muxPostEnqueue(fair, `v-${i}`, "interactive", "visible");
    fair = muxPostEnqueue(fair, "bulk", "bulk", "normal");
    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      const next = muxPostStart(fair); fair = next.state; order.push(...next.ids);
      for (const id of next.ids) fair = muxPostRemove(fair, id);
    }
    expect(order.indexOf("bulk")).toBeLessThanOrEqual(8);
  });
});

describe("mux request authority and traffic class", () => {
  it("classifies visible registry reads, foreground actions, and probes structurally", () => {
    expect(muxRequestPriority("GET", "/api/surfaces")).toBe("visible");
    expect(muxRequestPriority("GET", "/api/surfaces?refresh=1")).toBe("visible");
    expect(muxRequestPriority("POST", "/api/mesh/relay-to", JSON.stringify({ method: "GET", path: "/api/surfaces" }))).toBe("visible");
    expect(muxRequestPolicy("GET", "/api/surfaces")).toEqual({ traffic: "interactive", cancellable: true });
    expect(muxRequestPriority("POST", "/api/tabs/t/chat-raw/start")).toBe("foreground");
    expect(muxRequestPriority("POST", "/api/tabs/t/stop")).toBe("foreground");
    expect(muxRequestPriority("GET", "/api/health", undefined, true)).toBe("foreground");
    expect(muxRequestPriority("GET", "/api/health")).toBe("normal");
    expect(muxRequestPriority("GET", "/api/tabs")).toBe("normal");
    expect(muxRequestPriority("POST", "/api/tabs/t/preview/read")).toBe("normal");
  });
  it("matches the shared daemon read POST fixture directly and relayed", () => {
    for (const { path, cancellable } of readPostCases) {
      expect(muxRequestPolicy("POST", path).cancellable, path).toBe(cancellable);
      expect(muxRequestPolicy("POST", "/api/mesh/relay-to", JSON.stringify({ method: "POST", path })).cancellable, `relay ${path}`).toBe(cancellable);
    }
  });
  it("treats only the saved-solution catalogue POST as a read", () => {
    expect(muxRequestPolicy("POST", "/api/automation/blueprints/solutions/list")).toEqual({ traffic: "bulk", cancellable: true });
    for (const action of ["save", "archive", "list/extra"]) {
      expect(muxRequestPolicy("POST", `/api/automation/blueprints/solutions/${action}`)).toEqual({ traffic: "interactive", cancellable: false });
    }
  });
  it("declares only specific read POSTs cancellable and bulk", () => {
    for (const path of ["/api/tabs/t/preview/read", "/api/tabs/t/preview/check", "/api/tabs/t/chat-raw/start", "/api/tabs/t/chat-raw/history", "/api/tabs/t/chat-raw/backfill", "/api/tabs/t/chat-raw/page", "/api/tabs/t/chat-raw/resume", "/api/essence-maps"]) {
      expect(muxRequestPolicy("POST", path)).toMatchObject({ traffic: "bulk", cancellable: true });
    }
    for (const path of ["/api/tabs/t/chat-send", "/api/tabs/t/send", "/api/tabs/t/chat-raw/stop", "/api/workspaces/w/focus", "/api/secrets/backend"]) {
      expect(muxRequestPolicy("POST", path)).toMatchObject({ traffic: "interactive", cancellable: false });
    }
    expect(muxRequestPolicy("DELETE", "/api/logs")).toMatchObject({ traffic: "interactive", cancellable: false });
    expect(muxRequestPolicy("GET", "/api/logs?limit=10")).toMatchObject({ traffic: "bulk", cancellable: true });
  });

  it("uses the original relay operation without granting arbitrary POST cancellation", () => {
    expect(muxRequestPolicy("POST", "/api/mesh/relay-to", JSON.stringify({ method: "GET", path: "/api/sessions/transcript" })))
      .toMatchObject({ traffic: "bulk", cancellable: true });
    expect(muxRequestPolicy("POST", "/api/mesh/relay-to", JSON.stringify({ method: "POST", path: "/api/tabs/t/chat-send" })))
      .toMatchObject({ traffic: "interactive", cancellable: false });
    expect(muxRequestPolicy("POST", "/api/mesh/relay-to", "bad")).toMatchObject({ cancellable: false });
  });
});

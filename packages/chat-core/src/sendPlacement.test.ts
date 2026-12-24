import assert from "node:assert/strict";
import { test } from "node:test";
import { placePendingSends } from "./sendPlacement";
import type { NormalizedChatMessage } from "./types";

const at = 1_800_000_000_000;
const row = (id: string, delta?: number): NormalizedChatMessage => ({
  id, type: "assistant", content: id, timestamp: delta == null ? undefined : String(at + delta),
});
const send = (id: string, delta: number) => ({ id, content: id, sentAtMs: at + delta, flowAtMs: at + delta });

test("an existing own user row represents the pending send without declaring delivery", () => {
  const pending = { ...send("bubble", 0), correlationId: "token", echoEligible: false };
  for (const identity of [{ id: "bubble" }, { id: "provider-row", correlationId: "token" }]) {
    const committed: NormalizedChatMessage = { ...identity, type: "user", content: pending.content };
    assert.deepEqual(placePendingSends([committed], [pending]), [committed]);
    assert.equal(placePendingSends([{ ...committed, inheritedFromSessionId: "parent" }], [pending]).length, 2);
    assert.equal(pending.echoEligible, false);
  }
  assert.equal(placePendingSends([{ id: "other", type: "user", content: pending.content }], [pending]).length, 2);
});

test("later rows push two written sends up without sorting source rows", () => {
  const sends = [send("first", 0), send("second", 1000)];
  const history = [row("old", -1000)];
  assert.deepEqual(placePendingSends(history, sends).map((item) => item.id), ["old", "first", "second"]);
  const growing = [...history, row("after-first", 500), row("after-both", 2000), row("older-stamp", -500)];
  const placed = placePendingSends(growing, sends);
  assert.deepEqual(placed.map((item) => item.id), ["old", "first", "after-first", "second", "after-both", "older-stamp"]);
  assert.deepEqual(placed.filter((item) => item.type === "assistant"), growing);
  assert.deepEqual(placePendingSends(growing, JSON.parse(JSON.stringify(sends))), placed);
});

test("equal-time owner sends keep acceptance order and delimit routed tie runs", () => {
  const route = (id: string) => ({ ...send(id, 0), routed: true });
  const pending = [send("owner-z", 0), route("route-z"), route("route-a"), send("owner-a", 0), route("route-0")];
  assert.deepEqual(placePendingSends([], pending).map(item => item.id),
    ["owner-z", "route-a", "route-z", "owner-a", "route-0"]);
});

test("absent timestamps do not fabricate placement or delivery", () => {
  const sends = [send("written", 0), { id: "held", content: "held", sentAtMs: at }];
  assert.deepEqual(placePendingSends([row("unknown"), row("later", 1000)], sends).map((item) => item.id),
    ["unknown", "written", "later", "held"]);
  assert.deepEqual(placePendingSends([row("unknown")], sends).map((item) => item.id), ["unknown", "written", "held"]);
});

test("a held send waits after the running turn instead of splitting it at its send time", () => {
  const turn = [row("user-turn", -1000), row("tool-before", -500), row("tool-after", 500), row("still-streaming", 1500)];
  const held = { ...send("held", 0), held: true };
  assert.deepEqual(placePendingSends(turn, [held]).map((item) => item.id),
    ["user-turn", "tool-before", "tool-after", "still-streaming", "held"]);
  const queue = [held, { ...send("held-later", 1000), held: true }];
  assert.deepEqual(placePendingSends(turn, queue).map((item) => item.id).slice(-2), ["held", "held-later"]);
});

test("only an explicit flow anchor places a send inside the flow", () => {
  const later = [row("old", -1), row("new", 1), row("newer", 2)];
  const unanchored = [{ id: "pending", content: "pending", sentAtMs: at }];
  assert.deepEqual(placePendingSends(later, unanchored).map((item) => item.id), ["old", "new", "newer", "pending"]);
  const anchored = [{ ...unanchored[0], flowAtMs: at }];
  assert.deepEqual(placePendingSends(later, anchored).map((item) => item.id), ["old", "pending", "new", "newer"]);
});

test("a claim whose session or file is not loaded keeps its send-time slot instead of pinning the tail", () => {
  const rows = [row("before", -1000), row("after", 1000), row("newest", 2000)].map(item => ({ ...item, sourceSessionId: "new" }));
  for (const record of [
    { kind: "jsonl" as const, incarnation: "file", record_start: 40, record_row: 0 },
    { kind: "structured" as const, thread_id: "old", item_id: "item" },
  ]) {
    const claimed = { ...send("old-send", 0), matchedRow: { source: { source_session_id: "old", record }, ordinal: 1 } };
    assert.deepEqual(placePendingSends(rows, [claimed]).map(item => item.id), ["before", "old-send", "after", "newest"]);
    assert.deepEqual(placePendingSends(rows, [{ ...claimed, held: true }]).map(item => item.id).at(-1), "old-send");
  }
});

test("withdrawn sends queued during an assistant turn stay after that turn instead of jumping between thinking and text", () => {
  const user = (id: string, delta: number): NormalizedChatMessage => ({
    id, type: "user", content: id, timestamp: String(at + delta), sourceSessionId: "s1",
  });
  const thinking = (id: string, delta: number): NormalizedChatMessage => ({
    id, type: "thinking", content: "reasoning", timestamp: String(at + delta), sourceSessionId: "s1",
  });
  const answer = (id: string, delta?: number): NormalizedChatMessage => ({
    id, type: "assistant", content: id, timestamp: delta == null ? undefined : String(at + delta), sourceSessionId: "s1",
  });
  const interrupted = (id: string, delta: number): NormalizedChatMessage => ({
    id, type: "system", systemSubtype: "turn_interrupted", content: "", timestamp: String(at + delta), sourceSessionId: "s1",
  });
  const withdrawn = (id: string, delta: number, lastRowId: string) => ({
    ...send(id, delta),
    echoEligible: false,
    afterTurn: true,
    echoBoundary: { sourceSessionId: "s1", sessionBindingNonce: "n1", lastRowId },
  });

  const liveBeforeNext = [user("u1", 0), thinking("think-1", 100), answer("ans-1"), interrupted("int-1", 600)];
  const queuedThree = [
    withdrawn("m1", 200, "think-1"),
    withdrawn("m2", 300, "think-1"),
    withdrawn("m3", 400, "think-1"),
  ];
  assert.deepEqual(
    placePendingSends(liveBeforeNext, queuedThree).map(item => item.id),
    ["u1", "think-1", "ans-1", "int-1", "m1", "m2", "m3"],
  );

  // After the next message is sent and stored JSONL gives ans-1 its completion timestamp (500 > 200..400),
  // m1..m3 must stay after ans-1/int-1 and before u2 — never jumping between think-1 and ans-1.
  const afterNext = [
    user("u1", 0), thinking("think-1", 100), answer("ans-1", 500), interrupted("int-1", 600),
    user("u2", 1000), answer("ans-2", 1500),
  ];
  assert.deepEqual(
    placePendingSends(afterNext, queuedThree).map(item => item.id),
    ["u1", "think-1", "ans-1", "int-1", "m1", "m2", "m3", "u2", "ans-2"],
  );

  // Even when sent right after ans-1 was already visible with slight clock skew (sentAtMs < ans-1), echoBoundary keeps it after ans-1.
  const skewed = [withdrawn("m-skew", 450, "ans-1")];
  assert.deepEqual(
    placePendingSends(afterNext, skewed).map(item => item.id),
    ["u1", "think-1", "ans-1", "int-1", "m-skew", "u2", "ans-2"],
  );
});

test("an unread turn-starter stands above its own Interrupted divider and between two Stops", () => {
  const user = (id: string, delta: number): NormalizedChatMessage => ({
    id, type: "user", content: id, timestamp: String(at + delta), sourceSessionId: "s1",
  });
  const thinking = (id: string, delta: number): NormalizedChatMessage => ({
    id, type: "thinking", content: "reasoning", timestamp: String(at + delta), sourceSessionId: "s1",
  });
  const answer = (id: string, delta: number): NormalizedChatMessage => ({
    id, type: "assistant", content: id, timestamp: String(at + delta), sourceSessionId: "s1",
  });
  const interrupted = (id: string, delta?: number): NormalizedChatMessage => ({
    id, type: "system", systemSubtype: "turn_interrupted", content: "",
    ...(delta == null ? {} : { timestamp: String(at + delta) }), sourceSessionId: "s1",
  });
  const boundary = (lastRowId: string | null) => ({ sourceSessionId: "s1", sessionBindingNonce: "n1", lastRowId });

  // 1. Idle turn-starter withdrawn unread sits ABOVE its own Interrupted divider, even under clock skew or missing divider time.
  const starter = {
    ...send("m-start", 500),
    echoEligible: false,
    afterTurn: "before_interrupt" as const,
    echoBoundary: boundary("ans-1"),
  };
  assert.deepEqual(
    placePendingSends([user("u1", 0), answer("ans-1", 100), interrupted("int-1", 600)], [starter]).map(r => r.id),
    ["u1", "ans-1", "m-start", "int-1"],
  );
  assert.deepEqual(
    placePendingSends([user("u1", 0), answer("ans-1", 100), interrupted("int-1", 400)], [starter]).map(r => r.id),
    ["u1", "ans-1", "m-start", "int-1"],
  );
  assert.deepEqual(
    placePendingSends([user("u1", 0), answer("ans-1", 100), interrupted("int-1"), user("u2", 1000)], [starter]).map(r => r.id),
    ["u1", "ans-1", "m-start", "int-1", "u2"],
  );
  // First message in an empty chat stopped unread stands above its divider.
  const firstEver = {
    ...send("m-first", 100),
    echoEligible: false,
    afterTurn: "before_interrupt" as const,
    echoBoundary: boundary(null),
  };
  assert.deepEqual(
    placePendingSends([interrupted("int-1", 200)], [firstEver]).map(r => r.id),
    ["m-first", "int-1"],
  );

  // 2. Queued behind Turn 1 -> Stop #1 (int-1) -> started Turn 2 -> Stop #2 (int-2): stands BETWEEN int-1 and int-2.
  const promoted = {
    ...send("m-turn2", 200),
    echoEligible: false,
    afterTurn: "between_interrupts" as const,
    echoBoundary: boundary("think-1"),
  };
  const siblingHeld = {
    ...send("m-still-held", 300),
    echoEligible: false,
    afterTurn: true as const,
    echoBoundary: boundary("think-1"),
  };
  const twoStops = [
    user("u1", 0), thinking("think-1", 100), answer("ans-1", 400),
    interrupted("int-1", 500), interrupted("int-2", 700),
  ];
  assert.deepEqual(
    placePendingSends(twoStops, [promoted]).map(r => r.id),
    ["u1", "think-1", "ans-1", "int-1", "m-turn2", "int-2"],
  );
  assert.deepEqual(
    placePendingSends([...twoStops, user("u2", 1000)], [promoted, siblingHeld]).map(r => r.id),
    ["u1", "think-1", "ans-1", "int-1", "m-turn2", "int-2", "m-still-held", "u2"],
  );

  // 3. A third Stop before the next committed user row must keep m-turn2 above int-2 (not jump to int-3).
  const thirdStarter = {
    ...send("m-turn3", 800),
    echoEligible: false,
    afterTurn: "before_interrupt" as const,
    echoBoundary: boundary("int-2"),
  };
  const threeStops = [...twoStops, interrupted("int-3", 900)];
  assert.deepEqual(
    placePendingSends(threeStops, [promoted, thirdStarter]).map(r => r.id),
    ["u1", "think-1", "ans-1", "int-1", "m-turn2", "int-2", "m-turn3", "int-3"],
  );

  // 4. Two back-to-back stopped idle turn-starters stay above their own dividers even under clock skew on the first.
  const firstSkewed = {
    ...send("m-idle-1", 500),
    echoEligible: false,
    afterTurn: "before_interrupt" as const,
    echoBoundary: boundary("ans-1"),
  };
  const secondIdle = {
    ...send("m-idle-2", 700),
    echoEligible: false,
    afterTurn: "before_interrupt" as const,
    echoBoundary: boundary("int-1"),
  };
  assert.deepEqual(
    placePendingSends(
      [user("u1", 0), answer("ans-1", 100), interrupted("int-1", 400), interrupted("int-2", 800)],
      [firstSkewed, secondIdle],
    ).map(r => r.id),
    ["u1", "ans-1", "m-idle-1", "int-1", "m-idle-2", "int-2"],
  );
});

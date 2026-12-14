import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatSend } from "./sendOrder";
import {
  createTranscriptState, projectTranscript, reduceTranscript, type TranscriptBatch, type TranscriptState,
} from "./transcript";
import { transcriptHole, trimReadingHistory } from "./transcriptReading";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "session", sessionBindingNonce: "binding" };
const at = (turn: number, second: number) => `2026-12-14T11:${String(turn).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

/** Rows as the session file gives them: each names itself as its source and carries a time. */
const storedTurn = (turn: number): NormalizedChatMessage[] => [
  { id: `uuid-${turn}`, runtimeSourceItemId: `uuid-${turn}`, type: "user", content: `ask ${turn}`, seq: 1, timestamp: at(turn, 1) },
  { id: `reply-${turn}`, runtimeSourceItemId: `reply-${turn}`, type: "assistant", content: `answer ${turn}`, seq: 2, timestamp: at(turn, 5) },
];
/** Rows as the running host gives them: users keep the send id and a time, replies have none. */
const liveTurn = (turn: number): NormalizedChatMessage[] => [
  { id: `send-${turn}`, runtimeSourceItemId: `uuid-${turn}`, type: "user", content: `ask ${turn}`, seq: turn * 10, timestamp: at(turn, 0) },
  { id: `reply-${turn}`, type: "assistant", content: `answer ${turn}`, seq: turn * 10 + 1 },
];
const interrupted = (turn: number): NormalizedChatMessage =>
  ({ id: `interrupted-${turn}`, type: "system", content: "Interrupted", seq: turn * 10 + 5 });

const snapshot = (start: number, rows: NormalizedChatMessage[], end = 100): TranscriptBatch =>
  ({ kind: "snapshot", authority, range: { start, end }, rows });
const tail = (...rows: NormalizedChatMessage[]): TranscriptBatch => ({ kind: "delta", authority, range: null, rows });
const older = (start: number, end: number, rows: NormalizedChatMessage[]): TranscriptBatch =>
  ({ kind: "backfill", authority, range: { start, end }, rows });

const run = (batches: TranscriptBatch[], from: TranscriptState = createTranscriptState()) => batches.reduce((state, batch) => {
  const result = reduceTranscript(state, batch);
  assert.ok(result.outcome === "adopted" || result.outcome === "rotated", result.outcome);
  return result.state;
}, from);
const shown = (state: TranscriptState, sends: ChatSend[] = []) =>
  projectTranscript(state, sends, "source").rows.map(row => row.id);
const turns = (...numbers: number[]) => numbers.flatMap(turn => [`send-${turn}`, `reply-${turn}`]);

const stored = [1, 2, 3].flatMap(storedTurn);
const live = [1, 2, 3].flatMap(liveTurn);

test("a reload shows the server's order whichever of the stored window and the live rows lands first", () => {
  assert.deepEqual(shown(run([snapshot(0, stored), tail(...live)])), turns(1, 2, 3));
  assert.deepEqual(shown(run([tail(...live), snapshot(0, stored)])), turns(1, 2, 3));
  assert.deepEqual(shown(run([snapshot(0, stored), tail(...live), snapshot(0, stored), tail(...live)])), turns(1, 2, 3));
});

test("a row only the host knows keeps its place between stored rows", () => {
  const withNotice = [...liveTurn(1), interrupted(1), ...liveTurn(2), ...liveTurn(3)];
  const expected = ["send-1", "reply-1", "interrupted-1", ...turns(2, 3)];
  assert.deepEqual(shown(run([snapshot(0, stored), tail(...withNotice)])), expected);
  assert.deepEqual(shown(run([tail(...withNotice), snapshot(0, stored)])), expected);
  const reattached = run([tail(...withNotice), snapshot(0, stored), snapshot(0, stored)]);
  assert.deepEqual(shown(reattached), expected);
});

test("rows the session file does not hold yet follow it, and later events stay at the end", () => {
  let state = run([snapshot(0, stored.slice(0, 4)), tail(...live)]);
  assert.deepEqual(shown(state), turns(1, 2, 3));
  state = run([tail({ ...liveTurn(2)[1], content: "answer 2, revised" })], state);
  assert.deepEqual(shown(state), turns(1, 2, 3));
  state = run([tail(interrupted(3)), tail(liveTurn(4)[0]), tail(liveTurn(4)[1])], state);
  assert.deepEqual(shown(state), [...turns(1, 2, 3), "interrupted-3", ...turns(4)]);
  state = run([snapshot(0, [...stored, ...storedTurn(4)], 140)], state);
  assert.deepEqual(shown(state), [...turns(1, 2, 3), "interrupted-3", ...turns(4)]);
});

test("paging to the first message keeps live rows in place as their stored copies arrive", () => {
  const all = [1, 2, 3, 4].flatMap(storedTurn);
  const liveRows = [...liveTurn(1), interrupted(1), ...liveTurn(2), interrupted(2), ...liveTurn(3), ...liveTurn(4)];
  const expected = [...turns(1), "interrupted-1", ...turns(2), "interrupted-2", ...turns(3, 4)];
  // Pages split inside turns on purpose.
  let state = run([snapshot(70, all.slice(5)), tail(...liveRows)]);
  assert.deepEqual(shown(state), expected);
  state = run([older(30, 70, all.slice(2, 5))], state);
  assert.deepEqual(shown(state), expected);
  state = run([older(0, 30, all.slice(0, 2))], state);
  assert.deepEqual(shown(state), expected);
});

const toolCall = (turn: number): NormalizedChatMessage =>
  ({ id: `tool-${turn}`, type: "tool_call", content: "", toolId: `tool-${turn}`, toolName: "Bash", seq: turn * 10 + 2 });
const toolResult = (turn: number): NormalizedChatMessage => ({
  id: `tool-${turn}:result`, type: "tool_result", content: "", toolId: `tool-${turn}`, toolResult: "done", seq: 3, timestamp: at(turn, 6),
});

test("a result whose call is in an older page disturbs no row, before and after the call arrives", () => {
  const answer = (turn: number): NormalizedChatMessage => ({ ...liveTurn(turn)[1], seq: turn * 10 + 4 });
  const liveRows = [liveTurn(1)[0], toolCall(1), answer(1), ...liveTurn(2)];
  const window = [toolResult(1), storedTurn(1)[1], ...storedTurn(2)];
  const visible = (state: TranscriptState) => shown(state).filter(id => !id.endsWith(":result"));
  const expected = ["send-1", "tool-1", "reply-1", ...turns(2)];
  let state = run([snapshot(50, window), tail(...liveRows)]);
  assert.deepEqual(visible(state), expected);
  assert.ok(shown(state).indexOf("tool-1") < shown(state).indexOf("tool-1:result"));
  state = run([older(0, 50, [storedTurn(1)[0], { ...toolCall(1), seq: 2, timestamp: at(1, 4) }])], state);
  assert.deepEqual(visible(state), expected);
  assert.ok(shown(state).indexOf("tool-1") < shown(state).indexOf("tool-1:result"));
  const withoutLive = run([snapshot(50, window), older(0, 50, [storedTurn(1)[0], toolCall(1)])]);
  assert.deepEqual(shown(withoutLive), ["uuid-1", "tool-1", "tool-1:result", "reply-1", "uuid-2", "reply-2"]);
});

test("a live row keeps its side when newer pages go back to disk", () => {
  const all = [1, 2, 3, 4].flatMap(storedTurn);
  const full = run([
    snapshot(90, all.slice(6)), older(60, 90, all.slice(4, 6)), older(30, 60, all.slice(2, 4)), older(0, 30, all.slice(0, 2)),
    tail(...liveTurn(1), interrupted(1), ...liveTurn(2), ...liveTurn(3), ...liveTurn(4)),
  ]);
  const expected = [...turns(1), "interrupted-1", ...turns(2, 3, 4)];
  assert.deepEqual(shown(full), expected);
  const trimmed = trimReadingHistory(full, new Set(["reply-1"]), "newer", 0);
  const hole = transcriptHole(trimmed)!;
  assert.ok(hole.above.has("send-1") && !hole.below.has("send-1"));
  assert.ok(hole.below.has("send-4") && !hole.above.has("send-4"));
  assert.ok(shown(trimmed).indexOf("send-1") < shown(trimmed).indexOf("reply-1"));
  const pages = new Map([[60, older(30, 60, all.slice(2, 4))], [90, older(60, 90, all.slice(4, 6))]]);
  assert.deepEqual(shown(run(hole.pageEnds.map(end => pages.get(end)!), trimmed)), expected);
});

test("a fork keeps inherited rows ahead of its own turns", () => {
  const inherited = storedTurn(1).map(row => ({ ...row, inheritedFromSessionId: "parent" }));
  const state = run([
    { kind: "snapshot", authority, range: null, placement: "oldest", rows: inherited },
    snapshot(0, [...storedTurn(2), ...storedTurn(3)]), tail(...liveTurn(2), ...liveTurn(3)),
  ]);
  const rows = shown(state);
  assert.deepEqual(rows.slice(-4), turns(2, 3));
  assert.deepEqual(rows.slice(0, -4).filter(id => id.startsWith("send-")), []);
});

test("a message still waiting for its echo stays last", () => {
  const waiting: ChatSend[] = [4, 5].map(turn => ({
    id: `send-${turn}`, content: `ask ${turn}`, sentAtMs: Date.parse(at(turn, 0)), flowAtMs: Date.parse(at(turn, 0)), held: turn === 5,
  }));
  const state = run([snapshot(0, stored), tail(...live)]);
  assert.deepEqual(shown(state, waiting), [...turns(1, 2, 3), "send-4", "send-5"]);
  assert.deepEqual(shown(run([tail(...liveTurn(4))], state), waiting), [...turns(1, 2, 3, 4), "send-5"]);
});

test("a row without a time or a sequence keeps its place in one snapshot", () => {
  const rows = [...liveTurn(1), { ...interrupted(1), seq: undefined }, ...liveTurn(2)];
  for (const order of ["source", "timestamp"] as const) {
    const state = run([{ kind: "snapshot", authority, range: { start: 0, end: 5, unit: "items" }, rows }]);
    assert.deepEqual(projectTranscript(state, [], order).rows.map(row => row.id),
      ["send-1", "reply-1", "interrupted-1", "send-2", "reply-2"]);
  }
});

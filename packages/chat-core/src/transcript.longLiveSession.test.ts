import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatSend } from "./sendOrder";
import {
  createTranscriptState, projectTranscript, reduceTranscript, SOURCE_END, TRANSCRIPT_RETENTION_LIMIT, transcriptBackfillCursor,
  transcriptRowCount, type TranscriptBatch, type TranscriptState,
} from "./transcript";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "session", sessionBindingNonce: "binding" };
const TURN_BYTES = 10;
const PAGE_TURNS = 40;
const at = (turn: number) => new Date(Date.UTC(2026, 11, 14) + turn * 60_000).toISOString();

const storedTurn = (turn: number): NormalizedChatMessage[] => [
  { id: `uuid-${turn}`, runtimeSourceItemId: `uuid-${turn}`, type: "user", content: `ask ${turn}`, seq: 1, timestamp: at(turn) },
  { id: `reply-${turn}`, runtimeSourceItemId: `reply-${turn}`, type: "assistant", content: `answer ${turn}`, seq: 2, timestamp: at(turn) },
];
const liveTurn = (turn: number): NormalizedChatMessage[] => [
  { id: `send-${turn}`, runtimeSourceItemId: `uuid-${turn}`, type: "user", content: `ask ${turn}`, seq: turn * 10, timestamp: at(turn) },
  { id: `reply-${turn}`, type: "assistant", content: `answer ${turn}`, seq: turn * 10 + 1 },
  // Only the host knows this row.
  ...(turn % 10 === 0 ? [{ id: `interrupted-${turn}`, type: "system" as const, content: "Interrupted", seq: turn * 10 + 5 }] : []),
];
const span = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);

/** The page of the session file that ends at `before`, clamped to the file like the host does. */
const pageBefore = (kind: "snapshot" | "backfill", before: number, turns: number): TranscriptBatch => {
  const end = Math.min(before, turns * TURN_BYTES);
  const start = Math.max(0, end - PAGE_TURNS * TURN_BYTES);
  return { kind, authority, range: { start, end }, rows: span(start / TURN_BYTES, end / TURN_BYTES).flatMap(storedTurn) };
};
const tail = (rows: NormalizedChatMessage[]): TranscriptBatch => ({ kind: "delta", authority, range: null, rows });
const apply = (state: TranscriptState, batch: TranscriptBatch, reading = false) => {
  const result = reduceTranscript(state, batch, undefined, reading);
  assert.equal(result.outcome, "adopted");
  return result.state;
};
/** A window reload of a running chat: the newest page of the file, then the host's recent rows. */
const reload = (turns: number, state = createTranscriptState()) => apply(
  apply(state, pageBefore("snapshot", SOURCE_END, turns)),
  tail(span(Math.max(0, turns - PAGE_TURNS), turns).flatMap(liveTurn)),
);
const grow = (state: TranscriptState, from: number, to: number, reading = false) =>
  span(from, to).flatMap(liveTurn).reduce((next, row) => apply(next, tail([row]), reading), state);
const shown = (state: TranscriptState, sends: ChatSend[] = []) => projectTranscript(state, sends, "source").rows.map(row => row.id);

/** Every shown question has its reply right after it, and turns only go up without a gap. */
function assertWholeTurns(ids: string[], last: number): number {
  const asks = ids.filter(id => /^(send|uuid)-/.test(id)).map(id => Number(id.split("-")[1]));
  const replies = ids.filter(id => id.startsWith("reply-")).map(id => Number(id.split("-")[1]));
  // Memory is cut by rows, so the first loaded turn may lack its question, never its reply.
  assert.deepEqual(replies.slice(replies.length - asks.length), asks);
  assert.ok(replies.length - asks.length <= 1);
  assert.deepEqual(replies, span(replies[0], last + 1));
  for (const turn of asks) {
    const index = ids.findIndex(id => id === `send-${turn}` || id === `uuid-${turn}`);
    assert.equal(ids[index + 1], `reply-${turn}`);
  }
  for (const id of ids.filter(entry => entry.startsWith("interrupted-"))) {
    const previous = ids[ids.indexOf(id) - 1];
    assert.ok(previous === undefined || previous === id.replace("interrupted", "reply"), `${id} after ${previous}`);
  }
  assert.equal(new Set(ids).size, ids.length);
  return replies[0];
}

test("a long live session hides questions of dropped pages, brings them back in place, and reloads in order", () => {
  const start = 100;
  let turns = start;
  let state = reload(turns);
  assert.equal(assertWholeTurns(shown(state), turns - 1), start - PAGE_TURNS);

  // Grow row by row until the stored page is dropped.
  while (transcriptBackfillCursor(state) !== SOURCE_END) {
    state = grow(state, turns, turns + 1);
    turns += 1;
    assertWholeTurns(shown(state), turns - 1);
    assert.ok(turns < 1_000);
  }
  assert.ok(transcriptRowCount(state) <= TRANSCRIPT_RETENTION_LIMIT);
  const kept = state.segments.flatMap(segment => segment.rows.map(row => row.id));
  assert.ok(kept.includes(`send-${start - 1}`), "the row stays in memory");
  assert.equal(shown(state).includes(`send-${start - 1}`), false);
  assert.equal(shown(state).some(id => id === `interrupted-${start - 10}`), false);
  assert.ok(shown(state).includes(`send-${start}`));

  // Page back to the first message while new rows arrive.
  let reader = state;
  let readerTurns = turns;
  while (transcriptBackfillCursor(reader)! > 0) {
    reader = apply(reader, pageBefore("backfill", transcriptBackfillCursor(reader)!, readerTurns), true);
    assertWholeTurns(shown(reader), readerTurns - 1);
    reader = grow(reader, readerTurns, readerTurns + 1, true);
    readerTurns += 1;
    assertWholeTurns(shown(reader), readerTurns - 1);
  }
  assert.equal(assertWholeTurns(shown(reader), readerTurns - 1), 0);
  assert.ok(shown(reader).includes(`send-${start - 1}`));
  assert.equal(shown(reader)[shown(reader).indexOf(`interrupted-${start - 10}`) - 1], `reply-${start - 10}`);

  // Back at the newest message the bound applies again.
  const back = grow(reader, readerTurns, readerTurns + 30);
  assert.ok(transcriptRowCount(back) <= TRANSCRIPT_RETENTION_LIMIT + PAGE_TURNS * 2);
  assertWholeTurns(shown(back), readerTurns + 29);

  // A reload, and an attach on top of the window that is already there.
  assertWholeTurns(shown(reload(readerTurns + 30)), readerTurns + 29);
  assertWholeTurns(shown(reload(readerTurns + 30, back)), readerTurns + 29);
  assertWholeTurns(shown(reload(turns, state)), turns - 1);
});

test("hiding a row keeps its delivery, an unplaced live row of an own unresolved send stays visible without positive unloaded proof, and queued sends stay at the tail", () => {
  const start = 100;
  let turns = start;
  let state = reload(turns);
  while (transcriptBackfillCursor(state) !== SOURCE_END) state = grow(state, turns, ++turns);
  const hidden = start - 1;
  const send = (delivered: boolean, extra: Partial<ChatSend> = {}): ChatSend => ({
    id: `local-${hidden}`, hostSendId: `send-${hidden}`, content: `ask ${hidden}`, sentAtMs: Date.parse(at(hidden)), delivered, ...extra,
  });

  const settled = projectTranscript(state, [send(true)], "source");
  assert.equal(settled.echoes.has(`local-${hidden}`), true);
  assert.deepEqual(settled.pending, []);
  assert.equal(settled.rows.some(row => row.id === `send-${hidden}`), false);

  // Own unresolved send with no positive proof that its source page is outside: keeps its unplaced live row visible!
  const ownUnplaced = projectTranscript(state, [send(false)], "source");
  assert.equal(ownUnplaced.rows.filter(row => row.id === `send-${hidden}`).length, 1);
  assert.equal(ownUnplaced.outside.has(`local-${hidden}`), false);

  // When positively proven outside (>24h old client-timed send or host-timed routed send from unloaded page): hidden without confirming!
  for (const provenOutside of [
    send(false, { uncertain: true, sentAtMs: Date.parse(at(start)) - 25 * 60 * 60 * 1000 }),
    send(false, { uncertain: true, routed: true, hostTimed: true }),
  ]) {
    const unloaded = projectTranscript(state, [provenOutside], "source");
    assert.equal(unloaded.rows.some(row => row.id === `send-${hidden}` || row.id === `local-${hidden}`), false);
    assert.equal(unloaded.outside.has(`local-${hidden}`), true);
    assert.equal(unloaded.echoes.has(`local-${hidden}`), false, "hiding an unloaded unconfirmed send must not confirm it");
  }

  const waiting: ChatSend = { id: "send-new", content: "new", sentAtMs: Date.parse(at(turns)), flowAtMs: Date.parse(at(turns)), held: true };
  assert.equal(shown(state, [waiting]).at(-1), "send-new");
});

test("a host-doubted send stays visible in its loaded window, stays outside while its page is unloaded, and returns once without doubling when its page loads", () => {
  const start = 100;
  let turns = start;
  let state = reload(turns);
  while (transcriptBackfillCursor(state) !== SOURCE_END) state = grow(state, turns, ++turns);
  const doubted = (turn: number, fields: Partial<ChatSend> = {}): ChatSend => ({
    id: `local-${turn}`, hostSendId: `gone-${turn}`, content: `ask ${turn}`, sentAtMs: Date.parse(at(turn)), delivered: true,
    unconfirmed: true, echo: { content: `ask ${turn}`, timestampMs: Date.parse(at(turn)) }, ...fields,
  });
  const copies = (from: TranscriptState, send: ChatSend, turn: number) =>
    projectTranscript(from, [send], "source").rows.filter(row => row.content === `ask ${turn}`).length;

  // Its row is in memory but its page is not: hidden from the tail window until its page loads.
  const hidden = start - 1;
  assert.equal(copies(state, doubted(hidden, { hostSendId: `send-${hidden}`, unconfirmed: false }), hidden), 0);
  assert.equal(copies(state, doubted(hidden, { hostSendId: `send-${hidden}` }), hidden), 0);

  // Inside the loaded window, its row left memory and no page holds it, also after the tab restarted under another binding.
  const newest = reload(turns);
  const lost = doubted(turns - 5, { content: "never read", echo: { content: "never read", timestampMs: Date.parse(at(turns - 5)) } });
  const restarted = { echoBoundary: { sourceSessionId: "session", sessionBindingNonce: "older", lastRowId: null, endOffset: null } } as Partial<ChatSend>;
  const rowsOf = (send: ChatSend) => projectTranscript(newest, [send], "source").rows.filter(row => row.content === "never read").length;
  assert.equal(rowsOf(lost), 1);
  assert.equal(rowsOf({ ...lost, ...restarted }), 1);
  // Turn 0 is on an unloaded page: stays outside until turn 0's page is loaded.
  const unloadedZero = { ...lost, sentAtMs: Date.parse(at(0)), echo: { content: "never read", timestampMs: Date.parse(at(0)) } };
  assert.equal(rowsOf(unloadedZero), 0);
  assert.equal(projectTranscript(newest, [unloadedZero], "source").outside.has(unloadedZero.id), true);
  assert.equal(rowsOf({ ...lost, unconfirmed: false }), 0);

  // Its record is in an earlier page: hidden before that page loads, then shown once without doubling when its page loads.
  for (const [skew, fields] of [[0, {}], [400, {}], [0, restarted], [400, restarted]] as const) {
    const early = doubted(10, { ...fields, sentAtMs: Date.parse(at(10)) - 1_000, echo: { content: "ask 10", timestampMs: Date.parse(at(10)) - skew } });
    assert.equal(copies(newest, early, 10), 0, "unloaded earlier doubted send must not appear on the tail page");
    let reader = newest;
    while (transcriptBackfillCursor(reader)! > 0) {
      reader = apply(reader, pageBefore("backfill", transcriptBackfillCursor(reader)!, turns), true);
      const hasTurn10 = reader.segments.some(seg => seg.rows.some(row => row.id === "uuid-10"));
      assert.equal(copies(reader, early, 10), hasTurn10 ? 1 : 0);
    }
    assert.equal(copies(reader, early, 10), 1);
  }
});

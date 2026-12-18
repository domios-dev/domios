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

test("a late completed divider keeps its time in live rows, cached snapshots, and tail-first history", () => {
  const divider: NormalizedChatMessage = {
    id: "compact", type: "system", systemSubtype: "compact_boundary",
    content: "summary", isCompactSummary: true, timestamp: at(1, 8),
  };
  const expected = [...storedTurn(1).map(row => row.id), divider.id, ...stored.slice(2).map(row => row.id)];
  const liveRows = stored.map((row, seq) => ({
    ...row, seq, timestamp: row.type === "assistant" ? undefined : row.timestamp,
  }));
  assert.deepEqual(shown(run([tail(...liveRows), tail(divider)])), expected);
  assert.deepEqual(shown(run([snapshot(0, [...stored, divider])])), expected);

  const recent = stored.slice(2);
  const tailFirst = run([snapshot(50, [...recent, divider])]);
  assert.deepEqual(shown(tailFirst), recent.map(row => row.id));
  assert.deepEqual(shown(run([older(0, 50, [...storedTurn(1), divider])], tailFirst)), expected);
});

test("a late manual compaction moves its command and divider together", () => {
  const command: NormalizedChatMessage = { id: "compact-command", type: "user", content: "/compact", timestamp: at(1, 6) };
  const divider: NormalizedChatMessage = {
    id: "compact-boundary", type: "system", systemSubtype: "compact_boundary", content: "summary",
    isCompactSummary: true, timestamp: at(1, 8),
  };
  const expected = [...storedTurn(1), command, divider, ...stored.slice(2)].map(row => row.id);
  assert.deepEqual(shown(run([snapshot(0, stored), tail(command, divider)])), expected);
  assert.deepEqual(shown(run([snapshot(0, [...stored, command, divider])])), expected);

  const recent = stored.slice(2);
  const tailFirst = run([snapshot(50, [...recent, command, divider])]);
  assert.deepEqual(shown(tailFirst), recent.map(row => row.id));
  assert.deepEqual(shown(run([older(0, 50, storedTurn(1))], tailFirst)), expected);
});

test("stored interruption dividers move with earlier time evidence and preserve file order on ties or missing times", () => {
  const divider: NormalizedChatMessage = { ...interrupted(1), systemSubtype: "turn_interrupted" };
  const last = stored.at(-1)!;
  assert.deepEqual(shown(run([snapshot(0, [...stored, { ...divider, timestamp: at(1, 8) }])])),
    [...storedTurn(1), divider, ...stored.slice(2)].map(row => row.id));
  for (const timestamp of [last.timestamp, undefined]) {
    const file = [...stored, { ...divider, timestamp }];
    assert.deepEqual(shown(run([snapshot(0, file)])), file.map(row => row.id));
  }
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

test("old live compaction and interrupted dividers keep their place as a later turn grows row by row and across paging", () => {
  const ts = (hhmmss: string) => `2026-12-15T${hhmmss}.000Z`;
  const row = (id: string, type: NormalizedChatMessage["type"], time: string, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage =>
    ({ id, runtimeSourceItemId: id, type, content: id, timestamp: ts(time), ...extra });
  const compact0940 = row("live-compact-0940", "system", "09:40:58", {
    runtimeSourceItemId: undefined, systemSubtype: "compact_boundary", timelineMarker: { kind: "context_compaction" }, content: "Context compacted",
  });
  const interrupted0948 = row("live-int-tool-0948", "system", "09:48:35", {
    runtimeSourceItemId: undefined, systemSubtype: "turn_interrupted", content: "", toolInput: { reason: "tool use" },
  });
  const oldPage = [
    row("u-0930", "user", "09:30:00"),
    row("a-0931", "assistant", "09:31:00"),
    row("u-0945", "user", "09:45:00"),
    row("a-0946", "assistant", "09:46:00"),
    row("u-1000", "user", "10:00:00"),
    row("a-1001", "assistant", "10:01:00"),
  ];
  const recentPage = [
    row("u-1150", "user", "11:50:00"),
    row("a-1151", "assistant", "11:51:00"),
    row("u-1210", "user", "12:10:00"),
    row("a-1211", "assistant", "12:11:00"),
  ];
  const checkPinnedInHistory = (ids: string[]) => {
    assert.equal(ids.indexOf("live-compact-0940"), ids.indexOf("a-0931") + 1, `compact drifted in ${ids.join(",")}`);
    assert.equal(ids.indexOf("live-int-tool-0948"), ids.indexOf("a-0946") + 1, `interrupted drifted in ${ids.join(",")}`);
  };

  // Full session loaded: live dividers without stored IDs or ServerPlace stay at 09:40 and 09:48 at every live step.
  let state = run([snapshot(0, [...oldPage, ...recentPage], 200), tail(compact0940, interrupted0948)]);
  checkPinnedInHistory(shown(state));

  // Step 1: pending user message at 12:14.
  const pending1214: ChatSend = {
    id: "send-1214", content: "ok", sentAtMs: Date.parse(ts("12:14:00")), flowAtMs: Date.parse(ts("12:14:00")),
  };
  let ids = shown(state, [pending1214]);
  checkPinnedInHistory(ids);
  assert.equal(ids.at(-1), "send-1214");

  // Step 2: user message lands in ranged stored window.
  state = run([{ kind: "delta", authority, range: { start: 200, end: 220 }, rows: [row("u-1214", "user", "12:14:00")] }], state);
  ids = shown(state);
  checkPinnedInHistory(ids);
  assert.equal(ids.at(-1), "u-1214");

  // Step 3: thinking row lands in ranged stored window (must NOT push old dividers below message/thinking).
  state = run([{ kind: "delta", authority, range: { start: 220, end: 240 }, rows: [row("think-1214", "thinking", "12:14:01")] }], state);
  ids = shown(state);
  checkPinnedInHistory(ids);
  assert.deepEqual(ids.slice(-2), ["u-1214", "think-1214"]);

  // Step 4: tool row arrives live at 12:14:05.
  state = run([tail(row("tool-1214", "tool_call", "12:14:05", { runtimeSourceItemId: undefined, toolId: "t1", toolName: "Read" }))], state);
  ids = shown(state);
  checkPinnedInHistory(ids);
  assert.deepEqual(ids.slice(-3), ["u-1214", "think-1214", "tool-1214"]);

  // Step 5: tool commits and second message arrives at 12:15:00.
  state = run([{ kind: "delta", authority, range: { start: 240, end: 260 }, rows: [
    row("tool-1214", "tool_call", "12:14:05", { toolId: "t1", toolName: "Read" }),
    row("u-1215", "user", "12:15:00"),
  ] }], state);
  ids = shown(state);
  checkPinnedInHistory(ids);
  assert.deepEqual(ids.slice(-4), ["u-1214", "think-1214", "tool-1214", "u-1215"]);

  // Unloaded older page (cursor > 0): 09:40/09:48 dividers stay hidden even after a newer live tool commits into ranged, then land in place on backfill.
  let paged = run([snapshot(500, recentPage, 700), tail(compact0940, interrupted0948, row("tool-1214", "tool_call", "12:14:05", { runtimeSourceItemId: undefined, toolId: "t1", toolName: "Read" }))]);
  assert.deepEqual(shown(paged), ["u-1150", "a-1151", "u-1210", "a-1211", "tool-1214"]);
  paged = run([{ kind: "delta", authority, range: { start: 700, end: 720 }, rows: [row("tool-1214", "tool_call", "12:14:05", { toolId: "t1", toolName: "Read" })] }], paged);
  assert.deepEqual(shown(paged), ["u-1150", "a-1151", "u-1210", "a-1211", "tool-1214"]);
  paged = run([older(0, 500, oldPage)], paged);
  checkPinnedInHistory(shown(paged));
  paged = run([tail(row("u-1216", "user", "12:16:00", { runtimeSourceItemId: undefined }))], paged);
  checkPinnedInHistory(shown(paged));
  assert.equal(shown(paged).at(-1), "u-1216");
});

test("clock-skewed live rows and open approvals on multi-page chats stay visible at the end", () => {
  const ts = (hhmmss: string) => `2026-12-15T${hhmmss}.000Z`;
  const storedPage: NormalizedChatMessage[] = [
    { id: "u-1", runtimeSourceItemId: "u-1", type: "user", content: "earlier", timestamp: ts("12:00:10") },
    { id: "a-1", runtimeSourceItemId: "a-1", type: "assistant", content: "done", timestamp: ts("12:00:20") },
  ];
  const skew5s: NormalizedChatMessage = { id: "live-reply-5s", type: "assistant", content: "skewed 5s", timestamp: ts("12:00:05") };
  const skew1m: NormalizedChatMessage = { id: "live-tool-1m", type: "tool_call", content: "", toolName: "Read", timestamp: ts("11:59:10") };
  const untimedBeforeDivider: NormalizedChatMessage = { id: "live-reply-untimed", type: "assistant", content: "fresh reply" };
  const oldDivider: NormalizedChatMessage = {
    id: "old-compact", type: "system", systemSubtype: "compact_boundary",
    timelineMarker: { kind: "context_compaction" }, content: "Context compacted", timestamp: ts("09:40:00"),
  };

  // Clock 5s and 1m behind stored rows + untimed reply before an old divider: none jump up into stored history.
  const skewed = run([snapshot(0, storedPage, 100), tail(skew5s, skew1m, untimedBeforeDivider, oldDivider)]);
  assert.deepEqual(shown(skewed), ["old-compact", "u-1", "a-1", "live-reply-5s", "live-tool-1m", "live-reply-untimed"]);

  // Multi-page chat (cursor > 0): open approval and running tool with timestamp older than firstStoredTime stay visible at the end.
  const multiPageStored: NormalizedChatMessage[] = [
    { id: "u-2", runtimeSourceItemId: "u-2", type: "user", content: "recent", timestamp: ts("12:05:00") },
    { id: "a-2", runtimeSourceItemId: "a-2", type: "assistant", content: "working", timestamp: ts("12:05:10") },
  ];
  const openApproval: NormalizedChatMessage = {
    id: "live-approval", type: "system", systemSubtype: "approval", content: "Allow command?", timestamp: ts("12:04:00"),
  };
  const runningTool: NormalizedChatMessage = {
    id: "live-running-tool", type: "tool_call", content: "", toolName: "Bash", toolStatus: "running", timestamp: ts("12:04:05"),
  };
  const multiPage = run([snapshot(500, multiPageStored, 700), tail(openApproval, runningTool, oldDivider)]);
  assert.deepEqual(shown(multiPage), ["u-2", "a-2", "live-approval", "live-running-tool"]);
});

test("finished runtime_warning notices anchor by host order first, then time; current-turn and interactive notices stay visible even with skewed clocks", () => {
  const ts = (hhmmss: string) => `2026-12-15T${hhmmss}.000Z`;
  const row = (id: string, type: NormalizedChatMessage["type"], time: string, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage =>
    ({ id, runtimeSourceItemId: id, type, content: id, timestamp: ts(time), ...extra });
  const notice = (id: string, time: string): NormalizedChatMessage => ({
    id, type: "system", systemSubtype: "runtime_warning", content: "Claude had to restart", timestamp: ts(time),
  });
  const oldPage = [
    row("u-0930", "user", "09:30:00"),
    row("a-0931", "assistant", "09:31:00"),
    row("u-0945", "user", "09:45:00"),
    row("a-0946", "assistant", "09:46:00"),
    row("u-1000", "user", "10:00:00"),
    row("a-1001", "assistant", "10:01:00"),
  ];
  const recentPage = [
    row("u-1150", "user", "11:50:00"),
    row("a-1151", "assistant", "11:51:00"),
    row("u-1210", "user", "12:10:00"),
    row("a-1211", "assistant", "12:11:00"),
  ];
  const n0940 = notice("notice:1:1", "09:40:00");
  const n0950 = notice("notice:1:2", "09:50:00");
  // Clock-skewed notice that host order explicitly placed between a-1151 and u-1210.
  const nHostOrderedSkewed = notice("notice:1:host-skew", "09:35:00");
  // Current-turn notice with clock 30 minutes behind firstStoredTime (11:50).
  const nCurrentSkewed = notice("notice:1:current-skew", "11:20:00");
  // Pending action_denied waiting for approval with skewed clock must never be hidden.
  const pendingDenied: NormalizedChatMessage = {
    id: "denied-skew", type: "system", systemSubtype: "action_denied", content: "Blocked",
    timestamp: ts("11:15:00"), toolInput: { title: "Blocked", subject: "rm", approval: { id: "a1" } },
  };

  // 1. Paged load: pre-window finished notices hide instead of gathering at slot 0; host-ordered skewed notice
  //    stays at its host slot (host order beats time); current-turn skewed notice & pending approval stay visible at tail.
  let paged = run([
    snapshot(500, recentPage, 700),
    tail(
      n0940, n0950,
      recentPage[0], recentPage[1], nHostOrderedSkewed, recentPage[2], recentPage[3],
      nCurrentSkewed, pendingDenied,
    ),
  ]);
  assert.deepEqual(shown(paged), [
    "u-1150", "a-1151", "notice:1:host-skew", "u-1210", "a-1211", "notice:1:current-skew", "denied-skew",
  ]);

  // 2. Backfilling the older page reveals n0940 and n0950 at their exact turns while keeping host-ordered skewed notice in place.
  paged = run([older(0, 500, oldPage)], paged);
  assert.deepEqual(shown(paged), [
    "u-0930", "a-0931", "notice:1:1",
    "u-0945", "a-0946", "notice:1:2",
    "u-1000", "a-1001",
    "u-1150", "a-1151", "notice:1:host-skew",
    "u-1210", "a-1211", "notice:1:current-skew", "denied-skew",
  ]);

  // 3. Notices without ServerPlace stay at the tail during their own turn (even with skewed clock),
  //    including when a same-turn user row echoes into storage; only notices strictly before a new user turn settle.
  let liveOnly = run([
    snapshot(500, recentPage, 700),
    tail(row("u-1215", "user", "12:15:00", { runtimeSourceItemId: undefined }), nCurrentSkewed),
  ]);
  liveOnly = run([{
    kind: "delta", authority, range: { start: 700, end: 720 }, rows: [
      row("u-1215", "user", "12:15:00"),
    ],
  }], liveOnly);
  assert.deepEqual(shown(liveOnly), ["u-1150", "a-1151", "u-1210", "a-1211", "u-1215", "notice:1:current-skew"]);

  let full = run([
    snapshot(0, [...oldPage, ...recentPage], 700),
    tail(n0940),
    tail(n0950),
  ]);
  // Turn N lands (u-1215 + a-1216): startup notices stay in Turn N until a later user turn lands.
  full = run([{
    kind: "delta", authority, range: { start: 700, end: 740 }, rows: [
      row("u-1215", "user", "12:15:00"),
      row("a-1216", "assistant", "12:16:00"),
    ],
  }], full);
  // Turn N+1 lands (u-1217): notices from before Turn N are now finished and anchor to their historical turns.
  full = run([{
    kind: "delta", authority, range: { start: 740, end: 760 }, rows: [
      row("u-1217", "user", "12:17:00"),
    ],
  }], full);
  assert.deepEqual(shown(full), [
    "u-0930", "a-0931", "notice:1:1",
    "u-0945", "a-0946", "notice:1:2",
    "u-1000", "a-1001",
    "u-1150", "a-1151",
    "u-1210", "a-1211",
    "u-1215", "a-1216",
    "u-1217",
  ]);
});

test("historical compaction divider keeps its turn even when an earlier live row is anchored and a later tool commits", () => {
  const ts = (hhmmss: string) => `2026-12-15T${hhmmss}.000Z`;
  const row = (id: string, type: NormalizedChatMessage["type"], time: string, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage =>
    ({ id, runtimeSourceItemId: id, type, content: id, timestamp: ts(time), ...extra });
  const stored = [
    row("u-0930", "user", "09:30:00"),
    row("a-0931", "assistant", "09:31:00"),
    row("u-0945", "user", "09:45:00"),
    row("a-0946", "assistant", "09:46:00"),
    row("u-1210", "user", "12:10:00"),
    row("a-1211", "assistant", "12:11:00"),
  ];
  const compact0940: NormalizedChatMessage = {
    id: "compact-0940", type: "system", systemSubtype: "compact_boundary",
    timelineMarker: { kind: "context_compaction" }, content: "Context compacted", timestamp: ts("09:40:00"),
  };
  const liveTool = row("tool-1214", "tool_call", "12:14:00", { runtimeSourceItemId: undefined, toolId: "t1", toolName: "Read" });

  // u-0930 sits in the live segment ahead of compact-0940 (setting minSlot[1] = 1 via twin anchor),
  // then tool-1214 commits into ranged giving compact-0940 a finite ServerPlace at the tail.
  let state = run([
    snapshot(0, stored, 600),
    tail(
      { id: "u-0930-live", runtimeSourceItemId: "u-0930", type: "user", content: "u-0930", timestamp: ts("09:30:00") },
      compact0940,
      liveTool,
    ),
  ]);
  state = run([{
    kind: "delta", authority, range: { start: 600, end: 640 }, rows: [
      row("tool-1214", "tool_call", "12:14:00", { toolId: "t1", toolName: "Read" }),
    ],
  }], state);
  assert.deepEqual(shown(state), [
    "u-0930-live", "a-0931", "compact-0940", "u-0945", "a-0946", "u-1210", "a-1211", "tool-1214",
  ]);
});

test("current-turn startup notice stays visible on multi-page chats when its own turn user row lands with a skewed clock", () => {
  const ts = (hhmmss: string) => `2026-12-15T${hhmmss}.000Z`;
  const row = (id: string, type: NormalizedChatMessage["type"], time: string): NormalizedChatMessage =>
    ({ id, runtimeSourceItemId: id, type, content: id, timestamp: ts(time) });
  const recentPage = [
    row("u-1205", "user", "12:05:00"),
    row("a-1206", "assistant", "12:06:00"),
  ];
  const startupNotice: NormalizedChatMessage = {
    id: "notice:restart:1", type: "system", systemSubtype: "runtime_warning",
    content: "Claude had to restart, so its background work was stopped.",
    timestamp: ts("12:04:55"),
  };

  // 1. Multi-page chat (cursor > 0): startup notice arrives before Turn N's user row u-N lands in JSONL.
  let state = run([
    snapshot(500, recentPage, 700),
    tail(startupNotice),
  ]);
  // 2. Turn N's user row u-N and assistant reply a-N land from the file: notice must NOT hide yet.
  state = run([{
    kind: "delta", authority, range: { start: 700, end: 720 }, rows: [row("u-N", "user", "12:07:00")],
  }], state);
  assert.deepEqual(shown(state), ["u-1205", "a-1206", "u-N", "notice:restart:1"]);
  state = run([{
    kind: "delta", authority, range: { start: 720, end: 740 }, rows: [row("a-N", "assistant", "12:07:05")],
  }], state);
  assert.deepEqual(shown(state), ["u-1205", "a-1206", "u-N", "a-N", "notice:restart:1"]);

  // 3. Only after a later user turn u-(N+1) lands does the old skewed startup notice settle.
  state = run([{
    kind: "delta", authority, range: { start: 740, end: 760 }, rows: [row("u-N1", "user", "12:08:00")],
  }], state);
  assert.deepEqual(shown(state), ["u-1205", "a-1206", "u-N", "a-N", "u-N1"]);

  // 4. Same startup notice when Turn N's user row also appeared live before echoing into JSONL:
  //    stays right before u-N through Turn N, and settles only once u-(N+1) lands.
  let withLiveUser = run([
    snapshot(500, recentPage, 700),
    tail(startupNotice, { id: "u-N", type: "user", content: "u-N", timestamp: ts("12:07:00") }),
  ]);
  withLiveUser = run([{
    kind: "delta", authority, range: { start: 700, end: 720 }, rows: [row("u-N", "user", "12:07:00")],
  }], withLiveUser);
  assert.deepEqual(shown(withLiveUser), ["u-1205", "a-1206", "notice:restart:1", "u-N"]);
  withLiveUser = run([{
    kind: "delta", authority, range: { start: 720, end: 740 }, rows: [row("u-N1", "user", "12:08:00")],
  }], withLiveUser);
  assert.deepEqual(shown(withLiveUser), ["u-1205", "a-1206", "u-N", "u-N1"]);
});

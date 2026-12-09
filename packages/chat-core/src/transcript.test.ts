// Every case is a projection the production bounded-snapshot seam produced or must never produce again.
import {
  createTranscriptState,
  projectTranscript,
  reduceTranscript,
  transcriptBackfillCursor,
  transcriptCommittedEnd,
  transcriptRows,
  type TranscriptBatch,
  type TranscriptState,
} from "./transcript";
import type { ChatSend } from "./sendOrder";
import type { NormalizedChatMessage } from "./types";

let passed = 0;
let failed = 0;
function eq(actual: unknown, expected: unknown, name: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}: expected ${e}, got ${a}`);
  }
}

const SESSION = { sourceSessionId: "sid-1", sessionBindingNonce: "nonce-1" };

/** Fixture rows receive record identities at the simulated source boundary. */
function windowRows(
  contents: string[],
  type: NormalizedChatMessage["type"] = "assistant",
): NormalizedChatMessage[] {
  return contents.map((content, index) => ({
    id: `${index}-0`,
    type,
    content,
    seq: index,
    sourceSessionId: SESSION.sourceSessionId,
  }));
}

function batch(
  kind: TranscriptBatch["kind"],
  start: number,
  end: number,
  rows: NormalizedChatMessage[],
  authority = SESSION,
): TranscriptBatch {
  const anchored = rows.map((row, ordinal) => /^\d+-0$/.test(row.id)
    ? { ...row, id: `${start}:${ordinal}` } : row);
  return { kind, authority, range: { start, end }, rows: anchored };
}

function contents(state: TranscriptState): string[] {
  return transcriptRows(state).map((row) => row.content);
}

// ── 1. Production windows A [820083374,823269577) and B [822788184,825799303):
// a shifted start with reused seq must not replace the prior rows.
{
  const first = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 820083374, 823269577, windowRows(["older", "prior answer"])),
  );
  const live = reduceTranscript(
    first.state,
    batch("delta", 823269577, 823269900, [
      { id: "823269577-0", type: "assistant", content: "live tail", seq: 0 },
    ]),
  );
  eq(live.outcome, "adopted", "contiguous live delta appends");
  const second = reduceTranscript(
    live.state,
    batch("snapshot", 822788184, 825799303, windowRows(["prior answer", "live tail", "new turn"])),
  );
  eq(second.outcome, "adopted", "advanced window adopts");
  eq(
    contents(second.state),
    ["prior answer", "live tail", "new turn"],
    "shifted window with reused seq keeps the prior answer and appends the new tail",
  );
  eq(transcriptCommittedEnd(second.state), 825799303, "committed end follows the newest window");
  eq(transcriptBackfillCursor(second.state), 822788184, "paging cursor is the newest window start");
}

// ── 1b. A window that advances contiguously past older committed segments keeps them;
//        a disjoint jump across an unseen backlog drops stale pre-gap segments so backfill loads the gap.
{
  const older = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 100, windowRows(["a", "b"])),
  );
  const advanced = reduceTranscript(
    older.state,
    batch("snapshot", 100, 300, windowRows(["c", "d"])),
  );
  eq(
    contents(advanced.state),
    ["a", "b", "c", "d"],
    "rows contiguous with the new window start are preserved, not replaced",
  );
  const jumped = reduceTranscript(
    older.state,
    batch("snapshot", 4_900_000, 5_000_000, windowRows(["tail-1", "tail-2"])),
  );
  eq(jumped.outcome, "adopted", "disjoint forward tail snapshot adopts");
  eq(
    contents(jumped.state),
    ["tail-1", "tail-2"],
    "disjoint older segment before an unseen backlog is dropped instead of stitched across a gap",
  );
  eq(
    transcriptBackfillCursor(jumped.state),
    4_900_000,
    "backfill cursor points to the new tail window start so scroll-up loads the missed gap",
  );

  const oldItems = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: SESSION,
    range: { start: 0, end: 200, unit: "items" },
    rows: windowRows(["old-item"]),
  }).state;
  const jumpedItems = reduceTranscript(oldItems, {
    kind: "snapshot",
    authority: SESSION,
    range: { start: 1800, end: 2000, unit: "items" },
    rows: windowRows(["new-tail-item"]),
  });
  eq(contents(jumpedItems.state), ["new-tail-item"], "disjoint items snapshot drops stale pre-gap items");
  eq(transcriptBackfillCursor(jumpedItems.state), 1800, "disjoint items snapshot preserves tail paging cursor");
}

// ── 1c. A snapshot parsed before the newest bytes keeps the live tail that
// raced ahead of it, instead of being treated as a regression.
{
  const committed = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 400, windowRows(["history"])),
  ).state;
  const racing = reduceTranscript(
    committed,
    batch("delta", 400, 460, [{ id: "400-0", type: "assistant", content: "raced ahead", seq: 0 }]),
  ).state;
  const late = reduceTranscript(racing, batch("snapshot", 0, 400, windowRows(["history", "while hidden"])));
  eq(late.outcome, "adopted", "a snapshot ending below the live tail still adopts");
  eq(
    contents(late.state),
    ["history", "while hidden", "raced ahead"],
    "the racing live tail survives the snapshot that predates it",
  );
}

// ── 2. Cached projection then the authoritative snapshot: one transcript.
{
  const cached = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 500, 900, windowRows(["turn one", "turn two"])),
  ).state;
  const authoritative = reduceTranscript(
    cached,
    batch("snapshot", 500, 1200, windowRows(["turn one", "turn two", "turn three"])),
  );
  eq(authoritative.outcome, "adopted", "authoritative snapshot over a cached window adopts");
  eq(
    contents(authoritative.state),
    ["turn one", "turn two", "turn three"],
    "cached window is superseded exactly — no alternate transcript, no duplicates",
  );
  const replayed = reduceTranscript(
    authoritative.state,
    batch("snapshot", 500, 1200, windowRows(["turn one", "turn two", "turn three"])),
  );
  eq(contents(replayed.state), contents(authoritative.state), "re-attach at the same range is a no-op");
}

const send = (id: string, content: string, sentAtMs: number, extra: Partial<ChatSend> = {}): ChatSend => ({
  id,
  content,
  sentAtMs,
  correlationId: id,
  ...extra,
});

// ── 3. Send while reattaching: the send sits at its key, and its echo takes that exact place once.
{
  const attached = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 400, [
      { id: "0-0", type: "assistant", content: "earlier reply", seq: 0, timestamp: "1699999999000" },
    ]),
  ).state;
  const sends = [send("opt-1", "run the build", 1_700_000_000_000, { flowAtMs: 1_700_000_000_000 })];
  const turn = reduceTranscript(
    attached,
    batch("delta", 400, 700, [
      { id: "400-0", type: "tool_call", content: "Bash build.sh", seq: 0, timestamp: "1700000001000" },
    ]),
  ).state;
  const pending = projectTranscript(turn, sends);
  eq(
    pending.rows.map((row) => row.content),
    ["earlier reply", "run the build", "Bash build.sh"],
    "a send with an inline slot stays before later committed output",
  );
  const echoed = reduceTranscript(
    turn,
    batch("delta", 700, 900, [
      { id: "700-0", type: "user", content: "run the build", seq: 0, timestamp: "1700000000400" },
    ]),
  ).state;
  const reconciled = projectTranscript(echoed, sends);
  eq(reconciled.pending.length, 0, "the parsed echo reconciles the send");
  eq(
    reconciled.rows.filter((row) => row.content === "run the build").length,
    1,
    "reconciles exactly once — no duplicate user bubble",
  );
  eq(
    reconciled.rows.findIndex((row) => row.content === "run the build"),
    pending.rows.findIndex((row) => row.id === "opt-1"),
    "the echo changes identity without moving the row",
  );
  eq(
    reconciled.echoes.get("opt-1"),
    { content: "run the build", timestampMs: 1_700_000_000_400 },
    "the echo identity is reported for recording",
  );
}

{
  const bodies = ["opaque-first", "opaque-second", "opaque-third"];
  const sentAt = 1_700_000_000_000;
  const sends = bodies.map((content, index) =>
    send(`opt-${index + 1}`, content, sentAt + index * 100),
  );
  const mergedContent = bodies.join("");
  const liveState = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 200, [
      {
        id: "merged-row",
        type: "user",
        content: mergedContent,
        timestamp: String(sentAt + 500),
        correlationId: sends[0]?.correlationId,
      },
    ]),
  ).state;
  const live = projectTranscript(liveState, sends);

  eq(live.pending.length, 0, "one glued provider row settles all three optimistic sends");
  eq(
    live.rows.filter((row) => row.type === "user").map((row) => [row.id, row.sourceMessageId]),
    [["merged-row", undefined]],
    "live Chat projection renders one user group without duplicate bubbles",
  );
  eq(
    [...live.echoes.keys()],
    sends.map((item) => item.id),
    "all three optimistic identities map to the one live committed row",
  );
  const persisted = sends.map((item) => ({ ...item, echo: live.echoes.get(item.id) }));
  const reloadedState = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 200, [
      {
        id: "merged-row",
        type: "user",
        content: mergedContent,
        timestamp: String(sentAt + 500),
        correlationId: sends[0]?.correlationId,
      },
    ]),
  ).state;
  const reloaded = projectTranscript(reloadedState, persisted);
  eq(reloaded.pending.length, 0, "persisted echo identities settle after transcript reload");
  eq(
    reloaded.rows.filter((row) => row.type === "user").map((row) => [row.id, row.sourceMessageId]),
    [["merged-row", undefined]],
    "reloaded Chat projection keeps the same single merged user group",
  );
  eq(
    [...reloaded.echoes.keys()],
    sends.map((item) => item.id),
    "all three persisted optimistic identities map to the one reloaded row",
  );
}

// ── 3b. The host send key is never replaced by the echo's later provider timestamp.
{
  const attached = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 300, [
      { id: "0-0", type: "assistant", content: "old reply", seq: 0, timestamp: "1700000000000" },
    ]),
  ).state;
  const sends = [send("opt-9", "still sending", 1_700_000_005_000)];
  const later = reduceTranscript(
    attached,
    batch("delta", 300, 600, [
      { id: "300-0", type: "assistant", content: "later unrelated", seq: 0, timestamp: "1700000009000" },
    ]),
  ).state;
  eq(
    projectTranscript(later, sends).rows.map((row) => row.content),
    ["old reply", "later unrelated", "still sending"],
    "a pending send follows later committed output",
  );
  const echoed = reduceTranscript(
    later,
    batch("delta", 600, 800, [
      { id: "600-0", type: "user", content: "still sending", seq: 0, timestamp: "1700000009500" },
    ]),
  ).state;
  const reconciled = projectTranscript(echoed, sends);
  eq(reconciled.pending.length, 0, "a matched send disappears into its echo");
  eq(
    reconciled.rows.map((row) => row.content),
    ["old reply", "later unrelated", "still sending"],
    "an echo stays at its committed transcript position",
  );
  eq(
    projectTranscript(echoed).rows.map((row) => row.content),
    ["old reply", "later unrelated", "still sending"],
    "removing send metadata preserves transcript order",
  );
}

// ── 3c. Mid-turn send: the source writes the echo where the agent consumed it and
// stamps it at enqueue time; live, remount and restart projections agree.
{
  const at = (offset: number) => String(1_700_000_000_000 + offset);
  const history = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 100, [
      { id: "h-0", type: "assistant", content: "earlier reply", seq: 0, timestamp: at(0) },
    ]),
  ).state;
  const sends = [send("opt-mid", "also check the logs", 1_700_000_004_900)];
  const laterOutput: NormalizedChatMessage[] = [
    { id: "w-0", type: "assistant", content: "running the build", seq: 0, timestamp: at(6_000) },
    { id: "w-1", type: "tool_call", content: "Bash build.sh", seq: 1, timestamp: at(7_000) },
  ];
  const working = reduceTranscript(history, batch("delta", 100, 300, laterOutput)).state;
  eq(
    projectTranscript(working, sends).rows.map((row) => row.content),
    ["earlier reply", "running the build", "Bash build.sh", "also check the logs"],
    "a pending mid-turn send follows the committed output",
  );
  const committedTurn: NormalizedChatMessage[] = [
    { id: "c-0", type: "tool_result", content: "build ok", seq: 0, timestamp: at(8_000) },
    {
      id: "c-1",
      type: "user",
      content: "also check the logs",
      seq: 1,
      timestamp: at(5_000),
      timelineMarker: { kind: "queued" },
    },
    { id: "c-2", type: "assistant", content: "logs are clean", seq: 2, timestamp: at(9_000) },
  ];
  const consumed = reduceTranscript(working, batch("delta", 300, 600, committedTurn)).state;
  const expected = [
    "earlier reply",
    "also check the logs",
    "running the build",
    "Bash build.sh",
    "build ok",
    "logs are clean",
  ];
  const live = projectTranscript(consumed, sends);
  eq(live.pending.length, 0, "the consumed echo reconciles the mid-turn send");
  eq(live.rows.map((row) => row.content), expected, "the committed mid-turn user row takes its timestamp position");
  eq(
    live.rows.filter((row) => row.type === "user").map((row) => row.id),
    ["c-1"],
    "exactly one user row remains and the committed source row owns it",
  );
  const recorded = sends.map((entry) => ({ ...entry, echo: live.echoes.get(entry.id) }));
  const fresh = () => reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 600, [
      { id: "h-0", type: "assistant", content: "earlier reply", seq: 0, timestamp: at(0) },
      ...laterOutput,
      ...committedTurn,
    ]),
  ).state;
  const remount = JSON.stringify(projectTranscript(fresh(), recorded).rows);
  eq(
    projectTranscript(fresh(), recorded).rows.map((row) => row.content),
    expected,
    "a fresh parse of the same bytes projects the same order",
  );
  eq(
    JSON.stringify(projectTranscript(fresh(), recorded).rows),
    remount,
    "a second hydration of the same bytes is byte-for-byte identical",
  );
  eq(
    JSON.stringify(projectTranscript(fresh(), JSON.parse(JSON.stringify(recorded)) as ChatSend[]).rows),
    remount,
    "sends restored from storage hydrate byte-for-byte identically",
  );
  eq(
    projectTranscript(fresh()).rows.map((row) => row.content),
    expected,
    "without the send, committed timestamps give the same order",
  );
}

// ── 3d. A recorded echo re-pairs by identity, never by content, and hides its send until loaded.
{
  const rows: NormalizedChatMessage[] = [
    { id: "0-0", type: "user", content: "yes", seq: 0, timestamp: "1700000001100" },
    { id: "0-1", type: "assistant", content: "ok", seq: 1, timestamp: "1700000002000" },
    { id: "0-2", type: "user", content: "yes", seq: 2, timestamp: "1700000005100" },
  ];
  const state = reduceTranscript(createTranscriptState(), batch("snapshot", 0, 400, rows)).state;
  const sends = [
    send("opt-a", "yes", 1_700_000_001_000, { echo: { content: "yes", timestampMs: 1_700_000_005_100 } }),
    send("opt-b", "yes", 1_700_000_004_000),
  ];
  const projected = projectTranscript(state, sends);
  eq(projected.pending.length, 1, "a recorded echo claims only its own row, leaving the other send pending");
  eq(projected.rows.filter((row) => row.type === "user").length, 3, "repeats never collapse");
  eq(
    projectTranscript(createTranscriptState(), [sends[0]]).rows.length,
    0,
    "a reconciled send whose echo is not loaded projects no duplicate row",
  );
}

// Stable correlation identity replaces a send even when the server echo has different content.
{
  const attached = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 300, [
      { id: "0-0", type: "assistant", content: "old reply", seq: 0, timestamp: "1700000000000" },
    ]),
  ).state;
  const token = "opt-1700000005000-7";
  // Server echoes the SAME token onto a committed turn whose content is enriched
  // with an entity-reference chip — raw "see task_x" no longer equals the echo.
  const echoed = reduceTranscript(
    attached,
    batch("delta", 300, 600, [
      {
        id: "300-0",
        type: "user",
        content: "◆ task_x — quarterly review #plan_abc ◆",
        seq: 0,
        correlationId: token,
      },
    ]),
  ).state;
  const reconciled = projectTranscript(echoed, [send(token, "see task_x", 1_700_000_005_000)]);
  eq(reconciled.pending.length, 0, "chip-enriched echo reconciles the send by correlation id");
  const userRows = reconciled.rows.filter((row) => row.type === "user");
  eq(userRows.length, 1, "send + enriched echo collapse to exactly one user row");
  eq(userRows[0]?.id, "300:0", "the SERVER row wins the single identity — not the send");
  eq(
    new Set(reconciled.rows.map((row) => row.id)).size,
    reconciled.rows.length,
    "every projected row keeps a unique id — no duplicate React key",
  );
}

// ── 3e. Two distinct sends with identical text but DIFFERENT tokens stay two
// bubbles — the correlation-id path never collapses real repeats.
{
  const echoed = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 400, [
      { id: "0-0", type: "user", content: "yes", seq: 0, correlationId: "tok-a" },
      { id: "0-1", type: "assistant", content: "ok", seq: 1 },
      { id: "0-2", type: "user", content: "yes", seq: 2, correlationId: "tok-b" },
    ]),
  ).state;
  const reconciled = projectTranscript(echoed, []);
  eq(
    reconciled.rows.filter((row) => row.type === "user" && row.content === "yes").length,
    2,
    "distinct-token repeats of the same text remain two bubbles",
  );
}

// ── 4. Live delta racing a snapshot: monotonic and idempotent by byte range.
{
  const base = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 500, windowRows(["a"])),
  ).state;
  const replayed = reduceTranscript(base, batch("delta", 200, 500, windowRows(["a"])));
  eq(replayed.outcome, "ignored_stale", "a delta inside the committed span is idempotent");
  eq(contents(replayed.state), ["a"], "stale delta changes nothing");

  const straddling = reduceTranscript(base, batch("delta", 400, 700, [
    { id: "0:0", type: "assistant", content: "a" },
    { id: "source-b", type: "assistant", content: "b" },
  ]));
  eq(straddling.outcome, "adopted", "record-aligned overlap adopts the new suffix");
  eq(contents(straddling.state), ["a", "b"], "overlap merges incoming rows by identity");

  const gapped = reduceTranscript(base, batch("delta", 900, 1000, [
    { id: "900-0", type: "assistant", content: "newest", seq: 0 },
  ]));
  eq(gapped.outcome, "recover_gap", "a gapped delta asks for an authoritative snapshot");
  eq(
    contents(gapped.state),
    ["a"],
    "a committed transcript never grows a hole; the replacement snapshot restores the tail",
  );
}

// A source with no byte model has no gap to detect: rows merge by id and the
// newest one stays last, so a skipped id is not a hole.
{
  const unranged = (id: string, content: string): NormalizedChatMessage => ({
    id,
    type: "assistant",
    content,
  });
  const base = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: SESSION,
    range: null,
    rows: [unranged("db-1", "first")],
  }).state;
  const skipped = reduceTranscript(base, {
    kind: "delta",
    authority: SESSION,
    range: null,
    rows: [unranged("db-4", "newest")],
  });
  eq(skipped.outcome, "adopted", "an unranged delta is always adopted");
  eq(contents(skipped.state), ["first", "newest"], "skipped ids merge without loss");
  eq(
    transcriptRows(skipped.state)[transcriptRows(skipped.state).length - 1]?.id,
    "db-4",
    "the newest unranged row stays last",
  );
}

// Retention across three windows: whole oldest windows leave, the newest is
// never touched, and evictedOlder grows by exactly the rows removed.
{
  const win = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    type: "assistant" as const,
    content: `${prefix}-${index}`,
    seq: index,
  }));
  const first = reduceTranscript(createTranscriptState(), batch("snapshot", 0, 300, win("a", 3)), 4);
  const second = reduceTranscript(first.state, batch("delta", 300, 600, win("b", 3)), 4);
  const third = reduceTranscript(second.state, batch("delta", 600, 900, win("c", 3)), 4);
  eq(
    contents(third.state),
    ["b-0", "b-1", "b-2", "c-0", "c-1", "c-2"],
    "only the oldest whole window is removed; the newest window survives intact",
  );
  eq(third.state.evictedOlder, 3, "evictedOlder grows by exactly the evicted window row count");
  eq(
    transcriptBackfillCursor(third.state),
    300,
    "the paging cursor moves to the oldest retained window start",
  );
}

// ── 5. The bound evicts whole parsed windows from the top, never the tail,
// and every evicted window is recoverable by exactly one page.
{
  const win = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    type: "assistant" as const,
    content: `${prefix}-${index}`,
    seq: index,
  }));
  const first = reduceTranscript(createTranscriptState(), batch("snapshot", 100, 500, win("a", 4)), 4);
  const second = reduceTranscript(first.state, batch("delta", 500, 900, win("b", 4)), 4);
  eq(
    contents(second.state),
    ["b-0", "b-1", "b-2", "b-3"],
    "two whole windows over the bound evict the oldest entirely, never a slice",
  );
  const third = reduceTranscript(second.state, batch("delta", 900, 1_000, win("c", 1)), 4);
  eq(
    contents(third.state),
    ["b-0", "b-1", "b-2", "b-3", "c-0"],
    "the oldest whole window is evicted; the newest tail always stays",
  );
  eq(third.state.evictedOlder, 4, "evicted rows are counted for the hidden-history affordance");
  eq(
    transcriptBackfillCursor(third.state),
    500,
    "the paging cursor is the retained window's exact start, so no evicted row is stranded",
  );
  const recovered = reduceTranscript(
    third.state,
    { kind: "backfill", authority: SESSION, range: { start: 100, end: 500 }, rows: win("a", 4) },
    4,
  );
  eq(
    contents(recovered.state),
    ["a-0", "a-1", "a-2", "a-3", "b-0", "b-1", "b-2", "b-3", "c-0"],
    "one page ending at the cursor restores the evicted window exactly once",
  );
  eq(recovered.state.evictedOlder, 0, "recovering the evicted window clears the hidden count");
  const recoveredRows = contents(recovered.state);
  eq(
    recoveredRows[recoveredRows.length - 1],
    "c-0",
    "paging older never costs the newest live tail",
  );
}

// Distinct byte records have distinct source identities even when seq repeats.
{
  const base = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 100, windowRows(["history"])),
  ).state;
  const live = (offset: number, content: string): NormalizedChatMessage[] => [
    { id: `rec-${offset}-0-0`, type: "assistant", content, seq: 7, sourceSessionId: SESSION.sourceSessionId },
  ];
  const firstLive = reduceTranscript(base, batch("delta", 100, 200, live(100, "first live"))).state;
  const secondLive = reduceTranscript(firstLive, batch("delta", 200, 300, live(200, "second live")));
  eq(secondLive.outcome, "adopted", "a contiguous second live batch adopts");
  eq(
    contents(secondLive.state),
    ["history", "first live", "second live"],
    "distinct source records with reused seq stay distinct rows",
  );
  eq(
    transcriptRows(secondLive.state).map((row) => row.id),
    ["0:0", "rec-100-0-0", "rec-200-0-0"],
    "record identities survive byte reconciliation",
  );
  const replayed = reduceTranscript(
    secondLive.state,
    batch("delta", 200, 300, [
      { id: "stream-99", type: "assistant", content: "second live", seq: 0 },
    ]),
  );
  eq(replayed.outcome, "ignored_stale", "replaying a committed byte range is idempotent");
  eq(
    contents(replayed.state).length,
    3,
    "an idempotent replay dedupes even when the transport mints a new id",
  );
  const resnapshot = reduceTranscript(
    secondLive.state,
    batch("snapshot", 0, 300, [
      ...windowRows(["history"]),
      { id: "fresh-a", type: "assistant", content: "first live", seq: 0 },
      { id: "fresh-b", type: "assistant", content: "second live", seq: 1 },
    ]),
  );
  eq(
    contents(resnapshot.state),
    ["history", "first live", "second live"],
    "a re-parse of the same bytes projects the same rows once, not duplicates",
  );
}

// ── 6. Session rotation replaces the old session cleanly.
{
  const old = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 0, 400, windowRows(["old session"])),
  ).state;
  const rotated = reduceTranscript(
    old,
    batch("snapshot", 0, 200, windowRows(["new session"]), {
      sourceSessionId: "sid-2",
      sessionBindingNonce: "nonce-2",
    }),
  );
  eq(rotated.outcome, "rotated", "a different session authority rotates");
  eq(contents(rotated.state), ["new session"], "rotation replaces the previous transcript");
  eq(rotated.state.evictedOlder, 0, "rotation resets hidden-history accounting");
  eq(transcriptCommittedEnd(rotated.state), 200, "a rotated session may legally regress the offset");
}

// ── 7. Inverses: regressing and malformed ranges fail closed.
{
  const base = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 100, 900, windowRows(["committed"])),
  ).state;
  const regressed = reduceTranscript(base, batch("snapshot", 100, 500, windowRows(["stale window"])));
  eq(regressed.outcome, "rejected_range", "a snapshot regressing behind the committed end is refused");
  eq(contents(regressed.state), ["committed"], "a regressing snapshot cannot replace the transcript");

  const malformed = reduceTranscript(base, batch("snapshot", 900, 100, windowRows(["inverted"])));
  eq(malformed.outcome, "rejected_range", "an inverted range is refused");

  const fractional = reduceTranscript(base, {
    kind: "delta",
    authority: SESSION,
    range: { start: 900, end: Number.NaN },
    rows: windowRows(["nan"]),
  });
  eq(fractional.outcome, "rejected_range", "a non-finite range is refused");

  const overlapPage = reduceTranscript(base, {
    kind: "backfill",
    authority: SESSION,
    range: { start: 0, end: 500 },
    rows: windowRows(["overlapping page"]),
  });
  eq(overlapPage.outcome, "rejected_range", "a backfill page overlapping committed history is refused");

  const empty = reduceTranscript(base, batch("snapshot", 100, 2000, []));
  eq(empty.outcome, "ignored_empty", "an empty snapshot never wipes a committed transcript");
  eq(contents(empty.state), ["committed"], "empty snapshot keeps the transcript");
}

// ── Production duplicate-row RED: reattachment plus live adoption never
// projects a row twice, and never collapses repeated authored content.
{
  const authored = (id: string, seq: number, content: string): NormalizedChatMessage => ({
    id,
    type: "user",
    content,
    seq,
    sourceSessionId: SESSION.sourceSessionId,
  });
  const first = reduceTranscript(
    createTranscriptState(),
    batch("snapshot", 1000, 2000, [
      authored("a-0", 0, "continue"),
      authored("a-1", 1, "continue"),
      { ...authored("a-2", 2, "working on it"), type: "assistant" },
    ]),
  ).state;
  eq(
    contents(first).length,
    3,
    "two identical authored rows at distinct byte positions both survive",
  );
  // Reattach: same bytes, entirely new transport ids and the same seq values.
  const reattached = reduceTranscript(
    first,
    batch("snapshot", 1000, 2400, [
      authored("b-0", 0, "continue"),
      authored("b-1", 1, "continue"),
      { ...authored("b-2", 2, "working on it"), type: "assistant" },
      authored("b-3", 3, "continue"),
    ]),
  );
  eq(
    contents(reattached.state),
    ["continue", "continue", "working on it", "continue"],
    "reattachment with new transport ids projects each row once and keeps real repeats",
  );
  // The live tailer re-delivers bytes the reattach snapshot already covered.
  const replayed = reduceTranscript(
    reattached.state,
    batch("delta", 2000, 2400, [authored("c-3", 0, "continue")]),
  );
  eq(replayed.outcome, "ignored_stale", "a re-delivered committed range is refused by byte range");
  eq(
    contents(replayed.state).length,
    4,
    "re-delivery with a different transport id cannot duplicate a committed row",
  );
  const sent = reduceTranscript(
    reattached.state,
    batch("delta", 2400, 2600, [authored("d-0", 0, "continue")]),
  );
  eq(
    contents(sent.state).length,
    5,
    "a genuinely new send of the same text is adopted, not deduped away",
  );
}

// ── Unranged sources (structured/store-backed) keep id-merge semantics.
{
  const first = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: SESSION,
    range: null,
    rows: [{ id: "db-1", type: "assistant", content: "hello" }],
  });
  const streamed = reduceTranscript(first.state, {
    kind: "delta",
    authority: SESSION,
    range: null,
    rows: [
      { id: "db-1", type: "assistant", content: "hello world" },
      { id: "db-2", type: "assistant", content: "second" },
    ],
  });
  eq(
    contents(streamed.state),
    ["hello world", "second"],
    "unranged providers still merge in place by stable id",
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

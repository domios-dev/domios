import { createTranscriptState, expandTranscriptGap, projectTranscript, reduceTranscript, transcriptRows } from "./transcript";
import type { NormalizedChatMessage } from "./types";
import assert from "node:assert/strict";
const SESSION = { sourceSessionId: "sid-1", sessionBindingNonce: "nonce-1" };
function eq(actual: unknown, expected: unknown, name: string) {
  assert.deepEqual(actual, expected, name);
  console.log(`  ✓ ${name}`);
}
const row = (id: string): NormalizedChatMessage => ({ id, type: "assistant", content: id });
const gap = (id: string, before: number): NormalizedChatMessage => ({
  id, type: "system", content: "gap",
  timelineMarker: { kind: "history_gap", source: "provider_session", session_id: "archived", before_offset: before },
});

{
  const archived = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [gap("gap-100", 100), row("old-1"), row("boundary")],
  });
  const current = reduceTranscript(archived.state, {
    kind: "snapshot", authority: SESSION, range: { start: 0, end: 10 }, rows: [row("now-1")],
  });
  const expanded = expandTranscriptGap(current.state, "gap-100", [gap("gap-40", 40), row("older-1"), row("older-2")]);
  eq(expanded.outcome, "adopted", "a known gap row expands");
  eq(transcriptRows(expanded.state).map((message) => message.id),
    ["gap-40", "older-1", "older-2", "old-1", "boundary", "now-1"],
    "the older page lands where the gap stood, before the archived rows and the current session");

  const resent = reduceTranscript(expanded.state, {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [gap("gap-100", 100), row("old-1"), row("boundary")],
  });
  eq(transcriptRows(resent.state).map((message) => message.id).includes("gap-100"), false,
    "a re-sent copy of an expanded gap stays hidden");

  eq(expandTranscriptGap(expanded.state, "gap-100", [row("x")]).outcome, "ignored_stale", "an expanded gap does not expand twice");
  eq(expandTranscriptGap(expanded.state, "missing", [row("x")]).outcome, "ignored_stale", "an unknown gap id changes nothing");

  const rotated = reduceTranscript(expanded.state, {
    kind: "snapshot", authority: { sourceSessionId: "sid-2", sessionBindingNonce: "nonce-2" }, range: null, placement: "oldest",
    rows: [gap("gap-100", 100)],
  });
  eq(transcriptRows(rotated.state).map((message) => message.id), ["gap-100"], "a new authority starts with no retired gaps");
}

{
  const live = (ids: string[], first: NormalizedChatMessage[] = []) => {
    let state = reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority: SESSION, range: null, rows: [...first, row("s1"), row("s2")],
    }, 3).state;
    for (const id of ids) {
      state = reduceTranscript(state, { kind: "delta", authority: SESSION, range: null, rows: [row(id)] }, 3).state;
    }
    return transcriptRows(state).map((message) => message.id);
  };
  eq(live(["d1", "d2"]), ["s2", "d1", "d2"], "without a gap the bound trims the oldest unranged rows");
  eq(live(["d1", "d2"], [gap("gap-9", 9)]), ["gap-9", "s1", "s2", "d1", "d2"],
    "a segment led by a gap keeps every row, so its gap stays reachable");

  const archived = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest", rows: [gap("gap-5", 5), row("a1")],
  }, 3).state;
  const paged = expandTranscriptGap(archived, "gap-5", [row("p1"), row("p2"), row("p3")]).state;
  const grown = reduceTranscript(paged, {
    kind: "snapshot", authority: SESSION, range: { start: 0, end: 4 }, rows: [row("c1"), row("c2"), row("c3")],
  }, 3).state;
  eq(transcriptRows(reduceTranscript(grown, {
    kind: "delta", authority: SESSION, range: { start: 4, end: 8 }, rows: [row("c4")],
  }, 3).state).map((message) => message.id).slice(0, 4), ["p1", "p2", "p3", "a1"],
  "a fully paged archive is never evicted by current-session growth");
}

{
  const archivedGap = (id: string, sessionId: string): NormalizedChatMessage => ({
    id, type: "system", content: "gap",
    timelineMarker: {
      kind: "history_gap", source: "provider_session", session_id: sessionId, before_offset: 0, cursor: "archived_visit",
    },
  });
  const materialized = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [archivedGap("gap-older", "0:older"), row("prev-1"), row("boundary")],
  }).state;
  const afterGrowthReconnect = reduceTranscript(materialized, {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [archivedGap("gap-prev-bare", "1:prev")],
  }).state;
  eq(transcriptRows(afterGrowthReconnect).map((message) => message.id),
    ["gap-older", "prev-1", "boundary"],
    "a later bare archived_visit gap never appends after already-loaded archived rows");

  const bareFirst = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [archivedGap("gap-prev-bare", "1:prev")],
  }).state;
  const upgraded = reduceTranscript(bareFirst, {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [archivedGap("gap-older", "0:older"), row("prev-1"), row("boundary")],
  }).state;
  eq(transcriptRows(upgraded).map((message) => message.id),
    ["gap-older", "prev-1", "boundary"],
    "materialized archived rows cleanly replace a bare archived_visit placeholder");

  const realEndingColon: NormalizedChatMessage = {
    id: "session-boundary:1:prev:opaque:",
    type: "system",
    systemSubtype: "provider_handoff",
    content: "Provider handoff.",
  };
  const longerBoundary: NormalizedChatMessage = {
    id: "session-boundary:1:prev:opaque:next",
    type: "system",
    systemSubtype: "provider_handoff",
    content: "Provider handoff.",
  };
  const keptColon = reduceTranscript(
    reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
      rows: [row("prev-1"), realEndingColon],
    }).state,
    {
      kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
      rows: [row("prev-1"), longerBoundary],
    },
  ).state;
  eq(transcriptRows(keptColon).map((message) => message.id),
    ["prev-1", realEndingColon.id, longerBoundary.id],
    "a real boundary whose id ends with ':' is never dropped");

  const pendingBoundary: NormalizedChatMessage = {
    id: "session-boundary:1:prev:",
    type: "system",
    systemSubtype: "provider_handoff",
    content: "Provider handoff.",
    pendingBoundaryReplacementId: "session-boundary:1:prev:sid-1",
  };
  const carriedPending = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [row("prev-1"), pendingBoundary],
  }).state;
  const wrongTarget = reduceTranscript(carriedPending, {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [row("prev-1"), { ...pendingBoundary, id: "session-boundary:1:prev:other", pendingBoundaryReplacementId: undefined }],
  }).state;
  eq(transcriptRows(wrongTarget).map((message) => message.id),
    ["prev-1", pendingBoundary.id, "session-boundary:1:prev:other"],
    "a carried pending boundary is not replaced by a different boundary id");

  const exactTarget = reduceTranscript(carriedPending, {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: [row("prev-1"), { ...pendingBoundary, id: "session-boundary:1:prev:sid-1", pendingBoundaryReplacementId: undefined }],
  }).state;
  eq(transcriptRows(exactTarget).map((message) => message.id),
    ["prev-1", "session-boundary:1:prev:sid-1"],
    "a carried pending boundary is replaced only by its exact bound twin");

  // Archived cut-off rows without timestamps (even if synthetic rows carry seq=0) must stay
  // after the last visit row and before the switch divider and new session rows in both orders.
  const archivedWithCutoff: NormalizedChatMessage[] = [
    { id: "arch:u1", type: "user", content: "first prompt", timestamp: "2026-12-25T10:00:00.000Z", seq: 0, archivedSourceItemId: "u1" },
    { id: "arch:a1", type: "assistant", content: "first answer", timestamp: "2026-12-25T10:00:01.000Z", seq: 1, archivedSourceItemId: "a1" },
    { id: "arch:u2", type: "user", content: "second prompt", timestamp: "2026-12-25T10:00:02.000Z", seq: 2, archivedSourceItemId: "u2" },
    { id: "arch:cutoff-user", type: "user", systemSubtype: "archived_visit_cutoff_user", content: "unstored prompt", seq: 0, archivedSourceItemId: "cu" },
    { id: "arch:cutoff-answer", type: "assistant", systemSubtype: "archived_visit_cutoff_answer", content: "partial answer", seq: 0, archivedSourceItemId: "ca" },
    { id: "arch:cutoff-notice", type: "system", systemSubtype: "archived_visit_cutoff", content: "The answer was cut off by the provider switch.", seq: 0, archivedSourceItemId: "cn" },
    { id: "session-boundary:0:prev:sid-1", type: "system", systemSubtype: "provider_handoff", content: "Provider handoff.", seq: 0 },
  ];
  const afterArchivedCutoff = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: SESSION, range: null, placement: "oldest",
    rows: archivedWithCutoff,
  }).state;
  const withTargetTurn = reduceTranscript(afterArchivedCutoff, {
    kind: "snapshot", authority: SESSION, range: { start: 0, end: 2 },
    rows: [
      { id: "target-u", type: "user", content: "held follow-up", timestamp: "2026-12-25T10:00:05.000Z", seq: 0, sourceSessionId: "sid-1" },
      { id: "target-a", type: "assistant", content: "target reply", timestamp: "2026-12-25T10:00:06.000Z", seq: 1, sourceSessionId: "sid-1" },
    ],
  }).state;
  const expectedCutoffOrder = [
    "arch:u1", "arch:a1", "arch:u2",
    "arch:cutoff-user", "arch:cutoff-answer", "arch:cutoff-notice",
    "session-boundary:0:prev:sid-1",
    "target-u", "target-a",
  ];
  eq(projectTranscript(withTargetTurn, [], "source").rows.map((message) => message.id),
    expectedCutoffOrder,
    "archived cut-off rows stay after visit rows and before divider in source order even with seq=0");
  eq(projectTranscript(withTargetTurn, [], "timestamp").rows.map((message) => message.id),
    expectedCutoffOrder,
    "archived cut-off rows stay after visit rows and before divider in timestamp order even with seq=0");
}

console.log("16 passed, 0 failed");

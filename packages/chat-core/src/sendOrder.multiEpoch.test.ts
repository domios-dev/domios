import assert from "node:assert/strict";
import { test } from "node:test";
import { assignArchivedPendingSends, reconcileArchivedSends, type ChatSend } from "./sendOrder";
import { createTranscriptState, projectTranscript, reduceTranscript } from "./transcript";
import type { NormalizedChatMessage } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_MS = 1_795_000_000_000;
const currentAuthority = { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "launch-current" };

function msg(
  id: string,
  type: "user" | "assistant",
  content: string,
  atMs: number,
  extra: Partial<NormalizedChatMessage> = {},
): NormalizedChatMessage {
  return { id, type, content, timestamp: new Date(atMs).toISOString(), ...extra };
}

test("settled and unresolved sends from unloaded pages/epochs stay outside until their page loads, and reconcile only on exact evidence", () => {
  const day1 = BASE_MS - 3 * DAY_MS;
  const day2 = BASE_MS - 2 * DAY_MS;
  const day3Old = BASE_MS - DAY_MS;
  const today = BASE_MS;

  const archivedGap: NormalizedChatMessage = {
    id: "history-gap:provider_session:1:0011223344556677:0",
    type: "system",
    content: "Earlier history is not loaded.",
    timelineMarker: {
      kind: "history_gap",
      source: "provider_session",
      session_id: "1:0011223344556677",
      before_offset: 0,
      cursor: "archived_visit",
    },
  };

  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 500_000, end: 600_000 },
    rows: [
      msg("today-u1", "user", "today prompt 1", today),
      msg("today-a1", "assistant", "today reply 1", today + 2_000),
      msg("today-u2", "user", "today prompt 2", today + 60_000),
      msg("today-a2", "assistant", "today reply 2", today + 62_000),
    ],
  }).state;
  state = reduceTranscript(state, {
    kind: "snapshot",
    authority: currentAuthority,
    range: null,
    placement: "oldest",
    rows: [archivedGap],
  }).state;

  const sends: ChatSend[] = [
    // Settled send from archived epoch 1: transcript-backed -> outside.
    {
      id: "send-day1-settled",
      content: "deploy staging",
      sentAtMs: day1,
      delivered: true,
      echoBoundary: { sourceSessionId: "acp-epoch-1", sessionBindingNonce: "launch-day1", lastRowId: "acp-0", endOffset: 200 },
    },
    // Unconfirmed bubble from archived epoch 2 with durable lastRowId boundary.
    {
      id: "send-day2-codex",
      correlationId: "send-day2-codex",
      content: "check codex diff",
      sentAtMs: day2,
      uncertain: true,
      echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "launch-day2", lastRowId: "codex-prev", endOffset: 500 },
    },
    // Unconfirmed bubble from yesterday's unloaded page of current epoch with durable lastRowId boundary.
    {
      id: "send-day3-old-page",
      correlationId: "send-day3-old-page",
      content: "run unit tests",
      sentAtMs: day3Old,
      uncertain: true,
      echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "launch-day3", lastRowId: "claude-prev", endOffset: 10_000 },
    },
    // Proven failed send from yesterday's unloaded page: stays outside until yesterday's page loads.
    {
      id: "send-day3-failed",
      content: "failed yesterday",
      sentAtMs: day3Old + 5_000,
      flowAtMs: day3Old + 5_000,
      echoEligible: false,
      echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "launch-day3", lastRowId: "claude-prev", endOffset: 12_000 },
    },
    // Proven failed send from an unloaded earlier epoch: stays outside until codex-epoch-2 loads.
    {
      id: "send-day2-failed",
      content: "failed codex epoch",
      sentAtMs: day2 + 5_000,
      echoEligible: false,
      echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "launch-day2", lastRowId: "codex-prev", endOffset: 600 },
    },
    // Live in-flight send at today's tail.
    {
      id: "send-live-tail",
      correlationId: "send-live-tail",
      content: "follow up now",
      sentAtMs: today + 70_000,
      echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "launch-current", lastRowId: "today-a2", endOffset: 600_000 },
    },
  ];

  // 1. On initial tail load: settled AND unresolved sends from unloaded windows/epochs stay in outside
  //    (never covering the tail and never spliced into scrolled history); live tail send stays pending.
  const tail = projectTranscript(state, sends);
  assert.deepEqual(
    [...tail.outside].sort(),
    ["send-day1-settled", "send-day2-codex", "send-day2-failed", "send-day3-failed", "send-day3-old-page"],
  );
  assert.deepEqual(tail.pending.map((s) => s.id), ["send-live-tail"]);
  assert.equal(tail.rows.some((r) => ["send-day2-codex", "send-day2-failed", "send-day3-failed", "send-day3-old-page"].includes(r.id)), false);
  assert.equal(tail.rows.at(-1)?.id, "send-live-tail");

  // 2. Backfilling yesterday's page loads `claude-prev` -> exact durable boundary reconciles `send-day3-old-page`,
  //    and `send-day3-failed` leaves outside to sit at its own chronological slot in yesterday's page.
  const backfilled = reduceTranscript(state, {
    kind: "backfill",
    authority: currentAuthority,
    range: { start: 0, end: 500_000 },
    rows: [
      msg("claude-prev", "assistant", "earlier reply", day3Old - 5_000),
      msg("claude-u-old", "user", "run unit tests", day3Old + 1_500),
      msg("claude-a-old", "assistant", "tests passed", day3Old + 4_000),
    ],
  }).state;
  const afterBackfill = projectTranscript(backfilled, sends);
  assert.equal(afterBackfill.echoes.get("send-day3-old-page")?.timestampMs, day3Old + 1_500);
  assert.equal(afterBackfill.pending.some((send) => send.id === "send-day3-old-page"), false);
  assert.equal(afterBackfill.outside.has("send-day3-failed"), false);
  assert.equal(afterBackfill.pending.some((send) => send.id === "send-day3-failed"), true);
  assert.equal(afterBackfill.rows.indexOf(afterBackfill.rows.find((r) => r.id === "send-day3-failed")!) < afterBackfill.rows.findIndex((r) => r.id === "today-u1"), true);
  assert.equal(afterBackfill.outside.has("send-day2-codex"), true);
  assert.equal(afterBackfill.outside.has("send-day2-failed"), true);

  // 3. Loading deferred archived epoch with proven session ownership & durable `codex-prev` boundary reconciles `send-day2-codex`,
  //    and `assignArchivedPendingSends` surfaces `send-day2-failed` only inside its own loaded epoch.
  const codexArchivedPage: NormalizedChatMessage[] = [
    msg("provider-session:1:0011223344556677:codex-prev", "assistant", "prior codex reply", day2 - 2_000, { sourceSessionId: "codex-epoch-2" }),
    msg("provider-session:1:0011223344556677:codex-u1", "user", "check codex diff", day2 + 900, { sourceSessionId: "codex-epoch-2" }),
    msg("provider-session:1:0011223344556677:codex-a1", "assistant", "diff looks good", day2 + 3_000, { sourceSessionId: "codex-epoch-2" }),
  ];
  const archivedEchoes = reconcileArchivedSends(sends, codexArchivedPage, afterBackfill.echoes);
  assert.equal(archivedEchoes.get("send-day2-codex")?.timestampMs, day2 + 900);
  assert.equal(archivedEchoes.has("send-day2-failed"), false);
  assert.equal(archivedEchoes.has("send-live-tail"), false);
  const allEchoes = new Map([...afterBackfill.echoes, ...archivedEchoes]);
  const codexAssigned = assignArchivedPendingSends(
    sends,
    [{ key: "codex-gap", rows: codexArchivedPage }],
    afterBackfill.outside,
    allEchoes,
  );
  assert.deepEqual((codexAssigned.get("codex-gap") ?? []).map((p) => p.send.id), ["send-day2-failed"]);
});

test("P1-1: never fabricates delivery from timestamps when an uncertain send's boundary is evicted, backward, intervened, or fuzzy", () => {
  const sentAt = BASE_MS;
  const evictedUncertain: ChatSend = {
    id: "unc-evicted",
    content: "yes",
    sentAtMs: sentAt,
    uncertain: true,
    echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "old-launch", lastRowId: "evicted-row" },
  };

  // User typed "yes" directly in the terminal 5 minutes later in the same session: MUST NOT fabricate delivery!
  const fiveMinLater = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [msg("terminal-yes", "user", "yes", sentAt + 5 * 60 * 1000)],
  }).state;
  const noBoundary = projectTranscript(fiveMinLater, [evictedUncertain]);
  assert.equal(noBoundary.echoes.size, 0, "evicted boundary + old launch must never upgrade from timestamp alone");
  assert.deepEqual(noBoundary.pending.map((s) => s.id), ["unc-evicted"]);

  // Row 1 second BEFORE the send (even with a loaded boundary): MUST NOT match!
  const loadedBoundary: ChatSend = {
    ...evictedUncertain,
    id: "unc-loaded",
    echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "old-launch", lastRowId: "prev-a" },
  };
  const oneSecBefore = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("prev-a", "assistant", "prior", sentAt - 5_000),
      msg("earlier-yes", "user", "yes", sentAt - 1_000),
    ],
  }).state;
  assert.equal(projectTranscript(oneSecBefore, [loadedBoundary]).echoes.size, 0, "row before sentAtMs must not match");

  // Intervening user turn between boundary and a later "yes": MUST NOT match!
  const intervened = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("prev-a", "assistant", "prior", sentAt - 5_000),
      msg("other-u", "user", "different prompt", sentAt + 500),
      msg("other-a", "assistant", "reply", sentAt + 1_000),
      msg("later-yes", "user", "yes", sentAt + 5 * 60 * 1000),
    ],
  }).state;
  assert.equal(projectTranscript(intervened, [loadedBoundary]).echoes.size, 0, "intervening user turn invalidates untokened boundary match");

  // Fuzzy/coverage text after boundary: MUST NOT match!
  const fuzzy = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("prev-a", "assistant", "prior", sentAt - 5_000),
      msg("fuzzy-yes", "user", "yes please do that", sentAt + 500),
    ],
  }).state;
  assert.equal(projectTranscript(fuzzy, [loadedBoundary]).echoes.size, 0, "fuzzy/coverage text must not upgrade uncertain send");

  // Archived reconciliation also refuses timestamp-only match without exact identity or loaded boundary.
  const archivedTerminalYes = [msg("provider-session:1:0011223344556677:t1", "user", "yes", sentAt + 5 * 60 * 1000)];
  assert.equal(reconcileArchivedSends([evictedUncertain], archivedTerminalYes).size, 0);
});

test("P1-2: archived and live reconciliation reserve rows owned by existing echoes/claims so an earlier unconfirmed send cannot steal a later delivered send's row", () => {
  const sentB = BASE_MS;
  const sentA = BASE_MS + 60_000;
  const echoATime = sentA + 500;

  // B is an earlier uncertain "yes" that never arrived; A is a later delivered "yes" whose echo is persisted.
  const sendB: ChatSend = {
    id: "send-B",
    content: "yes",
    sentAtMs: sentB,
    uncertain: true,
    echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "old-launch", lastRowId: "prev-a" },
  };
  const sendA: ChatSend = {
    id: "send-A",
    content: "yes",
    sentAtMs: sentA,
    delivered: true,
    echo: { content: "yes", timestampMs: echoATime },
    echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "old-launch", lastRowId: "prev-a" },
  };

  // Archived epoch loads A's row: A's persisted echo MUST reserve `row-A`, so B CANNOT steal it!
  const archivedRows: NormalizedChatMessage[] = [
    msg("provider-session:1:0011223344556677:prev-a", "assistant", "prior", sentB - 5_000, { sourceSessionId: "codex-epoch-2" }),
    msg("provider-session:1:0011223344556677:row-A", "user", "yes", echoATime, { sourceSessionId: "codex-epoch-2" }),
  ];
  const archivedEchoes = reconcileArchivedSends([sendB, sendA], archivedRows);
  assert.equal(archivedEchoes.has("send-B"), false, "earlier uncertain send B must never steal delivered send A's archived row");
  assert.equal(archivedEchoes.size, 0);

  // Same invariant in live reconcileSends when A's persisted echo has an evicted boundary or old launch nonce:
  const liveB: ChatSend = {
    ...sendB,
    echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "old-launch", lastRowId: "prev-a" },
  };
  const liveA: ChatSend = {
    ...sendA,
    echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "older-launch", lastRowId: "evicted" },
  };
  const liveState = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("prev-a", "assistant", "prior", sentB - 5_000),
      msg("row-A", "user", "yes", echoATime),
    ],
  }).state;
  const liveProjection = projectTranscript(liveState, [liveB, liveA]);
  assert.equal(liveProjection.echoes.has("send-A"), true, "delivered send A keeps ownership of row-A");
  assert.equal(liveProjection.echoes.has("send-B"), false, "uncertain send B must never confirm from row-A");
  assert.deepEqual(liveProjection.pending.map((s) => s.id), ["send-B"]);
});

test("P1-4: archived boundary matching rejects cross-epoch candidates, cross-visit candidates, and unknown ownership", () => {
  const sentAt = BASE_MS;
  const uncertainEpochA: ChatSend = {
    id: "unc-epoch-a",
    content: "yes",
    sentAtMs: sentAt,
    uncertain: true,
    echoBoundary: { sourceSessionId: "epoch-A", sessionBindingNonce: "launch-a", lastRowId: "a-last" },
  };

  // Scenario 1: archived epoch A ends with assistant row a-last; uncertain "yes" never arrived.
  // After a harness switch, the user types "yes" in archived epoch B. Combined archivedRows must NOT match b-yes.
  const twoEpochs: NormalizedChatMessage[] = [
    msg("provider-session:0:aaaaaaaaaaaaaaaa:a-last", "assistant", "epoch A final reply", sentAt - 5_000, { sourceSessionId: "epoch-A" }),
    msg("provider-session:1:bbbbbbbbbbbbbbbb:b-yes", "user", "yes", sentAt + 60_000, { sourceSessionId: "epoch-B" }),
    msg("provider-session:1:bbbbbbbbbbbbbbbb:b-reply", "assistant", "epoch B reply", sentAt + 62_000, { sourceSessionId: "epoch-B" }),
  ];
  assert.equal(
    reconcileArchivedSends([uncertainEpochA], twoEpochs).size,
    0,
    "uncertain send anchored at epoch A's a-last must never confirm from epoch B's b-yes",
  );

  // Scenario 2: same native session id revisited in two distinct archive epochs (different archive keys/visits):
  // candidate from visit 2 must NEVER confirm a send anchored at visit 1's a-last.
  const twoVisitsSameSession: NormalizedChatMessage[] = [
    msg("provider-session:0:aaaaaaaaaaaaaaaa:a-last", "assistant", "visit 1 final reply", sentAt - 5_000, { sourceSessionId: "epoch-A" }),
    msg("provider-session:1:bbbbbbbbbbbbbbbb:b-yes", "user", "yes", sentAt + 60_000, { sourceSessionId: "epoch-A" }),
  ];
  assert.equal(
    reconcileArchivedSends([uncertainEpochA], twoVisitsSameSession).size,
    0,
    "candidate from a later archive visit must never confirm a send anchored in an earlier visit",
  );

  // Scenario 3: two keyed archived epochs without sourceSessionId (exact pre-fix wire shape):
  // epoch A's a-last + epoch B's b-yes must NEVER cross-epoch confirm when ownership is absent.
  const twoKeyedEpochsUnstamped: NormalizedChatMessage[] = [
    msg("provider-session:0:aaaaaaaaaaaaaaaa:a-last", "assistant", "epoch A final reply", sentAt - 5_000),
    msg("provider-session:1:bbbbbbbbbbbbbbbb:b-yes", "user", "yes", sentAt + 60_000),
  ];
  assert.equal(
    reconcileArchivedSends([uncertainEpochA], twoKeyedEpochsUnstamped).size,
    0,
    "keyed archived rows from two epochs without proven session ownership must never cross-epoch confirm",
  );

  // Scenario 4: keyed archived rows within the same archive key lacking sourceSessionId (unknown ownership) stay uncertain.
  const unknownOwnership: NormalizedChatMessage[] = [
    msg("provider-session:0:aaaaaaaaaaaaaaaa:a-last", "assistant", "unproven owner", sentAt - 5_000),
    msg("provider-session:0:aaaaaaaaaaaaaaaa:a-yes", "user", "yes", sentAt + 500),
  ];
  assert.equal(
    reconcileArchivedSends([uncertainEpochA], unknownOwnership).size,
    0,
    "keyed archived rows with unknown session ownership must never upgrade delivery",
  );
});

test("P1-5: same-launch and boundary-less uncertain sends never use fuzzy/coverage matching or skip intervening user turns", () => {
  const sentAt = BASE_MS;

  // Scenario 1: same-launch uncertain "yes" anchored at `prior` (e.g. frontend reload without daemon restart);
  // user later types "yes please do that" directly in the terminal. Coverage/fuzzy match MUST NOT confirm it.
  const sameLaunchUncertain: ChatSend = {
    id: "unc-same-launch",
    content: "yes",
    sentAtMs: sentAt,
    uncertain: true,
    echoBoundary: { sourceSessionId: currentAuthority.sourceSessionId, sessionBindingNonce: currentAuthority.sessionBindingNonce, lastRowId: "prior" },
  };
  const sameLaunchFuzzy = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("prior", "assistant", "prior reply", sentAt - 5_000),
      msg("terminal-user", "user", "yes please do that", sentAt + 500),
    ],
  }).state;
  const fuzzyResult = projectTranscript(sameLaunchFuzzy, [sameLaunchUncertain]);
  assert.equal(fuzzyResult.echoes.size, 0, "same-launch uncertain send must never confirm via coverage/fuzzy match");
  assert.deepEqual(fuzzyResult.pending.map((s) => s.id), ["unc-same-launch"]);

  // Scenario 2: same-launch uncertain "yes" anchored at `prior`, with an intervening unrelated user turn before terminal "yes":
  const sameLaunchIntervened = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("prior", "assistant", "prior reply", sentAt - 5_000),
      msg("other-u", "user", "different prompt", sentAt + 500),
      msg("other-a", "assistant", "reply", sentAt + 1_000),
      msg("terminal-yes", "user", "yes", sentAt + 60_000),
    ],
  }).state;
  assert.equal(
    projectTranscript(sameLaunchIntervened, [sameLaunchUncertain]).echoes.size,
    0,
    "same-launch uncertain send must never skip an intervening user turn",
  );

  // Scenario 3: boundary-less restored uncertain "yes" (no echoBoundary, no hostSendId/matchedRow/correlationId)
  // must stay uncertain against both fuzzy and exact-text terminal rows.
  const boundaryLessUncertain: ChatSend = {
    id: "unc-no-boundary",
    content: "yes",
    sentAtMs: sentAt,
    uncertain: true,
  };
  const exactTerminalYes = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("prior", "assistant", "prior reply", sentAt - 5_000),
      msg("terminal-yes", "user", "yes", sentAt + 500),
    ],
  }).state;
  assert.equal(
    projectTranscript(sameLaunchFuzzy, [boundaryLessUncertain]).echoes.size,
    0,
    "boundary-less uncertain send must never confirm via coverage/fuzzy match",
  );
  assert.equal(
    projectTranscript(exactTerminalYes, [boundaryLessUncertain]).echoes.size,
    0,
    "boundary-less uncertain send without exact token/row identity must stay uncertain",
  );
});

test("P2: a previously reconciled same-launch sibling never blocks a later queued sibling's exact echo across renders", () => {
  const sentAt = BASE_MS;
  const sharedBoundary = {
    sourceSessionId: currentAuthority.sourceSessionId,
    sessionBindingNonce: currentAuthority.sessionBindingNonce,
    lastRowId: "prior",
    endOffset: 500,
  };
  const sendA: ChatSend = {
    id: "send-A",
    content: "first",
    sentAtMs: sentAt,
    uncertain: true,
    echoBoundary: sharedBoundary,
  };
  const sendB: ChatSend = {
    id: "send-B",
    content: "second",
    sentAtMs: sentAt + 1_000,
    uncertain: true,
    echoBoundary: sharedBoundary,
  };

  // Stage 1: only row-A arrives; A reconciles while B stays pending/uncertain.
  const stage1State = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 550 },
    rows: [
      msg("prior", "assistant", "prior reply", sentAt - 5_000),
      msg("row-A", "user", "first", sentAt + 500),
    ],
  }).state;
  const stage1 = projectTranscript(stage1State, [sendA, sendB]);
  const echoA = stage1.echoes.get("send-A");
  assert.ok(echoA, "stage 1 must reconcile send A to row-A");
  assert.deepEqual(stage1.pending.map((s) => s.id), ["send-B"]);

  // Stage 2: A now carries its persisted echo from Stage 1 (reserved in Pass 1), and row-B arrives consecutively.
  const persistedA: ChatSend = { ...sendA, delivered: true, echo: echoA };
  const stage2State = reduceTranscript(stage1State, {
    kind: "delta",
    authority: currentAuthority,
    range: { start: 550, end: 600 },
    rows: [msg("row-B", "user", "second", sentAt + 1_500)],
  }).state;
  const stage2 = projectTranscript(stage2State, [persistedA, sendB]);
  assert.equal(stage2.echoes.get("send-A")?.timestampMs, sentAt + 500);
  assert.equal(stage2.echoes.get("send-B")?.timestampMs, sentAt + 1_500, "stage 2 must reconcile send B to consecutive row-B");
  assert.deepEqual(stage2.pending, []);

  // Same-launch sibling with an exact ledger matchedRow on A and evicted lastRowId (offset-only) on B:
  const matchedA: ChatSend = {
    ...sendA,
    delivered: true,
    echoBoundary: { ...sharedBoundary, lastRowId: "evicted-prior" },
    matchedRow: {
      source: {
        source_session_id: currentAuthority.sourceSessionId,
        record: { kind: "structured", thread_id: currentAuthority.sourceSessionId, item_id: "row-A" },
      },
      ordinal: 1,
    },
  };
  const evictedB: ChatSend = {
    ...sendB,
    echoBoundary: { ...sharedBoundary, lastRowId: "evicted-prior" },
  };
  const offsetOnlyState = reduceTranscript(
    reduceTranscript(createTranscriptState(), {
      kind: "snapshot",
      authority: currentAuthority,
      range: { start: 500, end: 550 },
      rows: [msg("row-A", "user", "first", sentAt + 500)],
    }).state,
    {
      kind: "delta",
      authority: currentAuthority,
      range: { start: 550, end: 600 },
      rows: [msg("row-B", "user", "second", sentAt + 1_500)],
    },
  ).state;
  const offsetResult = projectTranscript(offsetOnlyState, [matchedA, evictedB]);
  assert.equal(offsetResult.echoes.get("send-A")?.timestampMs, sentAt + 500);
  assert.equal(offsetResult.echoes.get("send-B")?.timestampMs, sentAt + 1_500, "offset matcher must skip Pass-1 same-launch sibling row-A");
  assert.deepEqual(offsetResult.pending, []);

  // Assistant-boundary guard: an intervening assistant reply between row-A and row-B blocks B.
  const withAssistantBetween = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 700 },
    rows: [
      msg("prior", "assistant", "prior reply", sentAt - 5_000),
      msg("row-A", "user", "first", sentAt + 500),
      msg("reply-A", "assistant", "answer to first", sentAt + 800),
      msg("row-B", "user", "second", sentAt + 1_500),
    ],
  }).state;
  const blockedByAssistant = projectTranscript(withAssistantBetween, [persistedA, sendB]);
  assert.equal(blockedByAssistant.echoes.has("send-B"), false, "assistant row between sibling rows must stop consecutive skip");
  assert.deepEqual(blockedByAssistant.pending.map((s) => s.id), ["send-B"]);

  // Distinct-row ownership guard: identical "yes" sends still cannot share a single row-A.
  const yesA: ChatSend = { ...persistedA, content: "yes", echo: { content: "yes", timestampMs: sentAt + 500 } };
  const yesB: ChatSend = { ...sendB, content: "yes" };
  const singleYes = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 550 },
    rows: [
      msg("prior", "assistant", "prior reply", sentAt - 5_000),
      msg("row-A", "user", "yes", sentAt + 500),
    ],
  }).state;
  const singleYesResult = projectTranscript(singleYes, [yesA, yesB]);
  assert.equal(singleYesResult.echoes.has("send-A"), true);
  assert.equal(singleYesResult.echoes.has("send-B"), false, "distinct-row ownership prevents B from stealing A's row");
  assert.deepEqual(singleYesResult.pending.map((s) => s.id), ["send-B"]);
});

test("38 old unresolved sends (30 agent + 8 owner) stay outside the tail while fresh failed and really queued sends stay at the tail", () => {
  const today = BASE_MS;
  const tailState = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 800_000, end: 900_000 },
    rows: [
      msg("live-u1", "user", "latest question 1", today),
      msg("live-a1", "assistant", "latest answer 1", today + 2_000),
      msg("live-u2", "user", "latest question 2", today + 5_000),
      msg("live-a2", "assistant", "latest answer 2", today + 7_000),
    ],
  }).state;

  // 30 old unconfirmed agent sends across 3 weeks (mix of boundary-less routed uncertain and host-doubted unconfirmed).
  const oldAgentSends: ChatSend[] = Array.from({ length: 30 }, (_, index) => {
    const sentAtMs = today - (21 - Math.floor(index / 2)) * DAY_MS - index * 60_000;
    const hostDoubted = index % 3 === 0;
    return {
      id: `old-agent-${index}`,
      correlationId: `old-agent-${index}`,
      content: `<domios from="tab" label="Worker${index}">old routed update ${index}</domios>`,
      sentAtMs,
      flowAtMs: sentAtMs,
      routed: true,
      hostTimed: true,
      uncertain: !hostDoubted,
      unconfirmed: hostDoubted,
      ...(index % 4 === 0 ? {
        echoBoundary: { sourceSessionId: `earlier-epoch-${index % 3}`, sessionBindingNonce: `old-nonce-${index}`, lastRowId: `old-row-${index}` },
      } : {}),
    };
  });

  // 8 old owner sends across several earlier sessions and days (mix of failed, uncertain, and host-doubted).
  const oldOwnerSends: ChatSend[] = Array.from({ length: 8 }, (_, index) => {
    const sentAtMs = today - (10 - index) * DAY_MS;
    const isEarlierSession = index < 4;
    const session = isEarlierSession ? `earlier-owner-session-${index % 2}` : currentAuthority.sourceSessionId;
    const kind = index % 3;
    return {
      id: `old-owner-${index}`,
      correlationId: `old-owner-${index}`,
      content: `old owner message ${index}`,
      sentAtMs,
      flowAtMs: sentAtMs,
      ...(kind === 0 ? { echoEligible: false } : kind === 1 ? { uncertain: true } : { unconfirmed: true }),
      echoBoundary: { sourceSessionId: session, sessionBindingNonce: `old-launch-${index}`, lastRowId: `old-owner-prev-${index}`, endOffset: 10_000 * (index + 1) },
    };
  });

  // 1 fresh failed owner send + 3 really queued (held) owner sends at the tail.
  const freshFailed: ChatSend = {
    id: "fresh-failed-owner",
    correlationId: "fresh-failed-owner",
    content: "just failed now",
    sentAtMs: today + 10_000,
    flowAtMs: today + 10_000,
    echoEligible: false,
    echoBoundary: { sourceSessionId: currentAuthority.sourceSessionId, sessionBindingNonce: currentAuthority.sessionBindingNonce, lastRowId: "live-a2", endOffset: 900_000 },
  };
  const queuedSends: ChatSend[] = Array.from({ length: 3 }, (_, index) => ({
    id: `queued-${index}`,
    correlationId: `queued-${index}`,
    content: `queued follow up ${index}`,
    sentAtMs: today + 11_000 + index * 1_000,
    flowAtMs: today + 11_000 + index * 1_000,
    neverWritten: true,
    held: true,
    echoBoundary: { sourceSessionId: currentAuthority.sourceSessionId, sessionBindingNonce: currentAuthority.sessionBindingNonce, lastRowId: "live-a2", endOffset: 900_000 },
  }));

  const projection = projectTranscript(tailState, [...oldAgentSends, ...oldOwnerSends, freshFailed, ...queuedSends]);
  const oldIds = [...oldAgentSends, ...oldOwnerSends].map((s) => s.id);
  for (const id of oldIds) {
    assert.equal(projection.outside.has(id), true, `${id} must be outside the tail window`);
    assert.equal(projection.echoes.has(id), false, `hiding ${id} must not confirm delivery`);
  }
  assert.deepEqual(
    projection.pending.map((s) => s.id),
    ["fresh-failed-owner", "queued-0", "queued-1", "queued-2"],
  );
  assert.deepEqual(
    projection.rows.map((r) => r.id),
    ["live-u1", "live-a1", "live-u2", "live-a2", "fresh-failed-owner", "queued-0", "queued-1", "queued-2"],
  );
});

test("client clock 10 minutes behind with a short window (including after reload/cache eviction) stays visible, while a 3-week-old time-only send is hidden", () => {
  const hostNow = BASE_MS;
  const clientBehind = hostNow - 10 * 60 * 1000;
  // Short window after Compact / resume / reload: only recent host-timed rows are loaded (start offset > 0).
  const shortWindow = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 200_000, end: 210_000 },
    rows: [
      msg("cmp-1", "assistant", "post-compact reply", hostNow),
    ],
  }).state;
  const untimedShortWindow = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { unit: "items", start: 50, end: 51 },
    rows: [
      { id: "untimed-1", type: "assistant", content: "post-resume reply", seq: 50 },
    ],
  }).state;

  // 1. Fresh uncertain send with client clock 10 min behind and boundary row folded/evicted (no endOffset, no echo/matchedRow).
  const freshUncertain: ChatSend = {
    id: "fresh-uncertain-skewed",
    correlationId: "fresh-uncertain-skewed",
    content: "just sent while clock behind",
    sentAtMs: clientBehind,
    flowAtMs: clientBehind,
    uncertain: true,
    echoBoundary: { sourceSessionId: currentAuthority.sourceSessionId, sessionBindingNonce: currentAuthority.sessionBindingNonce, lastRowId: "folded-row" },
  };
  // 2. Failed seconds before a reload / cache eviction / second browser window: prior launch nonce, no boundary row or offset, clock 10 min behind.
  const failedBeforeReload: ChatSend = {
    id: "failed-before-reload",
    correlationId: "failed-before-reload",
    content: "failed seconds before reload",
    sentAtMs: clientBehind,
    flowAtMs: clientBehind,
    echoEligible: false,
    echoBoundary: { sourceSessionId: currentAuthority.sourceSessionId, sessionBindingNonce: "prior-launch-before-reload", lastRowId: null },
  };
  // 3. Fresh failed send with no boundary at all (and client clock 10 min behind).
  const failedNoBoundary: ChatSend = {
    id: "failed-no-boundary",
    correlationId: "failed-no-boundary",
    content: "failed with no boundary",
    sentAtMs: clientBehind,
    flowAtMs: clientBehind,
    echoEligible: false,
  };
  // 4. Three-week-old send with client time only (no boundary, no session, no offset, no hostTimed): exceeds 24h clock-skew bound -> hidden!
  const threeWeeksOldTimeOnly: ChatSend = {
    id: "three-weeks-old-time-only",
    correlationId: "three-weeks-old-time-only",
    content: "ancient failed send",
    sentAtMs: hostNow - 21 * DAY_MS,
    flowAtMs: hostNow - 21 * DAY_MS,
    echoEligible: false,
  };

  const timedResult = projectTranscript(shortWindow, [freshUncertain, failedBeforeReload, failedNoBoundary, threeWeeksOldTimeOnly]);
  assert.deepEqual([...timedResult.outside], ["three-weeks-old-time-only"], "only the >24h old send is proven outside by client time");
  assert.deepEqual(
    timedResult.pending.map((s) => s.id),
    ["fresh-uncertain-skewed", "failed-before-reload", "failed-no-boundary"],
  );
  for (const id of ["fresh-uncertain-skewed", "failed-before-reload", "failed-no-boundary"]) {
    assert.equal(timedResult.rows.some((r) => r.id === id), true, `${id} must stay visible`);
  }
  assert.equal(timedResult.rows.some((r) => r.id === "three-weeks-old-time-only"), false);

  // On an untimed partial window, unresolved sends without offset/foreign-session proof never vanish.
  const untimedResult = projectTranscript(untimedShortWindow, [freshUncertain, failedBeforeReload, failedNoBoundary]);
  assert.deepEqual([...untimedResult.outside], []);
  assert.deepEqual(
    untimedResult.pending.map((s) => s.id),
    ["fresh-uncertain-skewed", "failed-before-reload", "failed-no-boundary"],
  );
});

test("two loaded visits of one session place an unresolved send once in the owning visit, also after eviction and reload", () => {
  const day1 = BASE_MS - 3 * DAY_MS;
  const day2 = BASE_MS - DAY_MS;
  const visit1Rows: NormalizedChatMessage[] = [
    msg("provider-session:0:aaaaaaaaaaaaaaaa:v1-u0", "user", "visit 1 start", day1, { sourceSessionId: "revisited-session" }),
    msg("provider-session:0:aaaaaaaaaaaaaaaa:v1-a0", "assistant", "visit 1 reply", day1 + 2_000, { sourceSessionId: "revisited-session" }),
    msg("provider-session:0:aaaaaaaaaaaaaaaa:v1-u1", "user", "visit 1 end", day1 + 10_000, { sourceSessionId: "revisited-session" }),
  ];
  const visit2Rows: NormalizedChatMessage[] = [
    msg("provider-session:1:bbbbbbbbbbbbbbbb:v2-u0", "user", "visit 2 start", day2, { sourceSessionId: "revisited-session" }),
    msg("provider-session:1:bbbbbbbbbbbbbbbb:v2-a0", "assistant", "visit 2 reply", day2 + 2_000, { sourceSessionId: "revisited-session" }),
    msg("provider-session:1:bbbbbbbbbbbbbbbb:v2-u1", "user", "visit 2 end", day2 + 10_000, { sourceSessionId: "revisited-session" }),
  ];

  const failedInVisit1: ChatSend = {
    id: "failed-v1",
    correlationId: "failed-v1",
    content: "failed during visit 1",
    sentAtMs: day1 + 5_000,
    flowAtMs: day1 + 5_000,
    echoEligible: false,
    echoBoundary: { sourceSessionId: "revisited-session", sessionBindingNonce: "launch-v1", lastRowId: "v1-a0" },
  };
  const failedInVisit2: ChatSend = {
    id: "failed-v2",
    correlationId: "failed-v2",
    content: "failed during visit 2",
    sentAtMs: day2 + 5_000,
    flowAtMs: day2 + 5_000,
    echoEligible: false,
    echoBoundary: { sourceSessionId: "revisited-session", sessionBindingNonce: "launch-v2", lastRowId: "v2-a0" },
  };
  const outside = new Set(["failed-v1", "failed-v2"]);
  const emptyEchoes = new Map();

  // 1. Only visit 1 loaded: failed-v2 MUST NOT appear in visit 1 (upper bound enforced!).
  const onlyV1 = assignArchivedPendingSends([failedInVisit1, failedInVisit2], [{ key: "g1", rows: visit1Rows }], outside, emptyEchoes);
  assert.deepEqual((onlyV1.get("g1") ?? []).map((p) => p.send.id), ["failed-v1"]);

  // 2. Only visit 2 loaded: failed-v1 MUST NOT appear in visit 2 (lower bound enforced!).
  const onlyV2 = assignArchivedPendingSends([failedInVisit1, failedInVisit2], [{ key: "g2", rows: visit2Rows }], outside, emptyEchoes);
  assert.deepEqual((onlyV2.get("g2") ?? []).map((p) => p.send.id), ["failed-v2"]);

  // 3. Both visits loaded in two separate slices: each send appears ONCE in its owning slice, never duplicated!
  const twoSlices = assignArchivedPendingSends(
    [failedInVisit1, failedInVisit2],
    [{ key: "g1", rows: visit1Rows }, { key: "g2", rows: visit2Rows }],
    outside,
    emptyEchoes,
  );
  assert.deepEqual((twoSlices.get("g1") ?? []).map((p) => p.send.id), ["failed-v1"]);
  assert.deepEqual((twoSlices.get("g2") ?? []).map((p) => p.send.id), ["failed-v2"]);

  // 4. Both visits loaded inside one concatenated slice: each send targets strictly its own visit range [visitStart, visitEnd).
  const oneSlice = assignArchivedPendingSends(
    [failedInVisit1, failedInVisit2],
    [{ key: "combined", rows: [...visit1Rows, ...visit2Rows] }],
    outside,
    emptyEchoes,
  );
  assert.deepEqual(
    (oneSlice.get("combined") ?? []).map((p) => ({ id: p.send.id, start: p.visitStart, end: p.visitEnd })),
    [{ id: "failed-v1", start: 0, end: 3 }, { id: "failed-v2", start: 3, end: 6 }],
  );

  // 5. After eviction and reload (lastRowId evicted): interval still puts each send ONCE in its own visit!
  const evictedV1: ChatSend = { ...failedInVisit1, echoBoundary: { sourceSessionId: "revisited-session", sessionBindingNonce: "launch-v1", lastRowId: "evicted-v1-row" } };
  const evictedV2: ChatSend = { ...failedInVisit2, echoBoundary: { sourceSessionId: "revisited-session", sessionBindingNonce: "launch-v2", lastRowId: "evicted-v2-row" } };
  const afterReloadTwoSlices = assignArchivedPendingSends(
    [evictedV1, evictedV2],
    [{ key: "g1", rows: visit1Rows }, { key: "g2", rows: visit2Rows }],
    outside,
    emptyEchoes,
  );
  assert.deepEqual((afterReloadTwoSlices.get("g1") ?? []).map((p) => p.send.id), ["failed-v1"]);
  assert.deepEqual((afterReloadTwoSlices.get("g2") ?? []).map((p) => p.send.id), ["failed-v2"]);
  const afterReloadOnlyV1 = assignArchivedPendingSends(
    [evictedV1, evictedV2],
    [{ key: "g1", rows: visit1Rows }],
    outside,
    emptyEchoes,
  );
  assert.deepEqual((afterReloadOnlyV1.get("g1") ?? []).map((p) => p.send.id), ["failed-v1"]);
});

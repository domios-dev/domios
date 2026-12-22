import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileArchivedSends, type ChatSend } from "./sendOrder";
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

test("retained user bubbles from unloaded epochs and older pages never form a user-only stretch on today's tail", () => {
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
    // Epoch 1 (acp) unconfirmed bubble from 3 days ago.
    {
      id: "send-day1-acp",
      correlationId: "send-day1-acp",
      content: "deploy staging",
      sentAtMs: day1,
      uncertain: true,
      echoBoundary: { sourceSessionId: "acp-epoch-1", sessionBindingNonce: "launch-day1", lastRowId: "acp-0", endOffset: 200 },
    },
    // Epoch 2 (codex) unconfirmed bubble from 2 days ago.
    {
      id: "send-day2-codex",
      correlationId: "send-day2-codex",
      content: "check codex diff",
      sentAtMs: day2,
      uncertain: true,
      echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "launch-day2", lastRowId: "codex-0", endOffset: 500 },
    },
    // Epoch 3 (current claude session) older unloaded page from yesterday, unconfirmed after restart.
    {
      id: "send-day3-old-page",
      correlationId: "send-day3-old-page",
      content: "run unit tests",
      sentAtMs: day3Old,
      uncertain: true,
      echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "launch-day3", lastRowId: "claude-prev", endOffset: 10_000 },
    },
    // Legacy session-less unconfirmed bubble from days ago.
    {
      id: "send-legacy-no-boundary",
      content: "legacy ask",
      sentAtMs: day1 + 5_000,
      uncertain: true,
    },
    // Failed send from yesterday's unloaded page.
    {
      id: "send-day3-failed",
      content: "failed yesterday",
      sentAtMs: day3Old + 5_000,
      echoEligible: false,
      echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "launch-day3", lastRowId: "claude-prev", endOffset: 12_000 },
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

  // 1. On initial tail load: ZERO old retained bubbles appear; only today's transcript + live tail send render.
  const tail = projectTranscript(state, sends);
  assert.deepEqual(
    tail.rows.map((row) => row.id),
    [archivedGap.id, "today-u1", "today-a1", "today-u2", "today-a2", "send-live-tail"],
  );
  assert.deepEqual(tail.pending.map((send) => send.id), ["send-live-tail"]);
  assert.deepEqual(
    [...tail.outside].sort(),
    ["send-day1-acp", "send-day2-codex", "send-day3-failed", "send-day3-old-page", "send-legacy-no-boundary"],
  );

  // 2. Backfilling yesterday's page of current epoch reconciles the old unconfirmed send across nonce change.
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
  assert.equal(afterBackfill.echoes.has("send-day3-old-page"), true, "old unconfirmed bubble reconciles when its page loads");
  assert.equal(afterBackfill.echoes.get("send-day3-old-page")?.timestampMs, day3Old + 1_500);
  assert.equal(afterBackfill.pending.some((send) => send.id === "send-day3-old-page"), false);
  // Archived epochs' bubbles still stay outside while those epochs are unloaded.
  assert.equal(afterBackfill.outside.has("send-day1-acp"), true);
  assert.equal(afterBackfill.outside.has("send-day2-codex"), true);
  assert.equal(afterBackfill.outside.has("send-legacy-no-boundary"), true);

  // 3. Loading deferred archived epoch pages reconciles archived unconfirmed bubbles without cross-matching.
  const codexArchivedPage: NormalizedChatMessage[] = [
    msg("provider-session:1:0011223344556677:codex-u1", "user", "check codex diff", day2 + 900),
    msg("provider-session:1:0011223344556677:codex-a1", "assistant", "diff looks good", day2 + 3_000),
  ];
  const acpArchivedPage: NormalizedChatMessage[] = [
    msg("provider-session:0:ffeeddccbbaa9988:acp-u1", "user", "deploy staging", day1 + 1_200, {
      sourceRecord: { kind: "structured", thread_id: "acp-epoch-1", item_id: "acp-u1" },
    }),
    msg("provider-session:0:ffeeddccbbaa9988:acp-a1", "assistant", "deployed", day1 + 4_000),
  ];
  const archivedEchoes = reconcileArchivedSends(sends, [...acpArchivedPage, ...codexArchivedPage], afterBackfill.echoes);
  assert.equal(archivedEchoes.get("send-day2-codex")?.timestampMs, day2 + 900);
  assert.equal(archivedEchoes.get("send-day1-acp")?.timestampMs, day1 + 1_200);
  assert.equal(archivedEchoes.has("send-day3-failed"), false);
  assert.equal(archivedEchoes.has("send-live-tail"), false);
});

test("uncertain reconciliation respects session identity and timestamp bounds", () => {
  const sentAt = BASE_MS;
  const oldUncertain: ChatSend = {
    id: "unc-1",
    content: "yes",
    sentAtMs: sentAt,
    uncertain: true,
    echoBoundary: { sourceSessionId: "claude-epoch-3", sessionBindingNonce: "old-launch", lastRowId: "evicted-row" },
  };
  // Pre-send identical row and much-later identical row must NOT falsely reconcile.
  const state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: currentAuthority,
    range: { start: 0, end: 1_000 },
    rows: [
      msg("before", "user", "yes", sentAt - 30_000),
      msg("much-later", "user", "yes", sentAt + 2 * 60 * 60 * 1000),
    ],
  }).state;
  const miss = projectTranscript(state, [oldUncertain]);
  assert.equal(miss.echoes.size, 0);
  assert.deepEqual(miss.pending.map((send) => send.id), ["unc-1"]);

  // Exact-window row reconciles cleanly.
  const hitState = reduceTranscript(state, {
    kind: "delta",
    authority: currentAuthority,
    range: null,
    rows: [msg("real-echo", "user", "yes", sentAt + 1_500)],
  }).state;
  const hit = projectTranscript(hitState, [oldUncertain]);
  assert.equal(hit.echoes.get("unc-1")?.timestampMs, sentAt + 1_500);
  assert.deepEqual(hit.pending, []);
});

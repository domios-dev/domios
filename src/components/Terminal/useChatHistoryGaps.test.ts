import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTimelineMarker } from "@codeterm/chat-core";
import { gapProgress } from "./useChatHistoryGaps";

type HistoryGap = Extract<ChatTimelineMarker, { kind: "history_gap" }>;

const archive = (session_id: string, before_offset: number): HistoryGap => ({
  kind: "history_gap", source: "provider_session", session_id, before_offset, cursor: "archived_visit",
});

test("paging joins the tail, earlier rows, and the previous archived visit", () => {
  const tail = archive("newer", 0);
  const olderRows = archive("newer", 120);
  assert.equal(gapProgress(tail, olderRows), 0);
  assert.equal(gapProgress(olderRows, archive("newer", 40)), 80);
  assert.equal(gapProgress(archive("newer", 40), archive("older", 0)), 0);
  assert.throws(() => gapProgress(tail, tail), /did not advance/);
  assert.throws(() => gapProgress(olderRows, olderRows), /did not advance/);
});

test("a serialized page cursor makes progress back to the original archive cursor", () => {
  const first: HistoryGap = { ...archive("source", 10), cursor: "remote_snapshot:first" };
  const next = { ...first, before_offset: 4, cursor: "remote_snapshot:next" };
  assert.equal(gapProgress(first, next), 0);
  assert.equal(gapProgress(next, archive("visit", 120)), 0);
  assert.throws(() => gapProgress(first, first), /did not advance/);
});

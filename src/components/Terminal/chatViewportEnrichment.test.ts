import assert from "node:assert/strict";
import type { MessageSegment, NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import {
  CHAT_HISTORY_ENRICH_BATCH,
  CHAT_VIEWPORT_ENRICH_WINDOW,
  enrichNextHistoryBatch,
  enrichTimelineViewportFirst,
  priorityViewportRange,
} from "./chatViewportEnrichment";

function routedUserItem(index: number, kind: "tab" | "mesh" = "tab"): TimelineItem {
  const attrs: Record<string, string> = kind === "mesh"
    ? { from: "mesh", peer: "peer-opaque", label: `Opaque@${index}`, tab: `t-${index}` }
    : { from: "tab", label: `Opaque@${index}`, tab: `t-${index}`, mesh: "PEER" };
  const body = `**Opaque heading ${index}**\n\nOpaque body ${index}`;
  const raw = `<domios from="${kind}" label="Opaque@${index}" tab="t-${index}" mesh="PEER">${body} <tip>opaque-tip-${index}</tip></domios>`;
  const segments: MessageSegment[] = [{
    type: "frame",
    kind,
    from: kind,
    attrs,
    body,
    tip: `opaque-tip-${index}`,
  }];
  const message: NormalizedChatMessage = {
    id: `u-${index}`,
    type: "user",
    content: raw,
    segments,
  };
  return { kind: "message", message };
}

function assistantItem(index: number): TimelineItem {
  return {
    kind: "message",
    message: { id: `a-${index}`, type: "assistant", content: `Opaque reply ${index}` },
  };
}

// 400-row conversation: 200 routed user turns interleaved with 200 assistant replies.
const timeline: TimelineItem[] = [];
for (let i = 0; i < 200; i += 1) {
  timeline.push(routedUserItem(i, i % 5 === 0 ? "mesh" : "tab"));
  timeline.push(assistantItem(i));
}

// 1. First render parses ONLY the visible tail viewport slice synchronously; off-screen rows are deferred safely.
{
  const cache = new WeakMap();
  const range = priorityViewportRange(timeline, { windowSize: 100 });
  assert.deepEqual(range, { start: 400 - CHAT_VIEWPORT_ENRICH_WINDOW, end: 400 });

  const first = enrichTimelineViewportFirst(timeline, cache, range);
  assert.equal(first.entries.length, 400);
  // Only the user items inside the last 48 items (= 24 user items) were parsed synchronously.
  assert.equal(first.enrichedCount, CHAT_VIEWPORT_ENRICH_WINDOW / 2);
  assert.equal(first.pendingCount, 200 - CHAT_VIEWPORT_ENRICH_WINDOW / 2);

  // Every visible viewport item is produced parsed on frame 1 (no raw tags, no parsePending).
  const viewportEntries = first.entries.slice(range.start, range.end);
  for (const entry of viewportEntries) {
    assert.notEqual(entry.msg.parsePending, true, `viewport row ${entry.msg.id} must not be pending`);
    assert.ok(!entry.msg.content.includes("<domios"), `viewport row ${entry.msg.id} leaked raw domios tag`);
    assert.ok(!entry.msg.content.includes("<tip>"), `viewport row ${entry.msg.id} leaked raw tip tag`);
    if (entry.msg.type === "user") {
      assert.ok(entry.origin?.kind === "tab" || entry.origin?.kind === "mesh", `viewport user row ${entry.msg.id} must carry routed origin`);
    }
  }

  // Every deferred off-screen user row carries parsePending=true and NEVER exposes raw wire markup.
  const deferredEntries = first.entries.slice(0, range.start).filter((e) => e.msg.type === "user");
  assert.equal(deferredEntries.length, first.pendingCount);
  for (const entry of deferredEntries) {
    assert.equal(entry.msg.parsePending, true);
    assert.equal(entry.msg.content, "");
    assert.equal(entry.msg.segments, undefined);
    assert.ok(entry.msg.id.endsWith("-segment-0"), "deferred id matches enriched id for key stability");
  }

  // 2. Incremental idle batches walk backward from the viewport in bounded chunks.
  let remaining = first.deferredIndices.slice();
  const visibleWindowStart = 300;
  const firstBatch = enrichNextHistoryBatch(timeline, cache, remaining, CHAT_HISTORY_ENRICH_BATCH, visibleWindowStart);
  assert.equal(firstBatch.enriched, CHAT_HISTORY_ENRICH_BATCH);
  assert.equal(firstBatch.affectsVisibleWindow, true, "batch covering 300..351 updates loaded window");
  assert.equal(firstBatch.splitOccurred, false);
  remaining = remaining.slice(0, firstBatch.remainingCount);

  // Re-projecting keeps exact object identity for already-parsed viewport rows.
  const second = enrichTimelineViewportFirst(timeline, cache, range);
  assert.equal(second.enrichedCount, 0, "cached viewport items are not re-parsed");
  assert.equal(second.entries[398], first.entries[398], "viewport entry reference stays stable");

  // Drain remaining batches until all off-screen history is cached.
  let hiddenOnlyBatches = 0;
  while (remaining.length > 0) {
    const step = enrichNextHistoryBatch(timeline, cache, remaining, CHAT_HISTORY_ENRICH_BATCH, visibleWindowStart);
    assert.ok(step.enriched <= CHAT_HISTORY_ENRICH_BATCH);
    if (!step.affectsVisibleWindow) hiddenOnlyBatches += 1;
    remaining = remaining.slice(0, step.remainingCount);
  }
  assert.ok(hiddenOnlyBatches > 0, "hidden history warms silently without affecting visible window");

  const finalProjection = enrichTimelineViewportFirst(timeline, cache, range);
  assert.equal(finalProjection.pendingCount, 0);
  assert.equal(finalProjection.enrichedCount, 0);
  for (const entry of finalProjection.entries) {
    assert.notEqual(entry.msg.parsePending, true);
    if (entry.msg.type === "user") {
      assert.ok(entry.origin?.kind === "tab" || entry.origin?.kind === "mesh");
    }
  }
}

// 3. Jumping/anchoring to older history immediately prioritizes that anchored viewport slice.
{
  const cache = new WeakMap();
  const anchorRange = priorityViewportRange(timeline, { anchorKey: "u-50-segment-0", windowSize: 100 });
  assert.equal(anchorRange.end, 101);
  assert.equal(anchorRange.start, 101 - CHAT_VIEWPORT_ENRICH_WINDOW);
  const anchored = enrichTimelineViewportFirst(timeline, cache, anchorRange);
  const target = anchored.entries[100];
  assert.equal(target.msg.id, "u-50-segment-0");
  assert.notEqual(target.msg.parsePending, true);
  assert.equal(target.origin?.kind, "mesh");
}

console.log("chatViewportEnrichment: all viewport-first and incremental history tests passed");

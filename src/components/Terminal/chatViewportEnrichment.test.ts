import assert from "node:assert/strict";
import {
  projectContextEpochs,
  reduceToolEvents,
  stabilizeTimelineItems,
  type MessageSegment,
  type NormalizedChatMessage,
  type TimelineItem,
} from "@codeterm/chat-core";
import { createEnrichmentCache } from "./chatEnrichment";
import { createDeliveryProjectionMemory, stableDeliveryEntries } from "./chatDeliveryProjection";
import {
  CHAT_HISTORY_ENRICH_BATCH,
  CHAT_VIEWPORT_ENRICH_WINDOW,
  enrichNextHistoryBatch,
  enrichTimelineViewportFirst,
  priorityViewportRange,
  viewportNeedsProjection,
} from "./chatViewportEnrichment";

function routedUserItem(index: number, kind: "tab" | "mesh" | "report" = "tab"): TimelineItem {
  const attrs: Record<string, string> = kind === "mesh"
    ? { from: "mesh", peer: "peer-opaque", label: `Opaque@${index}`, tab: `t-${index}` }
    : { from: kind, label: `Opaque@${index}`, tab: `t-${index}`, mesh: "PEER" };
  const body = `**Opaque heading ${index}**\n\nOpaque body ${index}`;
  const raw = `<domios from="${kind}" label="Opaque@${index}" tab="t-${index}" mesh="PEER">${body} <tip>opaque-tip-${index}</tip></domios>`;
  const segments: MessageSegment[] = [{
    type: "frame",
    kind: kind === "report" ? "tab" : kind,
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
    ...(kind === "report" ? { inboundKind: "report" as const } : {}),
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
  timeline.push(routedUserItem(i, i % 5 === 0 ? "mesh" : i % 3 === 0 ? "report" : "tab"));
  timeline.push(assistantItem(i));
}

// 1. First render parses ONLY the visible tail viewport slice synchronously; off-screen rows are deferred safely.
{
  const cache = createEnrichmentCache();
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

  // Re-projecting keeps exact object identity for already-parsed viewport rows AND non-user rows.
  const second = enrichTimelineViewportFirst(timeline, cache, range);
  assert.equal(second.enrichedCount, 0, "cached viewport items are not re-parsed");
  assert.equal(second.entries[398], first.entries[398], "viewport user entry reference stays stable");
  assert.equal(second.entries[399], first.entries[399], "viewport assistant entry reference stays stable");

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

  // 2b. Fresh cloned message objects (same id & content, e.g. reload/reattach/epoch clone)
  // keep their exact enriched entries and NEVER fall back to parsePending skeletons.
  const clonedTimeline: TimelineItem[] = timeline.map((item) => ({
    kind: "message",
    message: JSON.parse(JSON.stringify(item.kind === "message" ? item.message : item.event.message)) as NormalizedChatMessage,
  }));
  const afterClone = enrichTimelineViewportFirst(clonedTimeline, cache, range);
  assert.equal(afterClone.pendingCount, 0, "cloned unchanged history must not drop back to skeletons");
  assert.equal(afterClone.enrichedCount, 0, "cloned unchanged history must reuse cached entries");
  for (let i = 0; i < finalProjection.entries.length; i += 1) {
    assert.equal(afterClone.entries[i], finalProjection.entries[i], `row ${i} must keep exact entry identity across object replacement`);
  }

  // 2c. A genuinely changed message content still invalidates only that row.
  const mutatedTimeline = clonedTimeline.slice();
  const changedMessage: NormalizedChatMessage = {
    ...(mutatedTimeline[10].kind === "message" ? mutatedTimeline[10].message : mutatedTimeline[10].event.message),
    content: "Updated content",
    segments: [{ type: "text", text: "Updated content" }],
  };
  mutatedTimeline[10] = { kind: "message", message: changedMessage };
  const afterMutate = enrichTimelineViewportFirst(mutatedTimeline, cache, { start: 0, end: 20 });
  assert.notEqual(afterMutate.entries[10], finalProjection.entries[10], "changed row must re-enrich");
  assert.equal(afterMutate.entries[10].msg.content, "Updated content");
  assert.equal(afterMutate.entries[12], finalProjection.entries[12], "unrelated row keeps exact identity");
}

// 3. Jumping/anchoring to older history immediately prioritizes that anchored viewport slice.
{
  const cache = createEnrichmentCache();
  const anchorRange = priorityViewportRange(timeline, { anchorKey: "u-50-segment-0", windowSize: 100 });
  assert.equal(anchorRange.end, 101);
  assert.equal(anchorRange.start, 101 - CHAT_VIEWPORT_ENRICH_WINDOW);
  const anchored = enrichTimelineViewportFirst(timeline, cache, anchorRange);
  const target = anchored.entries[100];
  assert.equal(target.msg.id, "u-50-segment-0");
  assert.notEqual(target.msg.parsePending, true);
  assert.equal(target.origin?.kind, "mesh");
}

// 4. Mounted rows outside the tail range are ALWAYS enriched synchronously (never pending).
{
  const cache = createEnrichmentCache();
  const mountedByKeys = priorityViewportRange(timeline, {
    mountedStartKey: "u-40",
    mountedEndKey: "a-59",
    windowSize: 100,
  });
  assert.deepEqual(mountedByKeys, { start: 80, end: 120 });
  const mountedProjection = enrichTimelineViewportFirst(timeline, cache, mountedByKeys);
  for (let i = 80; i < 120; i += 1) {
    const entry = mountedProjection.entries[i];
    assert.notEqual(entry.msg.parsePending, true, `mounted row ${i} (${entry.msg.id}) outside tail must not be pending`);
    assert.ok(!entry.msg.content.includes("<domios"), `mounted row ${i} leaked raw markup`);
  }

  // With includeTail=true (pinned or tail-reaching mounted window), both mounted rows and tail are prioritized.
  const mountedWithTail = priorityViewportRange(timeline, {
    mountedRange: { start: 300, end: 360 },
    includeTail: true,
    windowSize: 100,
  });
  assert.deepEqual(mountedWithTail, { start: 300, end: 400 });
}

// 5. Empty-render user rows outside the priority range NEVER produce a parsePending placeholder.
{
  const cache = createEnrichmentCache();
  const emptySystemFrame: TimelineItem = {
    kind: "message",
    message: {
      id: "empty-system-frame",
      type: "user",
      content: '<domios from="system">   </domios>',
      segments: [{ type: "frame", kind: "system", from: "system", attrs: { from: "system" }, body: "   ", tip: null }],
    },
  };
  const emptyCliFrame: TimelineItem = {
    kind: "message",
    message: {
      id: "empty-cli-frame",
      type: "user",
      content: '<domios from="cli"></domios>',
      segments: [{ type: "frame", kind: "system", from: "cli", attrs: { from: "cli" }, body: "", tip: null }],
    },
  };
  const hiddenChecklistFrame: TimelineItem = {
    kind: "message",
    message: {
      id: "hidden-checklist-frame",
      type: "user",
      content: '<domios from="system" context="checklist">opaque</domios>',
      segments: [{ type: "frame", kind: "system", from: "system", attrs: { from: "system", context: "checklist" }, body: "opaque", tip: null }],
    },
  };
  const hiddenChecklistMetadata: TimelineItem = {
    kind: "message",
    message: {
      id: "hidden-checklist-meta",
      type: "user",
      content: "opaque",
      inboundKind: "system",
      fromContext: "checklist",
    },
  };
  const emptySegmentsRow: TimelineItem = {
    kind: "message",
    message: {
      id: "empty-segments-row",
      type: "user",
      content: "",
      segments: [],
    },
  };
  const hiddenCompactionUser: TimelineItem = {
    kind: "message",
    message: {
      id: "hidden-compact-summary-user",
      type: "user",
      content: "",
      isCompactSummary: true,
      inboundKind: "system",
    },
  };
  const items: TimelineItem[] = [
    emptySystemFrame,
    emptyCliFrame,
    hiddenChecklistFrame,
    hiddenChecklistMetadata,
    emptySegmentsRow,
    hiddenCompactionUser,
    ...timeline,
  ];
  const tailRange = priorityViewportRange(items, { windowSize: 100 });
  const projected = enrichTimelineViewportFirst(items, cache, tailRange);
  const forbiddenIds = new Set([
    "empty-system-frame",
    "empty-system-frame-segment-0",
    "empty-cli-frame",
    "empty-cli-frame-segment-0",
    "hidden-checklist-frame",
    "hidden-checklist-frame-segment-0",
    "hidden-checklist-meta",
    "empty-segments-row",
    "empty-segments-row-segment-0",
    "hidden-compact-summary-user",
  ]);
  for (const entry of projected.entries) {
    assert.ok(!forbiddenIds.has(entry.msg.id), `empty-render row ${entry.msg.id} must not emit a placeholder or entry`);
  }
  for (const deferredIndex of projected.deferredIndices) {
    assert.ok(deferredIndex >= 6, `empty-render row at index ${deferredIndex} must not be queued as deferred`);
  }
}

// 6. Full streaming pipeline (projectContextEpochs -> reduceToolEvents -> stabilizeTimelineItems
//    -> enrichTimelineViewportFirst -> stableDeliveryEntries): append-only streamed assistant
//    updates keep IDENTICAL entry references for EVERY pre-existing row (including inbound/report rows).
{
  const cache = createEnrichmentCache();
  const deliveryMemory = createDeliveryProjectionMemory("tab:session");
  let priorTimeline: TimelineItem[] | undefined;

  const baseMessages: NormalizedChatMessage[] = [];
  for (let i = 0; i < 60; i += 1) {
    const u = routedUserItem(i, i % 2 === 0 ? "report" : "tab");
    baseMessages.push(u.kind === "message" ? u.message : u.event.message);
    baseMessages.push({
      id: `tc-${i}`,
      type: "tool_call",
      content: "",
      toolId: `tool-${i}`,
      toolKind: "generic",
      toolSummary: `tool ${i}`,
    });
    baseMessages.push({
      id: `tr-${i}`,
      type: "tool_result",
      content: "",
      toolId: `tool-${i}`,
      toolKind: "generic",
      toolDetail: `ok ${i}`,
    });
    baseMessages.push({ id: `a-${i}`, type: "assistant", content: `reply ${i}` });
  }
  const trackedSend = {
    id: "send-tracked-0",
    content: baseMessages[0].content,
    sentAtMs: 1,
    correlationId: "corr-0",
  };
  baseMessages[0] = { ...baseMessages[0], correlationId: "corr-0" };

  const projectPass = (messages: NormalizedChatMessage[]) => {
    const epoched = projectContextEpochs(messages);
    const reduced = stabilizeTimelineItems(priorTimeline, reduceToolEvents(epoched));
    priorTimeline = reduced;
    const range = priorityViewportRange(reduced, { windowSize: 100 });
    const enriched = enrichTimelineViewportFirst(reduced, cache, range);
    return {
      enriched,
      entries: stableDeliveryEntries(enriched.entries, [trackedSend], new Map(), deliveryMemory),
    };
  };

  // Warm all history once (as idle batches do after initial open).
  const initial = projectPass(baseMessages);
  let remaining = initial.enriched.deferredIndices.slice();
  while (remaining.length > 0) {
    const step = enrichNextHistoryBatch(priorTimeline!, cache, remaining, CHAT_HISTORY_ENRICH_BATCH, 0);
    remaining = remaining.slice(0, step.remainingCount);
  }
  const settled = projectPass(baseMessages);
  assert.equal(settled.enriched.pendingCount, 0);

  // Stream chunk 1: append a new assistant message.
  const chunk1 = projectPass([...baseMessages, { id: "a-stream", type: "assistant", content: "Hello" }]);
  assert.equal(chunk1.enriched.pendingCount, 0, "append-only stream chunk must never create skeletons");
  assert.equal(chunk1.entries.length, settled.entries.length + 1);
  for (let i = 0; i < settled.entries.length; i += 1) {
    assert.equal(chunk1.entries[i], settled.entries[i], `pre-existing row ${i} (${settled.entries[i].msg.id}) changed identity on new message`);
  }

  // Stream chunk 2: grow the streamed assistant message.
  const chunk2 = projectPass([...baseMessages, { id: "a-stream", type: "assistant", content: "Hello world" }]);
  assert.equal(chunk2.enriched.pendingCount, 0);
  for (let i = 0; i < settled.entries.length; i += 1) {
    assert.equal(chunk2.entries[i], settled.entries[i], `pre-existing row ${i} (${settled.entries[i].msg.id}) changed identity on streamed delta`);
  }
  assert.notEqual(chunk2.entries[settled.entries.length], chunk1.entries[settled.entries.length], "streamed tail updates");
}

// 7. Bounded enrichment cache stays within capacity without breaking re-enrichment.
{
  const cache = createEnrichmentCache(4);
  const small: TimelineItem[] = Array.from({ length: 8 }, (_, i) => routedUserItem(i, "report"));
  const first = enrichTimelineViewportFirst(small, cache, { start: 0, end: 8 });
  assert.equal(first.enrichedCount, 8);
  // Cloned tail 4 items remain in the bounded cache; evicted head 4 items re-enrich cleanly.
  const cloned: TimelineItem[] = small.map((item) => ({
    kind: "message",
    message: JSON.parse(JSON.stringify(item.kind === "message" ? item.message : item.event.message)) as NormalizedChatMessage,
  }));
  const tailCheck = enrichTimelineViewportFirst(cloned.slice(4), cache, { start: 0, end: 4 });
  assert.equal(tailCheck.enrichedCount, 0, "bounded cache retained the 4 most recent entries");
  for (let i = 0; i < 4; i += 1) {
    assert.equal(tailCheck.entries[i], first.entries[i + 4], `retained row ${i + 4} kept identity`);
  }
  const headCheck = enrichTimelineViewportFirst(cloned.slice(0, 4), cache, { start: 0, end: 4 });
  assert.equal(headCheck.enrichedCount, 4, "bounded cache evicted the 4 oldest entries and re-enriched cleanly");
}

{
  // A viewport read that moves the mounted range re-projects only when the move reaches a deferred row.
  const items = Array.from({ length: 10 }, (_, index) => routedUserItem(index));
  const keys = { startKey: "u-6", endKey: "u-9", atTail: true };
  const last = { keys, items, deferredIndices: [0, 1, 2] };
  const rangeOf = (start: number, end: number) => (seen: readonly TimelineItem[]) => {
    assert.equal(seen, items, "the reach is judged against the rows the last projection built");
    return { start, end };
  };
  assert.equal(viewportNeedsProjection(null, keys, rangeOf(0, 10)), false, "nothing projected yet: the first projection runs anyway");
  assert.equal(viewportNeedsProjection(last, { ...keys }, rangeOf(0, 10)), false, "same mounted range");
  assert.equal(viewportNeedsProjection(last, { startKey: "u-4", endKey: "u-8", atTail: false }, rangeOf(4, 8)), false,
    "every newly mounted row is already enriched");
  assert.equal(viewportNeedsProjection(last, { startKey: "u-2", endKey: "u-6", atTail: false }, rangeOf(2, 6)), true,
    "a newly mounted row is still deferred");
  assert.equal(viewportNeedsProjection({ ...last, deferredIndices: [] }, { startKey: "u-0", endKey: "u-3", atTail: false }, rangeOf(0, 3)), false,
    "nothing deferred");
}

console.log("chatViewportEnrichment: all viewport-first and incremental history tests passed");

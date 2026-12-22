import { describe, expect, it } from "vitest";
import { reduceToolEvents, type NormalizedChatMessage, type SendEcho } from "@codeterm/chat-core";
import { createDeliveryProjectionMemory, outsideSliceSendIds, rowMatchesSendOrEcho, stableDeliveryEntries } from "./chatDeliveryProjection";
import type { DeliverySend } from "./chatDeliveryModel";
import { createEnrichmentCache, enrichTimelineItems } from "./chatEnrichment";
import {
  CHAT_PAGE_SIZE,
  CHAT_READING_SIZE,
  earlierMessageLabel,
  newerMessageLabel,
  revealEarlierMessages,
  revealNewerMessages,
} from "./chatPagingModel";
import {
  chatWindowAnchorIdentity,
  chatWindowProjection,
  chatWindowRange,
  resolveChatWindowAnchors,
  timelineItemKey,
  type ChatWindowAnchorIdentity,
} from "./chatWindow";
import { chatWindowRows } from "./chatWindowRowsModel";
import {
  alignRawSliceEnd,
  alignRawSliceStart,
  findRawAnchorIndex,
  projectBoundedChatWindow,
} from "./chatTailWindowModel";

function syntheticTranscript(count: number): NormalizedChatMessage[] {
  const baseTs = Date.UTC(2026, 0, 1, 10, 0, 0);
  return Array.from({ length: count }, (_, index) => {
    const ts = new Date(baseTs + index * 1000).toISOString();
    const mod = index % 4;
    if (mod === 0) {
      return { id: `m-${index}`, type: "user", content: `prompt-${index}`, timestamp: ts, seq: index };
    }
    if (mod === 1) {
      return {
        id: `m-${index}`,
        type: "tool_call",
        content: "",
        toolId: `tool-${index}`,
        toolName: "Bash",
        toolSummary: `cmd-${index}`,
        toolFlowId: `flow-${Math.floor(index / 4)}`,
        timestamp: ts,
        seq: index,
      };
    }
    if (mod === 2) {
      return {
        id: `m-${index}`,
        type: "tool_result",
        content: `out-${index}`,
        toolId: `tool-${index - 1}`,
        timestamp: ts,
        seq: index,
      };
    }
    return { id: `m-${index}`, type: "assistant", content: `reply-${index}`, timestamp: ts, seq: index };
  });
}

function makeProjector() {
  const cache = createEnrichmentCache();
  let projectedRawRows = 0;
  let calls = 0;
  return {
    stats: () => ({ projectedRawRows, calls }),
    reset: () => {
      projectedRawRows = 0;
      calls = 0;
    },
    projectSlice: (rawSlice: NormalizedChatMessage[], includesLeadingGap: boolean) => {
      calls += 1;
      projectedRawRows += rawSlice.length;
      const entries = chatWindowRows(enrichTimelineItems(reduceToolEvents(rawSlice, "/repo", false), cache));
      const leadingGap = includesLeadingGap && entries[0]?.msg.timelineMarker?.kind === "history_gap"
        ? entries[0].msg
        : null;
      return { entries: leadingGap ? entries.slice(1) : entries, leadingGap };
    },
  };
}

describe("chatTailWindowModel", () => {
  it("projects only a bounded tail slice whose raw cost does not grow with backlog size", () => {
    const countsBySize: number[] = [];
    for (const total of [1_000, 5_000, 10_000]) {
      const messages = syntheticTranscript(total);
      const projector = makeProjector();
      const result = projectBoundedChatWindow({
        messages,
        windowSize: CHAT_PAGE_SIZE,
        followTail: true,
        anchorKey: null,
        startIdentity: null,
        endIdentity: null,
        projectSlice: projector.projectSlice,
      });
      const items = result.projection.entries.map((entry) => entry.item);
      const projected = chatWindowProjection(items, null, CHAT_PAGE_SIZE);
      expect(projected.items).toHaveLength(CHAT_PAGE_SIZE);
      expect(timelineItemKey(projected.items[projected.items.length - 1]!)).toBe(`m-${total - 1}`);
      expect(result.unprojectedOlderCount).toBeGreaterThan(0);
      expect(result.unprojectedNewerCount).toBe(0);
      expect(projector.stats().calls).toBe(1);
      countsBySize.push(projector.stats().projectedRawRows);
    }
    // Work at the tail is strictly constant regardless of whether backlog is 1k, 5k, or 10k.
    expect(countsBySize[0]).toBe(countsBySize[1]);
    expect(countsBySize[1]).toBe(countsBySize[2]);
    expect(countsBySize[2]).toBeLessThan(600);
  });

  it("pages backward through a large transcript with bounded work, stable anchors, and forward return to tail", () => {
    const messages = syntheticTranscript(3_000);
    const projector = makeProjector();
    let followTail = true;
    let anchorKey: string | null = null;
    let windowSize = CHAT_PAGE_SIZE;
    let startIdentity: ChatWindowAnchorIdentity | null = null;
    let endIdentity: ChatWindowAnchorIdentity | null = null;

    const step = () => {
      projector.reset();
      const bounded = projectBoundedChatWindow({
        messages,
        windowSize,
        followTail,
        anchorKey,
        startIdentity,
        endIdentity,
        projectSlice: projector.projectSlice,
      });
      const items = bounded.projection.entries.map((entry) => entry.item);
      const { endAnchorKey, startAnchorKey } = resolveChatWindowAnchors({
        items,
        anchorKey,
        followTail,
        startIdentity,
        endIdentity,
      });
      const range = chatWindowRange(items, endAnchorKey, windowSize, startAnchorKey);
      const view = chatWindowProjection(items, endAnchorKey, windowSize, startAnchorKey);
      return { bounded, items, endAnchorKey, startAnchorKey, range, view, rawWorked: projector.stats().projectedRawRows };
    };

    let current = step();
    expect(current.view.items).toHaveLength(CHAT_PAGE_SIZE);
    expect(current.rawWorked).toBeLessThan(600);

    // Page backwards 12 times: anchor stays present, window caps at CHAT_READING_SIZE, raw work stays bounded.
    for (let page = 0; page < 12; page += 1) {
      const previousTop = timelineItemKey(current.view.items[0]!);
      followTail = false;
      const next = revealEarlierMessages(
        current.items,
        current.endAnchorKey,
        windowSize,
        current.startAnchorKey,
        current.bounded.unprojectedNewerCount,
      );
      expect(next.count).toBe(CHAT_PAGE_SIZE);
      const nextStart = Math.max(0, current.range.start - next.count);
      const first = current.items[nextStart];
      startIdentity = next.anchor == null && first ? chatWindowAnchorIdentity(current.items, timelineItemKey(first)) : null;
      endIdentity = next.anchor != null ? chatWindowAnchorIdentity(current.items, next.anchor) : null;
      windowSize = next.size;
      anchorKey = next.anchor;

      current = step();
      expect(current.view.items.length).toBeLessThanOrEqual(CHAT_READING_SIZE);
      expect(current.view.items.some((item) => timelineItemKey(item) === previousTop)).toBe(true);
      expect(current.rawWorked).toBeLessThan(1_500);
    }

    // We are deep in history with both unprojected older and unprojected newer rows.
    expect(anchorKey).not.toBeNull();
    expect(current.bounded.unprojectedOlderCount).toBeGreaterThan(0);
    expect(current.bounded.unprojectedNewerCount).toBeGreaterThan(0);

    // Page forward back to the tail: every step advances cleanly until re-reaching tail.
    let guard = 0;
    while (anchorKey != null && guard < 30) {
      guard += 1;
      const next = revealNewerMessages(
        current.items,
        current.endAnchorKey,
        windowSize,
        current.bounded.unprojectedNewerCount,
      );
      expect(next).not.toBeNull();
      const nextRange = chatWindowRange(current.items, next!.anchor, next!.size);
      const first = current.items[nextRange.start];
      startIdentity = next!.anchor == null && first ? chatWindowAnchorIdentity(current.items, timelineItemKey(first)) : null;
      endIdentity = next!.anchor != null ? chatWindowAnchorIdentity(current.items, next!.anchor) : null;
      windowSize = next!.size;
      anchorKey = next!.anchor;
      current = step();
    }
    expect(anchorKey).toBeNull();
    expect(current.bounded.unprojectedNewerCount).toBe(0);
    expect(timelineItemKey(current.view.items[current.view.items.length - 1]!)).toBe("m-2999");
  });

  it("aligns slice boundaries around tool pairs and repeated runtime failure collapse streaks", () => {
    const messages: NormalizedChatMessage[] = [
      ...Array.from({ length: 260 }, (_, i) => ({
        id: `old-${i}`,
        type: "assistant" as const,
        content: `ok-${i}`,
      })),
      { id: "fail-1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" },
      { id: "fail-2", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" },
      { id: "fail-3", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" },
      { id: "call-1", type: "tool_call", content: "", toolId: "t1", toolName: "Bash", toolSummary: "ls" },
      { id: "res-1", type: "tool_result", content: "ok", toolId: "t1" },
      { id: "tail", type: "assistant", content: "done" },
    ];

    // Starting inside the failure streak walks back to include fail-1 so collapse keeps repeatCount=3.
    expect(alignRawSliceStart(messages, 261, 0)).toBe(260);
    // Starting on a tool_result walks back to its tool_call.
    expect(alignRawSliceStart(messages, 264, 0)).toBe(263);
    // Ending inside a failure streak walks forward through fail-3.
    expect(alignRawSliceEnd(messages, 261)).toBe(263);

    // Anchoring on an absorbed failure row resolves to its collapsed card inside the bounded window.
    const projector = makeProjector();
    const bounded = projectBoundedChatWindow({
      messages,
      windowSize: 20,
      olderHeadroom: 10,
      newerHeadroom: 10,
      followTail: false,
      anchorKey: "fail-1",
      startIdentity: null,
      endIdentity: { sourceId: "fail-1" },
      projectSlice: projector.projectSlice,
    });
    const collapsed = bounded.projection.entries.find((entry) => entry.msg.id === "fail-3");
    expect(collapsed?.msg.repeatCount).toBe(3);
    expect(collapsed?.msg.collapsedSourceIds).toEqual(["fail-1", "fail-2", "fail-3"]);
    const resolved = resolveChatWindowAnchors({
      items: bounded.projection.entries.map((entry) => entry.item),
      anchorKey: "fail-1",
      followTail: false,
      startIdentity: null,
      endIdentity: { sourceId: "fail-1" },
    });
    expect(resolved.endAnchorKey).toBe("fail-3");
  });

  it("preserves a leading history_gap marker even when only the tail is projected", () => {
    const gap: NormalizedChatMessage = {
      id: "top-gap",
      type: "system",
      content: "gap",
      timelineMarker: { kind: "history_gap", source: "provider_session", session_id: "s1", before_offset: 100 },
    };
    const messages = [gap, ...syntheticTranscript(1_000)];
    const projector = makeProjector();
    const result = projectBoundedChatWindow({
      messages,
      windowSize: CHAT_PAGE_SIZE,
      followTail: true,
      anchorKey: null,
      startIdentity: null,
      endIdentity: null,
      projectSlice: projector.projectSlice,
    });
    expect(result.leadingGap?.id).toBe("top-gap");
    expect(result.sliceStart).toBeGreaterThan(1);
    expect(result.unprojectedOlderCount).toBe(result.sliceStart - 1);
    expect(findRawAnchorIndex(messages, "m-10", null)).toBe(11);
  });

  it("never duplicates a pending or failed send sitting in the unprojected older prefix", () => {
    const sendId = "opt-pending-1";
    const send: DeliverySend = {
      id: sendId,
      content: "my failed prompt",
      sentAtMs: Date.UTC(2026, 0, 1, 10, 0, 0),
      correlationId: sendId,
      status: { send_id: sendId, tab_id: "t1", state: "failed", text: "my failed prompt", updated_at_ms: 1 } as never,
    };
    const pendingRow: NormalizedChatMessage = {
      id: sendId,
      type: "user",
      content: "my failed prompt",
      timestamp: new Date(send.sentAtMs).toISOString(),
      correlationId: sendId,
    };
    const memory = createDeliveryProjectionMemory("t1:s1");
    const echoes = new Map<string, SendEcho>();
    const cache = createEnrichmentCache();

    // Step 1: initial small transcript containing the pending send records it in deliveryMemory.pending.
    const initialMessages = [pendingRow, ...syntheticTranscript(10)];
    const initial = projectBoundedChatWindow({
      messages: initialMessages,
      windowSize: CHAT_PAGE_SIZE,
      followTail: true,
      anchorKey: null,
      startIdentity: null,
      endIdentity: null,
      projectSlice: (rawSlice, _gap, sliceStart, sliceEnd) => {
        const entries = chatWindowRows(enrichTimelineItems(reduceToolEvents(rawSlice, "/repo", false), cache));
        const outside = outsideSliceSendIds(initialMessages, sliceStart, sliceEnd, [send], echoes, memory, new Set());
        return {
          entries: stableDeliveryEntries(entries, [send], echoes, memory, outside),
          leadingGap: null,
        };
      },
    });
    expect(initial.projection.entries.filter((e) => e.msg.id === sendId)).toHaveLength(1);
    expect(memory.pending.has(sendId)).toBe(true);

    // Step 2: 600 newer rows arrive so pendingRow lies in the unprojected prefix [0..sliceStart).
    const grownMessages = [pendingRow, ...syntheticTranscript(600)];
    const tail = projectBoundedChatWindow({
      messages: grownMessages,
      windowSize: CHAT_PAGE_SIZE,
      followTail: true,
      anchorKey: null,
      startIdentity: null,
      endIdentity: null,
      projectSlice: (rawSlice, _gap, sliceStart, sliceEnd) => {
        const entries = chatWindowRows(enrichTimelineItems(reduceToolEvents(rawSlice, "/repo", false), cache));
        const outside = outsideSliceSendIds(grownMessages, sliceStart, sliceEnd, [send], echoes, memory, new Set());
        return {
          entries: stableDeliveryEntries(entries, [send], echoes, memory, outside),
          leadingGap: null,
        };
      },
    });
    expect(tail.sliceStart).toBeGreaterThan(0);
    // Must never re-splice a duplicate bubble into the tail window.
    expect(tail.projection.entries.filter((e) => e.msg.id === sendId).length).toBeLessThanOrEqual(1);
    expect(tail.projection.entries.filter((e) => e.msg.id === sendId)).toHaveLength(0);

    // Step 3: scrolling back up to the send renders it exactly once.
    const anchored = projectBoundedChatWindow({
      messages: grownMessages,
      windowSize: 40,
      olderHeadroom: 10,
      newerHeadroom: 10,
      followTail: false,
      anchorKey: sendId,
      startIdentity: null,
      endIdentity: { sourceId: sendId, correlationId: sendId },
      projectSlice: (rawSlice, _gap, sliceStart, sliceEnd) => {
        const entries = chatWindowRows(enrichTimelineItems(reduceToolEvents(rawSlice, "/repo", false), cache));
        const outside = outsideSliceSendIds(grownMessages, sliceStart, sliceEnd, [send], echoes, memory, new Set());
        return {
          entries: stableDeliveryEntries(entries, [send], echoes, memory, outside),
          leadingGap: null,
        };
      },
    });
    expect(anchored.projection.entries.filter((e) => e.msg.id === sendId)).toHaveLength(1);
  });

  it("findRawAnchorIndex prefers an exact anchorKey match before falling back to identity", () => {
    const messages: NormalizedChatMessage[] = [
      { id: "target-exact", type: "assistant", content: "exact" },
      { id: "newer-corr", type: "assistant", content: "newer", correlationId: "shared-corr" },
    ];
    expect(
      findRawAnchorIndex(messages, "target-exact", { sourceId: "other", correlationId: "shared-corr" }),
    ).toBe(0);
    expect(
      findRawAnchorIndex(messages, "missing-key", { sourceId: "other", correlationId: "shared-corr" }),
    ).toBe(1);
  });

  it("outsideSliceSendIds skips scanning a large unprojected prefix when the pending send is inside the slice", () => {
    const sendId = "send-in-tail";
    const send: DeliverySend = {
      id: sendId,
      content: "queued while streaming",
      sentAtMs: 1_700_000_000_000,
      correlationId: sendId,
      requestUncertain: true,
    };
    const pendingRow: NormalizedChatMessage = {
      id: sendId,
      type: "user",
      content: send.content,
      timestamp: String(send.sentAtMs),
      correlationId: sendId,
    };
    const messages = [...syntheticTranscript(5_000), pendingRow];
    const sliceStart = 4_800;
    const sliceEnd = messages.length;
    const memory = createDeliveryProjectionMemory("tab|sid");
    memory.pending.set(sendId, chatWindowRows(enrichTimelineItems(reduceToolEvents([pendingRow], "/repo", false), createEnrichmentCache()))[0]!);

    let inspectedRows = 0;
    let inspectedPrefixRows = 0;
    const outside = outsideSliceSendIds(
      messages,
      sliceStart,
      sliceEnd,
      [send],
      new Map(),
      memory,
      new Set(),
      (row, candidate) => {
        inspectedRows += 1;
        if (row.id !== sendId && Number(row.id.slice(2)) < sliceStart) inspectedPrefixRows += 1;
        return rowMatchesSendOrEcho(row, candidate);
      },
    );
    expect(outside.has(sendId)).toBe(false);
    expect(inspectedPrefixRows).toBe(0);
    expect(inspectedRows).toBeLessThanOrEqual(sliceEnd - sliceStart);
  });

  it("paging labels stay honest without mixing raw-row counts into timeline-item counts", () => {
    expect(earlierMessageLabel(40, true)).toBe("Load previous messages (up to 100)");
    expect(earlierMessageLabel(100, true)).toBe("Load previous 100 messages");
    expect(earlierMessageLabel(40, false)).toBe("Load previous 40 messages");
    expect(newerMessageLabel(12, false)).toBe("Show 12 new messages");
    expect(newerMessageLabel(1, false)).toBe("Show 1 new message");
    expect(newerMessageLabel(100, true)).toBe("Show newer messages");
    expect(newerMessageLabel(0, true)).toBe("Show newer messages");
    expect(newerMessageLabel(0, false)).toBe("Scroll to latest");
  });

  it("keeps deep-history anchors inside expanded leading-gap archive pages without falling back to tail mode", () => {
    const gap: NormalizedChatMessage = {
      id: "leading-archive-gap",
      type: "system",
      content: "Earlier history is not loaded.",
      timelineMarker: { kind: "history_gap", source: "provider_session", session_id: "0:0011223344556677", before_offset: 0, cursor: "archived_visit" },
    };
    const archived: NormalizedChatMessage[] = Array.from({ length: 120 }, (_, i) => ({
      id: `arch-${i}`,
      type: i % 2 === 0 ? "user" : "assistant",
      content: `archived-${i}`,
      seq: i,
    }));
    const messages = [gap, ...syntheticTranscript(600)];
    const cache = createEnrichmentCache();
    const result = projectBoundedChatWindow({
      messages,
      windowSize: CHAT_READING_SIZE,
      followTail: false,
      anchorKey: "arch-80",
      startIdentity: null,
      endIdentity: { sourceId: "arch-80" },
      projectSlice: (rawSlice, includesLeadingGap) => {
        const expanded = includesLeadingGap && rawSlice[0]?.id === gap.id
          ? [...archived, ...rawSlice.slice(1)]
          : rawSlice;
        const entries = chatWindowRows(enrichTimelineItems(reduceToolEvents(expanded, "/repo", false), cache));
        return { entries, leadingGap: null };
      },
    });
    expect(result.sliceStart).toBe(0);
    expect(result.unprojectedOlderCount).toBe(0);
    expect(result.unprojectedNewerCount).toBeGreaterThan(0);
    expect(result.projection.entries.some((entry) => entry.msg.id === "arch-80")).toBe(true);
    expect(result.projection.entries.some((entry) => entry.msg.id === "m-599")).toBe(false);
  });
});

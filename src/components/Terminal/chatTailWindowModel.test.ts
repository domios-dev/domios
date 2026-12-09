import { describe, expect, it } from "vitest";
import { reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
import { createEnrichmentCache, enrichTimelineItems } from "./chatEnrichment";
import { CHAT_PAGE_SIZE, CHAT_READING_SIZE, revealEarlierMessages, revealNewerMessages } from "./chatPagingModel";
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
});

import { timelineItemAliases, type TimelineItem, type ToolEvent } from "@codeterm/chat-core";
import { indexChatTranscript } from "./chatMountedTranscript";
import { mountedChatWindowFromGeometry } from "./chatMountedWindow";
import {
  CHAT_WINDOW_SIZE,
  chatWindowRange,
  chatWindowProjection,
  timelineItemKey,
  chatMessageAnchor,
  resolveChatWindowAnchors,
  chatWindowAnchorIdentity,
} from "./chatWindow";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

function items(count: number, offset = 0): TimelineItem[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: "message" as const,
    message: { id: `m-${i + offset}`, type: "assistant" as const, content: `c${i + offset}` },
  }));
}

{
  const members: ToolEvent[] = ["a", "b", "c"].map(id => ({ id, phase: "call", status: "success", kind: "command", summary: id,
    message: { id, sourceMessageId: `source-${id}`, type: "tool_call", content: id } }));
  const run: TimelineItem = { kind: "tool", event: { ...members[0], id: "run", toolRun: { toolName: "Bash", kind: "command", members,
    entries: members.map(event => ({ kind: "action", event })), runningCount: 0, failedCount: 0, latestStatus: "success", errors: [] } } };
  const all = items(500);
  all[100] = run;
  assert(!chatWindowProjection(all, null).items.includes(run), "the folded run starts outside the logical window");
  for (const id of ["b", "source-b"]) {
    const anchor = chatMessageAnchor(all, id);
    assert(anchor === "a", "a non-head member resolves to its owning logical row");
    const logical = chatWindowProjection(all, anchor).items;
    const messages = logical.map(item => ({ ...(item.kind === "tool" ? item.event.message : item.message), aliases: timelineItemAliases(item) }));
    const index = indexChatTranscript(messages, new Map(messages.map(message => [message.id, 100])));
    const targetIndex = index.bySource.get(id) ?? index.byId.get(id)!;
    const before = mountedChatWindowFromGeometry({ geometry: index.geometry, scrollTop: 0, viewportHeight: 200 });
    assert(targetIndex >= before.end, "the owning row starts outside the mounted window too");
    const after = mountedChatWindowFromGeometry({ geometry: index.geometry, scrollTop: 0, viewportHeight: 200, targetIndex });
    assert(after.start <= targetIndex && targetIndex < after.end, "the mounted reveal brings in the non-head member's owning row");
  }
}

{
  const list = items(500);
  const first = list[0];
  if (first.kind === "message") first.message.sourceMessageId = "source-old";
  assert(chatMessageAnchor(list, "source-old") === "m-0", "source identity resolves to a render anchor");
  const anchor = chatMessageAnchor(list, "m-100");
  assert(chatWindowProjection(list, anchor).items.some((item) => timelineItemKey(item) === "m-100"), "loaded older turn is projected into the bounded window");
  assert(chatMessageAnchor(list, "absent") === null, "missing turn never picks a substitute");
}

// --- follow mode tracks the tail and stays bounded ---
{
  const list = items(500);
  const range = chatWindowRange(list, null);
  assert(range.end === 500 && range.start === 500 - CHAT_WINDOW_SIZE, "follow window is the bounded tail");
  const small = chatWindowRange(items(10), null);
  assert(small.start === 0 && small.end === 10, "short transcript shows everything");
}

// --- an anchored reading window stays stable without mounting a second tail window ---
{
  const list = items(500);
  const anchor = timelineItemKey(list[299]);
  const before = chatWindowRange(list, anchor);
  const appended = [...list, ...items(50, 500)];
  const after = chatWindowRange(appended, anchor);
  assert(before.start === after.start && before.end === after.end, "appends never move an anchored window");
  assert(after.end === 300, "anchor names the last visible item");
  const projection = chatWindowProjection(appended, anchor);
  assert(projection.items.length === CHAT_WINDOW_SIZE, "detached projection mounts one bounded window");
  assert(timelineItemKey(projection.items[219]) === anchor, "reading window remains intact");
  assert(timelineItemKey(projection.items[projection.items.length - 1]!) === anchor, "new arrivals do not move detached reading");

  const replaced = items(550, 1_000);
  const recovered = chatWindowProjection(replaced, anchor);
  assert(timelineItemKey(recovered.items[0]) === "m-1330", "vanished source anchor reveals the current tail");
  assert(timelineItemKey(recovered.items[219]) === "m-1549", "current tail includes the newest row");
  assert(recovered.items.length === CHAT_WINDOW_SIZE, "replacement tail remains one bounded window");
}

// --- a detached projection never mounts rows outside its reading window ---
{
  const list = items(300);
  const projection = chatWindowProjection(list, timelineItemKey(list[199]));
  assert(projection.items.length === 200, "short detached history renders only through its anchor");
  assert(timelineItemKey(projection.items[0]) === "m-0" && timelineItemKey(projection.items[projection.items.length - 1]!) === "m-199", "detached projection is contiguous");
}

// --- prepends shift an anchored window intact (same content) ---
{
  const list = items(400);
  const anchor = timelineItemKey(list[350]);
  const prepended = [...items(30, 1000), ...list];
  const range = chatWindowRange(prepended, anchor);
  assert(range.end === 30 + 351, "prepend shifts the anchored range by the inserted count");
  assert(timelineItemKey(prepended[range.end - 1]) === anchor, "anchored item stays the window's last item");
}

// --- a vanished anchor falls back to following the tail ---
{
  const list = items(300);
  const range = chatWindowRange(list, "gone-id");
  assert(range.end === 300 && range.start === 80, "unknown anchor follows the tail");
}

console.log("chat window checks passed");

{
  const committed = items(220);
  const startIdentity = chatWindowAnchorIdentity(committed, "m-120");
  const staleEnd = chatWindowAnchorIdentity(committed, "m-219");
  const arrival = [...committed, ...items(2, 220)];
  const detached = resolveChatWindowAnchors({
    items: arrival,
    anchorKey: null,
    followTail: false,
    startIdentity,
    endIdentity: null,
  });
  assert(detached.endAnchorKey === null, "a detached tail-reaching reader never freezes the bottom edge");
  assert(detached.startAnchorKey === "m-120", "a detached reader keeps its top row pinned across arrivals");
  const detachedProjection = chatWindowProjection(arrival, detached.endAnchorKey, 100, detached.startAnchorKey);
  assert(detachedProjection.newerCount === 0, "delayed arrivals render immediately without waiting for jump-to-latest");
  assert(timelineItemKey(detachedProjection.items[0]) === "m-120", "arrivals do not evict the top of a detached reading window");
  assert(timelineItemKey(detachedProjection.items[detachedProjection.items.length - 1]) === "m-221", "arrivals append to the detached list");

  const pinnedWithStale = resolveChatWindowAnchors({
    items: arrival,
    anchorKey: "m-219",
    followTail: true,
    startIdentity,
    endIdentity: staleEnd,
  });
  assert(pinnedWithStale.endAnchorKey === null && pinnedWithStale.startAnchorKey === null, "a pinned view ignores any stale reading anchor");
  assert(chatWindowProjection(arrival, pinnedWithStale.endAnchorKey, 100, pinnedWithStale.startAnchorKey).newerCount === 0, "a pinned view follows arrivals");
}

// --- absorbed failure rows keep detached window anchors pinned to the collapsed card ---
{
  const beforeCollapse: TimelineItem[] = [
    ...items(250),
    { kind: "message", message: { id: "fail-1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" } },
    ...items(40, 300),
  ];
  const anchorIdentity = chatWindowAnchorIdentity(beforeCollapse, "fail-1");
  assert(anchorIdentity?.sourceId === "fail-1", "initial failure row anchors by its own id");

  const afterCollapse: TimelineItem[] = [
    ...items(250),
    {
      kind: "message",
      message: {
        id: "fail-2",
        type: "system",
        systemSubtype: "turn_stop_reason",
        content: "connection refused",
        repeatCount: 2,
        collapsedSourceIds: ["fail-1", "fail-2"],
      },
    },
    ...items(40, 300),
  ];
  const resolved = resolveChatWindowAnchors({
    items: afterCollapse,
    anchorKey: "fail-1",
    followTail: false,
    startIdentity: null,
    endIdentity: anchorIdentity,
  });
  assert(resolved.endAnchorKey === "fail-2", "absorbed failure row resolves to its collapsed card instead of pulling to the tail");
  const resolvedStart = resolveChatWindowAnchors({
    items: afterCollapse,
    anchorKey: null,
    followTail: false,
    startIdentity: anchorIdentity,
    endIdentity: null,
  });
  assert(resolvedStart.startAnchorKey === "fail-2", "detached start anchor also resolves through collapsedSourceIds");
}

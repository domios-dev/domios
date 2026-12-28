import { describe, expect, it, vi } from "vitest";
import { EMPTY_SELECTION, orderedSelection, reduceMessageSelection, selectionActive, type MessageSelection, type MessageSelectionAction } from "./messageSelection";

const ORDER = ["a", "b", "c", "d", "e"];
const run = (...actions: MessageSelectionAction[]): MessageSelection => actions.reduce(reduceMessageSelection, EMPTY_SELECTION);
const toggle = (id: string): MessageSelectionAction => ({ type: "toggle", id });
const extend = (id: string): MessageSelectionAction => ({ type: "extend", id, order: ORDER });
const move = (delta: 1 | -1, shift = false): MessageSelectionAction => ({ type: "move", delta, order: ORDER, extend: shift });

describe("reduceMessageSelection", () => {
  it("toggle adds and removes, and an empty selection is inactive", () => {
    const one = run(toggle("b"));
    expect(one.selected).toEqual(["b"]);
    expect(selectionActive(one)).toBe(true);
    expect(run(toggle("b"), toggle("b"))).toBe(EMPTY_SELECTION);
  });

  it("extend selects the range from the anchor and keeps earlier picks", () => {
    const state = run(toggle("a"), toggle("c"), extend("e"));
    expect(state.selected).toEqual(["a", "c", "d", "e"]);
    expect(run(toggle("d"), extend("b")).selected).toEqual(["b", "c", "d"]);
  });

  it("extend without an anchor selects just the target", () => {
    expect(run(extend("c")).selected).toEqual(["c"]);
  });

  it("shift+arrows grow then shrink the range around the anchor", () => {
    const grown = run(toggle("b"), move(1, true), move(1, true));
    expect(grown.selected).toEqual(["b", "c", "d"]);
    expect(reduceMessageSelection(grown, move(-1, true)).selected).toEqual(["b", "c"]);
  });

  it("shift+arrow from a focused row anchors at that row", () => {
    expect(run({ type: "focus", id: "c" }, move(1, true)).selected).toEqual(["c", "d"]);
  });

  it("plain arrows move the cursor only and clamp at the ends", () => {
    const state = run(toggle("a"), move(-1), move(1), move(1));
    expect(state.selected).toEqual(["a"]);
    expect(state.cursor).toBe("c");
    expect(run(move(1)).cursor).toBe("a");
    expect(run(move(-1)).cursor).toBe("e");
    expect(run({ type: "focus", id: "e" }, move(1)).cursor).toBe("e");
  });

  it("prune drops vanished rows and clears when none remain", () => {
    const state = run(toggle("a"), toggle("c"));
    expect(reduceMessageSelection(state, { type: "prune", order: ["c", "d"] }).selected).toEqual(["c"]);
    expect(reduceMessageSelection(state, { type: "prune", order: ["x"] })).toBe(EMPTY_SELECTION);
    expect(reduceMessageSelection(state, { type: "prune", order: ORDER })).toBe(state);
  });

  it("a drag selects whole rows from its start to the pointer and shrinks when the pointer comes back", () => {
    const start = (id: string, extend = false): MessageSelectionAction => ({ type: "dragStart", id, order: ORDER, extend });
    const to = (id: string): MessageSelectionAction => ({ type: "dragTo", id, order: ORDER });
    const dragging = run(start("b"), to("d"));
    expect(dragging.selected).toEqual(["b", "c", "d"]);
    expect(selectionActive(dragging)).toBe(true);
    expect(reduceMessageSelection(dragging, to("c")).selected).toEqual(["b", "c"]);
    expect(reduceMessageSelection(dragging, to("a")).selected).toEqual(["a", "b"]);
    const done = reduceMessageSelection(dragging, { type: "dragEnd" });
    expect(done.drag).toBeNull();
    expect(done.base).toEqual(["b", "c", "d"]);
  });

  it("a drag keeps earlier picks, and one starting on a selected row removes instead", () => {
    const start = (id: string): MessageSelectionAction => ({ type: "dragStart", id, order: ORDER, extend: false });
    const to = (id: string): MessageSelectionAction => ({ type: "dragTo", id, order: ORDER });
    expect(run(toggle("a"), start("c"), to("d"), { type: "dragEnd" }).selected).toEqual(["a", "c", "d"]);
    expect(run(toggle("a"), toggle("b"), toggle("c"), start("b"), to("c"), { type: "dragEnd" }).selected).toEqual(["a"]);
    expect(run(toggle("b"), start("b"), { type: "dragEnd" })).toBe(EMPTY_SELECTION);
  });

  it("a press without a drag toggles its row, and shift extends from the anchor", () => {
    const press = (id: string, extend = false): MessageSelectionAction[] => [{ type: "dragStart", id, order: ORDER, extend }, { type: "dragEnd" }];
    expect(run(...press("c")).selected).toEqual(["c"]);
    expect(run(...press("b"), ...press("d", true)).selected).toEqual(["b", "c", "d"]);
    expect(run({ type: "dragTo", id: "c", order: ORDER })).toBe(EMPTY_SELECTION);
  });

  it("clear resets everything", () => {
    expect(run(toggle("a"), { type: "clear" })).toBe(EMPTY_SELECTION);
  });

  it("orderedSelection follows transcript order, not pick order", () => {
    expect(orderedSelection(run(toggle("d"), toggle("a"), toggle("c")), ORDER)).toEqual(["a", "c", "d"]);
  });
});


it("counts partial selections as parts and restores a whole message when all its parts are selected", async () => {
  const { indexMessageParts, clipsForParts, partSelectionSummary } = await import("./messagePartSelection");
  const index = indexMessageParts([
    { id: "m", role: "assistant", author: "Agent", source: "  First.\n\nSecond.\n" },
    { id: "n", role: "assistant", author: "Agent", source: "Next." },
  ]);
  const [first, second, next] = index.order;
  const partial = partSelectionSummary(index, [second, next]);
  expect(partial.partial).toBe(true);
  expect(partial.count).toBe(2);
  expect(clipsForParts(index, [second, next]).map((clip) => clip.source)).toEqual(["Second.", "Next."]);
  const whole = partSelectionSummary(index, [first, second, next]);
  expect(whole.partial).toBe(false);
  expect(whole.count).toBe(2);
  expect(clipsForParts(index, [first, second])[0].source).toBe("  First.\n\nSecond.\n");
  expect(clipsForParts(index, ["missing"])).toEqual([]);
}, 20_000);

it("selects and copies individual folded members while keeping whole-run copy complete", async () => {
  const { indexLazyMessageParts, clipsForParts } = await import("./messagePartSelection");
  const { rowClip, selectableRowMembers, chatClipNames } = await import("./useChatMessageSelection");
  const members = ["a", "b", "c"].map(id => ({ id, phase: "call" as const, status: "success" as const, kind: "command" as const,
    summary: `opaque-${id}`, result: `output-${id}`, message: { id, sourceMessageId: `source-${id}`, type: "tool_call" as const, content: "", toolName: "Bash" } }));
  const row = { msg: members[0].message, item: { kind: "tool" as const, event: { ...members[0], toolRun: { toolName: "Bash", kind: "command" as const, members,
    entries: members.map(event => ({ kind: "action" as const, event })), runningCount: 0, failedCount: 0, latestStatus: "success" as const, errors: [] } } } };
  const index = indexLazyMessageParts<import("./useChatMessageSelection").SelectableRow>([row], entry => rowClip(entry, chatClipNames("Opaque agent")), undefined, selectableRowMembers);
  expect(index.order).toEqual(["a", "b", "c"]);
  expect(index.partsFor("a").map(part => part.id)).toEqual(["a", "b", "c"]);
  expect(index.clipFor("source-b")?.id).toBe("b");
  expect(index.previewClipFor("source-b")?.id).toBe("b");
  const state = reduceMessageSelection(EMPTY_SELECTION, { type: "toggle", id: "b" });
  const copied = clipsForParts(index, orderedSelection(state, index.order));
  expect(copied.map(clip => clip.id)).toEqual(["b"]);
  expect(copied[0].source).toContain("output-b");
  expect(copied[0].source).not.toContain("output-a");
  for (const id of ["a", "b", "c"]) expect(index.clipFor("a")?.source).toContain(`output-${id}`);
});

it("quote previews clip zero rows on a miss and only one owner for an assistant part", async () => {
  const { indexLazyMessageParts, indexMessageParts } = await import("./messagePartSelection");
  const { createMessagePartLookup } = await import("./messagePartLookup");
  const { messageParts } = await import("@codeterm/chat-ui");
  const source = "Opaque first paragraph.\n\nOpaque second paragraph.";
  interface Row { msg: { id: string }; source: string; members?: Row[] }
  const owner: Row = { msg: { id: "owner" }, source };
  const group: Row = { msg: { id: "group-a" }, source, members: ["group-a", "group-b", "group-c"].map(id => ({ msg: { id }, source })) };
  const rows: Row[] = [owner, group, { msg: { id: "tail" }, source }];
  const clipped: string[] = [];
  const visited: string[] = [];
  const clip = (row: Row) => ({ id: row.msg.id, role: "assistant" as const, author: "Opaque agent", source: row.source });
  const membersOf = (row: Row) => { const members = row.members ?? [row]; visited.push(...members.map(member => member.msg.id)); return members; };
  const lookup = createMessagePartLookup(membersOf);
  const makeIndex = (rows: Row[]) => indexLazyMessageParts(rows, row => { clipped.push(row.msg.id); return clip(row); }, undefined, membersOf, lookup);
  const index = makeIndex(rows);
  expect(visited).toEqual(["owner", "group-a", "group-b", "group-c", "tail"]);
  visited.length = 0;
  expect(index.previewClipFor("missing")).toBeUndefined();
  expect(index.previewClipFor("missing:1")).toBeUndefined();
  expect(index.previewClipFor("missing:1-3")).toBeUndefined();
  expect(clipped).toEqual([]);
  expect(visited).toEqual([]);
  const part = messageParts("owner", source)[1];
  const expected = source.slice(part.start, part.end);
  expect(index.previewClipFor(part.id)?.source).toBe(expected);
  expect(clipped).toEqual(["owner"]);
  expect(visited).toEqual([]);
  for (let chunk = 0; chunk < 10; chunk++) {
    const streamed = makeIndex([owner, group, { msg: { id: "tail" }, source: `opaque chunk ${chunk}` }]);
    expect(visited).toEqual(["tail"]);
    visited.length = 0;
    expect(streamed.previewClipFor("missing")).toBeUndefined();
    expect(streamed.previewClipFor(part.id)?.source).toBe(expected);
    expect(visited).toEqual([]);
  }
  const eager = indexMessageParts(rows.map(clip));
  expect(eager.previewClipFor(part.id)?.source).toBe(expected);
  expect(eager.previewClipFor("missing")).toBeUndefined();
});

it("splits a message into parts only when a row, a selection or a lookup asks for it", async () => {
  vi.resetModules();
  const parsed: string[] = [];
  vi.doMock("@codeterm/chat-ui", () => ({
    messageParts: (id: string, source: string) => {
      parsed.push(id);
      return [{ id: `${id}:0-1`, start: 0, end: 1, renderedStart: 0, renderedEnd: 1 }, { id: `${id}:1-${source.length}`, start: 1, end: source.length, renderedStart: 1, renderedEnd: source.length }];
    },
  }));
  try {
    const { indexMessageParts, partSelectionSummary } = await import("./messagePartSelection");
    const index = indexMessageParts(["a", "b", "c"].map((id) => ({ id, role: "assistant" as const, author: "Agent", source: `${id} text` })));
    expect(partSelectionSummary(index, []).count).toBe(0);
    expect(index.clipFor("b")?.source).toBe("b text");
    expect(parsed).toEqual([]);
    expect(index.partsFor("b").map((part) => part.id)).toEqual(["b:0-1", "b:1-6"]);
    expect(index.partsFor("b")).toBe(index.partsFor("b"));
    expect(parsed).toEqual(["b"]);
    expect(index.messageOf("c:1-6")).toBe("c");
    expect(index.clipFor("c:1-6")?.source).toBe(" text");
    expect(parsed).toEqual(["b", "a", "c"]);
  } finally {
    vi.doUnmock("@codeterm/chat-ui");
    vi.resetModules();
  }
});

it("adds and removes a contiguous range of source part IDs across message boundaries", () => {
  const order = ["a:0-10", "a:12-20", "b:0-6", "b:8-14"];
  const start = reduceMessageSelection(EMPTY_SELECTION, { type: "dragStart", id: order[1], order, extend: false });
  const added = reduceMessageSelection(start, { type: "dragTo", id: order[3], order });
  expect(orderedSelection(added, order)).toEqual(["a:12-20", "b:0-6", "b:8-14"]);
  const ended = reduceMessageSelection(added, { type: "dragEnd" });
  const removing = reduceMessageSelection(ended, { type: "dragStart", id: order[3], order, extend: false });
  const removed = reduceMessageSelection(removing, { type: "dragTo", id: order[2], order });
  expect(orderedSelection(removed, order)).toEqual(["a:12-20"]);
});

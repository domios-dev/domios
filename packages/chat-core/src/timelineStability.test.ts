import { projectContextEpochs } from "./contextEpoch";
import { reduceToolEvents } from "./toolEvents";
import { keepShownRowIds, stabilizeTimelineItems } from "./timelineStability";
import type { NormalizedChatMessage } from "./types";

function assert(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label);
}

function call(id: string, toolId: string, patch: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage {
  return { id, type: "tool_call", content: "", toolId, toolKind: "generic", toolSummary: "run", ...patch };
}

function result(id: string, toolId: string, detail: string, patch: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage {
  return { id, type: "tool_result", content: "", toolId, toolKind: "generic", toolDetail: detail, ...patch };
}

function assistant(id: string, content: string): NormalizedChatMessage {
  return { id, type: "assistant", content };
}

// --- unchanged tool items keep object identity across reduce passes ---
{
  const base = [assistant("a-1", "hello"), call("c-1", "tool-1"), result("r-1", "tool-1", "done")];
  const first = stabilizeTimelineItems(undefined, reduceToolEvents(base));
  const second = stabilizeTimelineItems(first, reduceToolEvents([...base, assistant("a-2", "streaming…")]));

  assert(second.length === 3, "second pass has message + merged tool + new message");
  assert(second[0] === first[0], "unchanged message wrapper keeps identity");
  assert(second[1] === first[1], "unchanged merged tool item keeps identity");
  assert(second[1].kind === "tool", "merged tool item stays a tool item");
  assert(second[2] !== first[1], "appended message is a fresh item");
}

// --- streaming updates to the streamed message do not disturb other items ---
{
  const streaming = assistant("a-2", "partial");
  const base = [call("c-1", "tool-1"), result("r-1", "tool-1", "done"), streaming];
  const first = stabilizeTimelineItems(undefined, reduceToolEvents(base));
  const grown = [...base.slice(0, 2), { ...streaming, content: "partial plus more" }];
  const second = stabilizeTimelineItems(first, reduceToolEvents(grown));

  assert(second[0] === first[0], "tool item untouched by the streaming tail keeps identity");
  assert(second[1] !== first[1], "the streamed message gets a fresh wrapper");
}

// --- a newly arrived result invalidates only its own tool item ---
{
  const base = [call("c-1", "tool-1"), call("c-2", "tool-2"), result("r-1", "tool-1", "done")];
  const first = stabilizeTimelineItems(undefined, reduceToolEvents(base));
  const second = stabilizeTimelineItems(
    first,
    reduceToolEvents([...base, result("r-2", "tool-2", "finished")]),
  );

  assert(second[0] === first[0], "tool-1 stays identical when tool-2 resolves");
  assert(second[1] !== first[1], "tool-2 item is replaced when its result lands");
  assert(second[1].kind === "tool" && second[1].event.status === "success", "tool-2 shows its merged result");
}

// --- tool streams stay stable while their members are unchanged ---
{
  const members = [
    call("s-1", "stream-1", { toolFlowId: "flow", toolDescription: "First", toolError: false }),
    call("s-2", "stream-2", { toolFlowId: "flow", toolDescription: "Second", toolError: false }),
  ];
  const first = stabilizeTimelineItems(undefined, reduceToolEvents(members));
  const second = stabilizeTimelineItems(first, reduceToolEvents([...members, assistant("a-1", "after")]));

  assert(first.length === 1 && first[0].kind === "tool" && first[0].event.stream, "linked described calls form one stream");
  assert(second[0] === first[0], "unchanged stream keeps identity");
}

// --- error results propagate and refresh the item ---
{
  const base = [call("c-1", "tool-1")];
  const first = stabilizeTimelineItems(undefined, reduceToolEvents(base));
  const second = stabilizeTimelineItems(
    first,
    reduceToolEvents([...base, result("r-1", "tool-1", "boom", { toolError: true })]),
  );
  assert(second[0] !== first[0], "errored tool item is replaced");
  assert(second[0].kind === "tool" && second[0].event.status === "error", "error status propagates");
}

// --- re-materialized messages recover identity (the real streaming path) ---
// projectContextEpochs reallocates every row per pass, so a reference check churned.
{
  const stable = [assistant("a-1", "one"), assistant("a-2", "two")];
  const project = (tail: NormalizedChatMessage) =>
    reduceToolEvents(projectContextEpochs([...stable, tail]));

  const first = stabilizeTimelineItems(undefined, project(assistant("tail", "stream")));
  const second = stabilizeTimelineItems(first, project(assistant("tail", "streamxx")));

  assert(second[0] === first[0], "re-materialized unchanged message keeps identity");
  assert(second[1] === first[1], "every unchanged row keeps identity, not just the first");
  assert(second[2] !== first[2], "the streamed tail still gets a fresh wrapper");
}

// --- an equivalent-looking message with a changed field is not reused ---
{
  const base = [assistant("a-1", "one")];
  const first = stabilizeTimelineItems(undefined, reduceToolEvents(base));
  const second = stabilizeTimelineItems(
    first,
    reduceToolEvents([{ ...base[0], timestamp: "42" }]),
  );
  assert(second[0] !== first[0], "a new field on the message invalidates the wrapper");
}

// --- extending a folded 105-call run at the top edge keeps its shown id, sourceMessageId and presentationKey ---
{
  const toolPairs = (from: number, count: number): NormalizedChatMessage[] => {
    const out: NormalizedChatMessage[] = [];
    for (let i = from; i < from + count; i++) {
      const id = `call-${i}`;
      out.push(call(id, `t-${i}`, {
        toolName: "Read",
        sourceMessageId: id,
        presentationKey: `pk:${id}`,
        toolStatus: "completed",
      }));
      out.push(result(`res-${i}`, `t-${i}`, "ok"));
    }
    return out;
  };
  const initialTail = toolPairs(50, 55);
  const first = stabilizeTimelineItems(undefined, reduceToolEvents(initialTail));
  assert(first.length === 1 && first[0].kind === "tool" && first[0].event.toolRun?.members.length === 55,
    "initial 55 calls fold into one run");
  assert(first[0].event.message.id === "call-50", "initial run is named after call-50");

  const extended = [...toolPairs(0, 50), ...initialTail];
  const rawExtended = reduceToolEvents(extended);
  assert(rawExtended.length === 1 && rawExtended[0].kind === "tool" && rawExtended[0].event.message.id === "call-0",
    "raw reduce renames the extended run to the newly prepended call-0");
  const kept = stabilizeTimelineItems(first, keepShownRowIds(first, rawExtended));
  assert(kept.length === 1 && kept[0].kind === "tool", "extended 105-call run remains one row");
  assert(kept[0].event.toolRun?.members.length === 105, "extended run holds all 105 calls");
  assert(kept[0].event.message.id === "call-50", "keepShownRowIds preserves the shown row id");
  assert(kept[0].event.message.sourceMessageId === "call-50", "keepShownRowIds preserves sourceMessageId");
  assert(kept[0].event.message.presentationKey === "pk:call-50", "keepShownRowIds preserves presentationKey");
  assert(kept[0].event.id === "call-50:run", "keepShownRowIds preserves tool event id");
}

console.log("timeline stability checks passed");

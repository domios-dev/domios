import { projectContextEpochs } from "./contextEpoch";
import type { NormalizedChatMessage } from "./types";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const transcript: NormalizedChatMessage[] = [
  { id: "u0", type: "user", content: "old question", seq: 0 },
  { id: "a0", type: "assistant", content: "old answer", seq: 1 },
  { id: "reset", type: "local_command", content: "/clear", seq: 2 },
  { id: "u1", type: "user", content: "new question", seq: 3 },
];

const firstProjection = projectContextEpochs(transcript);
const dividers = firstProjection.filter((message) => message.systemSubtype === "context_epoch_boundary");
assert(dividers.length === 1, "one reset adds exactly one context-epoch divider");
assert(firstProjection.some((message) => message.id === "u0"), "prior transcript remains archived and visible");
assert(firstProjection.find((message) => message.id === "u0")?.contextEpoch === 0, "old turns remain in epoch zero");
assert(firstProjection.find((message) => message.id === "u1")?.contextEpoch === 1, "later turns use the new epoch");

const reloadedProjection = projectContextEpochs(transcript.map((message) => ({ ...message })));
assert(
  JSON.stringify(reloadedProjection) === JSON.stringify(firstProjection),
  "reload reconstructs the same persisted transcript epochs and divider",
);
const persistedProjection = projectContextEpochs([
  ...transcript.slice(0, 3),
  { id: "reset-meta", type: "system", content: "reset acknowledged" },
  {
    id: "persisted-boundary",
    type: "system",
    content: "persisted boundary",
    systemSubtype: "context_epoch_boundary",
  },
  transcript[3],
]);
assert(
  persistedProjection.filter((message) => message.systemSubtype === "context_epoch_boundary").length === 1,
  "persisted reload boundary is not duplicated",
);

const replacedSession = projectContextEpochs([
  { id: "old-tool", type: "tool_call", content: "", toolStatus: "running" },
  { id: "boundary", type: "system", content: "boundary", systemSubtype: "context_epoch_boundary" },
  { id: "new-tool", type: "tool_call", content: "", toolStatus: "running" },
]);
const oldTool = replacedSession.find((message) => message.id === "old-tool");
assert(oldTool?.toolStatus === "interrupted" && oldTool.toolInterrupted === true, "a tool above a context reset is settled as interrupted");
assert(replacedSession.find((message) => message.id === "new-tool")?.toolStatus === "running", "the current session's running tool stays live");
assert(
  projectContextEpochs([{ id: "only", type: "tool_call", content: "", toolStatus: "running" }])[0]?.toolStatus === "running",
  "without a reset a running tool stays live",
);
const resetFree = projectContextEpochs([
  { id: "rf-0", type: "user", content: "hello", seq: 0 },
  { id: "rf-1", type: "assistant", content: "world", seq: 1 },
]);
assert(
  resetFree.every((message) => message.contextEpoch === 0),
  "reset-free transcript still stamps contextEpoch 0 on every row",
);
assert(
  projectContextEpochs(resetFree) === resetFree,
  "already-stamped reset-free transcript reuses the array without reallocation",
);

const beforeAppend = projectContextEpochs(transcript);
const afterAppend = projectContextEpochs([...transcript, { id: "a1", type: "assistant", content: "streamed reply", seq: 4 }]);
for (let index = 0; index < beforeAppend.length; index += 1) {
  assert(afterAppend[index] === beforeAppend[index], `unchanged row ${index} keeps exact object identity across append`);
}

console.log("contextEpoch tests passed");

const followed = projectContextEpochs([
  { id: "old", type: "user", content: "old question" },
  { id: "line", type: "system", content: "boundary", systemSubtype: "context_epoch_boundary" },
  { id: "caveat", type: "system", content: "caveat" },
  { id: "clear", type: "user", content: "<command-name>/clear</command-name><command-message>clear</command-message><command-args>fresh name</command-args>" },
  { id: "new", type: "user", content: "new question" },
  { id: "again", type: "user", content: "/reset" },
]);
assert(
  followed.filter((message) => message.systemSubtype === "context_epoch_boundary").length === 2,
  "the command recorded under its own boundary adds no second line, and a later reset still does",
);
assert(followed.find((message) => message.id === "new")?.contextEpoch === 1, "one reset opens one epoch");

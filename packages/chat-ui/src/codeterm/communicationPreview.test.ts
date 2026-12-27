import assert from "node:assert/strict";
import { communicationPreview } from "./communicationPreview";
import { groupCommunications, type CommunicationEntry } from "./communicationGroups";

assert.equal(communicationPreview("plan: pl_opaque\n## Changes\nbranch: lane/opaque\nsha: abcdef0123\n\n- **Delivered** [result](https://example.test)\nMore", "Message"), "Delivered result");
assert.equal(communicationPreview("## Changes\nplan: opaque\n", "Message"), "Message");
assert.equal(communicationPreview("First meaningful line\nSecond line", "Message"), "First meaningful line");

const row = (id: string, content = "Opaque completed exchange"): CommunicationEntry => ({
  msg: { id, type: "user", content, inboundKind: "report" }, origin: { kind: "tab", title: id },
});
const first = row("one");
const last = row("three");
for (const middle of [row("failed", "status: Failed\nOpaque cause"),
  row("refused", "REPORT RECEIVED — TASK TRANSITION REJECTED\nCause: opaque\n\nReport"),
  row("choice", '<ds-choice options="[]" />'), row("question", "Owner decision?"),
  { ...row("file"), msg: { ...row("file").msg, attachments: [{ path: "opaque.pdf", kind: "file" } as never] } },
]) {
  assert.deepEqual(groupCommunications([first, middle, last]).map(entry => entry.msg.id), ["one", middle.msg.id, "three"]);
}
const waiting = row("waiting");
assert.equal(groupCommunications([first, waiting, last], entry => entry === waiting).length, 3);
const grouped = groupCommunications([first, last]);
assert.deepEqual(grouped[0]!.communicationGroup, [first, last]);
assert.deepEqual(grouped[0]!.msg.collapsedSourceIds, ["one", "three"]);
assert.equal(first.msg.content, "Opaque completed exchange");
assert.equal(groupCommunications([first, last])[0], grouped[0], "unchanged exchanges retain their projection identity");

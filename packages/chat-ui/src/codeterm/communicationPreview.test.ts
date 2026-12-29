import assert from "node:assert/strict";
import { communicationPreview } from "./communicationPreview";
import { communicationAttachmentCounts } from "./communicationAttachments";

assert.deepEqual(communicationAttachmentCounts({ id: "attachments", type: "user", content: "Question? ![first](/one.png) ![same](/one.png) [file](/two.txt) [site](https://example.test)", attachments: [{ id: "one", mimeType: "image/png", path: "/one.png" }] }), { images: 1, files: 1 });

assert.equal(communicationPreview("plan: pl_opaque\n## Changes\nbranch: lane/opaque\nsha: abcdef0123\n\n- **Delivered** [result](https://example.test)\nMore", "Message"), "Delivered result");
assert.equal(communicationPreview("## Changes\nplan: opaque\n", "Message"), "Message");
assert.equal(communicationPreview("First meaningful line\nSecond line", "Message"), "First meaningful line");

for (const sentence of [
  "1.25.3 is published and verified: https://example.test/releases/v1.25.3",
  "42 files are ready",
  "3.14 is the measured value",
  "1234567 observations were retained",
  "1234567",
  "-12 is the reported delta",
  "decafed coffee is ready",
  "deadbeef",
]) {
  assert.equal(communicationPreview(`plan: pl_opaque\n${sentence}`, "Report"), sentence);
}
assert.equal(communicationPreview("> - 1. **Delivered** the result", "Report"), "Delivered the result");
assert.equal(communicationPreview("2) Next action", "Report"), "Next action");
assert.equal(communicationPreview("abcdef01234567\n1.25.3 is ready", "Report"), "1.25.3 is ready");
for (const [body, preview] of [
  ["abcdef01234567 Fix the reader", "Fix the reader"],
  ["ABCDEF01234567 Fix the reader", "Fix the reader"],
  ["abc1234 1.25.3 is published", "1.25.3 is published"],
  ["abcdef Fix the reader", "abcdef Fix the reader"],
  [`${"a".repeat(39)}1 Fix the reader`, "Fix the reader"],
  [`${"a".repeat(40)}1 Fix the reader`, `${"a".repeat(40)}1 Fix the reader`],
]) {
  assert.equal(communicationPreview(body, "Report"), preview);
}

import assert from "node:assert/strict";
import { cleanToolText, clipCodePoints, headUnits, tailUnits } from "../textCut";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const emoji = "a😀b🎉c";

for (let units = 0; units <= emoji.length + 1; units += 1) {
  const head = headUnits(emoji, units);
  const tail = tailUnits(emoji, units);
  assert.ok(!LONE_SURROGATE.test(head) && !LONE_SURROGATE.test(tail), `cut at ${units} keeps pairs whole`);
  assert.ok(head.length <= units && tail.length <= units, `cut at ${units} stays within the bound`);
  assert.ok(head.length >= units - 1 && tail.length >= Math.min(units, emoji.length) - 1, `cut at ${units} drops at most one unit`);
  assert.ok(emoji.startsWith(head) && emoji.endsWith(tail));
}
assert.equal(headUnits("plain", 3), "pla");
assert.equal(tailUnits("plain", 3), "ain");
assert.equal(headUnits("plain", -1), "");
assert.equal(tailUnits("plain", 0), "", "a zero tail is empty, unlike slice(-0)");

const pairs = "😀🎉📋🗺💬".repeat(40);
for (let prefix = 0; prefix < 4; prefix += 1) {
  const summary = cleanToolText(`${"x".repeat(prefix)}echo ${pairs}`, "Command");
  assert.ok(!LONE_SURROGATE.test(summary), `summary stays well-formed (prefix ${prefix})`);
  assert.equal([...summary].length, 120);
  assert.ok(summary.endsWith("..."));
}
assert.equal(cleanToolText("😀".repeat(120), "Command"), "😀".repeat(120));
assert.equal(cleanToolText(" \n\t", "Command"), "Command");

for (let limit = 2; limit <= 12; limit += 1) {
  const clipped = clipCodePoints(pairs, limit);
  assert.ok(!LONE_SURROGATE.test(clipped), `clip to ${limit} keeps pairs whole`);
  assert.equal([...clipped].length, limit);
  assert.ok(pairs.startsWith(clipped.slice(0, -1)) && clipped.endsWith("…"));
}
assert.equal(clipCodePoints("😀".repeat(8), 8), "😀".repeat(8), "a text at the limit in code points is kept whole");
assert.equal(clipCodePoints("short", 8), "short");

console.log("textCut: ok");

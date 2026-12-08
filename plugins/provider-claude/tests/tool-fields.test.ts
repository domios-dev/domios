import assert from "node:assert/strict";
import { canonicalToolFields } from "../src/toolFields";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// A summary cut inside a surrogate pair serialized as a lone surrogate, and the host's
// JSON decoder then refused the whole parsed transcript window (empty chat snapshot).
const pairs = "😀🎉📋🗺💬".repeat(40);
for (let prefix = 0; prefix < 4; prefix += 1) {
  const command = `${"x".repeat(prefix)}echo ${pairs}`;
  const { summary, detail } = canonicalToolFields("Bash", { command });
  assert.ok(!LONE_SURROGATE.test(summary), `summary must stay well-formed (prefix ${prefix})`);
  assert.equal(detail, command);
  assert.equal([...summary].length, 120);
  assert.ok(summary.endsWith("..."));
}

const exact = "😀".repeat(120);
assert.equal(canonicalToolFields("Bash", { command: exact }).summary, exact, "120 code points are not truncated");
assert.equal(canonicalToolFields("Grep", { pattern: "a".repeat(121) }).summary, `${"a".repeat(117)}...`);

console.log("tool-fields: ok");

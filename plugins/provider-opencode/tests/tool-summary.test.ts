import assert from "node:assert/strict";
import { canonicalToolFields } from "../src/helpers";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const command = `echo ${"😀🎉📋🗺💬".repeat(40)}`;

for (const prefix of ["", "x"]) {
  const fields = canonicalToolFields("bash", { command: prefix + command });
  assert.ok(!LONE_SURROGATE.test(fields.summary), `bash summary keeps surrogate pairs whole (prefix "${prefix}")`);
  assert.equal([...fields.summary].length, 120);
  assert.equal(fields.detail, prefix + command);
}

console.log("tool-summary: ok");

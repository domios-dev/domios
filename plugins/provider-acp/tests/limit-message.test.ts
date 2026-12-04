import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyLimitMessage } from "../src/runtimeQuota";

const rows = JSON.parse(readFileSync(new URL("./fixtures/limit-message-rows.json", import.meta.url), "utf8")) as {content:string}[];
const contract = {prefix:"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ", suffix:".", reset:"duration" as const};
const now = 1_795_280_000_000;
for (const [index, row] of rows.entries()) {
  assert.deepEqual(classifyLimitMessage(row.content, contract, now), {
    retryable:false, retryableKind:"rate_limited_until", retryAtMs:now + (93 * 3600 + 58 * 60 + 30 - index) * 1000,
  });
  assert.equal(classifyLimitMessage(row.content, undefined, now), null);
}
assert.equal(classifyLimitMessage(rows[0].content + " extra", contract, now), null);

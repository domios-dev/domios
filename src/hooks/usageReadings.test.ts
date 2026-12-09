import assert from "node:assert/strict";
import test from "node:test";
import { createUsageReadings, sameJson, type UsageReading } from "./usageReadings";

test("a capsule mounted again starts from its scope's last reading, and a forgotten scope starts empty", () => {
  const readings = createUsageReadings<{ used: number }>(sameJson);
  assert.equal(readings.initial("a"), null);
  readings.remember("a", { used: 1 });
  assert.deepEqual(readings.initial("a"), { scope: "a", value: { used: 1 } });
  assert.equal(readings.initial("b"), null);
  readings.forget("a");
  assert.equal(readings.initial("a"), null);
});

test("an equal read keeps the held reading; a changed value or another scope replaces it", () => {
  const readings = createUsageReadings<{ used: number }>(sameJson);
  const held: UsageReading<{ used: number }> = { scope: "a", value: { used: 1 } };
  assert.equal(readings.remember("a", { used: 1 })(held), held);
  assert.deepEqual(readings.remember("a", { used: 2 })(held), { scope: "a", value: { used: 2 } });
  assert.deepEqual(readings.remember("b", { used: 1 })(held), { scope: "b", value: { used: 1 } });
  assert.deepEqual(readings.remember("a", { used: 1 })(null), { scope: "a", value: { used: 1 } });
});

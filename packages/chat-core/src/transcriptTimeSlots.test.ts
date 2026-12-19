import assert from "node:assert/strict";
import { test } from "node:test";
import { indexTranscriptTimeSlots } from "./transcriptTimeSlots";

test("timed slots preserve source position when timestamps go backwards", () => {
  const laterSlot = indexTranscriptTimeSlots([
    { slot: 2, at: 40 }, { slot: 4, at: 20 }, { slot: 7, at: 50 }, { slot: 10, at: 30 },
  ]);
  assert.equal(laterSlot(0, 25), 2);
  assert.equal(laterSlot(3, 25), 7);
  assert.equal(laterSlot(8, 25), 10);
  assert.equal(laterSlot(2, 40), 7);
  assert.equal(laterSlot(3, 50), Infinity);
});

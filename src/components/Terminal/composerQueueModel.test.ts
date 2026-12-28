import { describe, expect, it } from "vitest";
import { EMPTY_QUEUE, sameComposerQueue, type ComposerSendQueue } from "./composerQueueModel";

const queue = (preview = "hello", version = 1, appended = " more"): ComposerSendQueue => ({
  items: [{ sendId: "s1", correlationId: "c1", version, preview }],
  claimed: ["s0"],
  edits: [{ sendId: "s1", correlationId: "c1", version, appended }],
});

describe("composer queue reads", () => {
  it("treats a read of the queue already held as no change, including a fresh empty queue", () => {
    expect(sameComposerQueue(EMPTY_QUEUE, { items: [], claimed: [], edits: [] })).toBe(true);
    expect(sameComposerQueue(queue(), queue())).toBe(true);
  });

  it("sees every field a queued send shows or applies", () => {
    expect(sameComposerQueue(queue(), queue("hello!"))).toBe(false);
    expect(sameComposerQueue(queue(), queue("hello", 2))).toBe(false);
    expect(sameComposerQueue(queue(), queue("hello", 1, " other"))).toBe(false);
    expect(sameComposerQueue(queue(), { ...queue(), claimed: [] })).toBe(false);
    expect(sameComposerQueue(queue(), { ...queue(), items: [] })).toBe(false);
    expect(sameComposerQueue(queue(), { ...queue(), stopContinuationRunning: true })).toBe(false);
    expect(sameComposerQueue(queue(), { ...queue(), stopContinuationRunning: false })).toBe(true);
  });
});

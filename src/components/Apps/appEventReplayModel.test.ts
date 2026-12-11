import { describe, expect, it } from "vitest";
import {
  BoundedAppEventReplay,
  isReplayedAppEvent,
  pushBoundedQueue,
} from "./appEventReplayModel";

describe("BoundedAppEventReplay", () => {
  it("replays events posted before subscription in FIFO order and consumes them once", () => {
    const buffer = new BoundedAppEventReplay();
    buffer.record("self:app_1", "workspace-app-message", { seq: 1 }, 1_000);
    buffer.record("self:app_1", "workspace-app-message", { seq: 2 }, 1_050);
    buffer.record("self:app_1", "workspace-app-inspect-request", { request_id: "r1" }, 1_060);
    buffer.record("self:app_2", "workspace-app-message", { seq: 99 }, 1_070);

    expect(buffer.pendingCount("self:app_1")).toBe(3);
    expect(buffer.drain("self:app_1", "workspace-app-message", 1_100)).toEqual([{ seq: 1 }, { seq: 2 }]);
    expect(buffer.drain("self:app_1", "workspace-app-message", 1_100)).toEqual([]);
    expect(buffer.drain("self:app_1", "workspace-app-inspect-request", 1_100)).toEqual([{ request_id: "r1" }]);
    expect(buffer.drain("self:app_2", "workspace-app-message", 1_100)).toEqual([{ seq: 99 }]);
    expect(buffer.pendingCount()).toBe(0);
  });

  it("caps buffered events per bucket, evicting oldest entries first", () => {
    const buffer = new BoundedAppEventReplay({ maxPerBucket: 3 });
    for (let seq = 1; seq <= 5; seq += 1) {
      buffer.record("self:app_1", "workspace-app-message", { seq }, 1_000 + seq);
    }
    expect(buffer.drain("self:app_1", "workspace-app-message", 1_010)).toEqual([
      { seq: 3 },
      { seq: 4 },
      { seq: 5 },
    ]);
  });

  it("caps total buckets and evicts the stalest scope when full", () => {
    const buffer = new BoundedAppEventReplay({ maxBuckets: 2 });
    buffer.record("self:app_1", "workspace-app-message", { id: 1 }, 1_000);
    buffer.record("self:app_2", "workspace-app-message", { id: 2 }, 1_010);
    buffer.record("self:app_3", "workspace-app-message", { id: 3 }, 1_020);

    expect(buffer.drain("self:app_1", "workspace-app-message", 1_030)).toEqual([]);
    expect(buffer.drain("self:app_2", "workspace-app-message", 1_030)).toEqual([{ id: 2 }]);
    expect(buffer.drain("self:app_3", "workspace-app-message", 1_030)).toEqual([{ id: 3 }]);
  });

  it("expires stale events lazily from the injected clock without timers", () => {
    const buffer = new BoundedAppEventReplay({ maxAgeMs: 5_000 });
    buffer.record("self:app_1", "workspace-app-message", { seq: "old" }, 1_000);
    buffer.record("self:app_1", "workspace-app-message", { seq: "fresh" }, 4_500);

    expect(buffer.drain("self:app_1", "workspace-app-message", 7_000)).toEqual([{ seq: "fresh" }]);
  });

  it("clears all buckets for a closed surface scope without touching others", () => {
    const buffer = new BoundedAppEventReplay();
    buffer.record("self:app_1", "workspace-app-message", { seq: 1 }, 1_000);
    buffer.record("self:app_1", "workspace-app-inspect-request", { req: 1 }, 1_000);
    buffer.record("self:app_2", "workspace-app-message", { seq: 2 }, 1_000);

    buffer.clearScope("self:app_1");
    expect(buffer.pendingCount("self:app_1")).toBe(0);
    expect(buffer.drain("self:app_2", "workspace-app-message", 1_010)).toEqual([{ seq: 2 }]);
  });

  it("identifies replayed event types and bounds direct bridge queues", () => {
    expect(isReplayedAppEvent("workspace-app-message")).toBe(true);
    expect(isReplayedAppEvent("workspace-app-inspect-request")).toBe(true);
    expect(isReplayedAppEvent("workspace-app-drop-progress")).toBe(false);

    const queue: number[] = [];
    for (let n = 1; n <= 5; n += 1) pushBoundedQueue(queue, n, 3);
    expect(queue).toEqual([3, 4, 5]);
  });
});

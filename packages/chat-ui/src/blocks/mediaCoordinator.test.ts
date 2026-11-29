import assert from "node:assert/strict";
import test from "node:test";
import { createMediaCoordinator } from "./mediaCoordinator";

test("MediaCoordinator enforces single active playback across audio and video", () => {
  const coordinator = createMediaCoordinator();
  const paused: string[] = [];
  const offA = coordinator.registerPlayback({ id: "audio-1", kind: "audio", pause: () => paused.push("audio-1") });
  const offB = coordinator.registerPlayback({ id: "video-1", kind: "video", pause: () => paused.push("video-1") });
  const offC = coordinator.registerPlayback({ id: "audio-2", kind: "audio", pause: () => paused.push("audio-2") });

  coordinator.notifyPlay("audio-1");
  assert.deepEqual(paused, ["video-1", "audio-2"]);

  paused.length = 0;
  coordinator.notifyPlay("video-1");
  assert.deepEqual(paused, ["audio-1", "audio-2"]);

  offA();
  offB();
  offC();
  coordinator.reset();
});

test("MediaCoordinator enforces max-1 active WebGL viewer and triggers offscreen auto-pause/suspend", () => {
  let fireIntersect!: (entries: ReadonlyArray<{ target: Element; isIntersecting: boolean }>) => void;
  const observed = new Set<Element>();
  const coordinator = createMediaCoordinator((callback) => {
    fireIntersect = callback;
    return {
      observe: (el) => { observed.add(el); },
      unobserve: (el) => { observed.delete(el); },
      disconnect: () => { observed.clear(); },
    };
  });

  const suspended: string[] = [];
  coordinator.claimWebGl("viewer-1", () => suspended.push("viewer-1"));
  assert.equal(coordinator.getActiveWebGlId(), "viewer-1");
  assert.deepEqual(suspended, []);

  coordinator.claimWebGl("viewer-2", () => suspended.push("viewer-2"));
  assert.deepEqual(suspended, ["viewer-1"]);
  assert.equal(coordinator.getActiveWebGlId(), "viewer-2");

  const fakeEl = {} as Element;
  let offscreenCalls = 0;
  const stop = coordinator.observeOffscreen(fakeEl, () => { offscreenCalls += 1; });
  assert.equal(observed.has(fakeEl), true);

  fireIntersect([{ target: fakeEl, isIntersecting: true }]);
  assert.equal(offscreenCalls, 0);

  fireIntersect([{ target: fakeEl, isIntersecting: false }]);
  assert.equal(offscreenCalls, 1);

  stop();
  assert.equal(observed.has(fakeEl), false);
  coordinator.releaseWebGl("viewer-2");
  assert.equal(coordinator.getActiveWebGlId(), null);
  coordinator.reset();
});

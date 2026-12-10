import { describe, expect, it } from "vitest";
import { resolveAppSurfaceBackend } from "../appSurfaceHost";
import {
  changedSyncEntries,
  decideSurfacePresentation,
  livenessAnswered,
  livenessTick,
  startLiveness,
  orphanedSurfaceKeys,
  revealStep,
  snapToDevicePixels,
  surfacesHeldOverCovering,
  stillFitsSlot,
  syncEntryFor,
  type HostLayer,
  type StackingCandidate,
  type NativeSurfaceSyncEntry,
  type SurfacePresentationInput,
} from "./nativeSurfaceModel";

const slot = { x: 100, y: 50, width: 400, height: 300 };

function input(overrides: Partial<SurfacePresentationInput> = {}): SurfacePresentationInput {
  return {
    key: "self:app-a",
    slotRect: slot,
    visible: true,
    z: 26,
    layers: [],
    hostCover: false,
    moving: false,
    ...overrides,
  };
}

describe("resolveAppSurfaceBackend", () => {
  const base = { nativeChildWebviews: true, mode: "docked" as const, isSurfaceApp: false, embedded: false };

  it("chooses the native webview only from the platform capability", () => {
    expect(resolveAppSurfaceBackend(base)).toBe("native-webview");
    expect(resolveAppSurfaceBackend({ ...base, nativeChildWebviews: false })).toBe("iframe");
    expect(resolveAppSurfaceBackend({ ...base, nativeChildWebviews: null })).toBe("pending");
  });

  it("keeps detached windows, surface apps and the embedded child page on the iframe backend", () => {
    expect(resolveAppSurfaceBackend({ ...base, mode: "detached" })).toBe("iframe");
    expect(resolveAppSurfaceBackend({ ...base, isSurfaceApp: true })).toBe("iframe");
    expect(resolveAppSurfaceBackend({ ...base, embedded: true })).toBe("iframe");
  });

  it("covers full, docked and floating modes", () => {
    for (const mode of ["full", "docked", "floating"] as const) {
      expect(resolveAppSurfaceBackend({ ...base, mode })).toBe("native-webview");
    }
  });
});

describe("snapToDevicePixels", () => {
  it("rounds edges, so neighbouring slots share one device-pixel boundary", () => {
    const left = snapToDevicePixels({ x: 0.3, y: 0, width: 100.4, height: 10 }, 1.5);
    const right = snapToDevicePixels({ x: 100.7, y: 0, width: 50, height: 10 }, 1.5);
    expect(left.x + left.width).toBe(right.x);
    expect(left).toEqual({ x: 0, y: 0, width: 151, height: 15 });
  });

  it("falls back to 1x for an invalid ratio and never reports negative sizes", () => {
    expect(snapToDevicePixels({ x: 1.4, y: 2.6, width: -5, height: 3 }, Number.NaN)).toEqual({
      x: 1,
      y: 3,
      width: 0,
      height: 3,
    });
  });
});

describe("decideSurfacePresentation", () => {
  it("shows a visible, unobstructed slot live", () => {
    expect(decideSurfacePresentation(input())).toEqual({ kind: "live", rect: slot });
  });

  it("hides when the slot is invisible, unlaid-out or empty", () => {
    expect(decideSurfacePresentation(input({ visible: false })).kind).toBe("hidden");
    expect(decideSurfacePresentation(input({ slotRect: null })).kind).toBe("hidden");
    expect(decideSurfacePresentation(input({ slotRect: { ...slot, width: 0 } })).kind).toBe("hidden");
  });

  it("covers the slot while a higher host layer intersects it", () => {
    const menu: HostLayer = { rect: { x: 450, y: 60, width: 200, height: 120 }, z: Infinity };
    expect(decideSurfacePresentation(input({ layers: [menu] }))).toEqual({
      kind: "covered",
      rect: slot,
      reason: "overlay",
    });
  });

  it("ignores layers that only touch the edge, sit below, or are its own chrome", () => {
    const touching: HostLayer = { rect: { x: 500, y: 50, width: 50, height: 50 }, z: Infinity };
    const below: HostLayer = { rect: slot, z: 10 };
    const own: HostLayer = { rect: slot, z: 99, ownerKey: "self:app-a" };
    expect(decideSurfacePresentation(input({ layers: [touching, below, own] })).kind).toBe("live");
  });

  it("covers a docked app under a floating app's chrome", () => {
    const floatingChrome: HostLayer = { rect: { x: 300, y: 200, width: 300, height: 200 }, z: 45, ownerKey: "self:app-b" };
    expect(decideSurfacePresentation(input({ layers: [floatingChrome] })).kind).toBe("covered");
    expect(decideSurfacePresentation(input({ z: 45, key: "self:app-b", layers: [floatingChrome] })).kind).toBe("live");
  });

  it("covers for host-drawn content and while moving, hidden still wins", () => {
    expect(decideSurfacePresentation(input({ hostCover: true }))).toMatchObject({ kind: "covered", reason: "host" });
    expect(decideSurfacePresentation(input({ moving: true }))).toMatchObject({ kind: "covered", reason: "moving" });
    expect(decideSurfacePresentation(input({ moving: true, visible: false })).kind).toBe("hidden");
  });
});

describe("revealStep", () => {
  it("shows a surface coming back from hidden one host frame later, never in the frame that reveals its slot", () => {
    const first = revealStep({ wasHidden: true, decidedLive: true, armed: false });
    expect(first).toEqual({ hold: true, armed: true });
    expect(revealStep({ wasHidden: true, decidedLive: true, armed: first.armed })).toEqual({ hold: false, armed: false });
  });

  it("does not delay surfaces that were already on screen and disarms when the slot hides again", () => {
    expect(revealStep({ wasHidden: false, decidedLive: true, armed: false }).hold).toBe(false);
    expect(revealStep({ wasHidden: true, decidedLive: false, armed: true })).toEqual({ hold: false, armed: false });
  });
});

describe("surfacesHeldOverCovering", () => {
  const docked: StackingCandidate = { key: "docked", rect: slot, z: 26, goingLive: false, covering: true };
  const floating: StackingCandidate = {
    key: "floating",
    rect: { x: 300, y: 200, width: 300, height: 200 },
    z: 45,
    goingLive: true,
    covering: false,
  };

  it("holds a surface going live over a lower one still on screen for its snapshot", () => {
    expect(surfacesHeldOverCovering([docked, floating])).toEqual(new Set(["floating"]));
  });

  it("releases it once the lower one is covered, and never holds an already live or higher-covered surface", () => {
    expect(surfacesHeldOverCovering([{ ...docked, covering: false }, floating]).size).toBe(0);
    expect(surfacesHeldOverCovering([docked, { ...floating, goingLive: false }]).size).toBe(0);
    expect(surfacesHeldOverCovering([{ ...docked, z: 50 }, floating]).size).toBe(0);
    expect(surfacesHeldOverCovering([docked, { ...floating, rect: { x: 600, y: 0, width: 10, height: 10 } }]).size).toBe(0);
  });
});

describe("sync entries", () => {
  it("never moves or resizes a webview that is off screen, and snaps live bounds", () => {
    const live = syncEntryFor("k", { kind: "live", rect: slot }, 2, undefined);
    expect(live).toEqual({ key: "k", bounds: { x: 200, y: 100, width: 800, height: 600 }, visible: true });
    const hidden = syncEntryFor("k", { kind: "hidden" }, 2, live);
    expect(hidden).toEqual({ ...live, visible: false });
    const covered = syncEntryFor("k", { kind: "covered", rect: { ...slot, x: 110, width: 500 }, reason: "moving" }, 2, live);
    expect(covered).toEqual({ ...live, visible: false });
    const firstCovered = syncEntryFor("k", { kind: "covered", rect: { ...slot, x: 110 }, reason: "overlay" }, 2, undefined);
    expect(firstCovered).toEqual({ key: "k", bounds: { x: 220, y: 100, width: 800, height: 600 }, visible: false });
    // Covered at rest, its hidden webview takes the slot's current size so the still fits it.
    const resizedCovered = syncEntryFor("k", { kind: "covered", rect: { ...slot, height: 600 }, reason: "overlay" }, 2, live);
    expect(resizedCovered).toEqual({ key: "k", bounds: { x: 200, y: 100, width: 800, height: 1200 }, visible: false });
  });

  it("keeps a still only for the slot size it was taken at", () => {
    expect(stillFitsSlot({ width: 400, height: 300 }, slot)).toBe(true);
    expect(stillFitsSlot({ width: 400, height: 150 }, slot)).toBe(false);
    expect(stillFitsSlot(undefined, slot)).toBe(false);
  });

  it("sends only entries whose native state changed", () => {
    const a: NativeSurfaceSyncEntry = { key: "a", bounds: { x: 0, y: 0, width: 10, height: 10 }, visible: true };
    const b: NativeSurfaceSyncEntry = { ...a, key: "b" };
    const previous = new Map([
      ["a", a],
      ["b", b],
    ]);
    const moved = { ...b, bounds: { ...b.bounds, x: 1 } };
    const c = { ...a, key: "c" };
    expect(changedSyncEntries(previous, [a, moved, c]).map((entry) => entry.key)).toEqual(["b", "c"]);
  });

  it("orphans only keys that no slot claimed in the frame, so remounts keep their webview", () => {
    expect(orphanedSurfaceKeys(["a", "b", "c"], new Set(["a", "c"]))).toEqual(["b"]);
  });
});

describe("surface liveness", () => {
  const config = { intervalMs: 5_000, missLimit: 3 };

  function run(ticks: number[], answer: (seq: number, at: number) => boolean) {
    let state = startLiveness(0);
    const actions: string[] = [];
    for (const at of ticks) {
      const step = livenessTick(state, at, config);
      state = step.state;
      actions.push(step.action.kind);
      if (step.action.kind === "ping" && answer(step.action.seq, at)) state = livenessAnswered(state, step.action.seq);
    }
    return actions;
  }

  const onTime = (count: number) => Array.from({ length: count }, (_, index) => (index + 1) * 5_000);

  it("declares a page that stops answering hung after three missed pings", () => {
    expect(run(onTime(5), () => false)).toEqual(["ping", "ping", "ping", "hung", "ping"]);
  });

  it("keeps a page that answers, even late, alive", () => {
    expect(run(onTime(12), (seq) => seq % 2 === 0)).not.toContain("hung");
  });

  it("never counts a host suspension (sleep, App Nap, throttled timers) as a hang", () => {
    // Two pings unanswered, the host sleeps for an hour, then the page answers right after waking.
    const ticks = [5_000, 10_000, 15_000, 3_615_000, 3_620_000, 3_625_000];
    expect(run(ticks, (_seq, at) => at >= 3_620_000)).not.toContain("hung");
    // Timers throttled to once a minute while occluded: every tick is a suspension, never a miss.
    expect(run([60_000, 120_000, 180_000, 240_000, 300_000], () => false)).not.toContain("hung");
  });

  it("still catches a hang that starts after a wake", () => {
    expect(run([5_000, 3_605_000, 3_610_000, 3_615_000, 3_620_000], () => false)).toEqual(["ping", "ping", "ping", "ping", "hung"]);
  });

  it("ignores an answer to a ping older than the outstanding one", () => {
    const pinged = livenessTick(startLiveness(0, 7), 5_000, config).state;
    expect(livenessAnswered(pinged, 3).outstanding).not.toBeNull();
    expect(livenessAnswered(pinged, null).outstanding).toBeNull();
  });
});

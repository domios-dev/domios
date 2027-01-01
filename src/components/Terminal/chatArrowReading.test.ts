import { describe, expect, it } from "vitest";
import { chatArrowReading, chatReadingIntent } from "./chatArrowReading";
import { MountedLayoutChain } from "./chatMountedWindow";

describe("chat arrow reading", () => {
  const view = { top: 100, bottom: 600 };

  it.each([
    [1, { top: 900, bottom: 1000 }, "scroll", 40],
    [-1, { top: -300, bottom: 0 }, "scroll", -40],
    [1, null, "scroll", 40],
    [-1, null, "scroll", -40],
    [1, { top: 200, bottom: 280 }, "move", 0],
    [-1, { top: 200, bottom: 280 }, "move", 0],
    [1, { top: 580, bottom: 620 }, "move", 20],
    [-1, { top: 80, bottom: 120 }, "move", -20],
    [1, { top: 580, bottom: 1600 }, "move", 40],
    [-1, { top: -900, bottom: 120 }, "move", -40],
    [1, { top: 0, bottom: 80 }, "scroll", 40],
    [-1, { top: 620, bottom: 700 }, "scroll", -40],
    [1, { top: 590, bottom: 606.5 }, "move", 6.5],
    [-1, { top: 93.5, bottom: 110 }, "move", -6.5],
  ] as const)("direction %s with next %j chooses %s by %s px", (direction, next, kind, delta) => {
    const here = { id: "here", top: -1000, bottom: 2000 };
    const parts = next ? direction > 0 ? [here, { id: "next", ...next }] : [{ id: "next", ...next }, here] : [here];
    expect(chatArrowReading(view, parts, "here", direction)).toMatchObject({ kind, delta });
  });

  it.each([1, -1] as const)("reads unseen text evenly before entering the next part in direction %s", direction => {
    let top = 100;
    const next = direction > 0 ? { top: 990, bottom: 1030 } : { top: -330, bottom: -290 };
    for (let press = 0; press < 13; press++) {
      const current = { id: "current", top: direction > 0 ? 0 : next.bottom, bottom: direction > 0 ? next.top : 1000 };
      const parts = direction > 0 ? [current, { id: "next", ...next }] : [{ id: "next", ...next }, current];
      const decision = chatArrowReading({ top, bottom: top + 500 }, parts, "current", direction);
      expect(decision.delta * direction).toBeGreaterThanOrEqual(0);
      expect(Math.abs(decision.delta)).toBeLessThanOrEqual(40);
      if (decision.kind === "move") {
        expect(press).toBeGreaterThan(0);
        return;
      }
      expect(decision.delta).toBe(direction * 40);
      top += decision.delta;
    }
    throw new Error("The next part was never reached");
  });

  it.each([
    [1, "older", "first"],
    [-1, "newer", "last"],
  ] as const)("recovers a cursor left behind by paging in direction %s without scrolling", (direction, focused, id) => {
    const parts = [
      { id: "older", top: -300, bottom: 0 }, { id: "first", top: 120, bottom: 200 },
      { id: "last", top: 400, bottom: 580 }, { id: "newer", top: 700, bottom: 900 },
    ];
    expect(chatArrowReading(view, parts, focused, direction)).toEqual({ kind: "move", id, delta: 0 });
  });

  it.each([1, -1] as const)("recovers to a filling visible part in direction %s, then reads it", direction => {
    const parts = [{ id: "visible", top: 0, bottom: 800 }];
    expect(chatArrowReading(view, parts, "offscreen", direction)).toEqual({ kind: "move", id: "visible", delta: 0 });
    expect(chatArrowReading(view, parts, "visible", direction)).toEqual({ kind: "scroll", delta: direction * 40 });
  });

  it.each([1, -1] as const)("recovers when the next logical part is on the wrong side in direction %s", direction => {
    const current = { id: "current", top: -1000, bottom: 2000 };
    const behind = direction > 0 ? { id: "behind", top: -100, bottom: 0 } : { id: "behind", top: 700, bottom: 800 };
    const seen = { id: "seen", top: 200, bottom: 300 };
    const parts = direction > 0 ? [current, behind, seen] : [seen, behind, current];
    expect(chatArrowReading(view, parts, "current", direction)).toEqual({ kind: "move", id: "seen", delta: 0 });
  });

  it("keeps a stopped layout chain stopped across ten clamped held-key decisions", () => {
    const chain = new MountedLayoutChain();
    for (let index = 0; index < 12; index++) chain.publish();
    expect(chain.publish()).toBe(false);
    for (let repeat = 0; repeat < 10; repeat++) {
      const intent = chatReadingIntent(1000, 1000, 40, true);
      expect(intent).toBeNull();
      if (intent?.reset) chain.reset();
      expect(chain.stopped).toBe(true);
    }
    expect(chatReadingIntent(1000, 1000, -40, true)).toEqual({ kind: "reading", delta: -40, reset: false });
    expect(chatReadingIntent(1000, 1000, -40, false)).toEqual({ kind: "reading", delta: -40, reset: true });
    expect(chatReadingIntent(0, 1000, -40, false)).toBeNull();
  });
});

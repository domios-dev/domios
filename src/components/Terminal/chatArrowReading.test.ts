import { describe, expect, it } from "vitest";
import { chatArrowReading } from "./chatArrowReading";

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
    expect(chatArrowReading(view, next, direction)).toEqual({ kind, delta });
  });

  it.each([1, -1] as const)("reads unseen text evenly before entering the next part in direction %s", direction => {
    let top = 100;
    const next = direction > 0 ? { top: 990, bottom: 1030 } : { top: -330, bottom: -290 };
    for (let press = 0; press < 13; press++) {
      const decision = chatArrowReading({ top, bottom: top + 500 }, next, direction);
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
});

import { describe, expect, it } from "vitest";
import {
  computeHeaderOverflowHidden,
  OVERFLOW_ENTER_MARGIN_PX,
  OVERFLOW_EXIT_MARGIN_PX,
} from "./tabHeaderOverflowModel";

function settle(
  chipWidths: readonly number[],
  fullWidth: number,
  mountedTriggerWidth: number,
  gap: number,
  startOverflowing: boolean,
  triggerDrift = 0,
): { hidden: ReadonlySet<number>; transitions: number; history: number[] } {
  let overflowing = startOverflowing;
  let lastHidden: ReadonlySet<number> = new Set();
  const history: number[] = [];
  let transitions = 0;

  for (let step = 0; step < 6; step += 1) {
    const triggerWidth = overflowing ? mountedTriggerWidth : 0;
    const availableWidth = overflowing ? fullWidth + triggerDrift : fullWidth;
    const hidden = computeHeaderOverflowHidden({
      chipWidths,
      availableWidth,
      triggerWidth,
      gap,
      overflowing,
    });
    const nextOverflowing = hidden.size > 0;
    history.push(hidden.size);
    if (step > 0 && hidden.size === lastHidden.size && nextOverflowing === overflowing) {
      return { hidden, transitions, history };
    }
    if (nextOverflowing !== overflowing) transitions += 1;
    overflowing = nextOverflowing;
    lastHidden = hidden;
  }

  return { hidden: lastHidden, transitions, history };
}

describe("computeHeaderOverflowHidden", () => {
  it("returns empty set when there are no positive-width chips or all chips fit", () => {
    expect([...computeHeaderOverflowHidden({
      chipWidths: [],
      availableWidth: 200,
      triggerWidth: 0,
      gap: 6,
      overflowing: false,
    })]).toEqual([]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [0, 0],
      availableWidth: 200,
      triggerWidth: 0,
      gap: 6,
      overflowing: false,
    })]).toEqual([]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [140, 0, 76],
      availableWidth: 230,
      triggerWidth: 0,
      gap: 6,
      overflowing: false,
    })]).toEqual([]);
  });

  it("hides trailing chips in priority order and ignores zero-width placeholders", () => {
    expect([...computeHeaderOverflowHidden({
      chipWidths: [140, 0, 90, 40],
      availableWidth: 240,
      triggerWidth: 48,
      gap: 6,
      overflowing: true,
    })]).toEqual([2, 3]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [140, 76],
      availableWidth: 40,
      triggerWidth: 48,
      gap: 6,
      overflowing: true,
    })]).toEqual([0, 1]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [100, 100],
      availableWidth: 207,
      triggerWidth: 0,
      gap: 6,
      overflowing: true,
    })]).toEqual([1]);
  });

  it("never oscillates between overflow and non-overflow across boundary and DPR-3 fractional widths", () => {
    const chipWidths = [145 + 1 / 3, 76 + 2 / 3, 78 + 1 / 3];
    const gap = 6;
    const triggerWidth = 52 + 2 / 3;
    const totalWidth = chipWidths.reduce((sum, width) => sum + width, 0) + gap * (chipWidths.length - 1);

    for (const drift of [-2 / 3, -1 / 3, 0, 1 / 3, 2 / 3]) {
      for (const startOverflowing of [false, true]) {
        for (let offset = -2; offset <= 5; offset += 0.1) {
          const fullWidth = totalWidth + offset;
          const result = settle(chipWidths, fullWidth, triggerWidth, gap, startOverflowing, drift);
          expect(result.transitions, `offset=${offset.toFixed(2)} drift=${drift.toFixed(2)} start=${startOverflowing}`).toBeLessThanOrEqual(1);
          expect(result.history.length, `offset=${offset.toFixed(2)} drift=${drift.toFixed(2)} start=${startOverflowing}`).toBeLessThanOrEqual(3);
        }
      }
    }
  });

  it("settles within 1 px of the boundary without flapping when the trigger mounts", () => {
    const chipWidths = [140, 76, 62.333333333333336];
    const gap = 6;
    const triggerWidth = 48.333333333333336;
    const totalWidth = 140 + 6 + 76 + 6 + 62.333333333333336;

    for (const delta of [-0.5, -0.33, -0.01, 0, 0.01, 0.33, 0.5, 0.99]) {
      const fromOpen = settle(chipWidths, totalWidth + delta, triggerWidth, gap, false);
      expect([...fromOpen.hidden]).toEqual([2]);
      expect(fromOpen.transitions).toBe(1);

      const fromOverflow = settle(chipWidths, totalWidth + delta, triggerWidth, gap, true);
      expect([...fromOverflow.hidden]).toEqual([2]);
      expect(fromOverflow.transitions).toBe(0);
    }
  });

  it("holds overflow across the hysteresis band and exits cleanly once widened past exit margin", () => {
    const chipWidths = [140, 76, 62];
    const gap = 6;
    const triggerWidth = 48;
    const totalWidth = 290;

    const inDeadband = totalWidth + (OVERFLOW_ENTER_MARGIN_PX + OVERFLOW_EXIT_MARGIN_PX) / 2;
    expect([...computeHeaderOverflowHidden({
      chipWidths,
      availableWidth: inDeadband,
      triggerWidth: 0,
      gap,
      overflowing: false,
    })]).toEqual([]);
    expect([...computeHeaderOverflowHidden({
      chipWidths,
      availableWidth: inDeadband,
      triggerWidth,
      gap,
      overflowing: true,
    })]).toEqual([2]);

    const exited = settle(chipWidths, totalWidth + OVERFLOW_EXIT_MARGIN_PX + 0.01, triggerWidth, gap, true);
    expect([...exited.hidden]).toEqual([]);
    expect(exited.transitions).toBe(1);
  });

  it("applies enter margin slack to rowLimit, counts in-flow zero-width gaps, and honors DOM-clipped floor", () => {
    expect([...computeHeaderOverflowHidden({
      chipWidths: [140, 79.5, 60],
      availableWidth: 274,
      triggerWidth: 48,
      gap: 6,
      overflowing: true,
    })]).toEqual([1, 2]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [100, 0, 100],
      availableWidth: 210,
      triggerWidth: 0,
      gap: 6,
      overflowing: false,
      inFlow: [true, true, true],
    })]).toEqual([2]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [100, 0],
      availableWidth: 104,
      triggerWidth: 0,
      gap: 6,
      overflowing: false,
      inFlow: [true, true],
    })]).toEqual([]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [140, 70, 60],
      availableWidth: 280,
      triggerWidth: 48,
      gap: 6,
      overflowing: true,
      domClipped: new Set([1, 2]),
    })]).toEqual([1, 2]);

    expect([...computeHeaderOverflowHidden({
      chipWidths: [140, 70],
      availableWidth: 230,
      triggerWidth: 0,
      gap: 6,
      overflowing: false,
      domClipped: new Set([1]),
    })]).toEqual([1]);
  });
});

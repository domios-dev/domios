import { describe, expect, it } from "vitest";
import { answerRateUs, DAY_MS, INITIAL_RATE_US, isRateUsDue, parseRateUs, recordActivity, type RateUsState } from "./rateUsModel";

const T0 = Date.UTC(2026, 10, 2, 9, 0);
const used = (first: number, ...days: string[]): RateUsState => ({ ...INITIAL_RATE_US, first_seen: first, days });

describe("rate-us eligibility", () => {
  it("records the first sighting and each new day, and stops learning after two days", () => {
    const first = recordActivity(INITIAL_RATE_US, T0, "d1");
    expect(first).toEqual(used(T0, "d1"));
    expect(recordActivity(first, T0 + 1000, "d1")).toBe(first);
    const second = recordActivity(first, T0 + DAY_MS, "d2");
    expect(second).toEqual(used(T0, "d1", "d2"));
    expect(recordActivity(second, T0 + 2 * DAY_MS, "d3")).toBe(second);
  });

  it("is due only after 24 h since first seen and activity on two distinct days", () => {
    expect(isRateUsDue(INITIAL_RATE_US, T0)).toBe(false);
    expect(isRateUsDue(used(T0, "d1"), T0 + 3 * DAY_MS)).toBe(false);
    expect(isRateUsDue(used(T0, "d1", "d2"), T0 + DAY_MS - 1)).toBe(false);
    expect(isRateUsDue(used(T0, "d1", "d2"), T0 + DAY_MS)).toBe(true);
  });

  it("every answer ends the one-time invitation permanently", () => {
    const due = used(T0, "d1", "d2");
    for (const action of ["star", "never", "later"] as const) {
      const answered = answerRateUs(due, action);
      expect(answered.done).toBe(true);
      expect(isRateUsDue(answered, T0 + 100 * DAY_MS)).toBe(false);
      expect(recordActivity(answered, T0 + DAY_MS, "d9")).toBe(answered);
    }
  });

  it("parses a damaged or foreign entry into a safe state", () => {
    expect(parseRateUs(undefined)).toEqual(INITIAL_RATE_US);
    expect(parseRateUs("nope")).toEqual(INITIAL_RATE_US);
    expect(parseRateUs({ first_seen: -5, days: ["a", 3, "a", "b", "c"], snoozes: "x", snooze_until: Infinity, done: "yes" }))
      .toEqual({ first_seen: 0, days: ["b", "c"], snoozes: 0, snooze_until: 0, done: false });
    const stored = answerRateUs(used(T0, "d1", "d2"), "later");
    expect(parseRateUs(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
  });

});

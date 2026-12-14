import { describe, expect, it } from "vitest";
import { cellsFromGroup, labelCohort, labelSiblings, wilson, type CohortCell } from "../src/cohort/cohort";
import { RULES } from "../src/cohort/rules";

/** Successes that give at most `rate` failures out of `n`. */
function okAtFailRate(n: number, rate: number): number {
  return n - Math.ceil(n * rate - 1e-9);
}

/** Successes for a clearly reliable cell: no misses. */
const BIG = RULES.minN * 10;

function cell(id: string, over: Partial<CohortCell> = {}): CohortCell {
  return { id, n: BIG, firstPassOk: BIG, quotaPerTask: 2, tokensPerTask: 2_000, minutesPerTask: 5, ...over };
}

const labelOf = (verdict: ReturnType<typeof labelCohort>, id: string) => verdict.cells.find((c) => c.id === id)!;

describe("labelCohort", () => {
  it("keeps both cells optimal when the rival is cheaper by less than costMargin", () => {
    const verdict = labelCohort(
      [cell("low", { tokensPerTask: 1_030_000, quotaPerTask: null }), cell("medium", { tokensPerTask: 930_000, quotaPerTask: null })],
      RULES,
    );
    expect(labelOf(verdict, "low")).toMatchObject({ label: "optimal", advice: "keep" });
    expect(labelOf(verdict, "medium")).toMatchObject({ label: "optimal", advice: "keep" });
  });

  it("keeps an unknown-effort cell out of the gate and the Pareto step, so it cannot make a named cell overkill", () => {
    const verdict = labelCohort(
      [cell("medium", { quotaPerTask: 4 }), cell("unknown", { quotaPerTask: 1, effortUnknown: true })],
      RULES,
    );
    expect(labelOf(verdict, "unknown")).toMatchObject({ label: "unknown effort", advice: "explore" });
    expect(labelOf(verdict, "medium").label).not.toBe("overkill");
    expect(labelOf(verdict, "medium").advice).not.toBe("try_cheaper");
    expect(verdict.bestId).toBe("medium");
    expect(verdict.exploratory).toBe(true);
  });

  it("flags a cell whose first pass fails at the raise rate as under-powered", () => {
    const verdict = labelCohort(
      [cell("best"), cell("weak", { firstPassOk: okAtFailRate(BIG, RULES.raiseFailRate), quotaPerTask: 0.5 })],
      RULES,
    );
    expect(labelOf(verdict, "weak")).toMatchObject({ label: "under-powered", advice: "raise_effort_or_model" });
    expect(labelOf(verdict, "best").label).toBe("optimal");
  });

  it("gates on quality before cost: a cheap but unreliable cell never wins", () => {
    const verdict = labelCohort(
      [cell("best"), cell("cheap", { firstPassOk: okAtFailRate(BIG, RULES.raiseFailRate), quotaPerTask: 0.01, minutesPerTask: 0.1 })],
      RULES,
    );
    expect(labelOf(verdict, "best")).toMatchObject({ label: "optimal", advice: "keep" });
  });

  it("calls the dearer of two comparable cells overkill when the other is cheaper and not slower", () => {
    const verdict = labelCohort([cell("dear", { quotaPerTask: 4 }), cell("cheap", { quotaPerTask: 1 })], RULES);
    expect(labelOf(verdict, "dear")).toMatchObject({ label: "overkill", advice: "try_cheaper" });
    expect(labelOf(verdict, "cheap")).toMatchObject({ label: "optimal", advice: "keep" });
    expect(verdict.exploratory).toBe(false);
  });

  it("calls the slower cell overkill when a comparable rival is faster beyond timeMargin, even if costlier", () => {
    const verdict = labelCohort(
      [cell("fast", { quotaPerTask: 4, minutesPerTask: 2 }), cell("slow", { quotaPerTask: 1, minutesPerTask: 9 })],
      RULES,
    );
    expect(labelOf(verdict, "slow")).toMatchObject({ label: "overkill", advice: "try_faster" });
    expect(labelOf(verdict, "slow").reason).toContain("2 min");
    expect(labelOf(verdict, "fast").label).toBe("optimal");
    expect(verdict.timeBasis).toBe("model");
  });

  it("lets cost decide inside the time margin and at its exact boundary", () => {
    const base = 10;
    const inside = labelCohort(
      [cell("dear", { quotaPerTask: 4, minutesPerTask: base }), cell("cheap", { quotaPerTask: 1, minutesPerTask: base * (1 + RULES.timeMargin) })],
      RULES,
    );
    expect(labelOf(inside, "dear").label).toBe("overkill");
    expect(labelOf(inside, "cheap").label).toBe("optimal");
    const slowCheap = (rivalMinutes: number) =>
      labelCohort(
        [cell("slow", { quotaPerTask: 1, minutesPerTask: base }), cell("fast", { quotaPerTask: 4, minutesPerTask: rivalMinutes })],
        RULES,
      );
    expect(labelOf(slowCheap(base * (1 - RULES.timeMargin)), "slow").label).toBe("optimal");
    expect(labelOf(slowCheap(base * (1 - RULES.timeMargin) - 0.01), "slow").label).toBe("overkill");
  });

  it("never lets a faster cell that fails the quality gate make a reliable slower cell overkill", () => {
    const verdict = labelCohort(
      [cell("reliable", { minutesPerTask: 9 }), cell("fast", { firstPassOk: okAtFailRate(BIG, RULES.raiseFailRate), minutesPerTask: 1, quotaPerTask: 0.1 })],
      RULES,
    );
    expect(labelOf(verdict, "fast").label).toBe("under-powered");
    expect(labelOf(verdict, "reliable").label).toBe("optimal");
  });

  it("does not compare cells with unknown time, and never reads it as zero", () => {
    const verdict = labelCohort(
      [cell("a", { minutesPerTask: null, quotaPerTask: 1 }), cell("b", { minutesPerTask: 9, quotaPerTask: 4 })],
      RULES,
    );
    expect(verdict.timeBasis).toBe("none");
    expect(verdict.cells.map((c) => c.label)).toEqual(["optimal", "optimal"]);
  });

  it("prefers wall minutes over model minutes when every cell has them", () => {
    const verdict = labelCohort(
      [
        cell("a", { minutesPerTask: 1, wallMinutesPerTask: 20, quotaPerTask: 1 }),
        cell("b", { minutesPerTask: 5, wallMinutesPerTask: 4, quotaPerTask: 4 }),
      ],
      RULES,
    );
    expect(verdict.timeBasis).toBe("wall");
    expect(labelOf(verdict, "a").label).toBe("overkill");
  });

  it("falls back to tokens for every cell when one comparable cell has unknown quota, never treating it as 0", () => {
    const verdict = labelCohort(
      [cell("a", { quotaPerTask: null, tokensPerTask: 9_000 }), cell("b", { quotaPerTask: 1, tokensPerTask: 1_000 })],
      RULES,
    );
    expect(verdict.costBasis).toBe("tokens");
    expect(labelOf(verdict, "a").label).toBe("overkill");
    expect(labelOf(verdict, "b").label).toBe("optimal");
  });

  it("uses quota when every comparable cell has it", () => {
    expect(labelCohort([cell("a"), cell("b")], RULES).costBasis).toBe("quota");
  });

  it("never calls a cell with no cost data overkill", () => {
    const verdict = labelCohort(
      [cell("blind", { quotaPerTask: null, tokensPerTask: null }), cell("known", { quotaPerTask: null, tokensPerTask: 1 })],
      RULES,
    );
    expect(labelOf(verdict, "blind").label).toBe("optimal");
    const none = labelCohort(
      [cell("x", { quotaPerTask: null, tokensPerTask: null }), cell("y", { quotaPerTask: null, tokensPerTask: null })],
      RULES,
    );
    expect(none.costBasis).toBe("none");
    expect(none.cells.every((c) => c.label === "optimal")).toBe(true);
  });

  it("never ranks a cell below minN: not enough data, never best, never optimal or overkill", () => {
    const thin = cell("thin", { n: RULES.minN - 1, firstPassOk: RULES.minN - 1, quotaPerTask: 0.01 });
    const verdict = labelCohort([thin, cell("a"), cell("b", { quotaPerTask: 9 })], RULES);
    expect(labelOf(verdict, "thin")).toMatchObject({ label: "not enough data", advice: "explore" });
    expect(verdict.bestId).not.toBe("thin");
    expect(labelOf(verdict, "b").label).toBe("overkill");
  });

  it("marks a cohort with fewer than two qualifying cells exploratory", () => {
    const one = labelCohort([cell("only"), cell("thin", { n: RULES.minN - 1, firstPassOk: 0 })], RULES);
    expect(one.exploratory).toBe(true);
    expect(labelOf(one, "only")).toMatchObject({ label: "optimal", advice: "explore" });
    const none = labelCohort([cell("thin", { n: RULES.minN - 1 })], RULES);
    expect(none).toMatchObject({ exploratory: true, bestId: null });
    expect(labelCohort([], RULES)).toMatchObject({ exploratory: true, cells: [] });
  });

  it("does not let a thin perfect cell beat a larger sample (Wilson)", () => {
    const thin = wilson(RULES.minN, RULES.minN, RULES.wilsonZ);
    const large = wilson(BIG - 1, BIG, RULES.wilsonZ);
    expect(thin.lower).toBeLessThan(large.lower);
    const verdict = labelCohort([cell("thin", { n: RULES.minN, firstPassOk: RULES.minN }), cell("large", { firstPassOk: BIG - 1 })], RULES);
    expect(verdict.bestId).toBe("large");
  });

  it("marks a clearly less reliable cell under-powered even below the raise rate", () => {
    const n = BIG * 10;
    const weaker = n - Math.ceil(n * RULES.raiseFailRate * 0.5);
    const verdict = labelCohort([cell("best", { n, firstPassOk: n }), cell("weaker", { n, firstPassOk: weaker })], RULES);
    expect(labelOf(verdict, "weaker")).toMatchObject({ label: "under-powered", advice: "raise_effort_or_model" });
  });

  it("does not call a thin cell under-powered when its interval overlaps the best (41/47 vs 13/16)", () => {
    const verdict = labelCohort(
      [
        cell("/m:sonnet/effort:low", { n: 47, firstPassOk: 41 }),
        cell("/m:sonnet/effort:medium", { n: 16, firstPassOk: 13 }),
        cell("/m:fable/effort:medium", { n: 5, firstPassOk: 4 }),
      ],
      RULES,
    );
    for (const c of verdict.cells) expect(c.label).not.toBe("under-powered");
    const medium = labelOf(verdict, "/m:sonnet/effort:medium");
    expect(medium.reason).toContain("n=16");
    expect(medium.reason).toContain("13/16");
    expect(medium.reason).toContain("Wilson");
    const ex = medium.explanation;
    expect(ex.data).toMatchObject({ n: 16, firstPassOk: 13, cost: { basis: "quota" }, time: { basis: "model" }, margins: { time: 0.25, cost: 0.25, raiseFailRate: 0.4 } });
    expect(ex.scope.comparedWith).toHaveLength(2);
    expect(ex.why).toMatch(/margin|rival|quality/i);
    expect(ex.differsFromNeighbour.join(" ")).toMatch(/thin/);
    expect(ex.differsFromNeighbour.join(" ")).toMatch(/indistinguishable/);
    expect(ex.wouldChange).toMatch(/overkill/);
    const thin = labelOf(verdict, "/m:fable/effort:medium").explanation;
    expect(thin.data.n).toBe(5);
    expect(thin.differsFromNeighbour.join(" ")).toMatch(/n=5 is thin/);
  });

  it("explains an overkill verdict with the rival, axis and gap, and an under-powered one with the needed rate", () => {
    const over = labelCohort([cell("dear", { quotaPerTask: 4 }), cell("cheap", { quotaPerTask: 1 })], RULES, { slice: "role worker" });
    const dear = labelOf(over, "dear").explanation;
    expect(dear.scope.slice).toBe("role worker");
    expect(dear.why).toContain("cheap");
    expect(dear.why).toMatch(/75%/);
    expect(dear.wouldChange).toMatch(/below 25%/);
    const n = BIG * 10;
    const weak = labelCohort([cell("best", { n, firstPassOk: n }), cell("weaker", { n, firstPassOk: n - Math.ceil(n * 0.2) })], RULES);
    expect(labelOf(weak, "weaker").explanation.wouldChange).toMatch(/best lower bound/);
  });

  it("advises a stronger model, not more effort, when a lower effort of the same model passes", () => {
    const n = 300;
    const verdict = labelCohort(
      [
        cell("/m:a/effort:low", { n, firstPassOk: n }),
        cell("/m:a/effort:high", { n, firstPassOk: 240 }),
        cell("/m:b/effort:high", { n, firstPassOk: 240 }),
      ],
      RULES,
    );
    expect(labelOf(verdict, "/m:a/effort:high")).toMatchObject({ label: "under-powered", advice: "raise_model" });
    expect(labelOf(verdict, "/m:b/effort:high")).toMatchObject({ label: "under-powered", advice: "raise_effort_or_model" });
  });

  it("labels each cohort independently of any other", () => {
    const dear = cell("dear", { quotaPerTask: 4 });
    const alone = labelCohort([dear], RULES);
    const withCheap = labelCohort([dear, cell("cheap", { quotaPerTask: 1 })], RULES);
    expect(labelOf(alone, "dear").label).toBe("optimal");
    expect(labelOf(withCheap, "dear").label).toBe("overkill");
    // A cheaper cell in another cohort never changes this cohort's verdict.
    expect(labelOf(labelCohort([dear], RULES), "dear")).toEqual(labelOf(alone, "dear"));
  });
});

describe("cellsFromGroup", () => {
  const metrics = {
    tasks: 5,
    ranked: true,
    rounds_total: 5,
    median_rounds_per_task: 1,
    median_tokens_in_per_task: 800,
    median_tokens_out_per_task: 200,
    minutes_total: 15,
    mean_minutes_per_task: 3,
    first_pass_ok: 4,
    quota_coverage: 1,
  };
  const key = (dimension: "model" | "effort", id: string) => ({ dimension, id }) as const;

  it("maps model -> effort leaves to cells and keeps unknown quota unknown", () => {
    const group = {
      key: key("model", "m"),
      label: "m",
      totals: { new_input: 0, generated: 0, read_from_cache: 0, turns: 0 },
      children: [
        { key: key("effort", "high"), label: "high", totals: { new_input: 0, generated: 0, read_from_cache: 0, turns: 0 }, task_metrics: { ...metrics, median_quota_per_task: 1.5 } },
        { key: key("effort", "low"), label: "low", totals: { new_input: 0, generated: 0, read_from_cache: 0, turns: 0 }, task_metrics: metrics },
        { key: key("effort", "none"), label: "none", totals: { new_input: 0, generated: 0, read_from_cache: 0, turns: 0 } },
      ],
    };
    const cells = cellsFromGroup(group);
    expect(cells).toHaveLength(2);
    expect(cells[0]).toMatchObject({ n: 5, firstPassOk: 4, quotaPerTask: 1.5, tokensPerTask: 1_000, minutesPerTask: 3 });
    expect(cells[1]!.quotaPerTask).toBeNull();
    expect(new Set(cells.map((c) => c.id)).size).toBe(2);
  });
});

describe("labelSiblings", () => {
  const leaf = (id: string, n: number, ok: number, over: Partial<CohortCell> = {}): CohortCell => ({ id, name: id, n, firstPassOk: ok, quotaPerTask: 2, tokensPerTask: 2_000, minutesPerTask: 5, ...over });
  const sonnet = [leaf("sonnet low", 47, 41), leaf("sonnet medium", 16, 13), leaf("sonnet high", 2, 2)];
  const fable = [leaf("fable medium", 5, 4), leaf("fable high", 1, 1)];
  const scope = { slice: "kind unit" };

  it("pools counts, not labels, and explains the children of a model row", () => {
    const [son, fab] = labelSiblings("model", [{ id: "sonnet", name: "sonnet", children: sonnet, own: null }, { id: "fable", name: "fable", children: fable, own: null }], RULES, scope, new Map([["sonnet low", "optimal"], ["sonnet medium", "optimal"], ["sonnet high", "not enough data"]]));
    expect(son.explanation.data).toMatchObject({ n: 65, firstPassOk: 56 });
    expect(son.explanation.aggregate).toMatchObject({ level: "model", weightedRate: 56 / 65, largest: { name: "sonnet low", n: 47 }, best: { name: "sonnet high" }, worst: { name: "sonnet medium" } });
    expect(son.explanation.aggregate!.disagreement.join(" ")).toContain("Children disagree");
    expect(son.explanation.aggregate!.disagreement.join(" ")).toContain("sonnet high has too few tasks");
    expect(fab.explanation.data).toMatchObject({ n: 6, firstPassOk: 5 });
    expect(fab.label).toBe("optimal");
  });

  it("compares provider rows with each other by the same rules", () => {
    const rows = labelSiblings("provider", [{ id: "a", name: "A", children: sonnet, own: null }, { id: "b", name: "B", children: [leaf("b low", 30, 12, { quotaPerTask: 0.5 })], own: null }], RULES, scope);
    expect(rows[1]).toMatchObject({ label: "under-powered" });
    expect(rows[0].explanation.scope.comparedWith).toEqual(["B"]);
    expect(rows[0].explanation.aggregate!.level).toBe("provider");
  });
});

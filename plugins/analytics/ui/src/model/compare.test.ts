import { describe, expect, it } from "vitest";
import {
  COMPARE_DEFAULT_FILTERS,
  buildCompareQuery,
  compareNeedsClass,
  compareView,
  formatCellLabel,
  formatCompareMoney,
  formatQuotaShare,
  formatRankLabel,
} from "./compare";
import { compareSnapshotFor } from "./fixtures.testdata";

describe("compare defaults and query", () => {
  it("defaults to every role and provider with same-task-id fairness", () => {
    expect(COMPARE_DEFAULT_FILTERS).toEqual({
      providers: [],
      roles: [],
      fairness: "same_task_id",
      taskClassTag: "",
      taskClassSection: "",
    });
    const query = buildCompareQuery({ from: "2026-09-09", to: "2026-09-15", bucket: "day" }, "UTC", COMPARE_DEFAULT_FILTERS);
    expect(query.filters).toEqual({ providers: [], roles: [] });
    expect(query.fairness).toBe("same_task_id");
    expect(query.scope).toEqual({ kind: "machine", includes_mesh_peers: false });
    expect(query.task_class).toBeUndefined();
  });

  it("requires a task class when fairness is same_task_class", () => {
    const bare = { ...COMPARE_DEFAULT_FILTERS, fairness: "same_task_class" as const };
    expect(compareNeedsClass(bare)).toBe(true);
    expect(compareNeedsClass({ ...bare, taskClassTag: "work:frontend" })).toBe(false);
    const query = buildCompareQuery({ from: "2026-09-09", to: "2026-09-15", bucket: "day" }, "UTC", {
      ...bare,
      taskClassTag: "work:frontend",
    });
    expect(query.task_class).toEqual({ tag: "work:frontend" });
  });
});

describe("compare empty money and n<3 ranking", () => {
  it("renders subscription money as an em-dash, never $0", () => {
    const snapshot = compareSnapshotFor("subscription_empty_money");
    expect(formatCompareMoney(snapshot.task_cards[0]!.rows[0]!.metrics.money)).toBe("—");
    expect(formatCompareMoney(snapshot.cell_summaries[0]!.money)).toBe("—");
    expect(formatCompareMoney({ state: "empty", reason: "subscription_billing" })).not.toBe("$0");
    expect(formatCompareMoney({ state: "empty", reason: "subscription_billing" })).not.toBe("0");
  });

  it("labels n<3 cells as Unranked and never invents a rank number", () => {
    const snapshot = compareSnapshotFor("n_lt_3");
    const summary = snapshot.cell_summaries[0]!;
    expect(summary.n).toBeLessThan(3);
    expect(summary.ranked).toBe(false);
    expect(formatRankLabel(summary)).toBe("Unranked");
    expect(formatRankLabel({ ranked: true, rank: 1, n: 2 })).toBe("Unranked");
    expect(formatRankLabel({ ranked: true, rank: 1, n: 5 })).toBe("#1");
  });

  it("shows empty quota when weekly pct is missing", () => {
    const snapshot = compareSnapshotFor("missing_weekly_pct");
    expect(formatQuotaShare(snapshot.task_cards[0]!.rows[0]!.metrics.quota_share)).toBe("—");
  });

  it("maps an empty host compare snapshot to the empty view by cell summaries", () => {
    expect(compareView({ kind: "compare", snapshot: compareSnapshotFor("empty") })).toEqual({
      kind: "empty",
      snapshot: compareSnapshotFor("empty"),
    });
    expect(compareView(null).kind).toBe("loading");
    expect(compareView({ kind: "unavailable" }).kind).toBe("host_unavailable");
    expect(compareView({ kind: "compare", snapshot: compareSnapshotFor("data") }).kind).toBe("data");
  });

  it("formats cell labels for summary rows", () => {
    expect(formatCellLabel({ provider: "grok", model: "grok-4.5", effort: "high" })).toBe("grok/grok-4.5/high");
    expect(formatCellLabel({ provider: "grok", model: null, effort: null })).toBe("grok/—/—");
  });
});

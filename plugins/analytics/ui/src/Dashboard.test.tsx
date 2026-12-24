import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsGroupBy, AnalyticsQuery } from "@codeterm/plugin-sdk";
import type { CompareOutcome, QueryOutcome } from "../../src/plugin";
import { Dashboard } from "./Dashboard";
import type { CompareQuery } from "./model/compare";
import { compareSnapshotFor, snapshotFor } from "./model/fixtures.testdata";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Answer = (query: AnalyticsQuery) => QueryOutcome;
type CompareAnswer = (query: CompareQuery) => CompareOutcome;

let root: Root | null = null;
let host: HTMLElement | null = null;
const calls: AnalyticsQuery[] = [];
const compareCalls: CompareQuery[] = [];
const close = vi.fn();

function installBridge(answer: Answer, compareAnswer?: CompareAnswer) {
  (window as unknown as { ct: unknown }).ct = {
    invoke: vi.fn(async (method: string, args: { query: AnalyticsQuery | CompareQuery }) => {
      if (method === "compare") {
        const query = args.query as CompareQuery;
        compareCalls.push(query);
        return (compareAnswer ?? (() => ({ kind: "compare", snapshot: compareSnapshotFor("data") })))(query);
      }
      expect(method).toBe("query");
      const query = args.query as AnalyticsQuery;
      calls.push(query);
      return answer(query);
    }),
    close,
  };
}

function setWidth(narrow: boolean) {
  window.matchMedia = ((query: string) =>
    ({ matches: narrow, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList) as typeof window.matchMedia;
}

const snapshots: Answer = (query) => ({ kind: "snapshot", snapshot: snapshotFor(query.group_by as AnalyticsGroupBy) });

async function settle() {
  for (let i = 0; i < 4; i += 1) await act(async () => {});
}

async function render(answer: Answer, narrow = false, compareAnswer?: CompareAnswer) {
  setWidth(narrow);
  installBridge(answer, compareAnswer);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Dashboard />));
  await settle();
  return host;
}

async function openCompare(view: HTMLElement) {
  const mode = view.querySelector<HTMLElement>('[data-testid="analytics-mode"]');
  const compareOption =
    mode?.querySelector<HTMLButtonElement>('[data-value="compare"]') ??
    Array.from(mode?.querySelectorAll("button") ?? []).find((button) => button.textContent?.includes("Compare"));
  expect(compareOption).toBeTruthy();
  await act(async () => compareOption!.click());
  await settle();
}

function text(view: HTMLElement, testId: string): string | undefined {
  return view.querySelector(`[data-testid="${testId}"]`)?.textContent ?? undefined;
}

function rowLabels(view: HTMLElement): string[] {
  return Array.from(view.querySelectorAll('[data-testid="analytics-breakdown-row"] th[scope="row"]')).map((cell) => {
    const clone = cell.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("button").forEach((button) => button.remove());
    clone.querySelectorAll(".mc-board-swatch").forEach((swatch) => swatch.remove());
    return clone.textContent?.trim() ?? "";
  });
}

function rowDepths(view: HTMLElement): string[] {
  return Array.from(view.querySelectorAll('[data-testid="analytics-breakdown-row"]')).map(
    (row) => row.getAttribute("data-depth") ?? "",
  );
}

async function expandTreeRow(view: HTMLElement, label: string) {
  const row = Array.from(view.querySelectorAll<HTMLElement>('[data-testid="analytics-breakdown-row"]')).find((entry) => {
    const clone = entry.querySelector("th[scope='row']")?.cloneNode(true) as HTMLElement | undefined;
    if (!clone) return false;
    clone.querySelectorAll("button").forEach((button) => button.remove());
    clone.querySelectorAll(".mc-board-swatch").forEach((swatch) => swatch.remove());
    return (clone.textContent?.trim() ?? "") === label;
  });
  const toggle = row?.querySelector<HTMLButtonElement>('[data-testid="analytics-tree-toggle"]');
  expect(toggle).not.toBeNull();
  await act(async () => toggle!.click());
  await settle();
}

/** Value only labels inside one role, so tests that read labels filter one first. */
async function pinRole(view: HTMLElement) {
  await act(async () => view.querySelector<HTMLButtonElement>('[data-testid="analytics-filter-roles"]')!.click());
  await act(async () => view.querySelector<HTMLButtonElement>('[data-testid="analytics-option-roles"]')!.click());
  await settle();
}

beforeEach(() => {
  calls.length = 0;
  compareCalls.length = 0;
  close.mockReset();
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("analytics dashboard", () => {
  it("has no Advice tab and keeps the advice section with its button inside Overview", async () => {
    const view = await render(snapshots);
    const labels = Array.from(view.querySelectorAll('[data-testid="analytics-mode"] button')).map((b) => b.textContent);
    expect(labels).toEqual(["Overview", "Compare"]);
    const section = view.querySelector('[data-testid="analytics-advice"]');
    expect(section).not.toBeNull();
    expect(section!.querySelector('[data-testid="analytics-advice-run"]')).not.toBeNull();
  });

  it("defaults to model tab, Role all, and remaining group-by chips", async () => {
    const view = await render(snapshots);
    expect(text(view, "analytics-total-new-input-value")).toBe("300");
    expect(text(view, "analytics-total-turns-value")).toBe("3");
    expect(text(view, "analytics-total-tabs-value")).toBe("4");
    expect(rowLabels(view)).toEqual(["Alpha", "a-large", "Beta", "Model not reported"]);
    expect(rowDepths(view)).toEqual(["0", "1", "0", "1"]);
    expect(view.querySelector('[data-testid="analytics-filter-roles"]')?.textContent).toMatch(/all/i);
    expect(view.querySelector('[data-testid="analytics-group-by"] [data-value="provider_model_effort"]')).toBeNull();
    expect(view.querySelector('[data-testid="analytics-group-by"] [data-value="provider_model"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="analytics-breakdown-toolbar"] [data-testid="analytics-group-by"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="analytics-breakdown-meta"]')).toBeNull();
    expect(new Set(calls.map((query) => query.group_by))).toEqual(
      new Set(["provider_model", "role", "workspace", "team", "plan", "task_kind"]),
    );
    expect(view.querySelector('[data-testid="analytics-group-by"] [data-value="role"]')).not.toBeNull();
    expect(calls.every((query) => query.scope?.kind === "machine")).toBe(true);
    expect(view.textContent).toContain("Accuracy");
    expect(view.textContent).toContain("Tokens in");
    expect(view.textContent).not.toContain("Bounce rate");
    expect(view.textContent).not.toContain("Avg quality");
    expect(view.textContent).not.toMatch(/\bQuality\b/);
  });

  it("shows short group-by chips without Effort, Time, Accuracy, Value", async () => {
    const view = await render(snapshots);
    const groupBy = view.querySelector('[data-testid="analytics-group-by"]');
    expect(groupBy?.querySelector('[data-value="provider_model_effort"]')).toBeNull();
    expect(groupBy?.querySelector('[data-value="provider_model"]')?.textContent).toBe("Model");
    expect(groupBy?.querySelector('[data-value="role"]')?.textContent).toBe("Role");
    expect(groupBy?.querySelector('[data-value="workspace"]')?.textContent).toBe("Workspace");
    expect(groupBy?.querySelector('[data-value="team"]')?.textContent).toBe("Team");
    expect(groupBy?.querySelector('[data-value="plan"]')?.textContent).toBe("Plan");
    expect(groupBy?.textContent ?? "").not.toMatch(/effort/i);
    expect(groupBy?.textContent ?? "").not.toMatch(/provider model/i);

    const header = view.querySelector('[data-testid="analytics-breakdown"] thead')?.textContent ?? "";
    expect(header).toContain("Time");
    expect(header).toContain("Accuracy");
    expect(header).toContain("Value");
    expect(header).not.toContain("Bounce rate");
    expect(header).not.toContain("avg time");
    const firstWideRow = view.querySelector('[data-testid="analytics-breakdown-row"]');
    expect(firstWideRow?.querySelectorAll("td.mc-board-models-num")).toHaveLength(8);
    expect(firstWideRow?.querySelector('[data-testid="analytics-value-chip"]')).not.toBeNull();
    const accuracyCell = firstWideRow?.querySelectorAll("td.mc-board-models-num")[6];
    const accuracyTitle = accuracyCell?.getAttribute("title") ?? "";
    expect(accuracyTitle).toMatch(/miss count rate/);
    expect(accuracyTitle).not.toMatch(/Accuracy = 100%/);

    expect(rowDepths(view)).toEqual(["0", "1", "0", "1"]);

    const perTask = view.querySelector<HTMLButtonElement>('[data-testid="analytics-table-mode"] [data-value="normalized"]');
    expect(perTask).not.toBeNull();
    await act(async () => perTask!.click());
    await settle();
    await pinRole(view);
    const perTaskHeaders = Array.from(
      view.querySelectorAll('[data-testid="analytics-breakdown"] thead th'),
    ).map((th) => th.textContent ?? "");
    expect(perTaskHeaders).toContain("Time");
    expect(perTaskHeaders).toContain("Accuracy");
    expect(perTaskHeaders).not.toContain("avg");
    expect(perTaskHeaders).not.toContain("avg time");
    expect(perTaskHeaders).toContain("Value");
    const perTaskChips = Array.from(view.querySelectorAll('[data-testid="analytics-value-chip"]')).map((node) =>
      node.getAttribute("aria-label"),
    );
    expect(perTaskChips).toContain("Value optimal");
  });

  it("expands model rows to reveal only the next effort level", async () => {
    const view = await render(snapshots);
    await pinRole(view);
    expect(rowLabels(view)).toEqual(["Alpha", "a-large", "Beta", "Model not reported"]);
    expect(view.querySelector('[data-testid="analytics-breakdown-row"][data-depth="2"]')).toBeNull();
    await expandTreeRow(view, "a-large");
    expect(rowLabels(view)).toEqual(["Alpha", "a-large", "Effort not reported", "high", "Beta", "Model not reported"]);
    expect(rowDepths(view)).toEqual(["0", "1", "2", "2", "0", "1"]);
    const chips = Array.from(view.querySelectorAll('[data-testid="analytics-value-chip"]'));
    expect(chips.map((node) => node.getAttribute("aria-label"))).toEqual(
      expect.arrayContaining(["Value optimal", "Value unknown effort"]),
    );
    expect(view.querySelector(".analytics-value-swatch")).toBeNull();
    expect(chips.every((node) => (node.getAttribute("title") ?? "") !== "")).toBe(true);
  });

  it("keeps Role/Workspace primary collapsed until expand reveals models then effort", async () => {
    const view = await render(snapshots);
    const roleTab = view.querySelector<HTMLButtonElement>('[data-testid="analytics-group-by"] [data-value="role"]');
    await act(async () => roleTab!.click());
    await settle();
    expect(rowLabels(view)).toEqual(["Main", "Orchestrator", "Planner", "Worker"]);
    expect(rowDepths(view)).toEqual(["0", "0", "0", "0"]);
    await expandTreeRow(view, "Orchestrator");
    expect(rowLabels(view)).toEqual(["Main", "Orchestrator", "a-large", "Planner", "Worker"]);
    expect(rowDepths(view)).toEqual(["0", "0", "1", "0", "0"]);
    await expandTreeRow(view, "a-large");
    expect(rowLabels(view)).toEqual([
      "Main",
      "Orchestrator",
      "a-large",
      "Effort not reported",
      "high",
      "Planner",
      "Worker",
    ]);
    expect(rowDepths(view)).toEqual(["0", "0", "1", "2", "2", "0", "0"]);

    const workspaceTab = view.querySelector<HTMLButtonElement>(
      '[data-testid="analytics-group-by"] [data-value="workspace"]',
    );
    await act(async () => workspaceTab!.click());
    await settle();
    expect(rowLabels(view)).toEqual(["Workspace A", "Workspace B"]);
    await expandTreeRow(view, "Workspace A");
    expect(rowLabels(view)).toEqual(["Workspace A", "a-large", "Workspace B"]);
    await expandTreeRow(view, "a-large");
    expect(rowLabels(view)).toEqual(["Workspace A", "a-large", "Effort not reported", "high", "Workspace B"]);
  });

  it("switches the breakdown to workspaces from two workspaces", async () => {
    const view = await render(snapshots);
    const workspaceTab = view.querySelector<HTMLButtonElement>('[data-testid="analytics-group-by"] [data-value="workspace"]');
    await act(async () => workspaceTab!.click());
    await settle();
    expect(rowLabels(view)).toEqual(["Workspace A", "Workspace B"]);
  });

  it("sorts siblings by header click without flattening the tree", async () => {
    const view = await render(snapshots);
    await pinRole(view);
    await expandTreeRow(view, "a-large");
    expect(rowLabels(view)).toEqual(["Alpha", "a-large", "Effort not reported", "high", "Beta", "Model not reported"]);
    const table = view.querySelector('[data-testid="analytics-breakdown"] table');
    expect(table?.getAttribute("data-sort-key")).toBe("name");
    expect(table?.getAttribute("data-sort-dir")).toBe("asc");
    const valueHeader = view.querySelector<HTMLButtonElement>(
      '[data-testid="analytics-breakdown"] th[data-sort-key="value"] button',
    );
    expect(valueHeader).not.toBeNull();
    await act(async () => valueHeader!.click());
    await settle();
    expect(rowLabels(view)).toEqual(["Alpha", "a-large", "high", "Effort not reported", "Beta", "Model not reported"]);
    expect(table?.getAttribute("data-sort-key")).toBe("value");
    expect(table?.getAttribute("data-sort-dir")).toBe("desc");
    expect(rowDepths(view)).toEqual(["0", "1", "2", "2", "0", "1"]);
    await act(async () => valueHeader!.click());
    await settle();
    // Value asc: the pooled provider rows sort among their siblings by label too; effort leaves order worst label first.
    expect(rowLabels(view)).toEqual(["Beta", "Model not reported", "Alpha", "a-large", "Effort not reported", "high"]);
    expect(table?.getAttribute("data-sort-dir")).toBe("asc");
  });

  it("sends a chosen filter as its own query and keeps the unfiltered choices", async () => {
    const view = await render(snapshots);
    await act(async () => view.querySelector<HTMLButtonElement>('[data-testid="analytics-filter-workspaces"]')!.click());
    const options = Array.from(view.querySelectorAll<HTMLButtonElement>('[data-testid="analytics-option-workspaces"]'));
    calls.length = 0;
    await act(async () => options[1]!.click());
    await settle();
    expect(calls.some((query) => JSON.stringify(query.filters) === JSON.stringify({ workspaces: ["ws-b"] }))).toBe(true);
  });

  it("hides figures instead of showing zeros when the host cannot answer", async () => {
    const view = await render(() => ({ kind: "unavailable" }));
    expect(view.querySelector('[data-testid="analytics-host-unavailable"]')).not.toBeNull();
    expect(view.querySelector('[data-testid^="analytics-total-"]')).toBeNull();
    expect(view.querySelector('[data-testid="analytics-breakdown"]')).toBeNull();
  });

  it("shows dashes, not zeros, while the ledger is unreadable and still shows allowance", async () => {
    const view = await render((query) => {
      const snapshot = snapshotFor(query.group_by as AnalyticsGroupBy);
      return { kind: "snapshot", snapshot: { ...snapshot, recording: { ...snapshot.recording, state: "unavailable", reason: "database is locked" } } };
    });
    expect(text(view, "analytics-ledger-unavailable")).toContain("database is locked");
    expect(text(view, "analytics-total-new-input-value")).toBe("—");
    expect(text(view, "analytics-total-tabs-value")).toBe("—");
    expect(view.querySelectorAll('[data-testid="analytics-allowance-window"] [role="meter"]')).toHaveLength(2);
  });

  it("returns to the workspace on Escape, closing an open filter first", async () => {
    const view = await render(snapshots);
    await act(async () => view.querySelector<HTMLButtonElement>('[data-testid="analytics-filter-providers"]')!.click());
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(view.querySelector('[role="dialog"]')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens a modal filter sheet on narrow screens", async () => {
    const view = await render(snapshots, true);
    await act(async () => view.querySelector<HTMLButtonElement>('[data-testid="analytics-filters-open"]')!.click());
    expect(view.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
  });

  it("opens Compare with default all-roles/all-providers filters and cell summaries only", async () => {
    const view = await render(snapshots, false, () => ({ kind: "compare", snapshot: compareSnapshotFor("data") }));
    await openCompare(view);
    const dashboard = view.querySelector('[data-testid="analytics-dashboard"]');
    expect(dashboard?.getAttribute("data-mode")).toBe("compare");
    expect(text(view, "analytics-compare-default-filters")).toContain("all");
    expect(compareCalls.some((query) => JSON.stringify(query.filters) === JSON.stringify({ providers: [], roles: [] }))).toBe(
      true,
    );
    expect(view.querySelector('[data-testid="analytics-compare-task-cards"]')).toBeNull();
    expect(view.querySelector('[data-testid="analytics-compare-cell-summary"]')).not.toBeNull();
    const header = view.querySelector('[data-testid="analytics-compare-cell-summary"] thead')?.textContent ?? "";
    expect(header).toContain("Med rounds");
    expect(header).toContain("Med tokens in");
    expect(header).toContain("Med minutes");
    expect(header).toContain("Quota");
  });

  it("keeps n<3 cells unranked and subscription money empty in Compare", async () => {
    const view = await render(snapshots, false, () => ({ kind: "compare", snapshot: compareSnapshotFor("n_lt_3") }));
    await openCompare(view);
    expect(text(view, "analytics-compare-rank")).toBe("Unranked");
    expect(view.querySelector('[data-testid="analytics-compare-summary-row"]')?.getAttribute("data-ranked")).toBe("false");
    const moneyCells = Array.from(view.querySelectorAll('[data-testid="analytics-compare-money"]')).map((node) => node.textContent);
    expect(moneyCells.length).toBeGreaterThan(0);
    expect(moneyCells.every((value) => value === "—")).toBe(true);
    expect(moneyCells.some((value) => value === "$0" || value === "0")).toBe(false);
  });

  it("keeps the account-scoped allowance card visible in Compare", async () => {
    const view = await render(snapshots, false, () => ({ kind: "compare", snapshot: compareSnapshotFor("data") }));
    await openCompare(view);
    expect(view.querySelector('[data-testid="analytics-allowance"]')).not.toBeNull();
    expect(text(view, "analytics-allowance")).toMatch(/whole (provider )?account/);
  });
});

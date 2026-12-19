import type { AdviceOutcome, AdviceRun } from "../../../src/plugin";

export type AdviceStatus = "running" | "success" | "failed";

export interface AdviceRow {
  id: string;
  startedAtMs: number;
  status: AdviceStatus;
  /** The run's full report: the finding, or its SILENT line; empty while it has none. */
  text: string;
}

export type AdviceView =
  | { kind: "loading" }
  | { kind: "host_unavailable" }
  | { kind: "refused"; message: string }
  | { kind: "empty" }
  | { kind: "runs"; rows: AdviceRow[]; running: boolean };

/** The host's cron run statuses collapse to what the owner decides on. */
export function adviceStatus(raw: string): AdviceStatus {
  if (raw === "Running" || raw === "AwaitingOwnerPrompt") return "running";
  return raw === "Success" ? "success" : "failed";
}

export function adviceRows(runs: AdviceRun[]): AdviceRow[] {
  return runs
    .map((run) => ({
      id: run.run_id,
      startedAtMs: run.started_at,
      status: adviceStatus(run.status),
      text: run.summary?.trim() ?? "",
    }))
    .sort((a, b) => b.startedAtMs - a.startedAtMs);
}

export function adviceView(outcome: AdviceOutcome | null): AdviceView {
  if (!outcome) return { kind: "loading" };
  if (outcome.kind === "unavailable" || outcome.kind === "started") return { kind: "host_unavailable" };
  if (outcome.kind === "refused") return { kind: "refused", message: outcome.message };
  const rows = adviceRows(outcome.runs);
  if (rows.length === 0) return { kind: "empty" };
  return { kind: "runs", rows, running: rows.some((row) => row.status === "running") };
}

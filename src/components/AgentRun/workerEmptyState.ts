import { t } from "../../i18n";
export const TERMINAL_STATUSES = new Set([
  "done",
  "error",
  "failed",
  "cancelled",
  "orphaned",
  "hard_timeout",
  "timeout",
  "timed_out",
]);

function normalizeStatus(status: string): string {
  return status.toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
}

export function isTerminalWorkerStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(normalizeStatus(status));
}

export function workerEmptyState(
  liveTabId: string | null,
  connected: boolean,
  status: string,
  reason?: string | null,
): string {
  if (liveTabId) return connected ? t("Waiting for first event…") : t("Connecting…");
  const s = normalizeStatus(status);
  if (TERMINAL_STATUSES.has(s)) {
    if (s === "done") return t("Completed — no output captured");
    const detail = reason?.trim() ? ` — ${reason.trim()}` : "";
    if (s === "orphaned") return t("Worker orphaned — no active session{detail}", { detail });
    if (s === "cancelled") return t("Worker cancelled{detail}", { detail });
    if (s === "hard_timeout" || s === "timeout" || s === "timed_out") {
      return t("Worker hard timeout{detail}", { detail });
    }
    return t("Worker failed{detail}", { detail });
  }
  if (s === "queued") return t("Queued — waiting for worker slot…");
  return t("Waiting for spawn…");
}

import type { UsageSnapshot } from "../../types/usage";
import { t } from "../../i18n";

export interface VisibleUsageMetric {
  key: "session" | "weekly";
  label: string;
  pct: number;
  resetsAt: number | null;
}

export function visibleUsageMetrics(
  snapshot: Pick<UsageSnapshot, "session_pct" | "session_resets_at" | "weekly_pct" | "weekly_resets_at">,
): VisibleUsageMetric[] {
  const metrics: VisibleUsageMetric[] = [];
  if (snapshot.session_pct != null) {
    metrics.push({
      key: "session",
      label: t("Session"),
      pct: snapshot.session_pct,
      resetsAt: snapshot.session_resets_at,
    });
  }
  if (snapshot.weekly_pct != null) {
    metrics.push({
      key: "weekly",
      label: t("Weekly"),
      pct: snapshot.weekly_pct,
      resetsAt: snapshot.weekly_resets_at,
    });
  }
  return metrics;
}

export function usageMetricsAriaLabel(metrics: VisibleUsageMetric[]): string {
  if (metrics.length === 0) return t("usage");
  const parts = metrics.map((metric) => `${metric.label.toLowerCase()} ${Math.round(metric.pct)}%`).join(" ");
  return t("usage {parts}", { parts });
}

export function unreportedBillingLabel(snapshot: Pick<UsageSnapshot, "billing_mode" | "limits_reported" | "session_pct" | "weekly_pct" | "spend_cents">): string | null {
  return snapshot.billing_mode === "subscription" && !snapshot.limits_reported
    && snapshot.session_pct == null && snapshot.weekly_pct == null && snapshot.spend_cents == null
    ? t("subscription · limits not reported") : null;
}

export function usagePillText(snapshot: Pick<UsageSnapshot, "session_pct" | "weekly_pct">): string {
  const percentage = (value: number | null) => value == null ? "—" : `${Math.round(value)}%`;
  if (snapshot.session_pct == null && snapshot.weekly_pct == null) return "—";
  return `${percentage(snapshot.session_pct)} · ${percentage(snapshot.weekly_pct)}`;
}

import type { VisibleUsageMetric } from "./metrics";
import { CursorTooltip } from "../shared/CursorTooltip";
import { t } from "../../i18n";

export type UsageGlyphMetric =
  | { key: VisibleUsageMetric["key"]; pct: number; label?: string }
  | { key: "context"; pct: number | null; text: string; label?: string; tooltip?: string };

export function UsageMetricGlyph({ metric, state, separated, tooltip = true }: {
  metric: UsageGlyphMetric;
  state: "neutral" | "warn" | "danger";
  separated: boolean;
  tooltip?: boolean;
}) {
  const label = metric.label ?? (metric.key === "context" ? t("Context") : metric.key === "session" ? t("Session usage") : t("Weekly usage"));
  const pct = metric.pct;
  const display = metric.key === "context" ? metric.text : `${Math.round(metric.pct)}%`;
  const tooltipText = metric.key === "context"
    ? (metric.tooltip ?? `${label} · ${display}`)
    : t("{label} · {pct}% used", { label, pct: Math.round(metric.pct) });
  return <>
    {separated && <span className="sep" aria-hidden="true" />}
    <CursorTooltip as="span" className={`glyph ${state}`} content={tooltipText} active={tooltip} opaque>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"
        data-usage-context={metric.key === "context" || undefined} aria-hidden="true">
        {metric.key === "context" ? <>
          <circle cx="6" cy="6" r="4.6" opacity=".3" />
          <circle cx="6" cy="6" r="4.6" pathLength={100}
            strokeDasharray={`${Math.max(0, Math.min(100, pct ?? 0))} 100`} opacity={pct != null && pct > 0 ? undefined : 0} transform="rotate(-90 6 6)" />
        </> : metric.key === "session" ? <><circle cx="6" cy="6" r="4.6" /><path d="M6 3.4V6l1.7 1.1" /></> : <path d="M1 7.2 3 5l2.2 2.2L7.4 4l3.4 3.4" />}
      </svg>
      <span className="pct">{display}</span>
    </CursorTooltip>
  </>;
}

import type { VisibleUsageMetric } from "./metrics";
import { CursorTooltip } from "../shared/CursorTooltip";

export function UsageMetricGlyph({ metric, state, separated, tooltip = true }: {
  metric: { key: VisibleUsageMetric["key"] | "context"; pct: number; label?: string };
  state: "neutral" | "warn" | "danger";
  separated: boolean;
  tooltip?: boolean;
}) {
  const label = metric.label ?? (metric.key === "context" ? "Context window" : metric.key === "session" ? "Session usage" : "Weekly usage");
  const percent = Math.round(metric.pct);
  return <>
    {separated && <span className="sep" aria-hidden="true" />}
    <CursorTooltip as="span" className={`glyph ${state}`} content={`${label} · ${percent}% used`} active={tooltip} opaque>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"
        data-usage-context={metric.key === "context" || undefined} aria-hidden="true">
        {metric.key === "context" ? <>
          <circle cx="6" cy="6" r="4.6" opacity=".3" />
          <circle cx="6" cy="6" r="4.6" pathLength={100}
            strokeDasharray={`${Math.max(0, Math.min(100, metric.pct))} 100`} opacity={metric.pct > 0 ? undefined : 0} transform="rotate(-90 6 6)" />
        </> : metric.key === "session" ? <><circle cx="6" cy="6" r="4.6" /><path d="M6 3.4V6l1.7 1.1" /></> : <path d="M1 7.2 3 5l2.2 2.2L7.4 4l3.4 3.4" />}
      </svg>
      <span className="pct">{percent}%</span>
    </CursorTooltip>
  </>;
}

import type { CSSProperties, HTMLAttributes } from "react";
import { PLAN_STATUS_COLORS, type PlanStatusKind } from "./SegmentedDonut";
import { t } from "../../i18n";

export interface PlanStatusCounts {
  todo: number;
  in_progress?: number;
  review: number;
  blocked: number;
  paused: number;
  done: number;
}

export interface PlanStatusBreakdownProps extends HTMLAttributes<HTMLSpanElement> {
  counts: PlanStatusCounts;
  dotsOnly?: boolean;
  itemTestIdPrefix?: string;
  tone?: "status" | "muted";
}

const STATUS_ORDER: readonly PlanStatusKind[] = ["todo", "review", "blocked", "done"];

function statusLabel(status: PlanStatusKind): string {
  switch (status) {
    case "todo": return t("todo");
    case "review": return t("review");
    case "blocked": return t("blocked");
    case "paused": return t("paused");
    case "done": return t("done");
  }
}

export function PlanStatusBreakdown({
  counts,
  dotsOnly = false,
  className = "",
  itemTestIdPrefix,
  tone = "status",
  "aria-label": ariaLabel,
  ...props
}: PlanStatusBreakdownProps) {
  const statuses: readonly PlanStatusKind[] = dotsOnly ? ["blocked", "review", "paused", "todo", "done"].filter(status => counts[status as PlanStatusKind] > 0) as PlanStatusKind[] : STATUS_ORDER;
  const summary = statuses.map((status) => `${counts[status]} ${statusLabel(status)}`).join(", ");

  const empty = STATUS_ORDER.every((status) => counts[status] === 0) && counts.paused === 0;

  return (
    <span
      className={`ct-plan-status-breakdown ${className}`.trim()}
      aria-label={ariaLabel ?? (empty ? t("No tasks yet") : summary)}
      {...props}
    >
      {empty ? t("No tasks yet") : statuses.map((status, index) => (
        <span key={status} className="ct-plan-status-breakdown-segment">
          {index > 0 && !dotsOnly && (
            <span
              data-testid="plan-status-separator"
              className="ct-plan-status-breakdown-separator"
              aria-hidden
            >
              {" · "}
            </span>
          )}
          <span
            data-testid={itemTestIdPrefix ? `${itemTestIdPrefix}-${status}` : undefined}
            data-status={status}
            title={dotsOnly ? `${counts[status]} ${statusLabel(status)}` : undefined}
            aria-label={dotsOnly ? `${counts[status]} ${statusLabel(status)}` : undefined}
            className="ct-plan-status-breakdown-item"
            style={{
              "--ct-plan-status-color": PLAN_STATUS_COLORS[status],
              gap: dotsOnly ? 4 : undefined,
              marginRight: dotsOnly ? 8 : undefined,
              color: tone === "muted" ? "var(--ct-plan-status-foreground, var(--ct-muted-fg))" : PLAN_STATUS_COLORS[status],
            } as CSSProperties}
          >
            {dotsOnly && <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: "50%", background: PLAN_STATUS_COLORS[status] }} />}
            <span className="ct-plan-status-breakdown-count">{counts[status]}</span>
            {!dotsOnly && <span className="ct-plan-status-breakdown-label"> {statusLabel(status)}</span>}
          </span>
        </span>
      ))}
    </span>
  );
}

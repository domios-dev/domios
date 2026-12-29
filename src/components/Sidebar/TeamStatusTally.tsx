import type { CSSProperties, ReactNode } from "react";
import { t, tp } from "../../i18n";
import { FloatingTooltip } from "../shared/FloatingTooltip";
import type { PlanStatusBreakdownProps, PlanStatusCounts } from "../shared/PlanStatusBreakdown";
import "./teamStatusTally.css";

export const TEAM_STAGES = ["todo", "in_progress", "blocked", "review", "done"] as const;
type Stage = typeof TEAM_STAGES[number];

export function teamStagePhrase(stage: Stage | "paused", count: number): string {
  switch (stage) {
    case "todo": return tp("To do · {count} task", "To do · {count} tasks", count);
    case "in_progress": return tp("In progress · {count} task", "In progress · {count} tasks", count);
    case "blocked": return tp("Blocked · {count} task", "Blocked · {count} tasks", count);
    case "review": return tp("In review · {count} task", "In review · {count} tasks", count);
    case "done": return tp("Done · {count} task", "Done · {count} tasks", count);
    case "paused": return tp("Paused · {count} task", "Paused · {count} tasks", count);
  }
}

export function teamStageSummary(counts: PlanStatusCounts): string {
  const stages = TEAM_STAGES.map(stage => teamStagePhrase(stage, counts[stage] ?? 0));
  if (counts.paused > 0) stages.push(teamStagePhrase("paused", counts.paused));
  const total = TEAM_STAGES.reduce((sum, stage) => sum + (counts[stage] ?? 0), counts.paused);
  return [tp("Total · {count} task", "Total · {count} tasks", total), ...stages].join("\n");
}

export function TeamStatusTooltip({ label, children, className, focusable = true }: { label: string; children: ReactNode; className?: string; focusable?: boolean }) {
  return <FloatingTooltip content={label} className={className} focusable={focusable} hoverDelay={300} longPressDelay={450}
    placement="top-center" boundarySelector=".ct-sidebar-panel" tooltipClassName="ct-team-stage-tooltip"
    tooltipStyle={{ width: 220, maxWidth: "100%", padding: "8px 10px", borderRadius: 7, borderColor: "var(--ct-panel-edge)", background: "var(--ct-surface)", color: "var(--ct-fg)", fontFamily: "var(--ct-font-ui)", fontSize: 12, lineHeight: "18px", backdropFilter: "none", boxShadow: "none" }}>
    {children}</FloatingTooltip>;
}

function StageGlyph({ stage, empty }: { stage: Stage; empty: boolean }) {
  return <svg aria-hidden width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1">
    {stage === "todo" || stage === "done" ? <circle cx="5" cy="5" r="3" fill={stage === "done" && !empty ? "currentColor" : "none"} />
      : stage === "in_progress" ? <><circle cx="5" cy="5" r="3" />{!empty && <path d="M5 2a3 3 0 0 0 0 6Z" fill="currentColor" stroke="none" />}</>
        : stage === "blocked" ? <><path d="m5 1 4 4-4 4-4-4Z" />{!empty && <path d="M5 3v2.5m0 1v.5" />}</>
          : <><rect x="1.5" y="1.5" width="7" height="7" />{!empty && <path d="M3 4h4M3 6h4" />}</>}
  </svg>;
}

const COLORS: Record<Stage, string> = { todo: "var(--ct-muted-fg)", in_progress: "var(--ct-accent)", blocked: "var(--ct-red)", review: "var(--ct-yellow)", done: "var(--ct-green)" };

export function TeamStatusTally({ counts, itemTestIdPrefix, className = "", dotsOnly: _dotsOnly, tone: _tone, ...props }: PlanStatusBreakdownProps & { "data-status-state"?: string }) {
  if (props["data-status-state"] === "absent") return <span {...props} className={className}>{t("No tasks yet")}</span>;
  return <span {...props} className={`sidebar-team-status-fit ct-team-stages ${className}`}>
    {TEAM_STAGES.map(stage => {
      const count = counts[stage] ?? 0;
      const label = `${props["data-status-state"] === "stale" ? `${t("Last known")} · ` : ""}${teamStagePhrase(stage, count)}`;
      return <TeamStatusTooltip key={stage} label={label} className="ct-team-stage-target" focusable={false}>
        <button type="button" data-status={stage} data-testid={itemTestIdPrefix ? `${itemTestIdPrefix}-${stage}` : undefined} aria-label={label}
          className="ct-team-stage" data-empty={count === 0 || undefined} style={{ "--ct-team-stage-color": COLORS[stage] } as CSSProperties}>
          <StageGlyph stage={stage} empty={count === 0} /><span className="ct-plan-status-breakdown-count">{count}</span>
        </button>
      </TeamStatusTooltip>;
    })}
  </span>;
}

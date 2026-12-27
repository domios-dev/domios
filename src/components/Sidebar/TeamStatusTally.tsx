import { PlanStatusBreakdown, type PlanStatusBreakdownProps } from "../shared/PlanStatusBreakdown";

export function TeamStatusTally(props: PlanStatusBreakdownProps) {
  return <div className="sidebar-team-status-fit"><PlanStatusBreakdown {...props} dotsOnly /></div>;
}

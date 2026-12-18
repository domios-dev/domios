import { ActivityDots, type ActivityDotsRhythm } from "./ActivityDots";

export interface WorkingIndicatorProps {
  active: boolean;
  rhythm?: ActivityDotsRhythm;
  label?: string;
  role?: "img" | "status";
  className?: string;
  testId?: string;
}

export function WorkingIndicator({
  active,
  rhythm = "work",
  label,
  role = "img",
  className,
  testId,
}: WorkingIndicatorProps) {
  if (!active) return null;
  return (
    <span
      data-testid={testId}
      role={label ? role : undefined}
      aria-label={label}
      className={className ? `inline-flex items-center shrink-0 ${className}` : "inline-flex items-center shrink-0"}
    >
      <ActivityDots size="small" tone="muted" rhythm={rhythm} active />
    </span>
  );
}

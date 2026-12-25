import { roleBadgeTestId } from "./orchestrationSections";
import { roleDisplayWord } from "./roleDisplay";

interface RoleBadgeProps {
  label: string;
  /** Stable English kind/key for testid so selectors do not depend on UI language. */
  testIdKey?: string | null;
  /** Model, moved off the badge face into the tooltip so it stays discoverable. */
  title?: string;
  className?: string;
}

export function RoleBadge({ label, testIdKey, title, className = "" }: RoleBadgeProps) {
  const key = testIdKey?.trim() || label;
  return (
    <span
      data-testid={roleBadgeTestId(key)}
      data-role-badge={label}
      className={`sidebar-role-badge text-[10px] leading-3 font-normal text-[var(--ct-accent)] ${className}`}
      title={title}
    >
      {roleDisplayWord(label)}
    </span>
  );
}

import type { ReactNode } from "react";

/** A structural sidebar section with a plain label: its contents always show, so it needs no disclosure. */
export function SidebarStructuralSection({ label, ariaLabel, testId, action, children, firstRunMuted = false }: {
  label: string;
  ariaLabel?: string;
  testId: string;
  action?: ReactNode;
  children?: ReactNode;
  firstRunMuted?: boolean;
}) {
  return <section className={`sidebar-structural-section ${firstRunMuted ? "opacity-55 text-[var(--ct-muted-fg)]" : ""}`}
    data-first-run-muted={firstRunMuted || undefined} aria-label={ariaLabel}>
    <div className="sidebar-structural-header">
      <h2 data-testid={testId} className="sidebar-structural-toggle sidebar-structural-heading">
        <span className="sidebar-structural-label">{label}</span>
      </h2>
      <div className="sidebar-structural-action">{action}</div>
    </div>
    {children}
  </section>;
}

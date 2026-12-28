import type { ReactNode } from "react";
import { Download } from "lucide-react";
import { t } from "../i18n";

export function UpdatePanelRow({ name, currentVersion, targetVersion, completed = false, icon, detail, children }: {
  name: string;
  currentVersion: string | null;
  targetVersion: string | null;
  completed?: boolean;
  icon: ReactNode;
  detail?: ReactNode;
  children: ReactNode;
}) {
  const knownCurrent = currentVersion === "Unknown" ? null : currentVersion;
  const version = completed ? targetVersion ?? currentVersion
    : targetVersion ? knownCurrent ? `${knownCurrent} → ${targetVersion}` : targetVersion : currentVersion;
  return <div className="grid min-h-9 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 py-1.5">
    <span aria-hidden="true" className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-[var(--ct-muted-fg)]">{icon}</span>
    <div className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span title={name} className="min-w-0 text-xs font-medium text-[var(--ct-fg)] [overflow-wrap:anywhere]">{name}</span>
        {version && <span title={version} className={`max-w-full text-[11px] tabular-nums [overflow-wrap:anywhere] ${completed ? "text-[var(--ct-green)]" : "text-[var(--ct-muted-fg)]"}`}>{version}</span>}
      </div>
      {detail && <div className="text-xs leading-[18px] text-[var(--ct-muted-fg)] [overflow-wrap:anywhere]">{detail}</div>}
    </div>
    <div className="flex shrink-0 items-center justify-end gap-1.5">{children}</div>
  </div>;
}

export function UpdateRowAction({ name, onClick, disabled = false, highlighted = true }: {
  name: string;
  onClick: () => void;
  disabled?: boolean;
  highlighted?: boolean;
}) {
  const label = t("Update {name}", { name });
  return <button type="button" disabled={disabled} aria-label={label} title={label} onClick={onClick}
    className={`inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors disabled:pointer-events-none disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)] ${highlighted ? "text-[var(--ct-accent)] hover:bg-[var(--ct-accent)]/15" : "text-[var(--ct-muted-fg)] hover:bg-[var(--ct-bg-hover)] hover:text-[var(--ct-fg)]"}`}>
    <Download size={14} aria-hidden="true" />
  </button>;
}

import { Lock } from "lucide-react";
import type { LockedView } from "./freeLimitModel";
import { plansAction } from "./purchaseSwitch";
import { msg, t } from "../../i18n";

export const LOCK_BADGE_LABEL = msg("Locked: free plan limit");

/** What the badge needs: any item whose lock reason is already known. */
export type LockBadgeView = LockedView | { locked: true; label: string };

/** Non-interactive mark: it sits inside the row's own activation, whose click opens the plans modal. */
export function LockBadge({ view, className = "" }: { view: LockBadgeView; className?: string }) {
  if (!view.locked) return null;
  return (
    <span role="img" aria-label={t(LOCK_BADGE_LABEL)} title={t("{label}. {action} to unlock.", { label: view.label, action: plansAction(t("Upgrade")) })} data-testid="lock-badge" className={`shrink-0 inline-flex items-center text-[var(--ct-muted-fg)] ${className}`}>
      <Lock size={12} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}

/** Covers locked content and takes the click the content would have taken. */
export function LockedOverlay({ view, onActivate }: { view: LockedView; onActivate: () => void }) {
  if (!view.locked) return null;
  const action = plansAction(t("View plans"));
  return (
    <button
      type="button"
      data-testid="lock-overlay"
      aria-label={t("{label}. {action} to unlock", { label: view.label, action })}
      onClick={onActivate}
      className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 border-0 bg-[var(--ct-bg)]/70 text-[var(--ct-fg)] backdrop-blur-[1px] cursor-pointer"
    >
      <Lock size={20} strokeWidth={1.5} aria-hidden="true" />
      <span className="text-sm">{view.label}</span>
      <span className="text-xs text-[var(--ct-muted-fg)]">{t("{action} to unlock", { action })}</span>
    </button>
  );
}

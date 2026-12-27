import type { FirstRunPhase } from "../../lib/firstRunFlow";
import { msg, t } from "../../i18n";

const steps = [
  ["installing", msg("Install")],
  ["starting", msg("Start General")],
  ["ready", msg("Ready")],
] as const;

export function FirstRunSetupProgress({ phase, quiet = false }: { phase: FirstRunPhase; quiet?: boolean }) {
  if (phase === "choosing" || phase === "failed") return null;
  return <ol aria-label="Setup steps" className={quiet ? "sr-only" : "flex flex-wrap gap-4 text-sm"}>
    {steps.filter(([step]) => step !== "installing" || phase === "installing").map(([step, label]) => <li key={step} aria-current={phase === step ? "step" : undefined}
      className={phase === step ? "font-semibold text-[var(--ct-fg)]" : "text-[var(--ct-muted-fg)]"}>{t(label)}</li>)}
  </ol>;
}

import type { StartupPhase } from "../lib/serverReadiness";
import { brandStateModel, type BrandStateModel } from "./brand/brandStateModel";
import { msg, t } from "../i18n";

const startupPhaseLabels: Record<StartupPhase, string> = {
  listener: msg("Opening API listener"),
  integrity: msg("Verifying resources"),
  states: msg("Initializing state"),
  providers: msg("Registering harnesses"),
  service: msg("Preparing service"),
  plans: msg("Loading plans"),
  background: msg("Starting background services"),
  platform: msg("Preparing platform"),
};

export function bootstrapStatusModel(failed: boolean, phase: StartupPhase | null): BrandStateModel {
  if (failed) {
    return brandStateModel({ error: { title: t("Domios could not finish starting"), sentence: t("The server did not become ready. Restart Domios to try again.") } });
  }
  return brandStateModel({ loading: true, label: t("Starting Domios"), detail: phase ? t(startupPhaseLabels[phase]) : undefined });
}

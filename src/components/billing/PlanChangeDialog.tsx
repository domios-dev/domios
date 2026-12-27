import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useId } from "react";
import { Button } from "../shared/Button";
import { FormDialog } from "../shared/FormDialog";
import { planChangeCopy, tierName, type PlanChangeMode } from "./desktopBilling";
import { getLocale, t } from "../../i18n";

export interface SelectedPlanChange {
  priceId: string;
  tier: string;
  direction: "upgrade" | "downgrade";
}

export function PlanChangeDialog({ selection, currentTier, periodEnd, planChangeMode = null, pending, error, submitted, onSubmit, onClose }: {
  selection: SelectedPlanChange; currentTier: string; periodEnd: number | null; pending: boolean;
  planChangeMode?: PlanChangeMode | null;
  error: string | null; submitted: boolean; onSubmit: () => void; onClose: () => void;
}) {
  const title = useId();
  const copy = planChangeCopy(planChangeMode, selection.direction);
  const date = periodEnd ? new Date(periodEnd * 1000).toLocaleDateString(getLocale()) : null;
  const timing = copy.dialog(currentTier, selection.tier, date);
  return <FormDialog titleId={title} onCancel={onClose} onSubmit={event => { event.preventDefault(); if (!pending && !submitted) onSubmit(); }}>
    <h2 id={title}>{selection.direction === "upgrade" ? t("Upgrade to {tier}", { tier: tierName(selection.tier) }) : t("Downgrade to {tier}", { tier: tierName(selection.tier) })}</h2>
    {timing && <p>{timing}</p>}
    <p>{copy.terms}</p>
    {error && <InlineErrorNotice error={error} operation={t("changing your plan")} role="status" />}
    <Button type="submit" disabled={pending || submitted}>Confirm plan change</Button>
    <Button type="button" onClick={onClose}>Cancel</Button>
  </FormDialog>;
}

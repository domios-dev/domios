import {extraUsage} from "./usageDetailsModel";
import { t } from "../../i18n";

type ExtraUsage = NonNullable<ReturnType<typeof extraUsage>>;

function formatMinorAmount(amount: number, extra: ExtraUsage): string {
  const places = extra.decimal_places ?? 2;
  const decimals = Number.isInteger(places) && places >= 0 && places <= 20 ? places : 2;
  const major = amount / 10 ** decimals;
  try {
    return new Intl.NumberFormat("en-US", {style:"currency", currency:extra.currency, minimumFractionDigits:decimals, maximumFractionDigits:decimals}).format(major);
  } catch {
    return `${major.toFixed(decimals)} ${extra.currency}`;
  }
}

export function extraUsageLabel(value: unknown): string {
  const extra = extraUsage(value);
  if (!extra) return t("Usage credits unavailable");
  const parts = [extra.enabled ? t("Usage credits on") : t("Usage credits off")];
  if (extra.spend_limit_reached) parts.push(t("limit reached"));
  else if (extra.disabled_reason) {
    parts.push(extra.disabled_reason === "out_of_credits" ? t("no credits left") : extra.disabled_reason.replace(/[_-]+/g, " "));
  }
  if (extra.enabled) {
    if (extra.effective_enabled && extra.used != null) parts.push(t("{amount} used", { amount: formatMinorAmount(extra.used, extra) }));
    if (extra.limit != null) parts.push(t("{amount}/mo limit", { amount: formatMinorAmount(extra.limit, extra) }));
  }
  return parts.join(" · ");
}

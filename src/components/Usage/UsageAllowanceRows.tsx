import type {UsageDetails} from "../../types/usage";
import {getLocale, t} from "../../i18n";
import {dollarCredits, extraUsage, scopedUsageLabel, usageField, usageLimits} from "./usageDetailsModel";
import {creditExpiryHint} from "./creditExpiry";
import {nativeBridge} from "../../lib/nativeBridge";
import {UsageGauge} from "./UsageGauge";
import {classify} from "../../types/usage";
import {extraUsageLabel} from "./extraUsageModel";

export function UsageScopedLimits({details, now}: {details?: UsageDetails | null; now: number}) {
  return <>{usageLimits(details).filter(limit => limit.kind === "weekly_scoped" && (limit.resets_at === null || limit.resets_at > now)).map((limit, index) => (
    <UsageGauge key={index} label={limit.is_active ? t("{label} · active", {label: scopedUsageLabel(limit.label)}) : scopedUsageLabel(limit.label)} variant="weekly" pct={limit.percent} resetsAt={limit.resets_at} state={limit.critical ? "danger" : classify(limit.percent)} now={now} />
  ))}</>;
}

export function UsageAllowanceRows({details, now}: {details?: UsageDetails | null; now: number}) {
  if (!details) return null;
  const extra = extraUsage(usageField(details, "extra_usage"));
  const credits = dollarCredits(details);
  const dollars = (amount: number) => new Intl.NumberFormat("en-US", {style: "currency", currency: "USD", maximumFractionDigits: 2}).format(amount).replace(/\.00$/, "");
  return <>
    {credits.length > 0 && <section className="ct-usage-reset-credits" aria-label="Usage credit allowance">
      <ul className="ct-usage-reset-list">{credits.map((credit, index) => {
        const hint = credit.remaining_dollars > 0 ? creditExpiryHint(credit.resets_at, now) : null;
        return <li className="ct-usage-reset-row" key={index}>
          <span className="ct-usage-reset-text">
            <span className="ct-usage-reset-name">
              {t("{amount} credit left", {amount: dollars(credit.remaining_dollars)})}
              {credit.resets_at != null && <> · {t("until")} <time dateTime={new Date(credit.resets_at).toISOString()}>{new Date(credit.resets_at).toLocaleDateString(getLocale(), {month: "short", day: "numeric"})}</time></>}
            </span>
            {hint && <span className="ct-usage-reset-note ct-usage-credit-expiry">{hint}</span>}
          </span>
        </li>;
      })}</ul>
    </section>}
    {extra && <div className="ct-usage-account-credits">
      <span className="k">{extraUsageLabel(extra)}</span>
      <a href={extra.settings_url} target="_blank" rel="noopener noreferrer" onClick={event => {event.preventDefault(); void nativeBridge.openUrl(extra.settings_url);}}>Settings</a>
    </div>}
  </>;
}

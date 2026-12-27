import { InlineErrorNotice } from "../shared/ErrorNotice";
import { formatCompact, formatExact } from "../../lib/formatCompact";
import type { SupporterSpend, SupporterSpendTotals, SupporterStatus } from "./useDecisionToken";
import { t } from "../../i18n";

export function supporterIsPriced(price: SupporterStatus["pricing"]): boolean {
  return Boolean(
    price &&
      Number.isFinite(price.input_usd_per_million) &&
      Number.isFinite(price.output_usd_per_million) &&
      price.input_usd_per_million >= 0 &&
      price.output_usd_per_million >= 0 &&
      (price.input_usd_per_million > 0 || price.output_usd_per_million > 0),
  );
}

function usd(value: SupporterSpendTotals) {
  return value.estimated_usd === null || !Number.isFinite(value.estimated_usd)
    ? t("price not reported")
    : `$${value.estimated_usd.toFixed(4)}`;
}

export function supporterActivity(callsLastHour: number, callsLastDay: number): { text: string; title: string } {
  return {
    text: t("{hour} req/hr · {day} req/day", { hour: formatCompact(callsLastHour), day: formatCompact(callsLastDay) }),
    title: t("{hour} requests in the last hour, {day} in the last day", { hour: formatExact(callsLastHour), day: formatExact(callsLastDay) }),
  };
}

export function SupporterSpendLine({ spend }: { spend: SupporterSpend }) {
  const [todayBefore, todayAfter] = t("{amount} today").split("{amount}");
  const [monthBefore, monthAfter] = t("{amount} this month").split("{amount}");
  return (
    <div role="status" aria-label="Spinal Cord spend" className="flex flex-col gap-0.5">
      <span>
        {todayBefore}<span className="text-[var(--ct-fg)]">{usd(spend.today)}</span>{todayAfter}
        {" · "}
        {monthBefore}<span className="text-[var(--ct-fg)]">{usd(spend.month)}</span>{monthAfter}
      </span>
      {spend.exhausted && (
        <InlineErrorNotice error={{ code: "supporter_credit_unavailable", raw: "" }} />
      )}
      {!spend.storage_ready && <InlineErrorNotice error={{ code: "supporter_storage_unavailable", raw: "" }} />}
    </div>
  );
}

export function SupporterSpendSummary({ spend }: { spend: SupporterSpend }) {
  return (
    <span aria-label="Spinal Cord cost">
      {t("{today} today · {month} month", { today: usd(spend.today), month: usd(spend.month) })}
    </span>
  );
}

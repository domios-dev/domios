import { useId } from "react";
import { Button } from "../shared/Button";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { giftDurationLabel } from "./giftRedemptionModel";
import { tierName } from "./desktopBilling";
import { useGiftRedemption } from "./useGiftRedemption";
import { getLocale, t } from "../../i18n";

export function GiftRedemption({ identity, verifiedPlan }: { identity: string; verifiedPlan: string | null }) {
  const gift = useGiftRedemption(identity);
  const inputId = useId();
  return <form aria-label="Redeem a gift key" className="flex w-full flex-col gap-2"
    onSubmit={event => { event.preventDefault(); void gift.submit(); }}>
    <label htmlFor={inputId} className="text-xs text-[var(--ct-muted-fg)]">Gift key</label>
    <div className="flex items-center gap-2">
      <input id={inputId} type="password" autoComplete="off" spellCheck={false} maxLength={46}
        placeholder="Paste your gift key" className="ct-field ct-field-prominent min-w-0 flex-1 font-mono"
        value={gift.key} disabled={gift.pending} onChange={event => gift.setKey(event.target.value)} />
      <Button type="submit" size="sm" disabled={gift.pending || !gift.key.trim()} aria-busy={gift.pending}>
        {gift.pending ? t("Redeeming…") : t("Redeem gift key")}
      </Button>
    </div>
    {gift.error && <InlineErrorNotice role="alert" description={{ title: t("The gift key was not redeemed"), cause: gift.error, actions: [], raw: "" }} />}
    {gift.receipt && <div role="status">
      <p>
        {gift.receipt.expires_at === null
          ? t("Gift redeemed: {plan}, {duration}. No expiry.", { plan: tierName(gift.receipt.plan), duration: giftDurationLabel[gift.receipt.duration] })
          : t("Gift redeemed: {plan}, {duration}. Ends {date}.", { plan: tierName(gift.receipt.plan), duration: giftDurationLabel[gift.receipt.duration], date: new Date(gift.receipt.expires_at * 1000).toLocaleDateString(getLocale()) })}
      </p>
      <p>{t("Current access plan: {plan}.", { plan: verifiedPlan ? tierName(verifiedPlan) : t("Checking access") })}</p>
    </div>}
  </form>;
}

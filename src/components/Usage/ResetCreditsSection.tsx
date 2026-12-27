import {creditExpiryHint} from "./creditExpiry";
import {getLocale, t} from "../../i18n";
import {useRef, useSyncExternalStore, type ReactNode} from "react";
import {formatUntil} from "../../lib/timeLabels";
import type {ResetCredit, ResetCredits} from "@codeterm/plugin-sdk";
import {ConfirmDialog} from "../Extensions/ConfirmDialog";
import {InlineErrorNotice} from "../shared/ErrorNotice";
import {availableResetCredits, resetCountSummary, resetCreditLabel, resetCreditsState, resetOutcomeLabels, resetBalanceLabel, type ResetCreditsModel} from "./resetCreditsModel";

function expiryLabel(expiresAt: number | null | undefined) {
  if (expiresAt == null) return t("Expiry not reported");
  const hint = creditExpiryHint(expiresAt, Date.now());
  if (hint) return <span className="ct-usage-credit-expiry">{hint}</span>;
  return <>{t("Expires")} <time dateTime={new Date(expiresAt).toISOString()} title={new Date(expiresAt).toLocaleString(getLocale())}>{formatUntil(expiresAt, Date.now())}</time></>;
}

const resetIcon = <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--ct-accent, #6366f1)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
  <path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /><path d="M12 8v4l3 2" />
</svg>;

const noSubscription = () => () => {};
const noRevision = () => 0;

export function ResetCreditsSection({resets, model, readOnlyReason}: {resets?:ResetCredits|null; model:ResetCreditsModel|null; readOnlyReason?:string|null}) {
  const lastUse = useRef<HTMLButtonElement | null>(null);
  useSyncExternalStore(model?.subscribe ?? noSubscription, model?.snapshot ?? noRevision, model?.snapshot ?? noRevision);
  const state = resetCreditsState(resets, model?.selectedCreditId ?? null);
  const credits = availableResetCredits(resets);
  if (!state.visible || !resets) return null;
  if (!model) return <section aria-label="Session resets" data-readonly="true" className="ct-usage-reset-credits is-readonly">
    <ResetCreditsHeading resets={resets} readOnly />
    <ResetCreditContent resets={resets} credits={credits} />
    {resets.availableCount > 0 && <div className="ct-usage-reset-reason">{readOnlyReason || t("Use resets from an active tab for this account.")}</div>}
  </section>;
  const locked = model.busy || !!model.key || model.confirming || resets.availableCount === 0;
  const use = (creditId: string | null, button: HTMLButtonElement) => {
    lastUse.current = button;
    model.select(resets, creditId);
    model.request(resets);
  };
  const cancel = () => {model.cancel(); lastUse.current?.focus();};
  const pending = model.pendingCredit;
  const remaining = model.beforeCount != null ? Math.max(model.beforeCount - 1, 0) : null;
  return <section aria-label="Session resets" className="ct-usage-reset-credits">
    <ResetCreditsHeading resets={resets} />
    <ResetCreditContent resets={resets} credits={credits} action={(id, name) =>
      <button type="button" className="ct-usage-reset-use" aria-label={t("Use {name}", {name})} disabled={locked || state.disabled} onClick={event => use(id, event.currentTarget)}>Use</button>} />
    {model.key && !model.busy && <button type="button" className="ct-usage-reset-use" onClick={() => {void model.retry();}}>Retry reset</button>}
    {model.busy && <div role="status" className="ct-usage-reset-note">Resetting limits…</div>}
    {model.outcome && <div role="status" className="ct-usage-reset-note">{t(resetOutcomeLabels[model.outcome])} · {resetBalanceLabel(model.beforeCount, model.afterCount)}</div>}
    {model.error && <InlineErrorNotice error={model.error} operation={t("resetting the rate limits")} />}
    {model.confirming && <ConfirmDialog
      icon={resetIcon}
      title={t("Use a session reset?")}
      message={<>
        <strong style={{color: "var(--ct-fg)", fontWeight: 600}}>{pending ? resetCreditLabel(pending) : t("The next available reset")}</strong>
        {pending?.expiresAt != null && <> · {expiryLabel(pending.expiresAt)}</>}
        {" "}{t("resets your current limit windows right away.")}
        {remaining != null && <>{" "}{t("{remaining} of {total} will remain.", {remaining, total: model.beforeCount ?? 0})}</>}
        {" "}{t("This can’t be undone.")}
      </>}
      confirmLabel={t("Use reset")}
      onCancel={cancel}
      onConfirm={() => {void model.confirm();}} />}
  </section>;
}

function ResetCreditsHeading({resets, readOnly = false}: {resets: ResetCredits; readOnly?: boolean}) {
  return <div className="ct-usage-reset-heading">
    <span className="ct-usage-reset-label">Session resets</span>
    <span className="ct-usage-reset-count" aria-label={t("{count} available", {count: resets.availableCount})}>{resets.availableCount}</span>
    {readOnly && <span className="ct-usage-reset-badge">Read-only</span>}
  </div>;
}

function ResetCreditContent({resets, credits, action}: {resets: ResetCredits; credits: ResetCredit[]; action?: (id: string | null, name: string) => ReactNode}) {
  if (!credits.length) {
    if (resets.availableCount <= 0) return null;
    return <div className="ct-usage-reset-summary">
      <span className="ct-usage-reset-summary-text">
        <span className="ct-usage-reset-count-line">{resetCountSummary(resets.availableCount)}</span>
        {resets.nextExpiry != null && <span className="ct-usage-reset-note">{expiryLabel(resets.nextExpiry)}</span>}
      </span>
      {action?.(null, t("Session reset"))}
    </div>;
  }
  return <>
    <ul className="ct-usage-reset-list">
      {credits.map((credit, index) => {
        const base = resetCreditLabel(credit);
        const name = credits.filter(row => resetCreditLabel(row) === base).length > 1 ? `${base} ${index + 1}` : base;
        return <li key={credit.id} className="ct-usage-reset-row" title={credit.description}>
          <span className="ct-usage-reset-text">
            <span className="ct-usage-reset-name">{name}</span>
            <span className="ct-usage-reset-note">{expiryLabel(credit.expiresAt)}</span>
          </span>
          {action?.(credit.id, name)}
        </li>;
      })}
    </ul>
    {credits.length < resets.availableCount && <div className="ct-usage-reset-note">{t("Details for {shown} of {total} resets reported.", {shown: credits.length, total: resets.availableCount})}</div>}
  </>;
}

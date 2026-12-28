import {hasExpiringCredits} from "./creditExpiry";
import {t} from "../../i18n";
import {uid} from "../../lib/uid";
import {invoke} from "../../lib/bridge";
import {DEV_BUILD} from "../../lib/devBuild";
import {providerSupportsResetCredits, resetCreditsForTab, resolveResetCreditsTarget, type ResetResponse} from "./resetCreditsModel";
import {ResetCreditsSection} from "./ResetCreditsSection";
import {useAgentDescriptor} from "../../lib/useAgentDescriptor";
import { accountRuntimeUsage, accountUsageSnapshot, ownRuntimeUsage, latestUsageSnapshot, runtimeAccountCreditsLabel } from "./runtimeUsage";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUsageSnapshot } from "../../hooks/useUsageSnapshot";
import { useProviderModelUsageState } from "../../hooks/useProviderModelUsage";
import { scopedUsageArgs, useUsageMachine } from "../../hooks/usageMachine";
import { usageForModel } from "../../lib/modelGroups";
import type { ModelGroup } from "../../lib/types";
import { classify } from "../../types/usage";
import { formatSpend } from "./format";
import { groupBalance, groupSpendSnapshot, hasGroupSpend } from "./groupSpend";
import { UsageDetail, UsageSpendDetail } from "./UsageDetail";
import { UsageHistoryModal } from "./UsageHistoryModal";
import { hasQuotaSample } from "./cycle";
import type {UsageSnapshot} from "../../types/usage";
import { unreportedBillingLabel, usageMetricsAriaLabel, visibleUsageMetrics, usagePillText } from "./metrics";
import { UsageMetricGlyph } from "./UsageMetricGlyph";
import { formatAge } from "../../lib/timeLabels";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { contextMetricForGlyph, contextUsage, contextUsageLabel, hasQuota, hasReportedContext } from "./contextUsage";
import { usageLimits } from "./usageDetailsModel";
import { ContextUsageBubble } from "./ContextUsageBubble";
import { QuotaReadingPill, QuotaResetPill, UnavailableLimitsBubble, useQuotaResetTick } from "./ProfileLimitsBubble";
import { activeQuotaReset, quotaReading } from "./quotaModel";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";

interface UsageBubbleProps {
  /** Provider id — required, no default. The component is hosted by a
      tab that already knows its provider via `usageProvider`. */
  tabId?: string;
  threadId?: string | null;
  provider: string;
  accountId?: string | null;
  /// Pass-through from a single top-level `useConfig()` so every tab's
  /// bubble doesn't re-fetch + re-listen on its own. Default `false`
  /// keeps callers that haven't been migrated rendering nothing.
  trackingEnabled?: boolean;
  /// The tab's selected model, used to pick its provider-declared group's
  /// spend/limit when the provider publishes per-group usage.
  modelId?: string | null;
  /// Provider-declared model groups, so a group-spend capsule matches by id
  /// without core knowing any vendor.
  modelGroups?: ModelGroup[];
  chatBackend?: boolean;
  /// Context fill reported by this tab, independent of the account's quota windows.
  context?: unknown;
  /// The harness name for the popover title.
  providerLabel?: string;
  /// The tab borrows `provider`'s account limits: show the account's view, never this tab's runtime readings.
  borrowedAccount?: boolean;
  /// The tab's launch-profile quota account key (`profile:<id>`), used for profile-level quota resets and pushed quota.
  profileAccountId?: string | null;
  profileQuotaModelId?: string | null;
}
const ONE_HOUR_MS = 60 * 60 * 1000;
const STALE_MS = 20 * 60 * 1000;

export function UsageBubble({
  provider,
  tabId,
  threadId,
  accountId = null,
  trackingEnabled = false,
  modelId = null,
  modelGroups,
  chatBackend = false,
  context,
  providerLabel,
  borrowedAccount = false,
  profileAccountId = null,
  profileQuotaModelId = modelId,
}: UsageBubbleProps) {
  const peerId = useUsageMachine();
  const sourceTabId = peerId ? parseCompositeTabId(tabId)?.remoteTabId : tabId;
  const { usage: modelUsage, refresh: refreshModelUsage } = useProviderModelUsageState(
    provider,
    trackingEnabled && modelId != null && !borrowedAccount,
    accountId,
  );
  const groupUsage = modelId ? usageForModel(modelUsage, modelGroups, modelId) : null;
  const balance = groupUsage && groupBalance(groupUsage, modelGroups);
  const groupSnapshot = useMemo(
    () => (hasGroupSpend(groupUsage) ? groupSpendSnapshot(provider, groupUsage, Date.now()) : null),
    [provider, groupUsage],
  );
  const { snapshot, error, refresh, refetch } = useUsageSnapshot({ provider, accountId, enabled: trackingEnabled });
  const { snapshot: profileSnapshot } = useUsageSnapshot({
    provider,
    accountId: profileAccountId,
    enabled: trackingEnabled && Boolean(profileAccountId) && !borrowedAccount,
  });
  const runtime = borrowedAccount || balance ? null : ownRuntimeUsage(snapshot,sourceTabId,threadId);
  const active = balance ? groupSnapshot : borrowedAccount ? accountUsageSnapshot(snapshot)
    : (!chatBackend && !snapshot?.runtime_usage ? groupSnapshot : null) ?? latestUsageSnapshot(snapshot, sourceTabId, threadId);
  const showHistory = !borrowedAccount && active != null && hasQuotaSample(active);
  // The reading whose account rows (credits, session resets) this popover shows; a borrowing tab shows the native tab's.
  const accountReading = borrowedAccount ? accountRuntimeUsage(snapshot) : runtime;
  const accountCreditsLabel = runtimeAccountCreditsLabel(accountReading?.account_credits);
  const [, updateAge] = useState(0);
  const refreshAge = () => updateAge(value => value + 1);
  useEffect(() => {
    const refresh = () => updateAge(value => value + 1);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  const accountDescriptor = useAgentDescriptor(provider);
  const displayProvider = providerLabel ?? accountDescriptor?.display_name ?? provider;
  const resetTarget = resolveResetCreditsTarget({
    tabId,
    threadId,
    peerId,
    borrowedAccount,
    accountReading,
    providerSupportsResets: providerSupportsResetCredits(accountDescriptor),
  });
  const resetModel = resetTarget.tabId ? resetCreditsForTab(resetTarget.tabId, uid, async (key, creditId) => {
    const targetTabId = resetTarget.tabId!;
    const result = await invoke<ResetResponse>("agent_runtime_reset_credits", {tabId: targetTabId, request: {action: "redeem", confirmed: true, idempotencyKey: key, ...(creditId ? {creditId} : {})}});
    try {
      await invoke("agent_runtime_reset_credits", {tabId: targetTabId, request: {action: "read"}});
      const updated = await invoke<UsageSnapshot|null>("usage_latest", {provider, accountId: accountId ?? undefined, ...scopedUsageArgs(peerId)});
      await refetch();
      const remaining = ownRuntimeUsage(updated, targetTabId, resetTarget.threadId)?.resets?.availableCount
        ?? (borrowedAccount ? accountRuntimeUsage(updated)?.resets?.availableCount : null)
        ?? null;
      return {...result, remainingCount: remaining};
    } catch {
      return result;
    }
  }) : null;
  const [open, setOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const closeDetail = useCallback(() => setOpen(false), []);
  const resetNow = Date.now();
  const profileQuota = trackingEnabled && !balance && !hasQuota(active) ? quotaReading(profileSnapshot) : null;
  const profileReset = trackingEnabled && !balance && !hasQuota(active) ? activeQuotaReset(profileSnapshot, resetNow) : null;
  useQuotaResetTick(profileQuota ? null : profileReset?.resetsAt ?? null, resetNow);
  // Shared context projection across every harness: remaining until compaction/window, or honest unknown state.
  const contextReading = contextUsage(context, trackingEnabled ? runtime : null, active?.billing_mode);
  const pillContext = hasReportedContext(contextReading) ? contextReading : null;

  if (profileQuota) {
    return <QuotaReadingPill reading={profileQuota} failure={null} capturedAt={profileSnapshot?.captured_at} modelId={profileQuotaModelId}
      modelGroups={modelGroups} reset={profileReset} context={contextReading} />;
  }
  if (profileReset) {
    return <QuotaResetPill title={t("{provider} quota", { provider: displayProvider })} reset={profileReset} now={resetNow} context={contextReading} />;
  }

  const showContextOnly = !trackingEnabled || (!balance && !hasQuota(active)) || (!active?.parsed_ok && resetNow - (active?.captured_at ?? 0) > ONE_HOUR_MS);
  if (showContextOnly && contextReading) {
    return (
      <ContextUsageBubble title={t("{provider} usage", { provider: displayProvider })} usage={contextReading}
        capturedAt={runtime?.token_usage?.captured_at ?? runtime?.captured_at ?? null}
        reason={peerId && trackingEnabled && (error || !active) ? t("Usage is unavailable on this machine.") : undefined}
        onOpenHistory={showHistory && trackingEnabled && active ? () => setHistoryOpen(true) : undefined}>
        {showHistory && historyOpen && <UsageHistoryModal provider={provider} accountId={accountId} onClose={() => setHistoryOpen(false)} />}
      </ContextUsageBubble>
    );
  }

  if (!trackingEnabled) return null;
  const unavailable = peerId ? <UnavailableLimitsBubble reason={t("Usage is unavailable on this machine.")} /> : null;
  if (!active) return unavailable;
  const now = Date.now();
  const ageMs = now - active.captured_at;
  if (!active.parsed_ok && ageMs > ONE_HOUR_MS) return unavailable;

  const isStale = ageMs > STALE_MS;
  const spendLabel = active.spend_remaining_cents != null
    ? t("{amount} left", { amount: formatSpend(active.spend_remaining_cents) })
    : active.spend_cents != null ? formatSpend(active.spend_cents) : null;
  const isSpend = spendLabel != null && active.session_pct == null && active.weekly_pct == null;
  const sessionState = classify(active.session_pct);
  const weeklyState = classify(active.weekly_pct);
  const contextState = pillContext?.state ?? "neutral";
  const metrics = visibleUsageMetrics(active);
  const limits = usageLimits(active.usage_details);
  const billingLabel = unreportedBillingLabel(active);
  const usageNotReported = !balance && !isSpend && metrics.length === 0 && !billingLabel && !active.limits_reported;
  const states = [sessionState, weeklyState, contextState];
  const worst = states.includes("danger") ? "danger" : states.includes("warn") ? "warn" : "neutral";
  const quotaLabel = balance ? t("{title}, {amount} left", { title: balance.title, amount: balance.amount })
    : billingLabel ?? (usageNotReported ? t("usage not reported") : isSpend ? t("usage {spend}", { spend: spendLabel }) : usageMetricsAriaLabel(metrics));

  const showResetSection = active.session_pct != null || (active.resets?.availableCount ?? 0) > 0;
  const resetSection = showResetSection && tabId && (accountReading || active.resets)
    ? <ResetCreditsSection resets={active.resets} model={resetModel} readOnlyReason={resetTarget.readOnlyReason} />
    : undefined;

  const refreshUsage = async () => {
    if (active === groupSnapshot) {
      refreshModelUsage();
      return;
    }
    await refresh();
    await refetch();
  };

  const bubbleClass = [
    "ct-bar-pill ct-usage-bubble",
    worst === "warn" ? "is-warn" : "",
    worst === "danger" ? "is-danger" : "",
    isStale ? "is-stale" : "",
    open ? "is-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      onPointerEnter={refreshAge}
      onFocus={refreshAge}
      className="ct-usage"
      style={{ position: "relative", display: "inline-flex" }}
    >
      <button
        ref={btnRef}
        type="button"
        className={bubbleClass}
        aria-label={pillContext ? `${contextUsageLabel(pillContext)}, ${quotaLabel}` : quotaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          if (!open && accountReading && resetTarget.tabId) {
            void invoke("agent_runtime_reset_credits", {tabId: resetTarget.tabId, request: {action: "read"}}).then(() => refetch()).catch((error: unknown) => {
              if (DEV_BUILD) console.debug("Background reset credits refresh failed", error);
            });
          }
          setOpen((v) => !v);
        }}
      >
        {pillContext && <>
          <UsageMetricGlyph metric={contextMetricForGlyph(pillContext)} state={contextState} separated={false} tooltip={!open} />
          {(!metrics.length || balance || isSpend) && <span className="sep" />}
        </>}
        {balance ? <span>{balance.amount}</span> : isSpend ? (
          <span className="glyph neutral">
            <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M6 1.6v8.8M8 3.2H4.9a1.4 1.4 0 0 0 0 2.8h2.2a1.4 1.4 0 0 1 0 2.8H3.8" />
            </svg>
            <span className="pct">{spendLabel}</span>
          </span>
        ) : metrics.length ? (
          metrics.map((metric, index) => (
            <UsageMetricGlyph key={metric.key}
              metric={{ key: metric.key, pct: metric.pct, label: limits.find(limit => limit.kind === (metric.key === "session" ? "session" : "weekly_all"))?.label }}
              state={metric.key === "session" ? sessionState : weeklyState} separated={Boolean(pillContext) || index > 0} tooltip={!open} />
          ))
        ) : (
          <span>{usagePillText(active)}</span>
        )}
        {hasExpiringCredits(active.resets, active.usage_details, now) && <span className="ct-usage-credit-alert" role="img" aria-label="Unused credits expire within 3 days" />}
        {isStale && <span className="stale-age">·{formatAge(active.captured_at, now)}</span>}
      </button>

      <AnchoredPopover open={open} anchor={btnRef} placement="bottom-end" className="ct-usage" onClose={closeDetail}>
      {isSpend && (
        <UsageSpendDetail
          providerLabel={displayProvider}
          snapshot={active}
          context={contextReading}
          balance={balance}
          spendCaption={active === groupSnapshot && active.spend_resets_at == null ? t("recorded spend") : undefined}
          accountCreditsLabel={accountCreditsLabel}
          resetSection={resetSection}
          onRefresh={refreshUsage}
        />
      )}

      {!isSpend && usageNotReported && (
        <div className="ct-usage-popover" role="dialog" aria-label="usage details">
          <div className="head"><span className="title">{t("{provider} usage", { provider: displayProvider })}</span></div>
          <div role="status" className="ct-usage-detail">Usage not reported</div>
        </div>
      )}

      {!isSpend && !usageNotReported && (
        <UsageDetail
          providerLabel={displayProvider}
          snapshot={active}
          context={contextReading}
          accountCreditsLabel={accountCreditsLabel}
          resetSection={resetSection}
          onRefresh={refreshUsage}
          onOpenHistory={showHistory ? () => {
            setHistoryOpen(true);
            setOpen(false);
          } : undefined}
        />
      )}
      </AnchoredPopover>

      {showHistory && historyOpen && (
        <UsageHistoryModal
          provider={provider}
          accountId={accountId}
          onClose={() => setHistoryOpen(false)}
        />
      )}
    </div>
  );
}

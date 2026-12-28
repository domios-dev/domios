import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import { useUsageSnapshot } from "../../hooks/useUsageSnapshot";
import { useUsageMachine } from "../../hooks/usageMachine";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { formatAge } from "../../lib/timeLabels";
import { classify } from "../../types/usage";
import type { ModelGroup } from "../../lib/types";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { DropdownSelect } from "../shared/DropdownMenu";
import { balanceFailure, balanceLabel, balanceNeedsRead, balanceReading } from "./balanceModel";
import { ContextUsageBubble } from "./ContextUsageBubble";
import { contextMetricForGlyph, contextUsage, contextUsageLabel, hasReportedContext, type ContextUsage } from "./contextUsage";
import { ContextUsageSection } from "./ContextUsageDetail";
import {
  activeQuotaReset,
  activeQuotaGroup,
  formatResetCountdown,
  nextQuotaResetTickMs,
  quotaPill,
  quotaGroups,
  quotaReadDue,
  quotaReading,
  quotaResetPill,
  unavailablePill,
  type QuotaReading,
  type QuotaGroup,
  type QuotaResetReading,
} from "./quotaModel";
import { ownRuntimeUsage } from "./runtimeUsage";
import { UsageGauge } from "./UsageGauge";
import { UsageMetricGlyph } from "./UsageMetricGlyph";

function LimitsPill({ title, label, text, tone, context, children }: {
  title: string; label: string; text: ReactNode | ((tooltip: boolean) => ReactNode); tone?: "quiet" | "warn" | "danger"; context?: ContextUsage | null; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const pillContext = hasReportedContext(context) ? context : null;
  const contextState = pillContext?.state ?? "neutral";
  const pillTone = tone === "danger" || contextState === "danger" ? "danger" : tone === "warn" || contextState === "warn" ? "warn" : tone;
  return (
    <div className="ct-usage" style={{ position: "relative", display: "inline-flex" }}>
      <button ref={anchor} type="button" aria-label={pillContext ? `${contextUsageLabel(pillContext)}, ${label}` : label} aria-haspopup="dialog" aria-expanded={open}
        className={["ct-bar-pill ct-usage-bubble", pillTone ? `is-${pillTone}` : "", open ? "is-open" : ""].filter(Boolean).join(" ")}
        onClick={(event) => { event.stopPropagation(); setOpen((value) => !value); }}>
        {pillContext && <>
          <UsageMetricGlyph metric={contextMetricForGlyph(pillContext)} state={contextState} separated={false} tooltip={!open} />
          <span className="sep" />
        </>}
        {typeof text === "function" ? text(!open) : typeof text === "string" ? <span className="pct" style={{ fontFamily: "var(--ct-font-ui)" }} title={label}>{text}</span> : text}
      </button>
      <AnchoredPopover open={open} anchor={anchor} placement="bottom-end" className="ct-usage" onClose={close}>
        <div className="ct-usage-popover" role="dialog" aria-label="usage details">
          <div className="head"><span className="title">{title}</span></div>
          {context && <ContextUsageSection usage={context} now={Date.now()} />}
          {children}
        </div>
      </AnchoredPopover>
    </div>
  );
}

export function useQuotaResetTick(resetsAt: number | null, now: number): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (resetsAt == null) return;
    const delay = nextQuotaResetTickMs(resetsAt, Date.now());
    if (delay == null) return;
    const timer = setTimeout(() => setTick((value) => value + 1), delay);
    return () => clearTimeout(timer);
  }, [resetsAt, now]);
}

export function QuotaReadingPill({ reading, failure, capturedAt, onRefresh, modelId, modelGroups, reset, context }: {
  reading: QuotaReading; failure: string | null; capturedAt?: number; onRefresh?: () => void;
  modelId?: string | null; modelGroups?: ModelGroup[]; reset?: QuotaResetReading | null;
  context?: ContextUsage | null;
}) {
  const groups = quotaGroups(reading);
  const active = activeQuotaGroup(groups, modelId, modelGroups);
  const pill = quotaPill(active ? { ...reading, limits: active.limits } : reading, failure);
  const sessionLimit = groups.length === 0 ? reading.limits.find(limit => /^(?:session|daily|5h|24h)(?: usage| limit)?$/i.test(limit.label)) : undefined;
  const weeklyLimit = groups.length === 0 ? reading.limits.find(limit => /^weekly(?: usage| limit)?$/i.test(limit.label)) : undefined;
  const metrics = active?.metrics.map(metric => ({ ...metric, label: metric.key === "session" ? t("5-hour usage") : t("Weekly usage") })) ?? [
    ...(sessionLimit ? [{ key: "session" as const, pct: sessionLimit.usedPercent, label: sessionLimit.label }] : []),
    ...(weeklyLimit ? [{ key: "weekly" as const, pct: weeklyLimit.usedPercent, label: weeklyLimit.label }] : []),
  ];
  const state = groups.length && !active ? "neutral" : classify(pill.percent);
  const failureNote = failure ? t(", last read failed: {failure}", { failure }) : "";
  const quotaLabel = active
    ? t("{group} usage limits, {metrics}{failureNote}", {
        group: active.label,
        metrics: active.metrics.map(metric => t("{window} {pct}% used", { window: metric.key === "session" ? t("5h") : t("weekly"), pct: Math.round(metric.pct) })).join(", "),
        failureNote,
      })
    : groups.length ? t("Active model quota unavailable{failureNote}", { failureNote })
      : metrics.length ? t("usage limits, {metrics}{failureNote}", {
          metrics: metrics.map(metric => t("{window} {pct}% used", { window: metric.label, pct: Math.round(metric.pct) })).join(", "),
          failureNote,
        })
        : pill.label;
  const now = Date.now();
  const currentReset = reset && reset.resetsAt > now ? reset : null;
  useQuotaResetTick(currentReset?.resetsAt ?? null, now);
  const resetNote = currentReset ? t("Profile quota resets in {countdown}.", { countdown: formatResetCountdown(currentReset.resetsAt, now) }) : null;
  return (
    <LimitsPill title={reading.title} context={context} label={[quotaLabel, resetNote].filter(Boolean).join(". ")} text={metrics.length ? (tooltip) => metrics.map((metric, index) => (
      <UsageMetricGlyph key={metric.key} metric={metric}
        state={classify(metric.pct)} separated={index > 0} tooltip={tooltip} />
    )) : groups.length ? "—" : pill.text} tone={state === "neutral" ? (failure || currentReset ? "warn" : undefined) : state}>
      <QuotaReadingDetails key={active?.label} reading={reading} groups={groups} active={active} now={now} />
      {resetNote && <p className="ct-usage-detail">{resetNote} {currentReset?.reason}</p>}
      {failure ? <p className="ct-usage-detail">{t("Last read failed: {failure}", { failure })}</p> : null}
      <div className="ct-usage-foot">
        <span>{capturedAt !== undefined ? t("last updated {when}", { when: formatAge(capturedAt, now) }) : t("not read yet")}</span>
        {onRefresh ? <button type="button" className="link" onClick={onRefresh}>Refresh</button> : null}
      </div>
    </LimitsPill>
  );
}

function QuotaReadingDetails({ reading, groups, active, now }: {
  reading: QuotaReading; groups: QuotaGroup[]; active: QuotaGroup | null; now: number;
}) {
  const [selection, setSelection] = useState(active?.label ?? "");
  const selected = groups.find(group => group.label === selection);
  const limits = selected?.limits ?? reading.limits;
  const hasUngrouped = groups.reduce((count, group) => count + group.limits.length, 0) !== reading.limits.length;
  return <section className="ct-usage-quota-limits" aria-label="Account limits">
    {(groups.length > 1 || (groups.length > 0 && hasUngrouped)) && (
      <div className="ct-usage-quota-group">
        <span aria-hidden="true">Quota group</span>
        <DropdownSelect aria-label={t("Quota group")} value={selected?.label ?? ""} onChange={setSelection}
          options={[{ value: "", label: t("All limits") }, ...groups.map(({ label }) => ({ value: label, label }))]} />
      </div>
    )}
    {limits.map((limit, index) => (
      <UsageGauge key={`${limit.label}:${index}`} label={limit.label} variant={/ weekly$/i.test(limit.label) ? "weekly" : "session"}
        pct={limit.usedPercent} resetsAt={limit.resetsAt} state={classify(limit.usedPercent)} now={now} />
    ))}
  </section>;
}

export function QuotaResetPill({ title, reset, note, now, context }: {
  title: string; reset: QuotaResetReading; note?: string; now: number; context?: ContextUsage | null;
}) {
  const pill = quotaResetPill(reset, now);
  return (
    <LimitsPill title={title} context={context} label={pill.label} text={pill.text} tone="warn">
      <UsageGauge label={t("Quota limit")} variant="session" pct={100} resetsAt={reset.resetsAt} state="danger" now={now} />
      {reset.reason ? <p className="ct-usage-detail">{reset.reason}</p> : null}
      {note ? <p className="ct-usage-detail ct-usage-detail--note">{note}</p> : null}
      {reset.observedAt !== null ? (
        <div className="ct-usage-foot">
          <span>{t("observed {when}", { when: formatAge(reset.observedAt, now) })}</span>
        </div>
      ) : null}
    </LimitsPill>
  );
}

/** The tab's own session, whose reported context stands in when the account's limits cannot be read. */
export interface TabUsageSession { provider: string; accountId?: string | null; profileAccountId?: string | null; tabId: string; threadId?: string | null; context: unknown; label?: string; modelId?: string | null; modelGroups?: ModelGroup[] }

/** Nothing readable for the account: pushed quota or observed reset when present, else the session's reported context or a dash that says why. */
export function UnavailableLimitsBubble({ reason, session, context }: { reason: string; session?: TabUsageSession; context?: unknown }) {
  const peerId = useUsageMachine();
  const { snapshot } = useUsageSnapshot({ provider: session?.provider ?? "", accountId: session?.accountId, enabled: session !== undefined });
  const { snapshot: profileSnapshot } = useUsageSnapshot({
    provider: session?.provider ?? "",
    accountId: session?.profileAccountId,
    enabled: Boolean(session?.provider && session?.profileAccountId),
  });
  const now = Date.now();
  const pushedQuota = quotaReading(profileSnapshot);
  const quotaReset = activeQuotaReset(profileSnapshot, now);
  useQuotaResetTick(pushedQuota ? null : quotaReset?.resetsAt ?? null, now);
  const sourceTabId = peerId ? parseCompositeTabId(session?.tabId)?.remoteTabId : session?.tabId;
  const runtime = ownRuntimeUsage(snapshot, sourceTabId, session?.threadId);
  const usage = contextUsage(session?.context ?? context, runtime);
  const title = session ? t("{provider} usage", { provider: session.label ?? session.provider }) : t("Usage details");
  if (pushedQuota) {
    return <QuotaReadingPill reading={pushedQuota} failure={null} capturedAt={profileSnapshot?.captured_at} modelId={session?.modelId}
      modelGroups={session?.modelGroups} reset={quotaReset} context={usage} />;
  }
  if (quotaReset) {
    return <QuotaResetPill title={t("{provider} quota", { provider: session?.label ?? session?.provider ?? t("Account") })} reset={quotaReset} note={reason} now={now} context={usage} />;
  }
  if (usage) {
    return <ContextUsageBubble title={title} usage={usage} reason={reason}
      capturedAt={runtime?.token_usage?.captured_at ?? runtime?.captured_at ?? null} />;
  }
  const pill = unavailablePill(reason);
  return (
    <LimitsPill title={t("Usage limits")} label={pill.label} text={pill.text} tone="quiet">
      <p className="ct-usage-detail">{reason}</p>
    </LimitsPill>
  );
}

/** Account quota the provider plugin reads for this profile; reads follow the mount and the session's activity, never a timer. */
export function QuotaBubble({ provider, accountId, trackingEnabled, session }: { provider: string; accountId: string; trackingEnabled: boolean; session?: TabUsageSession }) {
  const peerId = useUsageMachine();
  const { snapshot, error, refresh, refetch } = useUsageSnapshot({ provider, accountId, enabled: trackingEnabled });
  const lastRequested = useRef<number | null>(null);
  const reportedContext = contextUsage(session?.context, null)?.used ?? null;
  useEffect(() => {
    if (!trackingEnabled || peerId || !quotaReadDue(lastRequested.current, Date.now())) return;
    lastRequested.current = Date.now();
    void refresh();
  }, [trackingEnabled, peerId, reportedContext, refresh]);
  const now = Date.now();
  const reading = trackingEnabled ? quotaReading(snapshot) : null;
  const quotaReset = trackingEnabled ? activeQuotaReset(snapshot, now) : null;
  useQuotaResetTick(reading ? null : quotaReset?.resetsAt ?? null, now);
  if (!trackingEnabled) return null;
  const failure = balanceFailure(snapshot, error, t("Usage limits are unavailable"));
  const context = contextUsage(session?.context, null);
  if (reading) {
    return <QuotaReadingPill reading={reading} failure={failure} capturedAt={snapshot?.captured_at}
      modelId={session?.modelId} modelGroups={session?.modelGroups} reset={quotaReset} context={context} onRefresh={() => void (peerId ? refetch() : refresh())} />;
  }
  if (quotaReset) {
    return <QuotaResetPill title={t("{provider} quota", { provider: session?.label ?? provider })} reset={quotaReset} note={failure ?? undefined} now={now} context={context} />;
  }
  return <UnavailableLimitsBubble reason={failure ?? (peerId ? t("Usage is unavailable on this machine.") : t("Usage limits have not been read yet"))} session={peerId ? undefined : session} context={session?.context} />;
}

/** A balance the provider plugin reads for this profile; reads are requested, never polled. */
export function BalanceBubble({ provider, accountId, trackingEnabled, context }: { provider: string; accountId: string; trackingEnabled: boolean; context?: unknown }) {
  const peerId = useUsageMachine();
  const { snapshot, error, refresh, refetch } = useUsageSnapshot({ provider, accountId, enabled: trackingEnabled });
  const requested = useRef(false);
  const needsRead = balanceNeedsRead(snapshot, Date.now());
  useEffect(() => {
    if (!trackingEnabled || peerId || requested.current || !needsRead) return;
    requested.current = true;
    void refresh();
  }, [trackingEnabled, peerId, needsRead, refresh]);
  if (!trackingEnabled) return null;
  const reading = balanceReading(snapshot);
  const failure = balanceFailure(snapshot, error) ?? (peerId && !reading ? t("Usage is unavailable on this machine.") : null);
  const text = reading ? balanceLabel(reading) : failure ? t("balance ?") : t("balance …");
  const staleCause = reading && failure ? t(", last read failed: {failure}", { failure }) : "";
  const label = reading
    ? (reading.available ? t("balance {text}{staleCause}", { text, staleCause }) : t("balance {text}, insufficient{staleCause}", { text, staleCause }))
    : failure ? t("balance unavailable: {failure}", { failure }) : t("balance not read yet");
  return (
    <LimitsPill title={t("Account balance")} context={contextUsage(context, null)} label={label} text={text} tone={failure || reading?.available === false ? "warn" : undefined}>
      <p className="ct-usage-detail">
        {reading
          ? (reading.available ? text : t("{text} — insufficient for new requests", { text }))
          : failure ?? t("Reading the balance…")}
      </p>
      {reading && failure ? <p className="ct-usage-detail">{t("Last read failed: {failure}", { failure })}</p> : null}
      <div className="ct-usage-foot">
        <span>{snapshot?.captured_at !== undefined ? t("last updated {when}", { when: formatAge(snapshot.captured_at, Date.now()) }) : t("not read yet")}</span>
        <button type="button" className="link" onClick={() => void (peerId ? refetch() : refresh())}>Refresh</button>
      </div>
    </LimitsPill>
  );
}

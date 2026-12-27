import { ArrowRight } from "lucide-react";
import type { Ref } from "react";
import { formatRelative } from "./format";
import { UsageGauge } from "./UsageGauge";
import { formatCompactTokens, formatCostMicros, formatTokensPerSecond, type ContextTokenDetails, type ContextUsage, type SessionUsageSummary } from "./contextUsage";
import { t } from "../../i18n";

interface BreakdownRow {
  label: string;
  value: number;
  separate?: boolean;
}

function breakdownRows(details: ContextTokenDetails): BreakdownRow[] {
  const rows: BreakdownRow[] = [
    { label: t("Input"), value: details.input },
    { label: t("Output"), value: details.output },
  ];
  if (details.cacheWrite > 0) rows.push({ label: t("Cache write"), value: details.cacheWrite });
  if (details.cacheRead > 0) rows.push({ label: t("Cache read"), value: details.cacheRead, separate: true });
  return rows;
}

function SessionUsageSection({ session }: { session: SessionUsageSummary }) {
  if (session.tokens == null && session.costMicros == null && session.tokensPerSecond == null) return null;
  const breakdown = session.details ? breakdownRows(session.details) : null;
  const isApiEquivalent = session.costKind === "api_equivalent";
  return (
    <section className="ct-usage-session-section" aria-label="Session usage">
      <div className="ct-usage-section-label">Session usage</div>
      {session.tokens != null && (
        <div className="ct-usage-account-credits">
          <span className="k">Session tokens</span>
          <span className="v" title={session.tokens.toLocaleString("en-US")}>
            {formatCompactTokens(session.tokens)}
          </span>
        </div>
      )}
      {breakdown ? (
        <dl className="ct-usage-breakdown" aria-label="Token breakdown">
          {breakdown.map(({ label, value, separate }) => (
            <div key={label} className={separate ? "ct-usage-breakdown-item ct-usage-breakdown-item--separate" : "ct-usage-breakdown-item"}>
              <dt className="k">{label}</dt>
              <dd className="v" title={value.toLocaleString("en-US")}>
                {formatCompactTokens(value)}
              </dd>
            </div>
          ))}
        </dl>
      ) : session.breakdown ? (
        <p className="ct-usage-detail">{session.breakdown}</p>
      ) : null}
      {session.tokensPerSecond != null && (
        <div className="ct-usage-account-credits">
          <span className="k">Speed</span>
          <span className="v">{formatTokensPerSecond(session.tokensPerSecond)}</span>
        </div>
      )}
      {session.costMicros != null && (
        <div className="ct-usage-account-credits">
          <span className="k" title={isApiEquivalent ? t("Estimated API value on a subscription plan") : undefined}>
            {isApiEquivalent ? t("Est. API cost") : t("Session cost")}
          </span>
          <span className="v">{formatCostMicros(session.costMicros)}</span>
        </div>
      )}
    </section>
  );
}

export function ContextUsageSection({ usage, now }: { usage: ContextUsage; now: number }) {
  return (
    <div className="ct-usage-context-section">
      <section aria-label="Chat context">
        <UsageGauge
          label={usage.label}
          variant="session"
          pct={usage.windowPercent ?? usage.usedPercent}
          thresholdPct={usage.compactionMarkPercent}
          valueText={usage.detailValue}
          resetsAt={null}
          state={usage.state}
          now={now}
          note={usage.detailNote}
        />
      </section>
      <SessionUsageSection session={usage.session} />
    </div>
  );
}

export function ContextUsageDetail({ title, usage, capturedAt, now, reason, closeButton, onClose, onOpenHistory }: {
  title: string; usage: ContextUsage; capturedAt: number | null; now: number; reason?: string;
  closeButton?: Ref<HTMLButtonElement>; onClose: () => void; onOpenHistory?: () => void;
}) {
  return (
    <div className="ct-usage-popover" role="dialog" aria-label="usage details">
      <div className="head"><span className="title">{title}</span></div>
      <ContextUsageSection usage={usage} now={now} />
      {reason && <p className="ct-usage-detail ct-usage-detail--note">{reason}</p>}
      <div className="ct-usage-foot">
        <span className="live">
          {!usage.lastKnown && <span className="pulse ct-live-pulse" />}
          <span>{usage.lastKnown
            ? usage.capturedAt ? t("Last known at {time}", { time: new Date(usage.capturedAt).toLocaleString() }) : usage.label
            : capturedAt ? t("last updated {time}", { time: formatRelative(now, capturedAt) }) : t("reported by the agent")}</span>
        </span>
        {onOpenHistory ? <button type="button" className="link" onClick={onOpenHistory}><span>Full view</span><ArrowRight size={11} /></button>
          : <button ref={closeButton} type="button" className="link" onClick={onClose}>Close</button>}
      </div>
    </div>
  );
}

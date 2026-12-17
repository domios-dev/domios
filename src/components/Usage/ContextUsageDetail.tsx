import { ArrowRight } from "lucide-react";
import type { Ref } from "react";
import { formatRelative } from "./format";
import { UsageGauge } from "./UsageGauge";
import { formatCostMicros, formatTokensPerSecond, type ContextTokenDetails, type ContextUsage, type SessionUsageSummary } from "./contextUsage";

function breakdownRows(details: ContextTokenDetails): Array<[string, number]> {
  const rows: Array<[string, number]> = [
    ["Input", details.input],
    ["Output", details.output],
  ];
  if (details.cacheRead > 0) rows.push(["Cached", details.cacheRead]);
  if (details.cacheWrite > 0) rows.push(["Cache write", details.cacheWrite]);
  return rows;
}

function SessionUsageSection({ session }: { session: SessionUsageSummary }) {
  if (session.tokens == null && session.costMicros == null && session.tokensPerSecond == null) return null;
  const breakdown = session.details ? breakdownRows(session.details) : null;
  return (
    <section className="ct-usage-session-section" aria-label="Session usage">
      <div className="ct-usage-section-label">Session usage</div>
      {session.tokens != null && (
        <div className="ct-usage-account-credits">
          <span className="k">Session tokens</span>
          <span className="v">{session.tokens.toLocaleString("en-US")}</span>
        </div>
      )}
      {breakdown ? (
        <dl className="ct-usage-breakdown" aria-label="Token breakdown">
          {breakdown.map(([label, value]) => (
            <div key={label} className="ct-usage-breakdown-item">
              <dt className="k">{label}</dt>
              <dd className="v">{value.toLocaleString("en-US")}</dd>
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
          <span className="k">Session cost</span>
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
          pct={usage.windowPercent}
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
          <span className="pulse ct-live-pulse" />
          <span>{capturedAt ? `last updated ${formatRelative(now, capturedAt)}` : "reported by the agent"}</span>
        </span>
        {onOpenHistory ? <button type="button" className="link" onClick={onOpenHistory}><span>Full view</span><ArrowRight size={11} /></button>
          : <button ref={closeButton} type="button" className="link" onClick={onClose}>Close</button>}
      </div>
    </div>
  );
}

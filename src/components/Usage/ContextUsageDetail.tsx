import { ArrowRight } from "lucide-react";
import type { Ref } from "react";
import { classify } from "../../types/usage";
import { formatRelative } from "./format";
import { UsageGauge } from "./UsageGauge";
import { formatCostMicros, type ContextTokenDetails, type ContextUsage } from "./contextUsage";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

function breakdownRows(details: ContextTokenDetails): Array<[string, number]> {
  const rows: Array<[string, number]> = [
    ["Input", details.input],
    ["Output", details.output],
  ];
  if (details.cacheRead > 0) rows.push(["Cached", details.cacheRead]);
  if (details.cacheWrite > 0) rows.push(["Cache write", details.cacheWrite]);
  return rows;
}

/**
 * The usage popover for a harness that reports its context fill but no quota: the same popover shell and gauge as the
 * quota view, with the session tokens and cost when the harness reports them. Sections without data are left out.
 */
export function ContextUsageSection({ usage, now }: { usage: ContextUsage; now: number }) {
  const breakdown = usage.tokenDetails ? breakdownRows(usage.tokenDetails) : null;
  return (
    <section className="ct-usage-context-section" aria-label="Chat context">
      <UsageGauge label="Context window" variant="session" pct={usage.percent} resetsAt={null} state={classify(usage.percent)}
        now={now} note={`${compact.format(usage.used)} of ${compact.format(usage.window)} tokens`} />
      {usage.sessionTokens != null && <div className="ct-usage-account-credits"><span className="k">Session tokens</span><span className="v">{usage.sessionTokens.toLocaleString("en-US")}</span></div>}
      {breakdown ? (
        <dl className="ct-usage-breakdown" aria-label="Token breakdown">
          {breakdown.map(([label, value]) => (
            <div key={label} className="ct-usage-breakdown-item">
              <dt className="k">{label}</dt>
              <dd className="v">{value.toLocaleString("en-US")}</dd>
            </div>
          ))}
        </dl>
      ) : usage.tokenBreakdown ? (
        <p className="ct-usage-detail">{usage.tokenBreakdown}</p>
      ) : null}
      {usage.costMicros != null && <div className="ct-usage-account-credits"><span className="k">Session cost</span><span className="v">{formatCostMicros(usage.costMicros)}</span></div>}
    </section>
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

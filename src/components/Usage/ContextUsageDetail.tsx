import { ArrowRight } from "lucide-react";
import type { Ref } from "react";
import type { RuntimeUsageProjection } from "../../types/usage";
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

function SessionTokenSection({ usage }: { usage: Pick<ContextUsage, "sessionTokens" | "tokenDetails" | "tokenBreakdown" | "costMicros"> }) {
  const breakdown = usage.tokenDetails ? breakdownRows(usage.tokenDetails) : null;
  return (
    <>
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
    </>
  );
}

export function RuntimeTokenSection({ reading }: { reading: RuntimeUsageProjection }) {
  const tokens = reading.token_usage?.value;
  if (!tokens) return <p role="status" className="ct-usage-detail">Session tokens not reported</p>;
  return (
    <section aria-label="Session usage">
      <SessionTokenSection usage={{
        sessionTokens: tokens.input_tokens + tokens.output_tokens,
        tokenDetails: { input: tokens.input_tokens, output: tokens.output_tokens, cacheRead: tokens.cache_read_tokens ?? 0, cacheWrite: tokens.cache_write_tokens ?? 0 },
        tokenBreakdown: null,
        costMicros: tokens.cost_micros ?? null,
      }} />
    </section>
  );
}

export function ContextUsageSection({ usage, now }: { usage: ContextUsage; now: number }) {
  return (
    <section className="ct-usage-context-section" aria-label="Chat context">
      <UsageGauge label="Context window" variant="session" pct={usage.percent} resetsAt={null} state={classify(usage.percent)}
        now={now} note={`${compact.format(usage.used)} of ${compact.format(usage.window)} tokens`} />
      <SessionTokenSection usage={usage} />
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

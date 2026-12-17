import { classify, type RuntimeUsageProjection, type UsageSnapshot, type UsageState } from "../../types/usage";
import { runtimeTokenBreakdown } from "./runtimeUsage";

const compactTokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function formatCompactTokens(tokens: number): string {
  return compactTokens.format(tokens);
}

export interface ContextTokenDetails {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SessionUsageSummary {
  /** Cumulative session tokens (input + output) reported across the session, when available. */
  tokens: number | null;
  details: ContextTokenDetails | null;
  breakdown: string | null;
  costMicros: number | null;
  /** Average decode speed the provider reports for the session (`tokens_per_sec`), when it reports one. */
  tokensPerSecond: number | null;
}

interface ContextUsageBase {
  state: UsageState;
  chipText: string;
  detailValue: string;
  label: string;
  detailNote: string;
  tooltip: string;
  ariaLabel: string;
  session: SessionUsageSummary;
}

export type ContextUsage =
  | (ContextUsageBase & {
      kind: "remaining";
      used: number;
      window: number;
      compactionThreshold: number | null;
      limit: number;
      limitKind: "compaction" | "window";
      remaining: number;
      usedPercent: number;
      remainingPercent: number;
      /** Used occupancy scaled to the full model window for the Context bar. */
      windowPercent: number;
      /** Compaction point position on the full-window bar (`(compactionThreshold / window) * 100`), when below the window. */
      compactionMarkPercent: number | null;
    })
  | (ContextUsageBase & {
      kind: "occupancy_only";
      used: number;
      window: null;
      compactionThreshold: null;
      limit: null;
      limitKind: null;
      remaining: null;
      usedPercent: null;
      remainingPercent: null;
      windowPercent: null;
      compactionMarkPercent: null;
      state: "neutral";
    })
  | (ContextUsageBase & {
      kind: "unknown";
      used: null;
      window: null;
      compactionThreshold: null;
      limit: null;
      limitKind: null;
      remaining: null;
      usedPercent: null;
      remainingPercent: null;
      windowPercent: null;
      compactionMarkPercent: null;
      state: "neutral";
    });

/** Whether a usage reading has quota windows or spend to show; without them the bubble shows context alone. */
export function hasQuota(snapshot: UsageSnapshot | null | undefined): boolean {
  return Boolean(snapshot && (snapshot.session_pct != null || snapshot.weekly_pct != null
    || snapshot.spend_cents != null || snapshot.spend_remaining_cents != null));
}

/** Whether the projection carries observed context occupancy/remaining to display beside account quota. */
export function hasReportedContext(
  usage: ContextUsage | null | undefined,
): usage is Extract<ContextUsage, { kind: "remaining" | "occupancy_only" }> {
  return usage != null && usage.kind !== "unknown";
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0 ? value : null;
}

function contextCostMicros(context: unknown): number | null {
  const cost = context && typeof context === "object" ? (context as { cost_usd?: unknown }).cost_usd : undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 1e6) : null;
}

function contextTokensPerSecond(context: unknown): number | null {
  const speed = context && typeof context === "object" ? (context as { tokens_per_sec?: unknown }).tokens_per_sec : undefined;
  return typeof speed === "number" && Number.isFinite(speed) && speed > 0 ? speed : null;
}

/** `48 tok/s`, with one decimal below ten so a slow model does not read as zero-ish. */
export function formatTokensPerSecond(speed: number): string {
  return `${speed < 10 ? speed.toFixed(1) : Math.round(speed).toLocaleString("en-US")} tok/s`;
}

function readContextFields(context: unknown, runtime: RuntimeUsageProjection | null | undefined): {
  used: number | null;
  window: number | null;
  compactionThreshold: number | null;
} {
  const raw = context && typeof context === "object" ? (context as Record<string, unknown>) : null;
  const runtimeTokens = runtime?.token_usage?.value;
  const rawUsed = raw ? nonNegativeInt(raw.used_tokens) : null;
  const rawWindow = raw ? nonNegativeInt(raw.window_tokens) : null;
  const rawThreshold = raw ? positiveInt(raw.compaction_threshold_tokens) : null;
  if (rawUsed != null && rawWindow != null) {
    return { used: rawUsed, window: rawWindow, compactionThreshold: rawThreshold };
  }
  const rtUsed = nonNegativeInt(runtimeTokens?.used_tokens);
  const rtWindow = nonNegativeInt(runtimeTokens?.window_tokens);
  const rtThreshold = positiveInt(runtimeTokens?.compaction_threshold_tokens);
  if (rtUsed != null && rtWindow != null) {
    return { used: rtUsed, window: rtWindow, compactionThreshold: rtThreshold };
  }
  return { used: null, window: null, compactionThreshold: null };
}

/**
 * Shared context projection across every harness and surface.
 * Shows percentage of the compaction threshold (or model window when no compaction threshold is reported)
 * currently used, computed from the last request's real occupancy. Unknown limits stay honest and never fabricate a percentage.
 */
export function contextUsage(context: unknown, runtime: RuntimeUsageProjection | null | undefined): ContextUsage | null {
  const { used, window: rawWindow, compactionThreshold: rawThreshold } = readContextFields(context, runtime);
  const tokens = runtime?.token_usage?.value;
  const session: SessionUsageSummary = {
    tokens: tokens ? tokens.input_tokens + tokens.output_tokens : null,
    details: tokens ? {
      input: tokens.input_tokens ?? 0,
      output: tokens.output_tokens ?? 0,
      cacheRead: tokens.cache_read_tokens ?? 0,
      cacheWrite: tokens.cache_write_tokens ?? 0,
    } : null,
    breakdown: tokens && runtime ? runtimeTokenBreakdown(runtime) : null,
    costMicros: tokens?.cost_micros ?? contextCostMicros(context),
    tokensPerSecond: contextTokensPerSecond(context),
  };

  if (used != null) {
    const window = rawWindow != null && rawWindow > 0 ? rawWindow : null;
    const compactionThreshold = window != null && rawThreshold != null
      ? Math.min(rawThreshold, window)
      : null;
    const limit = compactionThreshold ?? window;
    if (limit != null && limit > 0) {
      const limitKind: "compaction" | "window" = compactionThreshold != null ? "compaction" : "window";
      const remaining = Math.max(0, limit - used);
      const usedPercent = Math.min(100, (used * 100) / limit);
      const remainingPercent = Math.max(0, Math.min(100, (remaining * 100) / limit));
      const remainingText = `${formatCompactTokens(remaining)} left`;
      const chipText = `${Math.round(usedPercent)}%`;
      const label = "Context";
      const effectiveWindow = window!;
      const windowPercent = Math.min(100, (used * 100) / effectiveWindow);
      const hasCompactionMark = limitKind === "compaction" && effectiveWindow > limit;
      const compactionMarkPercent = hasCompactionMark ? (limit * 100) / effectiveWindow : null;
      const detailNote = hasCompactionMark
        ? `${formatCompactTokens(used)} of ${formatCompactTokens(effectiveWindow)} used · Summarizes at about ${formatCompactTokens(limit)}`
        : `${formatCompactTokens(used)} of ${formatCompactTokens(effectiveWindow)} used · ${remainingText}`;
      const tooltip = `${label} · ${chipText} used (${formatCompactTokens(used)} / ${formatCompactTokens(limit)})`;
      const ariaLabel = `context ${chipText} used (${formatCompactTokens(used)} of ${formatCompactTokens(limit)})`;
      return {
        kind: "remaining",
        used,
        window: effectiveWindow,
        compactionThreshold,
        limit,
        limitKind,
        remaining,
        usedPercent,
        remainingPercent,
        windowPercent,
        compactionMarkPercent,
        state: classify(usedPercent),
        chipText,
        detailValue: chipText,
        label,
        detailNote,
        tooltip,
        ariaLabel,
        session,
      };
    }

    const usedText = formatCompactTokens(used);
    return {
      kind: "occupancy_only",
      used,
      window: null,
      compactionThreshold: null,
      limit: null,
      limitKind: null,
      remaining: null,
      usedPercent: null,
      remainingPercent: null,
      windowPercent: null,
      compactionMarkPercent: null,
      state: "neutral",
      chipText: usedText,
      detailValue: `${usedText} used`,
      label: "Context",
      detailNote: "Limit unknown",
      tooltip: `Context · ${usedText} used (limit unknown)`,
      ariaLabel: `context ${usedText} used, limit unknown`,
      session,
    };
  }

  if (session.tokens != null || session.costMicros != null) {
    return {
      kind: "unknown",
      used: null,
      window: null,
      compactionThreshold: null,
      limit: null,
      limitKind: null,
      remaining: null,
      usedPercent: null,
      remainingPercent: null,
      windowPercent: null,
      compactionMarkPercent: null,
      state: "neutral",
      chipText: "—",
      detailValue: "—",
      label: "Context",
      detailNote: "Limit unknown",
      tooltip: "Context · limit unknown",
      ariaLabel: "context limit unknown",
      session,
    };
  }

  return null;
}

export function formatCostMicros(micros: number): string {
  return `$${(micros / 1e6).toFixed(2)}`;
}

export function contextUsageLabel(usage: ContextUsage): string {
  return usage.ariaLabel;
}

export function contextMetricForGlyph(usage: ContextUsage): {
  key: "context";
  pct: number | null;
  text: string;
  label: string;
  tooltip: string;
} {
  return {
    key: "context",
    pct: usage.usedPercent,
    text: usage.chipText,
    label: usage.label,
    tooltip: usage.tooltip,
  };
}

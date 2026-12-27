import { classify, type RuntimeUsageProjection, type UsageSnapshot, type UsageState } from "../../types/usage";
import { runtimeTokenBreakdown } from "./runtimeUsage";
import { t } from "../../i18n";

const compactTokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function formatCompactTokens(tokens: number): string {
  return compactTokens.format(tokens);
}

export interface ContextTokenDetails {
  /** Fresh uncached input tokens (excluding cache reads and, when folded into wire input_tokens, cache writes). */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type SessionCostKind = "session" | "api_equivalent";

export interface SessionUsageSummary {
  /** Cumulative new session tokens (new input + output + cache write), excluding cache reads. */
  tokens: number | null;
  details: ContextTokenDetails | null;
  breakdown: string | null;
  costMicros: number | null;
  costKind: SessionCostKind;
  /** Average decode speed the provider reports for the session (`tokens_per_sec`), when it reports one. */
  tokensPerSecond: number | null;
}

/**
 * Splits wire `TokenUsage` into fresh input, output, cache write, and cache read,
 * computing `total = fresh input + output + cache write` so repeated cache reads
 * do not inflate the headline session token count.
 */
export function summarizeSessionTokens(tokens: {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
}): { total: number; details: ContextTokenDetails } {
  const wireInput = Math.max(0, tokens.input_tokens ?? 0);
  const output = Math.max(0, tokens.output_tokens ?? 0);
  const cacheRead = Math.max(0, tokens.cache_read_tokens ?? 0);
  const cacheWrite = Math.max(0, tokens.cache_write_tokens ?? 0);
  // Wire contract: input_tokens is total input (fresh + cache_read + cache_write).
  const freshInput = Math.max(0, wireInput - cacheRead - cacheWrite);
  return {
    total: freshInput + output + cacheWrite,
    details: { input: freshInput, output, cacheRead, cacheWrite },
  };
}

interface ContextUsageBase {
  lastKnown?: boolean;
  capturedAt?: number | null;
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
      window: number | null;
      compactionThreshold: number | null;
      limit: number;
      limitKind: "compaction" | "window";
      remaining: number;
      usedPercent: number;
      remainingPercent: number;
      /** Used occupancy scaled to the full model window for the Context bar. */
      windowPercent: number | null;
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
  if (rawUsed != null && (rawWindow != null || rawThreshold != null)) {
    return { used: rawUsed, window: rawWindow, compactionThreshold: rawThreshold };
  }
  const rtUsed = nonNegativeInt(runtimeTokens?.used_tokens);
  const rtWindow = nonNegativeInt(runtimeTokens?.window_tokens);
  const rtThreshold = positiveInt(runtimeTokens?.compaction_threshold_tokens);
  if (rtUsed != null && (rtWindow != null || rtThreshold != null)) {
    return { used: rtUsed, window: rtWindow, compactionThreshold: rtThreshold };
  }
  return { used: null, window: null, compactionThreshold: null };
}

/**
 * Shared context projection across every harness and surface.
 * Shows percentage of the compaction threshold (or model window when no compaction threshold is reported)
 * currently used, computed from the last request's real occupancy. Unknown limits stay honest and never fabricate a percentage.
 */
function readContextUsage(
  context: unknown,
  runtime: RuntimeUsageProjection | null | undefined,
  billingMode?: RuntimeUsageProjection["billing_mode"] | null,
): ContextUsage | null {
  const { used, window: rawWindow, compactionThreshold: rawThreshold } = readContextFields(context, runtime);
  const tokens = runtime?.token_usage?.value;
  const tokenSummary = tokens ? summarizeSessionTokens(tokens) : null;
  const effectiveBilling = runtime?.billing_mode ?? billingMode ?? "unknown";
  const session: SessionUsageSummary = {
    tokens: tokenSummary ? tokenSummary.total : null,
    details: tokenSummary ? tokenSummary.details : null,
    breakdown: tokens && runtime ? runtimeTokenBreakdown(runtime) : null,
    costMicros: tokens?.cost_micros ?? contextCostMicros(context),
    costKind: effectiveBilling === "subscription" ? "api_equivalent" : "session",
    tokensPerSecond: contextTokensPerSecond(context),
  };

  if (used != null) {
    const window = rawWindow != null && rawWindow > 0 ? rawWindow : null;
    const compactionThreshold = rawThreshold != null && window != null
      ? Math.min(rawThreshold, window)
      : rawThreshold;
    const limit = compactionThreshold ?? window;
    if (limit != null && limit > 0) {
      const limitKind: "compaction" | "window" = compactionThreshold != null ? "compaction" : "window";
      const remaining = Math.max(0, limit - used);
      const usedPercent = Math.min(100, (used * 100) / limit);
      const remainingPercent = Math.max(0, Math.min(100, (remaining * 100) / limit));
      const remainingText = t("{remaining} left", { remaining: formatCompactTokens(remaining) });
      const chipText = `${Math.round(usedPercent)}%`;
      const label = t("Context");
      const windowPercent = window != null ? Math.min(100, (used * 100) / window) : null;
      const hasCompactionMark = limitKind === "compaction" && window != null && window > limit;
      const compactionMarkPercent = hasCompactionMark && window != null ? (limit * 100) / window : null;
      const detailNote = window == null
        ? t("{used} used · Summarizes at about {limit}", { used: formatCompactTokens(used), limit: formatCompactTokens(limit) })
        : hasCompactionMark
          ? t("{used} of {window} used · Summarizes at about {limit}", { used: formatCompactTokens(used), window: formatCompactTokens(window), limit: formatCompactTokens(limit) })
          : t("{used} of {window} used · {remainingText}", { used: formatCompactTokens(used), window: formatCompactTokens(window), remainingText });
      const tooltip = t("{label} · {chipText} used ({compactTokens} / {compactTokens2})", { label, chipText, compactTokens: formatCompactTokens(used), compactTokens2: formatCompactTokens(limit) });
      const ariaLabel = t("context {chipText} used ({compactTokens} of {compactTokens2})", { chipText, compactTokens: formatCompactTokens(used), compactTokens2: formatCompactTokens(limit) });
      return {
        kind: "remaining",
        used,
        window,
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
      detailValue: t("{usedText} used", { usedText }),
      label: t("Context"),
      detailNote: t("Limit unknown"),
      tooltip: t("Context · {usedText} used (limit unknown)", { usedText }),
      ariaLabel: t("context {usedText} used, limit unknown", { usedText }),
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
      label: t("Context"),
      detailNote: t("Limit unknown"),
      tooltip: t("Context · limit unknown"),
      ariaLabel: t("context limit unknown"),
      session,
    };
  }

  return null;
}

export function contextUsage(
  context: unknown,
  runtime: RuntimeUsageProjection | null | undefined,
  billingMode?: RuntimeUsageProjection["billing_mode"] | null,
): ContextUsage | null {
  const usage = readContextUsage(context, runtime, billingMode);
  if (!usage || !context || typeof context !== "object") return usage;
  const raw = (context as Record<string, unknown>).observation;
  if (!raw || typeof raw !== "object") return usage;
  const observation = raw as Record<string, unknown>;
  const at = nonNegativeInt(observation.captured_at_ms);
  if (at == null || at > 8_640_000_000_000_000) return usage;
  const capturedAt = at > 0 ? at : null;
  if (observation.last_known !== true) return { ...usage, capturedAt };
  const mark = (message: string) => t("{message} · last known", { message });
  return {
    ...usage,
    lastKnown: true,
    capturedAt,
    chipText: mark(usage.chipText),
    tooltip: mark(usage.tooltip),
    ariaLabel: mark(usage.ariaLabel),
  };
}

export function contextObservationLabel(usage: ContextUsage): string | undefined {
  if (!usage.lastKnown) return undefined;
  return usage.capturedAt
    ? t("Last known at {time}", { time: new Date(usage.capturedAt).toLocaleString() })
    : t("Last known");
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

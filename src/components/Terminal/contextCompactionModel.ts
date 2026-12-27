import { runtimeCompactionStatus, timestampMs, type NormalizedChatMessage } from "@codeterm/chat-core";
import type { TabAgentState } from "../../lib/types";

export function compactionPhase(live?: TabAgentState | null, failed = false): "compacting" | "other" | "failed" | "cancelled" | "unknown" {
  return failed || live?.phase === "failed" || live?.subtype === "error" ? "failed"
    : live?.phase === "interrupted" ? "cancelled"
    : !live ? "unknown" : live.state === "working" && live.phase === "compacting" ? "compacting" : "other";
}

export interface ContextCompaction {
  id: string;
  afterId: string | null;
  startedAt: number;
  endedAt?: number;
  state: "running" | "completed" | "failed";
  providerRowId?: string;
}

export interface CompactionHistory {
  compacting: boolean;
  rows: readonly ContextCompaction[];
}

export const emptyCompactionHistory: CompactionHistory = { compacting: false, rows: [] };

const OBSERVATION_CLOCK_TOLERANCE_MS = 5_000;

export function observeCompaction(
  history: CompactionHistory,
  input: { phase: "compacting" | "other" | "failed" | "cancelled" | "unknown"; at: number; id: string; afterId: string | null },
): CompactionHistory {
  if (input.phase === "unknown") return history;
  if (input.phase === "cancelled") {
    let active = -1;
    for (let index = history.rows.length - 1; index >= 0; index--) {
      if (history.rows[index].state === "running") { active = index; break; }
    }
    if (active < 0) return history.compacting ? { ...history, compacting: false } : history;
    return { compacting: false, rows: history.rows.filter((_, index) => index !== active) };
  }
  const compacting = input.phase === "compacting";
  if (compacting === history.compacting && input.phase !== "failed") {
    const tail = history.rows[history.rows.length - 1];
    if (!compacting || tail?.state !== "running" || tail.afterId === input.afterId) return history;
    return { ...history, rows: [...history.rows.slice(0, -1), { ...tail, afterId: input.afterId }] };
  }
  if (compacting) {
    return { compacting, rows: [...history.rows, {
      id: input.id, afterId: input.afterId, startedAt: input.at, state: "running",
    }] };
  }
  let active = -1;
  for (let index = history.rows.length - 1; index >= 0; index--) {
    if (history.rows[index].state === "running") { active = index; break; }
  }
  if (active < 0 && history.compacting && input.phase === "failed") active = history.rows.length - 1;
  if (active < 0) return history.compacting ? { ...history, compacting } : history;
  return { compacting, rows: history.rows.map((row, index) => index === active
    ? { ...row, afterId: input.afterId ?? row.afterId, endedAt: input.at, state: input.phase === "failed" ? "failed" : "completed" } : row) };
}

export function reconcileCompactionRows(history: CompactionHistory, messages: readonly NormalizedChatMessage[], at: number): CompactionHistory {
  const claimed = new Set(history.rows.flatMap((row) => row.providerRowId ? [row.providerRowId] : []));
  let changed = false;
  const rows = history.rows.map((row, rowIndex) => {
    if (row.providerRowId || row.state === "failed") return row;
    const anchor = row.afterId == null ? -1 : messages.findIndex((message) => message.id === row.afterId);
    const provider = messages.find((message, index) => message.timelineMarker?.kind === "context_compaction"
      && !claimed.has(message.id)
      && ((timestampMs(message.timestamp) ?? Infinity) <= (row.endedAt ?? Infinity)
        || (timestampMs(message.timestamp) == null && rowIndex === history.rows.length - 1))
      && ((anchor >= 0 && index > anchor)
        || (timestampMs(message.timestamp) ?? -1) >= row.startedAt));
    if (!provider) return row;
    claimed.add(provider.id);
    changed = true;
    return { ...row, state: "completed" as const, endedAt: row.endedAt ?? at, providerRowId: provider.id };
  });
  return changed ? { ...history, rows } : history;
}

export function projectCompactionRows(messages: readonly NormalizedChatMessage[], history: CompactionHistory): NormalizedChatMessage[] {
  const statuses = messages.flatMap(message => {
    const status = runtimeCompactionStatus(message);
    return status ? [{ message, status }] : [];
  });
  if (statuses.length) {
    const byId = new Map<string, NormalizedChatMessage>();
    for (const message of messages) {
      byId.set(message.id, message);
      if (message.sourceMessageId) byId.set(message.sourceMessageId, message);
    }
    const completions = new Set(statuses.flatMap(({ message }) => typeof message.toolInput?.completionId === "string" ? [message.toolInput.completionId] : []));
    const firstStarted = statuses.reduce((first, { status }) => Math.min(first, status.startedAt), Infinity);
    const priorHistory = { ...history, rows: history.rows.filter(row => row.endedAt != null && row.endedAt < firstStarted) };
    messages = messages.filter(message => !completions.has(message.id) && !completions.has(message.sourceMessageId ?? ""))
      .map(message => {
        const status = runtimeCompactionStatus(message);
        if (!status) return message;
        const completionId = message.toolInput?.completionId;
        const echo = typeof completionId === "string" ? byId.get(completionId) : undefined;
        return { ...message, timelineMarker: { kind: "context_compaction" as const }, contextCompaction: status,
          ...(echo ? { sourceMessageId: echo.id } : {}),
          ...(echo?.isCompactSummary ? { content: echo.content, isCompactSummary: true, collapsed: echo.collapsed } : {}) };
      });
    history = priorHistory;
  }
  if (history.rows.length === 0) return messages as NormalizedChatMessage[];
  const observedByProvider = new Map(history.rows.flatMap((row) => row.providerRowId ? [[row.providerRowId, row] as const] : []));
  const result = messages.map((message): NormalizedChatMessage => {
    const row = observedByProvider.get(message.id);
    return row ? {
      ...message,
      id: row.id,
      sourceMessageId: message.sourceMessageId ?? message.id,
      timestamp: message.timestamp ?? String(row.endedAt ?? row.startedAt),
      contextCompaction: row,
    } : message;
  });
  for (const row of history.rows) {
    if (row.providerRowId || result.some((message) => message.id === row.id)) continue;
    const at = row.endedAt ?? row.startedAt;
    let index = result.length;
    if (row.state !== "running") {
      const anchor = row.afterId == null ? -1 : result.findIndex((message) => message.id === row.afterId);
      if (anchor < 0) continue;
      const anchorAt = timestampMs(result[anchor].timestamp);
      if (anchorAt == null || anchorAt <= at + OBSERVATION_CLOCK_TOLERANCE_MS) {
        index = anchor + 1;
      } else {
        const firstLater = result.findIndex((message) => (timestampMs(message.timestamp) ?? -Infinity) > at);
        if (firstLater <= 0 || !result.slice(0, firstLater).some((message) => timestampMs(message.timestamp) != null)) continue;
        index = firstLater;
      }
    }
    while (index < result.length && result[index].contextCompaction
      && (timestampMs(result[index].timestamp) ?? Infinity) <= at) index += 1;
    result.splice(index, 0, {
      id: row.id,
      type: "system",
      content: "",
      timestamp: String(at),
      timelineMarker: { kind: "context_compaction" },
      contextCompaction: row,
    });
  }
  return result;
}

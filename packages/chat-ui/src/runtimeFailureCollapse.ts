import { parseProviderErrorRemediation, timestampMs, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { isBareTurnError, isOwnerTurnStop, normalizeRuntimeFailureReason, ownerStopEchoIds } from "./turnStopCopy";
import { resolveTurnInterruptedMarker } from "./turnInterruptedModel";

export interface RuntimeFailureRowSource {
  msg: NormalizedChatMessage;
  item?: TimelineItem;
}

export interface ClassifiedRuntimeFailure {
  key: string;
  severity: "warning" | "failure";
}

const RETRY_WARNING_PATTERN = /(?:\s*;\s*|\s*\()retrying\s+\d+(?:\s*\/\s*\d+)?/i;
const HOST_TURN_FAILURE_PATTERN = /^Turn completion (?:reply|stream) failed:/i;
const collapsedCardCache = new WeakMap<object, { signature: string; entry: RuntimeFailureRowSource }>();

function stringField(input: unknown, field: string): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = (input as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

export function classifyRuntimeFailureRow(msg: NormalizedChatMessage): ClassifiedRuntimeFailure | null {
  if (msg.type === "assistant") {
    if (!isBareTurnError(msg.content)) return null;
    return { key: `failure:${normalizeRuntimeFailureReason(msg.content)}`, severity: "failure" };
  }
  if (msg.type !== "system" && msg.type !== "status") return null;

  const stopReason = stringField(msg.toolInput, "stopReason");
  const structuredReason = stringField(msg.toolInput, "reason");

  if (msg.systemSubtype === "turn_stop_reason") {
    if (isOwnerTurnStop(msg.content, stopReason)) return null;
    return {
      key: `failure:${normalizeRuntimeFailureReason(msg.content, stopReason, structuredReason)}`,
      severity: "failure",
    };
  }
  if (msg.systemSubtype === "runtime_warning" || msg.systemSubtype === "provider_retry") {
    return {
      key: `failure:${normalizeRuntimeFailureReason(msg.content, undefined, structuredReason)}`,
      severity: "warning",
    };
  }
  if (msg.systemSubtype === "api_error") {
    const remediation = parseProviderErrorRemediation(msg.toolInput);
    if (remediation) {
      const detail = normalizeRuntimeFailureReason(remediation.rawDetail || remediation.message);
      return { key: `remediation:${remediation.code}:${detail}`, severity: "failure" };
    }
    return {
      key: `failure:${normalizeRuntimeFailureReason(msg.content, undefined, structuredReason)}`,
      severity: "failure",
    };
  }
  if (msg.systemSubtype === "recovery_stopped") {
    return {
      key: `recovery:${normalizeRuntimeFailureReason(msg.content, "recovery_stopped")}`,
      severity: "failure",
    };
  }
  if (msg.type === "status" && !msg.systemSubtype) {
    if (msg.id.includes(":turn-request-failure:") || HOST_TURN_FAILURE_PATTERN.test(msg.content)) {
      return {
        key: `failure:${normalizeRuntimeFailureReason(msg.content, stopReason, structuredReason)}`,
        severity: "failure",
      };
    }
    if (msg.level === "warning" || msg.level === "error" || RETRY_WARNING_PATTERN.test(msg.content) || isBareTurnError(msg.content)) {
      return {
        key: `failure:${normalizeRuntimeFailureReason(msg.content, stopReason, structuredReason)}`,
        severity: msg.level === "error" ? "failure" : "warning",
      };
    }
  }
  return null;
}

export function isSuccessfulAssistantOutput(msg: NormalizedChatMessage): boolean {
  if (msg.type === "assistant") return !isBareTurnError(msg.content) && msg.content.trim().length > 0;
  if (msg.type === "tool_call" || msg.type === "image" || msg.type === "shell_command") return true;
  if ((msg.type === "system" || msg.type === "status") && msg.systemSubtype === "turn_stop_reason") {
    return isOwnerTurnStop(msg.content, stringField(msg.toolInput, "stopReason"));
  }
  return false;
}

function pickLatestTimestamp(current: string | undefined, candidate: string | undefined): string | undefined {
  if (!candidate) return current;
  if (!current) return candidate;
  const currentMs = timestampMs(current);
  const candidateMs = timestampMs(candidate);
  if (candidateMs != null && currentMs != null) return candidateMs >= currentMs ? candidate : current;
  return candidate;
}

function collectSourceIds(msg: NormalizedChatMessage, target: string[]): void {
  const own = msg.sourceMessageId ?? msg.id;
  if (!target.includes(own)) target.push(own);
  if (msg.id !== own && !target.includes(msg.id)) target.push(msg.id);
  if (msg.collapsedSourceIds) {
    for (const id of msg.collapsedSourceIds) {
      if (!target.includes(id)) target.push(id);
    }
  }
}

function buildCollapsedEntry<T extends RuntimeFailureRowSource>(
  representative: T,
  repeatCount: number | undefined,
  timestamp: string | undefined,
  collapsedSourceIds: readonly string[],
): T {
  const signature = `${repeatCount ?? ""}|${timestamp ?? ""}|${collapsedSourceIds.join("\u0000")}`;
  const cached = collapsedCardCache.get(representative);
  if (cached && cached.signature === signature) {
    return cached.entry as T;
  }
  const nextMsg: NormalizedChatMessage = {
    ...representative.msg,
    repeatCount,
    collapsedSourceIds,
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
  const nextItem = representative.item?.kind === "message"
    ? { ...representative.item, message: nextMsg }
    : representative.item;
  const nextEntry = {
    ...representative,
    msg: nextMsg,
    ...(representative.item !== undefined ? { item: nextItem } : {}),
  };
  collapsedCardCache.set(representative, { signature, entry: nextEntry });
  return nextEntry;
}

export function collapseRuntimeFailureRows<T extends RuntimeFailureRowSource>(rows: readonly T[]): T[] {
  interface Streak {
    key: string;
    indices: number[];
    failureCount: number;
    warningCount: number;
    latestFailureIndex: number | null;
    latestTimestamp: string | undefined;
    sourceIds: string[];
  }

  interface CollapsedPlacement {
    representativeIndex: number;
    repeatCount: number | undefined;
    timestamp: string | undefined;
    sourceIds: string[];
  }

  const ownerEchoes = ownerStopEchoIds(rows.map(({ msg }) => msg));
  const dropped = new Set<number>();
  const collapsedByIndex = new Map<number, CollapsedPlacement>();
  // A recovery note lands between two copies of the failure it reports, so each kind keeps its own streak.
  const streaks = new Map<"failure" | "recovery", Streak>();

  const commit = (kind: "failure" | "recovery") => {
    const active = streaks.get(kind);
    streaks.delete(kind);
    if (!active || active.indices.length <= 1) return;
    const tailIndex = active.indices[active.indices.length - 1]!;
    for (let i = 0; i < active.indices.length - 1; i += 1) {
      dropped.add(active.indices[i]!);
    }
    const hasFailure = active.failureCount > 0;
    const representativeIndex = hasFailure ? active.latestFailureIndex! : tailIndex;
    const count = hasFailure ? active.failureCount : active.warningCount;
    collapsedByIndex.set(tailIndex, {
      representativeIndex,
      repeatCount: count > 1 ? count : undefined,
      timestamp: active.latestTimestamp,
      sourceIds: active.sourceIds,
    });
  };

  for (let index = 0; index < rows.length; index += 1) {
    const msg = rows[index]!.msg;
    if (ownerEchoes.has(msg.id)) continue;
    const classified = classifyRuntimeFailureRow(msg);
    if (classified) {
      const increment = typeof msg.repeatCount === "number" && msg.repeatCount > 1 ? msg.repeatCount : 1;
      const isFailure = classified.severity === "failure";
      const kind = msg.systemSubtype === "recovery_stopped" ? "recovery" : "failure";
      const active = streaks.get(kind);
      if (active && active.key === classified.key) {
        active.indices.push(index);
        if (isFailure) {
          active.failureCount += increment;
          active.latestFailureIndex = index;
        } else {
          active.warningCount += increment;
        }
        active.latestTimestamp = pickLatestTimestamp(active.latestTimestamp, msg.timestamp);
        collectSourceIds(msg, active.sourceIds);
      } else {
        commit(kind);
        const sourceIds: string[] = [];
        collectSourceIds(msg, sourceIds);
        streaks.set(kind, {
          key: classified.key,
          indices: [index],
          failureCount: isFailure ? increment : 0,
          warningCount: isFailure ? 0 : increment,
          latestFailureIndex: isFailure ? index : null,
          latestTimestamp: msg.timestamp,
          sourceIds,
        });
      }
      continue;
    }
    if (isSuccessfulAssistantOutput(msg)) {
      commit("failure");
      commit("recovery");
    }
  }
  commit("failure");
  commit("recovery");

  if (dropped.size === 0 && collapsedByIndex.size === 0) return collapseAdjacentInterruptedDividers(rows);

  const result: T[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (dropped.has(index)) continue;
    const placement = collapsedByIndex.get(index);
    if (!placement) {
      result.push(rows[index]!);
      continue;
    }
    result.push(buildCollapsedEntry(
      rows[placement.representativeIndex]!,
      placement.repeatCount,
      placement.timestamp,
      placement.sourceIds,
    ));
  }
  return collapseAdjacentInterruptedDividers(result);
}

/** Adjacent Interrupted dividers of one Stop (live host marker + stored CLI records) render as one, keeping any reason. */
function collapseAdjacentInterruptedDividers<T extends RuntimeFailureRowSource>(rows: readonly T[]): T[] {
  let prev: { label: string; reason?: string } | null = null;
  let duplicate = false;
  for (const row of rows) {
    const marker = resolveTurnInterruptedMarker(row.msg);
    if (marker && prev && (marker.label === prev.label || !marker.reason || !prev.reason)) {
      duplicate = true;
      break;
    }
    prev = marker ? { label: marker.label, reason: marker.reason } : null;
  }
  if (!duplicate) return rows as T[];
  const result: T[] = [];
  prev = null;
  for (const row of rows) {
    const marker = resolveTurnInterruptedMarker(row.msg);
    if (marker && prev && (marker.label === prev.label || !marker.reason || !prev.reason)) {
      if (!prev.reason && marker.reason) {
        result[result.length - 1] = row;
        prev = { label: marker.label, reason: marker.reason };
      }
      continue;
    }
    result.push(row);
    prev = marker ? { label: marker.label, reason: marker.reason } : null;
  }
  return result;
}

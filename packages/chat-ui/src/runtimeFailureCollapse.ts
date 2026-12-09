import { parseProviderErrorRemediation, timestampMs, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { isBareTurnError, isOwnerTurnStop, normalizeRuntimeFailureReason } from "./turnStopCopy";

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

export function collapseRuntimeFailureRows<T extends RuntimeFailureRowSource>(rows: readonly T[]): T[] {
  interface Streak {
    key: string;
    indices: number[];
    count: number;
    latestTimestamp: string | undefined;
  }

  const dropped = new Set<number>();
  const collapsedByIndex = new Map<number, { count: number; timestamp: string | undefined }>();
  let active: Streak | null = null;

  const commit = () => {
    if (!active || active.indices.length <= 1) {
      active = null;
      return;
    }
    const tailIndex = active.indices[active.indices.length - 1]!;
    for (let i = 0; i < active.indices.length - 1; i += 1) {
      dropped.add(active.indices[i]!);
    }
    collapsedByIndex.set(tailIndex, { count: active.count, timestamp: active.latestTimestamp });
    active = null;
  };

  for (let index = 0; index < rows.length; index += 1) {
    const msg = rows[index]!.msg;
    const classified = classifyRuntimeFailureRow(msg);
    if (classified) {
      const increment = typeof msg.repeatCount === "number" && msg.repeatCount > 1 ? msg.repeatCount : 1;
      if (active && active.key === classified.key) {
        active.indices.push(index);
        active.count += increment;
        active.latestTimestamp = pickLatestTimestamp(active.latestTimestamp, msg.timestamp);
      } else {
        commit();
        active = {
          key: classified.key,
          indices: [index],
          count: increment,
          latestTimestamp: msg.timestamp,
        };
      }
      continue;
    }
    if (isSuccessfulAssistantOutput(msg)) {
      commit();
    }
  }
  commit();

  if (dropped.size === 0 && collapsedByIndex.size === 0) return [...rows];

  const result: T[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (dropped.has(index)) continue;
    const entry = rows[index]!;
    const collapsed = collapsedByIndex.get(index);
    if (!collapsed) {
      result.push(entry);
      continue;
    }
    const nextMsg: NormalizedChatMessage = {
      ...entry.msg,
      repeatCount: collapsed.count,
      ...(collapsed.timestamp !== undefined ? { timestamp: collapsed.timestamp } : {}),
    };
    const nextItem = entry.item?.kind === "message"
      ? { ...entry.item, message: nextMsg }
      : entry.item;
    result.push({ ...entry, msg: nextMsg, ...(entry.item !== undefined ? { item: nextItem } : {}) });
  }
  return result;
}

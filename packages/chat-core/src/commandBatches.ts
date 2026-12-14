import { toolCommand, toolCommandLabel } from "./shellComposition";
import type { TimelineItem, ToolEvent } from "./toolEvents";
import type { NormalizedChatMessage } from "./types";

function isUnrelatedUtilityCall(event: ToolEvent): boolean {
  const input = event.message.toolInput;
  return Boolean(
    event.backgroundTaskId
    || event.message.toolBackgroundTaskId?.trim()
    || event.message.fromPurpose?.trim()
    || input?.utilityJob === true
    || input?.background === true,
  );
}

function batchKey(event: ToolEvent): string | undefined {
  if (isUnrelatedUtilityCall(event)) return undefined;
  const batch = event.message.toolInput?.commandBatchId;
  return event.kind === "command" && event.phase === "call" && typeof batch === "string" && batch.trim()
    ? JSON.stringify([event.message.sourceSessionId, event.flowId, batch]) : undefined;
}

function finiteMs(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function effectiveMemberStatus(member: ToolEvent): ToolEvent["status"] {
  const raw = member.message.toolStatus as string | undefined;
  if (raw === "cancelled" || raw === "canceled" || raw === "stopped") return "interrupted";
  return member.status;
}

function earliestMs(members: readonly ToolEvent[], read: (member: ToolEvent) => number | undefined): number | undefined {
  let best: number | undefined;
  for (const member of members) {
    const value = finiteMs(read(member));
    if (value !== undefined && (best === undefined || value < best)) best = value;
  }
  return best;
}

function latestMs(members: readonly ToolEvent[], read: (member: ToolEvent) => number | undefined): number | undefined {
  let best: number | undefined;
  for (const member of members) {
    const value = finiteMs(read(member));
    if (value !== undefined && (best === undefined || value > best)) best = value;
  }
  return best;
}

function earliestDeadline(members: readonly ToolEvent[]): number | undefined {
  let best: number | undefined;
  for (const member of members) {
    const deadline = member.message.toolInput?.deadlineAtMs;
    if (typeof deadline === "number" && Number.isSafeInteger(deadline) && (best === undefined || deadline < best)) {
      best = deadline;
    }
  }
  return best;
}

/** Derive one command-group event from its authoritative member outcomes so settled groups stop timing immediately. */
export function aggregateCommandBatch(members: readonly ToolEvent[], base?: ToolEvent): ToolEvent {
  const first = members[0];
  const anchor = base ?? first;
  const pending = members.filter((member) => effectiveMemberStatus(member) === "pending");
  const liveRunning = pending.filter((member) => member.message.toolStatus === "running");
  const failed = members.find((member) => effectiveMemberStatus(member) === "error");
  const unresolved = members.some((member) => effectiveMemberStatus(member) === "unresolved");
  const interrupted = members.filter((member) => effectiveMemberStatus(member) === "interrupted");
  const status: ToolEvent["status"] = pending.length > 0 ? "pending"
    : failed ? "error" : unresolved ? "unresolved" : interrupted.length > 0 ? "interrupted" : "success";

  const hasLifecycleStatus = members.some((member) => member.message.toolStatus !== undefined);
  const abandoned = status === "interrupted" && interrupted.length > 0
    && interrupted.every((member) => member.message.toolStatus === "abandoned");
  const toolStatus: NormalizedChatMessage["toolStatus"] = status === "pending"
    ? (liveRunning.length > 0 ? "running" : undefined)
    : status === "error"
      ? (hasLifecycleStatus ? "failed" : undefined)
      : status === "interrupted"
        ? (abandoned ? "abandoned" : hasLifecycleStatus ? "interrupted" : undefined)
        : status === "success"
          ? (hasLifecycleStatus ? "completed" : undefined)
          : undefined;

  const startedAtMs = status === "pending"
    ? (earliestMs(liveRunning, (member) => member.message.toolStartedAtMs)
      ?? earliestMs(pending, (member) => member.message.toolStartedAtMs))
    : earliestMs(members, (member) => member.message.toolStartedAtMs);
  const completedAtMs = status === "pending"
    ? undefined
    : latestMs(members, (member) => member.message.toolCompletedAtMs);
  const exitCode = failed?.exitCode ?? (status === "success" && members.every((member) => member.exitCode === 0) ? 0 : undefined);

  const rawInput = anchor.message.toolInput;
  const nextDeadline = status === "pending" ? earliestDeadline(liveRunning) : undefined;
  let toolInput = rawInput;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    if (nextDeadline !== undefined) {
      toolInput = { ...rawInput, deadlineAtMs: nextDeadline };
    } else if ("deadlineAtMs" in rawInput) {
      const rest = { ...rawInput };
      delete rest.deadlineAtMs;
      toolInput = rest;
    }
  } else if (nextDeadline !== undefined) {
    toolInput = { deadlineAtMs: nextDeadline };
  }

  const message: NormalizedChatMessage = {
    ...anchor.message,
    ...(toolInput !== undefined ? { toolInput } : {}),
    toolStatus,
    toolStartedAtMs: startedAtMs,
    toolCompletedAtMs: completedAtMs,
    toolExitCode: exitCode,
    toolError: failed ? true : status === "success" ? false : undefined,
    toolInterrupted: status === "interrupted" ? true : undefined,
    toolBackgroundTaskId: undefined,
  };

  return {
    ...anchor,
    id: base ? base.id : `${first.id}:commands`,
    commandBatch: [...members],
    status,
    title: base?.title ?? toolCommandLabel(first),
    detail: base?.detail ?? members.map((member) => toolCommand(member).command).join("\n\n"),
    result: base?.result ?? (members.filter((member) => member.result).map((member) => `${toolCommandLabel(member)}\n${member.result}`).join("\n\n") || undefined),
    exitCode,
    durationMs: undefined,
    error: failed ? true : undefined,
    interrupted: status === "interrupted" ? true : undefined,
    backgroundTaskId: undefined,
    message,
  };
}

export function groupCommandBatches(items: TimelineItem[]): TimelineItem[] {
  const result: TimelineItem[] = [];
  let members: ToolEvent[] = [];
  let key: string | undefined;
  const flush = () => {
    if (members.length) result.push({ kind: "tool", event: members.length > 1 ? aggregateCommandBatch(members) : members[0] });
    members = [];
  };
  for (const item of items) {
    const nextKey = item.kind === "tool" ? batchKey(item.event) : undefined;
    if (nextKey && item.kind === "tool") {
      if (nextKey !== key) flush();
      members.push(item.event);
      key = nextKey;
    } else {
      flush();
      key = undefined;
      result.push(item);
    }
  }
  flush();
  return result;
}

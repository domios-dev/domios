import { toolEventStatus, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { t } from "../../i18n";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { TabActivity } from "../../lib/tabActivity";
import { formatDuration } from "../../lib/timeLabels";
import { formatLiveTurnToolLabel } from "./chatLiveTailLabel";
import { CHAT_TOOL_SHOW_DELAY_MS } from "./chatTranscriptActivity";
import { backgroundOwnsTool, type ComposerBackgroundWorkItem } from "./composerBackgroundWorkModel";

/** Running calls are named only after this delay, matching the tool card reveal threshold. */
export const LIVE_TURN_CALL_DELAY_MS = CHAT_TOOL_SHOW_DELAY_MS;
/** Once a named state appears, keep it visible at least this long before swapping or falling back. */
export const LIVE_TURN_MIN_HOLD_MS = 700;
export const LIVE_TURN_CALL_REFRESH_MS = 3_000;
export const LIVE_TURN_CALL_GAP_MS = 2_000;
/** Show turn elapsed time once the turn has run at least this long. */
export const LIVE_TURN_TIME_DELAY_MS = 3_000;
/** Screen readers announce kind changes at most once per window, never on elapsed ticks. */
export const LIVE_TURN_SR_THROTTLE_MS = 10_000;

export type ChatTurnTailKind =
  | "sending"
  | "starting"
  | "compacting"
  | "retry"
  | "tool"
  | "subagents"
  | "streaming"
  | "thought"
  | "thinking";

export interface ChatTurnTailRow {
  msg: NormalizedChatMessage;
  item?: TimelineItem;
}

export interface ChatTurnTailInput {
  /** Authoritative tab activity (post stop-settlement). */
  activity: Pick<TabActivity, "kind" | "phase" | "label" | "genericWork" | "active">;
  /** False while loading, in setup/attach error, or remote-blocked. */
  surfaceReady: boolean;
  /** True between pressing Send and the turn flipping to working (or starting first). */
  sendingTurnStart?: boolean;
  /** Visible transcript rows (after projectVisibleChatTools). */
  rows: readonly ChatTurnTailRow[];
  /** Un-delayed session messages so fast running tools and sub-agents are visible immediately. */
  allMessages?: readonly NormalizedChatMessage[];
  /** Currently streaming tail row id (from streamingMessageId). */
  streamingId?: string | null;
  /** Runtime state for active_turn_started_at_ms and degraded/unloaded guard. */
  runtimeState?: Pick<AgentRuntimeState, "state" | "active_turn_started_at_ms" | "compaction"> | null;
  /** Detached background work items — never treated as the foreground turn action. */
  backgroundWorkItems?: readonly ComposerBackgroundWorkItem[];
  /** Queued (not-yet-delivered) user row ids at the tail, excluded from the current turn boundary. */
  queuedRowIds?: ReadonlySet<string>;
  /** Stable session/tab identity so switching tabs or sessions resets calm hold state immediately. */
  sessionKey?: string;
}

export interface ChatTurnTailCandidate {
  kind: ChatTurnTailKind;
  /** Stable identity for the active turn/session; changing it resets calm holds immediately. */
  turnKey: string;
  /** Text rendered in the live line (verb-only when the running card sits at the tail). */
  text: string;
  /** Full text for the scrolled-up pill, tooltip, and accessible name. */
  fullText: string;
  shimmer: boolean;
  tone: "muted" | "warning";
  /** Authoritative turn start timestamp (`active_turn_started_at_ms`), or null when unknown/hidden. */
  startedAtMs: number | null;
  /** Non-null only when a running tool card is buried above a later assistant row. */
  revealMessageId: string | null;
  /** Stable key for the running call (used by the 750 ms naming delay). */
  callId?: string;
  runningCallIds?: readonly string[];
  /** Call start timestamp when known, so restored mid-call rows name immediately. */
  callStartedAtMs?: number;
}

export interface ChatTurnTailView {
  kind: ChatTurnTailKind;
  text: string;
  fullText: string;
  shimmer: boolean;
  tone: "muted" | "warning";
  startedAtMs: number | null;
  revealMessageId: string | null;
  /** Screen-reader announcement string (updated only on throttled kind/identity changes). */
  srText: string;
}

export interface ChatTurnTailCalmState {
  shown: ChatTurnTailCandidate;
  shownAtMs: number;
  namedHoldUntilMs: number;
  /** Set when a named state drops back to generic thinking, holding the last label across short inter-call gaps. */
  fallbackAtMs?: number;
  pendingCall?: { id: string; observedAtMs: number };
  srText: string;
  srAnnouncedKind: ChatTurnTailKind;
  srAnnouncedAtMs: number;
}

export interface ProviderRetryInfo {
  attempt?: number;
  reason?: string;
}

const RETRY_PATTERN = /^retrying(?:\s*\(attempt\s+(\d+)\))?(?:\s*:\s*(.+))?$/i;

function validTime(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Strips lightweight markdown from the first non-empty line of a thought, keeping verbatim text. */
export function plainThoughtHeadline(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const raw of lines) {
    const cleaned = raw
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/(^|[\s(])_([^_]+)_(?=[\s).,!?:;]|$)/g, "$1$2")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) return cleaned;
  }
  return "";
}

/** Parses a provider retry status line such as "Retrying (attempt 1): Free usage exceeded". */
export function parseProviderRetry(statusLine: string | null | undefined): ProviderRetryInfo | null {
  if (!statusLine) return null;
  const trimmed = statusLine.trim();
  if (!trimmed) return null;
  const match = RETRY_PATTERN.exec(trimmed);
  if (!match) return null;
  const attempt = match[1] ? Number.parseInt(match[1], 10) : undefined;
  const reason = match[2]?.trim() || undefined;
  return {
    ...(attempt !== undefined && Number.isFinite(attempt) ? { attempt } : {}),
    ...(reason ? { reason } : {}),
  };
}

function formatRetryText(retry: ProviderRetryInfo): string {
  if (retry.attempt !== undefined && retry.reason) {
    return t("Retry {n}: {reason}", { n: retry.attempt, reason: retry.reason }, "live");
  }
  if (retry.attempt !== undefined) {
    return t("Retry {n}", { n: retry.attempt }, "live");
  }
  if (retry.reason) {
    return t("Retrying: {reason}", { reason: retry.reason }, "live");
  }
  return t("Retrying", undefined, "live");
}

function thinkingFallback(startedAtMs: number | null, turnKey: string): ChatTurnTailCandidate {
  const text = t("Thinking", undefined, "live");
  return { kind: "thinking", turnKey, text, fullText: text, shimmer: true, tone: "muted", startedAtMs, revealMessageId: null };
}

function turnStartTimestamp(runtimeState: ChatTurnTailInput["runtimeState"]): number | null {
  if (runtimeState?.state !== "loaded") return null;
  return validTime(runtimeState.active_turn_started_at_ms) ? runtimeState.active_turn_started_at_ms : null;
}

/** Index of the first row belonging to the current turn (after the latest delivered user row). */
function currentTurnStartIndex<T>(
  list: readonly T[],
  getMsg: (entry: T) => NormalizedChatMessage,
  queuedRowIds?: ReadonlySet<string>,
): { start: number; end: number; anchorUserId: string | null } {
  let end = list.length;
  while (end > 0 && queuedRowIds?.has(getMsg(list[end - 1]).id)) {
    end -= 1;
  }
  for (let index = end - 1; index >= 0; index -= 1) {
    const msg = getMsg(list[index]);
    if (msg.type === "user" && !queuedRowIds?.has(msg.id)) {
      return { start: index + 1, end, anchorUserId: msg.id };
    }
  }
  return { start: 0, end, anchorUserId: null };
}

function isAgentOnlyTool(message: NormalizedChatMessage): boolean {
  return message.toolKind === "agent";
}

function isSubstantiveTurnMessage(message: NormalizedChatMessage): boolean {
  return message.type === "thinking" || message.type === "assistant" || message.type === "tool_call";
}

/** Single source of truth for whether a raw tool_call message is still running (normalized event status, no diff/result parse). */
function isRawCallPending(message: NormalizedChatMessage): boolean {
  return message.type === "tool_call" && toolEventStatus(message, "call") === "pending";
}

function isRawAgentPending(message: NormalizedChatMessage): boolean {
  if (!isRawCallPending(message) || !isAgentOnlyTool(message)) return false;
  const agentState = typeof (message.toolInput as Record<string, unknown> | undefined)?.agent_state === "string"
    ? String((message.toolInput as Record<string, unknown>).agent_state)
    : undefined;
  return agentState === undefined || agentState === "started" || agentState === "running";
}

function isRowCallPending(row: ChatTurnTailRow): boolean {
  if (row.item?.kind === "tool") {
    const { event } = row.item;
    if (event.status === "pending") return true;
    const members = event.toolRun?.members ?? event.editRun ?? event.commandBatch ?? event.stream?.members;
    return members ? members.some((member) => member.status === "pending") : false;
  }
  return isRawCallPending(row.msg);
}

function hasNewerSubstantiveRow(rows: readonly ChatTurnTailRow[], rowIndex: number, end: number): boolean {
  for (let later = rowIndex + 1; later < end; later += 1) {
    const row = rows[later];
    if (row.item?.kind === "tool" || isSubstantiveTurnMessage(row.msg)) return true;
  }
  return false;
}

interface RawTurnTail {
  /** Newest substantive message (`thinking` | `assistant` | `tool_call`) in the current turn of `allMessages`. */
  newestSubstantive: NormalizedChatMessage | null;
  /** True when `newestSubstantive` is a `tool_call` already ended by a later `tool_flow` or `tool_result`. */
  newestCallClosed: boolean;
}

/**
 * Walks backward from the tail of `allMessages` (skipping trailing queued rows) only to the newest
 * substantive message of the current turn, avoiding full-turn scans or result/diff parsing.
 */
function inspectRawTurnTail(
  allMessages: readonly NormalizedChatMessage[] | undefined,
  queuedRowIds: ReadonlySet<string> | undefined,
): RawTurnTail | null {
  if (!allMessages || allMessages.length === 0) return null;
  let end = allMessages.length;
  while (end > 0 && queuedRowIds?.has(allMessages[end - 1].id)) {
    end -= 1;
  }
  const supersededSessions = new Set<string>();
  const endedAllFlowSessions = new Set<string>();
  const endedAnyFlowSessions = new Set<string>();
  const endedFlowKeys = new Set<string>();
  const resultToolIds = new Set<string>();

  for (let index = end - 1; index >= 0; index -= 1) {
    const message = allMessages[index];
    if (message.type === "user" && !queuedRowIds?.has(message.id)) {
      return { newestSubstantive: null, newestCallClosed: false };
    }
    if (message.type === "tool_flow") {
      const session = message.sourceSessionId ?? "";
      supersededSessions.add(session);
      if (message.content === "end") {
        endedAnyFlowSessions.add(session);
        const flowId = message.toolFlowId?.trim() || "";
        if (flowId) endedFlowKeys.add(`${session}:${flowId}`);
        else endedAllFlowSessions.add(session);
      }
      continue;
    }
    if (message.type === "tool_result") {
      if (message.toolId) resultToolIds.add(message.toolId);
      continue;
    }
    if (!isSubstantiveTurnMessage(message)) continue;

    if (message.type !== "tool_call") {
      return { newestSubstantive: message, newestCallClosed: false };
    }
    const session = message.sourceSessionId ?? "";
    const flowId = message.toolFlowId?.trim() || "";
    const flowEnded = endedAllFlowSessions.has(session)
      || (flowId !== "" ? endedFlowKeys.has(`${session}:${flowId}`) : endedAnyFlowSessions.has(session))
      || (supersededSessions.has(session) && message.toolStatus !== "running");
    const hasResult = Boolean(message.toolId && resultToolIds.has(message.toolId));
    return { newestSubstantive: message, newestCallClosed: flowEnded || hasResult };
  }
  return { newestSubstantive: null, newestCallClosed: false };
}

function isNewestTurnMessage(rawTail: RawTurnTail | null, messageId: string): boolean {
  return !rawTail?.newestSubstantive || rawTail.newestSubstantive.id === messageId;
}

function recordSeenTool(seen: Set<string>, message: NormalizedChatMessage, toolId?: string): void {
  seen.add(message.id);
  if (message.toolId) seen.add(message.toolId);
  if (toolId) seen.add(toolId);
}

interface RunningCallMatch {
  message: NormalizedChatMessage;
  rowId: string | null;
  rowIndex: number;
  buried: boolean;
  atTail: boolean;
  extraCount: number;
  runningCallIds: string[];
}

function findRunningForegroundCall(
  rows: readonly ChatTurnTailRow[],
  rowRange: { start: number; end: number },
  rawTail: RawTurnTail | null,
  backgroundWorkItems: readonly ComposerBackgroundWorkItem[],
): RunningCallMatch | null {
  const seenRowToolIds = new Set<string>();
  const seenMatchIds = new Set<string>();
  const matches: Array<{ message: NormalizedChatMessage; rowId: string | null; rowIndex: number }> = [];

  for (let index = rowRange.end - 1; index >= rowRange.start; index -= 1) {
    const { msg, item } = rows[index];
    const hasLaterRow = hasNewerSubstantiveRow(rows, index, rowRange.end);
    if (item?.kind === "tool") {
      const { event } = item;
      const members = event.toolRun?.members ?? event.editRun ?? event.commandBatch ?? event.stream?.members ?? [event];
      for (let memberIndex = members.length - 1; memberIndex >= 0; memberIndex -= 1) {
        const member = members[memberIndex];
        recordSeenTool(seenRowToolIds, member.message, member.toolId);
        if (member.status !== "pending" || isAgentOnlyTool(member.message)) continue;
        // A running call at the very end of the current turn is what the turn waits for, even if listed in background work.
        const waitedOn = !hasLaterRow
          && memberIndex === members.length - 1
          && isNewestTurnMessage(rawTail, member.message.id);
        if (!waitedOn && backgroundOwnsTool(member.message, backgroundWorkItems)) continue;
        if (seenMatchIds.has(member.message.id)) continue;
        seenMatchIds.add(member.message.id);
        matches.push({ message: member.message, rowId: msg.id, rowIndex: index });
      }
    } else if (msg.type === "tool_call") {
      recordSeenTool(seenRowToolIds, msg);
      if (!isRawCallPending(msg) || isAgentOnlyTool(msg)) continue;
      const waitedOn = !hasLaterRow && isNewestTurnMessage(rawTail, msg.id);
      if (!waitedOn && backgroundOwnsTool(msg, backgroundWorkItems)) continue;
      if (!seenMatchIds.has(msg.id)) {
        seenMatchIds.add(msg.id);
        matches.push({ message: msg, rowId: msg.id, rowIndex: index });
      }
    }
  }

  // Only inspect the single newest substantive tail call in allMessages (< 750 ms unmounted or scrolled to older pages); +N stays from projected rows only.
  const tailMsg = rawTail && !rawTail.newestCallClosed ? rawTail.newestSubstantive : null;
  if (
    tailMsg
    && tailMsg.type === "tool_call"
    && !isAgentOnlyTool(tailMsg)
    && !seenRowToolIds.has(tailMsg.id)
    && !(tailMsg.toolId && seenRowToolIds.has(tailMsg.toolId))
    && isRawCallPending(tailMsg)
  ) {
    matches.unshift({ message: tailMsg, rowId: null, rowIndex: -1 });
  }

  if (matches.length === 0) return null;
  const newest = matches[0];
  let buried = false;
  if (newest.rowIndex >= 0) {
    for (let later = newest.rowIndex + 1; later < rowRange.end; later += 1) {
      if (rows[later].msg.type === "assistant") {
        buried = true;
        break;
      }
    }
  }
  // An unmounted tail call (rowIndex < 0) mounts at the tail, so count it as atTail from the first moment (one call = one text).
  const atTail = newest.rowIndex < 0 || newest.rowIndex === rowRange.end - 1;
  return {
    message: newest.message,
    rowId: newest.rowId,
    rowIndex: newest.rowIndex,
    buried,
    atTail,
    extraCount: matches.length - 1,
    runningCallIds: matches.map(({ message }) => message.toolId ?? message.id),
  };
}

function countRunningForegroundSubagents(
  rows: readonly ChatTurnTailRow[],
  rowRange: { start: number; end: number },
  rawTail: RawTurnTail | null,
  backgroundWorkItems: readonly ComposerBackgroundWorkItem[],
): number {
  const activeKeys = new Set<string>();
  const seenRowAgentIds = new Set<string>();
  const bgSubagentIds = new Set(
    backgroundWorkItems.filter((item) => item.kind === "agent").flatMap((item) => [item.id, item.rawId, item.sourceItemId].filter((v): v is string => Boolean(v))),
  );
  for (let index = rowRange.start; index < rowRange.end; index += 1) {
    const { msg, item } = rows[index];
    const hasLaterRow = hasNewerSubstantiveRow(rows, index, rowRange.end);
    if (item?.kind === "tool" && item.event.agents) {
      recordSeenTool(seenRowAgentIds, msg, item.event.toolId);
      const waitedOn = !hasLaterRow && isNewestTurnMessage(rawTail, msg.id);
      for (const agent of item.event.agents.agents) {
        if (agent.id) seenRowAgentIds.add(agent.id);
        if (agent.callId) seenRowAgentIds.add(agent.callId);
        if (agent.state !== "started" && agent.state !== "running") continue;
        const key = agent.id ?? agent.callId ?? agent.key;
        if (!waitedOn && (bgSubagentIds.has(key) || (agent.callId && bgSubagentIds.has(agent.callId)))) continue;
        activeKeys.add(key);
      }
    } else if (msg.type === "tool_call" && isAgentOnlyTool(msg)) {
      recordSeenTool(seenRowAgentIds, msg);
      if (!isRowCallPending(rows[index])) continue;
      const key = msg.toolId ?? msg.id;
      const waitedOn = !hasLaterRow && isNewestTurnMessage(rawTail, msg.id);
      if (!waitedOn && (backgroundOwnsTool(msg, backgroundWorkItems) || bgSubagentIds.has(key) || bgSubagentIds.has(msg.id))) continue;
      activeKeys.add(key);
    }
  }
  if (activeKeys.size > 0) return activeKeys.size;
  const tailMsg = rawTail && !rawTail.newestCallClosed ? rawTail.newestSubstantive : null;
  if (
    tailMsg
    && tailMsg.type === "tool_call"
    && isAgentOnlyTool(tailMsg)
    && !seenRowAgentIds.has(tailMsg.id)
    && !(tailMsg.toolId && seenRowAgentIds.has(tailMsg.toolId))
  ) {
    const inputAgentId = typeof (tailMsg.toolInput as Record<string, unknown> | undefined)?.agent_id === "string"
      ? (tailMsg.toolInput as Record<string, unknown>).agent_id as string
      : undefined;
    if ((!inputAgentId || !seenRowAgentIds.has(inputAgentId)) && isRawAgentPending(tailMsg)) {
      activeKeys.add(tailMsg.toolId ?? tailMsg.id);
    }
  }
  return activeKeys.size;
}

function findLeadingThought(
  rows: readonly ChatTurnTailRow[],
  rowRange: { start: number; end: number },
  streamingId: string | null | undefined,
): { headline: string; atTailStreaming: boolean } | null {
  const tail = rowRange.end > rowRange.start ? rows[rowRange.end - 1] : null;
  for (let index = rowRange.end - 1; index >= rowRange.start; index -= 1) {
    const row = rows[index];
    const { msg, item } = row;
    // Once an assistant reply or a settled tool call appeared after a thought, that thought belongs to an earlier step.
    if (msg.type === "assistant") return null;
    if ((item?.kind === "tool" || msg.type === "tool_call") && !isRowCallPending(row)) return null;
    if (msg.type === "thinking") {
      const headline = plainThoughtHeadline(msg.content);
      if (!headline) continue;
      const atTailStreaming = tail !== null && tail.msg.id === msg.id && streamingId === msg.id;
      return { headline, atTailStreaming };
    }
  }
  return null;
}

/**
 * Pure projection of the single live turn status line at the end of a chat transcript.
 * Returns null whenever no turn is actively running (question, approval, stopped, failed, asleep, idle/background-only).
 */
export function projectChatTurnTail(input: ChatTurnTailInput): ChatTurnTailCandidate | null {
  const { activity, surfaceReady, sendingTurnStart = false, rows, allMessages, streamingId, runtimeState, queuedRowIds, sessionKey = "" } = input;
  if (!surfaceReady) return null;
  if (runtimeState?.state === "degraded" || runtimeState?.state === "unloaded") return null;
  if (activity.kind === "waiting-on-user" || activity.kind === "failed") return null;

  const rowRange = currentTurnStartIndex(rows, (entry) => entry.msg, queuedRowIds);
  const startedAtMs = turnStartTimestamp(runtimeState);
  const turnKey = `${sessionKey}|${rowRange.anchorUserId ?? ""}`;

  if (activity.kind === "starting" && sendingTurnStart) {
    const text = t("Starting…");
    return { kind: "starting", turnKey: `${sessionKey}|starting`, text, fullText: text, shimmer: true, tone: "muted", startedAtMs: null, revealMessageId: null };
  }
  if (activity.kind === "idle" && sendingTurnStart) {
    const text = t("Sending", undefined, "live");
    return { kind: "sending", turnKey: `${sessionKey}|sending`, text, fullText: text, shimmer: true, tone: "muted", startedAtMs: null, revealMessageId: null };
  }
  const compaction = runtimeState?.state === "loaded" ? runtimeState.compaction : null;
  if (compaction) {
    const text = t("Compacting the conversation…");
    return { kind: "compacting", turnKey: `${sessionKey}|compaction|${compaction.generation}`, text, fullText: text, shimmer: true, tone: "muted", startedAtMs: compaction.started_at, revealMessageId: null };
  }
  if (activity.kind !== "working") return null;

  // 1. Compacting context
  if (activity.phase === "compacting" && (!runtimeState || !("compaction" in runtimeState))) {
    const text = t("Compacting the conversation…");
    return { kind: "compacting", turnKey, text, fullText: text, shimmer: true, tone: "muted", startedAtMs: null, revealMessageId: null };
  }

  // 2. Provider retry (warning colour, no shimmer)
  if (!activity.genericWork) {
    const retry = parseProviderRetry(activity.label);
    if (retry) {
      const text = formatRetryText(retry);
      return { kind: "retry", turnKey, text, fullText: text, shimmer: false, tone: "warning", startedAtMs, revealMessageId: null };
    }
  }

  const backgroundWorkItems = input.backgroundWorkItems ?? [];
  const rawTail = inspectRawTurnTail(allMessages, queuedRowIds);

  // 3. Running foreground tool call (newest)
  const runningCall = findRunningForegroundCall(rows, rowRange, rawTail, backgroundWorkItems);
  if (runningCall) {
    const fullText = formatLiveTurnToolLabel(runningCall.message, { verbOnly: false, extraCount: runningCall.extraCount });
    const text = runningCall.atTail && !runningCall.buried
      ? formatLiveTurnToolLabel(runningCall.message, { verbOnly: true, extraCount: runningCall.extraCount })
      : fullText;
    return {
      kind: "tool",
      turnKey,
      text,
      fullText,
      shimmer: true,
      tone: "muted",
      startedAtMs,
      revealMessageId: runningCall.buried ? runningCall.rowId : null,
      callId: runningCall.message.toolId ?? runningCall.message.id,
      runningCallIds: runningCall.runningCallIds,
      ...(validTime(runningCall.message.toolStartedAtMs) ? { callStartedAtMs: runningCall.message.toolStartedAtMs } : {}),
    };
  }

  // 4. Only sub-agent calls run
  const subagents = countRunningForegroundSubagents(rows, rowRange, rawTail, backgroundWorkItems);
  if (subagents > 0) {
    const text = t("Waiting for sub-agents: {count}", { count: subagents }, "live");
    return { kind: "subagents", turnKey, text, fullText: text, shimmer: true, tone: "muted", startedAtMs, revealMessageId: null };
  }

  // 5. Answer text streams
  if (activity.phase === "streaming") {
    const text = t("Writing the answer", undefined, "live");
    return { kind: "streaming", turnKey, text, fullText: text, shimmer: true, tone: "muted", startedAtMs, revealMessageId: null };
  }

  // 6. Headline of the newest thought of THIS turn (no doubles when streaming thought sits at tail)
  const thought = findLeadingThought(rows, rowRange, streamingId);
  if (thought) {
    if (thought.atTailStreaming) return thinkingFallback(startedAtMs, turnKey);
    return {
      kind: "thought",
      turnKey,
      text: thought.headline,
      fullText: thought.headline,
      shimmer: true,
      tone: "muted",
      startedAtMs,
      revealMessageId: null,
    };
  }

  // 7. Fallback
  return thinkingFallback(startedAtMs, turnKey);
}

function isNamedKind(kind: ChatTurnTailKind): boolean {
  return kind !== "thinking" && kind !== "sending" && kind !== "starting";
}

function isUrgentKind(kind: ChatTurnTailKind): boolean {
  return kind === "compacting" || kind === "retry" || kind === "sending" || kind === "starting";
}

function toView(candidate: ChatTurnTailCandidate, srText: string): ChatTurnTailView {
  return {
    kind: candidate.kind,
    text: candidate.text,
    fullText: candidate.fullText,
    shimmer: candidate.shimmer,
    tone: candidate.tone,
    startedAtMs: candidate.startedAtMs,
    revealMessageId: candidate.revealMessageId,
    srText,
  };
}

function nextSrAnnouncement(
  previous: ChatTurnTailCalmState,
  chosen: ChatTurnTailCandidate,
  nowMs: number,
  nextChangeAt: number,
): { srText: string; srAnnouncedKind: ChatTurnTailKind; srAnnouncedAtMs: number; nextChangeAt: number } {
  let { srText, srAnnouncedKind, srAnnouncedAtMs } = previous;
  if (chosen.kind !== previous.srAnnouncedKind) {
    const throttleEnd = previous.srAnnouncedAtMs + LIVE_TURN_SR_THROTTLE_MS;
    if (nowMs >= throttleEnd) {
      srText = chosen.fullText;
      srAnnouncedKind = chosen.kind;
      srAnnouncedAtMs = nowMs;
    } else {
      nextChangeAt = Math.min(nextChangeAt, throttleEnd);
    }
  }
  return { srText, srAnnouncedKind, srAnnouncedAtMs, nextChangeAt };
}

/**
 * Calm state machine for the live line:
 * - Resets immediately when the turn or session identity changes (no stale label from an earlier turn).
 * - Initial calls wait 750 ms; a finished call's name refreshes directly to the current call after 3 s.
 * - Call names stay across pending calls; Thinking returns after 2 s without calls and at least 3 s showing the name.
 * - Urgent states (compacting, retry, turn end) apply immediately.
 * - Screen-reader announcements fire only on kind changes, at most once every LIVE_TURN_SR_THROTTLE_MS (10 s).
 */
export function stabilizeChatTurnTail(
  previousInput: ChatTurnTailCalmState | null,
  candidate: ChatTurnTailCandidate | null,
  nowMs: number,
): { state: ChatTurnTailCalmState | null; shown: ChatTurnTailView | null; nextChangeAt: number } {
  if (!candidate) {
    return { state: null, shown: null, nextChangeAt: Infinity };
  }

  // A new turn or session never inherits the previous turn's hold or SR throttle state.
  const previous = previousInput && previousInput.shown.turnKey === candidate.turnKey
    && (previousInput.shown.startedAtMs === null || candidate.startedAtMs === null
      || previousInput.shown.startedAtMs === candidate.startedAtMs) ? previousInput : null;
  candidate = { ...candidate, startedAtMs: candidate.startedAtMs ?? previous?.shown.startedAtMs ?? null };

  let nextChangeAt = Infinity;
  let pendingCall = previous?.pendingCall;
  let effective: ChatTurnTailCandidate = candidate;

  // A finished call's name must not outlive a sustained chain of short calls.
  if (candidate.kind === "tool" && candidate.callId) {
    const alreadyShownThisCall = previous?.shown.kind === "tool" && previous.shown.callId === candidate.callId;
    if (alreadyShownThisCall) {
      pendingCall = undefined;
    } else {
      const observedAt = pendingCall?.id === candidate.callId
        ? pendingCall.observedAtMs
        : candidate.callStartedAtMs !== undefined
          ? candidate.callStartedAtMs
          : nowMs;
      const replacesFinishedCall = previous?.shown.kind === "tool"
        && previous.shown.callId !== undefined
        && candidate.runningCallIds !== undefined
        && !candidate.runningCallIds.includes(previous.shown.callId);
      const readyAt = replacesFinishedCall
        ? previous.shownAtMs + LIVE_TURN_CALL_REFRESH_MS
        : observedAt + LIVE_TURN_CALL_DELAY_MS;
      if (nowMs < readyAt) {
        pendingCall = { id: candidate.callId, observedAtMs: observedAt };
        nextChangeAt = Math.min(nextChangeAt, readyAt);
        effective = thinkingFallback(candidate.startedAtMs, candidate.turnKey);
      } else {
        pendingCall = undefined;
      }
    }
  } else {
    pendingCall = undefined;
  }

  if (!previous) {
    const namedHoldUntilMs = isNamedKind(effective.kind) ? nowMs + LIVE_TURN_MIN_HOLD_MS : nowMs;
    const state: ChatTurnTailCalmState = {
      shown: effective,
      shownAtMs: nowMs,
      namedHoldUntilMs,
      pendingCall,
      srText: effective.fullText,
      srAnnouncedKind: effective.kind,
      srAnnouncedAtMs: nowMs,
    };
    return { state, shown: toView(effective, state.srText), nextChangeAt };
  }

  // Same displayed state (or same running call updating placement/reveal/startedAtMs):
  // still evaluate delayed SR announcements once the 10 s throttle expires.
  const sameState = previous.shown.kind === effective.kind
    && previous.shown.text === effective.text
    && previous.shown.fullText === effective.fullText
    && previous.shown.callId === effective.callId;
  if (sameState) {
    const updatedShown: ChatTurnTailCandidate = {
      ...previous.shown,
      startedAtMs: effective.startedAtMs,
      revealMessageId: effective.revealMessageId,
    };
    const sr = nextSrAnnouncement(previous, updatedShown, nowMs, nextChangeAt);
    const state: ChatTurnTailCalmState = {
      ...previous,
      shown: updatedShown,
      fallbackAtMs: undefined,
      pendingCall,
      srText: sr.srText,
      srAnnouncedKind: sr.srAnnouncedKind,
      srAnnouncedAtMs: sr.srAnnouncedAtMs,
    };
    return { state, shown: toView(updatedShown, sr.srText), nextChangeAt: sr.nextChangeAt };
  }

  let chosen = effective;
  let shownAtMs = nowMs;
  let namedHoldUntilMs = isNamedKind(effective.kind) ? nowMs + LIVE_TURN_MIN_HOLD_MS : previous.namedHoldUntilMs;
  let fallbackAtMs: number | undefined;
  const droppingToThinking = isNamedKind(previous.shown.kind) && effective.kind === "thinking";
  const holdForMinDuration = isNamedKind(previous.shown.kind) && !isUrgentKind(effective.kind) && nowMs < previous.namedHoldUntilMs;
  let holdForGap = false;
  if (droppingToThinking) {
    if (pendingCall) {
      holdForGap = true;
    } else {
      const callName = previous.shown.kind === "tool";
      const targetFallback = previous.fallbackAtMs ?? Math.max(
        previous.namedHoldUntilMs,
        callName ? previous.shownAtMs + LIVE_TURN_CALL_REFRESH_MS : 0,
        nowMs + (callName ? LIVE_TURN_CALL_GAP_MS : LIVE_TURN_MIN_HOLD_MS),
      );
      if (nowMs < targetFallback) {
        holdForGap = true;
        fallbackAtMs = targetFallback;
        nextChangeAt = Math.min(nextChangeAt, targetFallback);
      }
    }
  }
  if (holdForMinDuration || holdForGap) {
    const sameCall = effective.kind === "tool" && effective.callId === previous.shown.callId;
    chosen = {
      ...previous.shown,
      startedAtMs: effective.startedAtMs,
      revealMessageId: sameCall ? effective.revealMessageId : droppingToThinking ? null : previous.shown.revealMessageId,
    };
    shownAtMs = previous.shownAtMs;
    namedHoldUntilMs = previous.namedHoldUntilMs;
    if (holdForMinDuration) nextChangeAt = Math.min(nextChangeAt, previous.namedHoldUntilMs);
  }

  const sr = nextSrAnnouncement(previous, chosen, nowMs, nextChangeAt);
  const state: ChatTurnTailCalmState = {
    shown: chosen,
    shownAtMs,
    namedHoldUntilMs,
    ...(fallbackAtMs !== undefined ? { fallbackAtMs } : {}),
    pendingCall,
    srText: sr.srText,
    srAnnouncedKind: sr.srAnnouncedKind,
    srAnnouncedAtMs: sr.srAnnouncedAtMs,
  };
  return { state, shown: toView(chosen, sr.srText), nextChangeAt: sr.nextChangeAt };
}

/** Formats turn elapsed time once it reaches LIVE_TURN_TIME_DELAY_MS (3 s); returns null before that or when unknown. */
export function liveTurnElapsedText(startedAtMs: number | null, nowMs: number): string | null {
  if (!validTime(startedAtMs) || !validTime(nowMs)) return null;
  const elapsed = nowMs - startedAtMs;
  if (elapsed < LIVE_TURN_TIME_DELAY_MS) return null;
  return formatDuration(elapsed);
}

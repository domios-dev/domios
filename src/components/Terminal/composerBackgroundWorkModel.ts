import type { NormalizedChatMessage, ToolEvent } from "@codeterm/chat-core";
import { materializeToolEvent, reduceToolEvents, toolCommand } from "@codeterm/chat-core";
import type { BackgroundProcessEntry } from "../../lib/backgroundProcesses";
import { groupBackgroundProcesses, isObservedProcess, type BackgroundProcessMember } from "../../lib/backgroundProcessGroups";
import type { ChildTranscriptAuthority } from "../../lib/childTranscript";
import type { ProviderBackgroundRoster } from "../../lib/providerSignals";
import { activityLabel } from "../../../packages/plugin-sdk/src/activityLabel";

export interface ComposerBackgroundWorkItem {
  id: string;
  runKey?: string;
  kind: "agent" | "terminal" | "shell" | "unknown";
  name: string;
  threadId: string;
  transcriptThreadId?: string;
  startedAtMs?: number;
  completedAtMs?: number;
  elapsed: string;
  prompt?: string;
  model?: string;
  effort?: string;
  status?: string;
  progress?: string;
  recentSteps?: readonly string[];
  exitCode?: number;
  canStop?: boolean;
  nativeStopTaskId?: string;
  nativeRunToken?: string;
  nativeHandleGeneration?: number;
  outputSeq?: number;
  stopping?: boolean;
  stopUnconfirmed?: boolean;
  command?: string;
  outputTail?: string;
  processId?: string;
  sourceItemId?: string;
  cwd?: string;
  osPid?: number | null;
  processes?: readonly BackgroundProcessMember[];
  helperCount?: number;
  /** An observed process that fits none of the running commands: listed so it can be stopped, never counted. */
  unmatched?: boolean;
  memberProcessIds?: readonly string[];
  memberItemIds?: readonly string[];
  /** Set when the provider gave nothing readable. */
  ordinal?: number;
  /** The provider's own id, kept for the tooltip and the accessible description. */
  rawId?: string;
}

export const SUBAGENT_NAME = "Sub-agent";
export const BACKGROUND_PROCESS_NAME = "Background command";
export const BACKGROUND_TASK_NAME = "Background task";

export interface ComposerBackgroundWorkBubble {
  count: number;
  commandCount: number;
  subagentCount: number;
  unknownCount: number;
  /** Commands whose outcome is unknown; with the running ones they make the number on the button. */
  unknownCommandCount: number;
  unknownOnly: boolean;
  items: ComposerBackgroundWorkItem[];
}

export type ExtendedProviderBackgroundRoster = ProviderBackgroundRoster & {
  ended_states?: Record<string, string>;
  tool_use_ids?: Record<string, string>;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function shortName(value: string | undefined, fallback: string): string {
  const parts = value?.split(/[\\/]/).filter(Boolean);
  const leaf = parts?.[parts.length - 1];
  const candidate = (leaf || value || fallback).trim();
  return candidate.length > 80 ? `${candidate.slice(0, 79)}…` : candidate;
}

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash"]);
const POWERSHELL_INTERPRETERS = new Set(["pwsh", "powershell"]);
const SCRIPT_INTERPRETERS = new Set(["node", "npx", "bun", "bunx", "deno", "python", "python3", "py", "ruby", "perl", "tsx", "ts-node"]);
const CODE_FLAGS = new Set(["-e", "--eval", "-c", "-p", "--print"]);
const VALUE_FLAGS = new Set(["-o", "-p", "--package", "-executionpolicy", "-windowstyle", "--import", "-r", "--require", "-m"]);

function truncateLabel(value: string, max = 24): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function executableLeaf(raw: string): string {
  const parts = raw.split(/[\\/]/).filter(Boolean);
  const leaf = parts[parts.length - 1] ?? raw;
  return leaf.replace(/\.(?:exe|cmd|bat)$/i, "");
}

function tokenizeShell(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && input[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function firstPipelineSegment(input: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && input[i + 1] === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "|" || ch === ";" || (ch === "&" && input[i + 1] === "&")) {
      return input.slice(0, i).trim();
    }
  }
  return input.trim();
}

function unwrapShellWrapper(command: string): string {
  const tokens = tokenizeShell(command.trim());
  if (tokens.length < 3) return command.trim();
  const exe = executableLeaf(tokens[0]).toLowerCase();
  const prev = tokens[tokens.length - 2].toLowerCase();
  const isWrapper = (SHELL_INTERPRETERS.has(exe) && (prev === "-c" || prev === "-lc" || prev === "-cl"))
    || (POWERSHELL_INTERPRETERS.has(exe) && (prev === "-command" || prev === "-c"))
    || (exe === "cmd" && prev === "/c");
  return isWrapper ? tokens[tokens.length - 1].trim() : command.trim();
}

function isRedirectionToken(token: string): boolean {
  return /^[0-9]*[<>]/.test(token) || token === "&";
}

export function backgroundCommandName(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return "Command unavailable";
  const unwrapped = unwrapShellWrapper(trimmed);
  const segment = firstPipelineSegment(unwrapped);
  const rawTokens = tokenizeShell(segment).filter((token) => !isRedirectionToken(token));
  let index = 0;
  while (index < rawTokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[index]) || rawTokens[index] === "env" || rawTokens[index] === "nohup")) {
    index++;
  }
  if (index >= rawTokens.length) return activityLabel({ toolKind: "command", toolInput: { command } });

  const head = executableLeaf(rawTokens[index]).toLowerCase();
  const isInterpreter = SHELL_INTERPRETERS.has(head) || POWERSHELL_INTERPRETERS.has(head) || SCRIPT_INTERPRETERS.has(head);
  if (isInterpreter) {
    let probe = index + 1;
    let inlineCode = false;
    while (probe < rawTokens.length && rawTokens[probe].startsWith("-")) {
      const flag = rawTokens[probe].toLowerCase();
      if (SCRIPT_INTERPRETERS.has(head) && CODE_FLAGS.has(flag)) {
        inlineCode = true;
        break;
      }
      probe++;
      if (VALUE_FLAGS.has(flag) && probe < rawTokens.length) probe++;
    }
    if (!inlineCode && probe < rawTokens.length) {
      index = probe;
    }
  }

  const target = executableLeaf(rawTokens[index]);
  if (!target) return activityLabel({ toolKind: "command", toolInput: { command } });
  const next = rawTokens[index + 1];
  const includeArg = Boolean(
    next
    && !next.startsWith("-")
    && !isRedirectionToken(next)
    && !/[\r\n]/.test(next)
    && !/[\\/]/.test(next),
  );
  const label = includeArg ? `${target} ${next}` : target;
  return truncateLabel(label, 24);
}

export function backgroundOwnsTool(tool: { id?: string; sourceSessionId?: string } | undefined, items: readonly ComposerBackgroundWorkItem[]): boolean {
  const toolId = tool?.id;
  const sessionId = tool?.sourceSessionId;
  return toolId !== undefined && items.some(item => item.kind === "terminal"
    && (item.sourceItemId === toolId || item.memberItemIds?.includes(toolId) === true)
    && (!sessionId || sessionId === item.threadId));
}

function messageOutput(message: NormalizedChatMessage | undefined): string | undefined {
  if (!message) return undefined;
  const content = string(message.toolResult) ?? string(message.content);
  return content?.slice(-800);
}

export function backgroundWorkElapsed(elapsedMs: number): string {
  const seconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function backgroundWorkDuration(durationMs: number): string {
  const seconds = Math.floor(Math.max(0, durationMs) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return remainingSeconds ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function isTerminalWork(item: Pick<ComposerBackgroundWorkItem, "status">): boolean {
  return item.status === "completed" || item.status === "failed" || item.status === "stopped" || item.status === "killed";
}

function normalizeWorkStatus(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw === "killed" || raw === "stopped" || raw === "interrupted") return "stopped";
  if (raw === "failed" || raw === "error") return "failed";
  if (raw === "completed" || raw === "closed" || raw === "finished") return "completed";
  return raw;
}

function extractRecentSteps(rawActions: unknown, rawSteps: unknown): string[] | undefined {
  const out: string[] = [];
  if (Array.isArray(rawSteps)) {
    for (const step of rawSteps) {
      const text = string(step);
      if (text) out.push(text);
    }
  }
  if (out.length === 0 && Array.isArray(rawActions)) {
    for (const entry of rawActions) {
      const action = record(entry);
      const summary = string(action?.summary);
      if (summary) out.push(summary);
    }
  }
  return out.length > 0 ? out.slice(-12) : undefined;
}

function normalizeComparableCommand(command: string | undefined): string | null {
  if (!command) return null;
  const trimmed = unwrapShellWrapper(command).replace(/\s+/g, " ").trim();
  return trimmed || null;
}

function nativeBackgroundTasks(
  messages: readonly NormalizedChatMessage[],
  rootThreadId: string,
  nowMs: number,
  authority?: ChildTranscriptAuthority,
): { active: ComposerBackgroundWorkItem[]; terminalIds: Set<string>; allByTaskId: Map<string, ComposerBackgroundWorkItem> } {
  const latest = new Map<string, { item: ComposerBackgroundWorkItem; order: number }>();
  const terminalIds = new Set<string>();
  messages.forEach((message, order) => {
    if (message.timelineMarker?.kind === "context_compaction" && (!message.sourceSessionId || message.sourceSessionId === rootThreadId)) {
      for (const entry of latest.values()) {
        if (isRunningWork(entry.item)) {
          entry.item = { ...entry.item, status: "unknown", elapsed: "", canStop: false, stopping: false };
        }
      }
      return;
    }
    if (message.type !== "custom" || message.toolName !== "background_task") return;
    if (message.sourceSessionId && message.sourceSessionId !== rootThreadId) return;
    const source = record(message.toolInput);
    if (!source) return;
    const taskId = string(source.background_task_id);
    if (!taskId || taskId === rootThreadId) return;
    const nativeTaskId = string(source.background_native_task_id);
    const runToken = string(source.background_run_token);
    const handleGeneration = typeof source.background_handle_generation === "number"
      && Number.isSafeInteger(source.background_handle_generation)
      && source.background_handle_generation > 0
      ? source.background_handle_generation
      : undefined;
    const outputSeq = typeof source.background_output_seq === "number"
      && Number.isSafeInteger(source.background_output_seq)
      && source.background_output_seq >= 0
      ? source.background_output_seq
      : undefined;
    const agentId = string(source.background_agent_id);
    const toolUseId = string(source.background_tool_use_id);
    const rawKind = string(source.background_kind);
    const kind: ComposerBackgroundWorkItem["kind"] = rawKind === "shell" ? "shell" : rawKind === "subagent" ? "agent" : "unknown";
    const status = normalizeWorkStatus(string(source.background_status));
    if (!status) return;
    const isBackgrounded = source.background_is_backgrounded === true;
    if (!isBackgrounded && (status === "running" || status === "started")) return;
    const current = authority?.rootThreadId === rootThreadId
      && source.background_binding_nonce === authority.bindingNonce
      && source.background_runtime_epoch === authority.epoch;
    const effectiveStatus = status === "running" || status === "started" ? (current ? "running" : "unknown") : status;
    const startedAtMs = typeof source.background_started_at_ms === "number" && Number.isFinite(source.background_started_at_ms)
      ? source.background_started_at_ms
      : timestampMs(message.timestamp);
    const completedAtMs = typeof source.background_completed_at_ms === "number" && Number.isFinite(source.background_completed_at_ms)
      ? source.background_completed_at_ms
      : undefined;
    const command = string(source.background_command);
    const description = string(source.background_description);
    const label = string(source.background_label);
    const name = kind === "shell"
      ? (description ? shortName(undefined, description) : command ? backgroundCommandName(command) : (label ? shortName(undefined, label) : BACKGROUND_PROCESS_NAME))
      : kind === "agent"
        ? (description ? shortName(undefined, description) : (label ? shortName(undefined, label) : SUBAGENT_NAME))
        : (label ? shortName(undefined, label) : BACKGROUND_TASK_NAME);
    const recentSteps = extractRecentSteps(undefined, source.background_recent_steps);
    const progress = string(source.background_progress) ?? (recentSteps?.length ? recentSteps[recentSteps.length - 1] : undefined);
    const exitCode = typeof source.background_exit_code === "number" && Number.isSafeInteger(source.background_exit_code)
      ? source.background_exit_code
      : undefined;
    const hasExactHandleBinding = Boolean(nativeTaskId && runToken && handleGeneration);
    const canStop = effectiveStatus === "running"
      && current
      && source.background_can_stop === true
      && source.background_stopping !== true
      && source.background_stop_unconfirmed !== true
      && hasExactHandleBinding;
    const runKey = runToken
      ? `${rootThreadId}:native:${runToken}`
      : `${rootThreadId}:native:${taskId}:${handleGeneration ?? 0}:${toolUseId ?? ""}:${startedAtMs ?? ""}`;
    const item: ComposerBackgroundWorkItem = {
      id: runToken ? `native:${rootThreadId}:${taskId}:${runToken}` : `native:${rootThreadId}:${taskId}`,
      runKey,
      kind,
      name,
      rawId: nativeTaskId ?? taskId,
      threadId: agentId ?? taskId,
      ...(agentId ? { transcriptThreadId: agentId } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
      elapsed: effectiveStatus === "running" && startedAtMs !== undefined ? backgroundWorkElapsed(nowMs - startedAtMs) : "",
      ...(description ? { prompt: description } : {}),
      ...(string(source.background_model) ? { model: string(source.background_model) } : {}),
      status: effectiveStatus,
      ...(progress ? { progress } : {}),
      ...(recentSteps ? { recentSteps } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      canStop,
      ...(canStop && nativeTaskId ? { nativeStopTaskId: nativeTaskId } : {}),
      ...(runToken ? { nativeRunToken: runToken } : {}),
      ...(handleGeneration !== undefined ? { nativeHandleGeneration: handleGeneration } : {}),
      ...(outputSeq !== undefined ? { outputSeq } : {}),
      ...(source.background_stopping === true && effectiveStatus === "running" ? { stopping: true } : {}),
      ...(source.background_stop_unconfirmed === true ? { stopUnconfirmed: true } : {}),
      ...(command ? { command } : {}),
      ...(typeof source.background_output_tail === "string" ? { outputTail: source.background_output_tail } : {}),
      ...(toolUseId ? { sourceItemId: toolUseId } : {}),
    };
    if (isTerminalWork(item)) {
      terminalIds.add(taskId);
      if (agentId) terminalIds.add(agentId);
    } else {
      terminalIds.delete(taskId);
      if (agentId) terminalIds.delete(agentId);
    }
    latest.set(taskId, { item, order });
  });
  const ordered = [...latest.values()].sort((a, b) => a.order - b.order).map(({ item }) => item);
  const allByTaskId = new Map<string, ComposerBackgroundWorkItem>();
  for (const item of ordered) {
    if (item.rawId) allByTaskId.set(item.rawId, item);
  }
  return {
    active: ordered.filter((item) => isRunningWork(item) || item.status === "unknown"),
    terminalIds,
    allByTaskId,
  };
}

function agentWork(
  messages: readonly NormalizedChatMessage[],
  rootThreadId: string,
  nowMs: number,
  authority?: ChildTranscriptAuthority,
): ComposerBackgroundWorkItem[] {
  const latest = new Map<string, { item: ComposerBackgroundWorkItem; order: number }>();
  messages.forEach((message, order) => {
    if (message.timelineMarker?.kind === "context_compaction" && (!message.sourceSessionId || message.sourceSessionId === rootThreadId)) {
      for (const previous of latest.values()) {
        if (previous.item.status === "running" || previous.item.status === "started") {
          previous.item = { ...previous.item, status: "unknown", elapsed: "", canStop: false, stopping: false };
        }
      }
      return;
    }
    if (message.type !== "tool_call" || message.toolKind !== "agent" || message.toolName !== "agent_activity") return;
    const source = record(message.toolInput);
    if (!source) return;
    if (source.background_is_backgrounded === false) return;
    const callId = string(source.agent_call_id);
    const transcriptThreadId = string(source.agent_id);
    const nativeTaskId = string(source.background_task_id);
    const runToken = string(source.background_run_token);
    const handleGeneration = typeof source.background_handle_generation === "number"
      && Number.isSafeInteger(source.background_handle_generation)
      && source.background_handle_generation > 0
      ? source.background_handle_generation
      : undefined;
    const threadId = transcriptThreadId ?? callId ?? nativeTaskId;
    const parentThreadId = string(source.agent_parent_thread_id) ?? string(message.sourceSessionId);
    const ordinal = source.agent_ordinal;
    const rawStatus = string(source.agent_state);
    const status = normalizeWorkStatus(rawStatus);
    const explicitStart = typeof source.background_started_at_ms === "number" && Number.isFinite(source.background_started_at_ms)
      ? source.background_started_at_ms
      : undefined;
    const startedAtMs = explicitStart ?? timestampMs(message.timestamp);
    if (!threadId || !parentThreadId || parentThreadId !== rootThreadId || threadId === parentThreadId
      || (ordinal !== undefined && ordinal !== null && (!Number.isSafeInteger(ordinal) || Number(ordinal) < 1 || Number(ordinal) > 64))
      || !status || startedAtMs === undefined) return;
    const key = callId ? `call:${callId}` : `thread:${threadId}`;
    const previous = latest.get(key);
    const earliest = Math.min(previous?.item.startedAtMs ?? startedAtMs, startedAtMs);
    const prompt = string(source.agent_description) ?? previous?.item.prompt;
    const path = string(source.agent_path);
    const current = authority?.rootThreadId === rootThreadId && source.agent_binding_nonce === authority?.bindingNonce && source.agent_runtime_epoch === authority?.epoch;
    const readable = prompt ?? string(source.agent_type) ?? path;
    const effectiveStatus = status === "started" || status === "running" ? (current ? status : "unknown") : status;
    const recentSteps = extractRecentSteps(source.agent_actions, source.background_recent_steps) ?? previous?.item.recentSteps;
    const progress = string(source.background_progress) ?? (recentSteps?.length ? recentSteps[recentSteps.length - 1] : undefined) ?? previous?.item.progress;
    const canStop = (effectiveStatus === "running" || effectiveStatus === "started")
      && current
      && source.background_can_stop === true
      && source.background_stopping !== true
      && source.background_stop_unconfirmed !== true
      && Boolean(nativeTaskId && runToken && handleGeneration);
    const completedAtMs = typeof source.background_completed_at_ms === "number" && Number.isFinite(source.background_completed_at_ms)
      ? source.background_completed_at_ms
      : undefined;
    latest.set(key, {
      order,
      item: {
        id: runToken ? `agent:${threadId}:${runToken}` : `agent:${threadId}`,
        runKey: runToken ? `${rootThreadId}:agent:${runToken}` : `${rootThreadId}:agent:${threadId}:${earliest}`,
        kind: "agent",
        name: readable ? shortName(undefined, readable) : SUBAGENT_NAME,
        rawId: nativeTaskId ?? threadId,
        threadId,
        transcriptThreadId,
        startedAtMs: earliest,
        ...(completedAtMs !== undefined ? { completedAtMs } : {}),
        elapsed: current && (effectiveStatus === "running" || effectiveStatus === "started") ? backgroundWorkElapsed(nowMs - earliest) : "",
        prompt,
        model: string(source.agent_model),
        effort: string(source.agent_reasoning_effort),
        status: effectiveStatus,
        ...(progress ? { progress } : {}),
        ...(recentSteps ? { recentSteps } : {}),
        canStop,
        ...(canStop && nativeTaskId ? { nativeStopTaskId: nativeTaskId } : {}),
        ...(runToken ? { nativeRunToken: runToken } : {}),
        ...(handleGeneration !== undefined ? { nativeHandleGeneration: handleGeneration } : {}),
        ...(source.background_stopping === true && (effectiveStatus === "running" || effectiveStatus === "started") ? { stopping: true } : {}),
        ...(source.background_stop_unconfirmed === true ? { stopUnconfirmed: true } : {}),
        sourceItemId: string(source.background_tool_use_id) ?? message.id,
      },
    });
  });
  return [...latest.values()]
    .sort((a, b) => a.order - b.order)
    .map(({ item }) => item)
    .filter((item) => isRunningWork(item) || item.status === "unknown");
}

export function composerBackgroundWorkItems(
  messages: readonly NormalizedChatMessage[],
  terminals: readonly BackgroundProcessEntry[],
  nowMs: number,
  options: { subagentsVisible?: boolean; rootThreadId?: string; authority?: ChildTranscriptAuthority } = {},
): ComposerBackgroundWorkItem[] {
  const { subagentsVisible = false, rootThreadId } = options;
  const native = rootThreadId
    ? nativeBackgroundTasks(messages, rootThreadId, nowMs, options.authority)
    : { active: [] as ComposerBackgroundWorkItem[], terminalIds: new Set<string>(), allByTaskId: new Map<string, ComposerBackgroundWorkItem>() };
  const nativeShells = native.active.filter((item) => item.kind !== "agent");
  const nativeAgents = native.active.filter((item) => item.kind === "agent");
  const claimedNativeShells = new Set<number>();

  const groups = terminals.length > 0 ? groupBackgroundProcesses(terminals) : [];
  const messagesById = groups.length > 0 ? new Map(messages.map((message) => [message.id, message])) : null;
  const terminalItems: ComposerBackgroundWorkItem[] = [];
  for (const group of groups) {
    const terminal = group.primary;
    const isSyntheticOs = isObservedProcess(terminal.processId);
    if (isSyntheticOs && nativeShells.length > 0) {
      const normalizedTerminalCmd = normalizeComparableCommand(terminal.command);
      const matchIndex = nativeShells.findIndex((item, index) => (
        !claimedNativeShells.has(index)
        && isRunningWork(item)
        && normalizedTerminalCmd !== null
        && normalizeComparableCommand(item.command) === normalizedTerminalCmd
      ));
      if (matchIndex >= 0) {
        claimedNativeShells.add(matchIndex);
        const existing = nativeShells[matchIndex];
        nativeShells[matchIndex] = {
          ...existing,
          osPid: terminal.osPid,
          processes: group.members,
          helperCount: group.helperCount,
          memberProcessIds: group.processIds,
          memberItemIds: group.itemIds,
        };
        continue;
      }
    }
    const sourceMessage = group.itemIds
      .map((itemId) => messagesById?.get(itemId))
      .find((message) => message && (!message.sourceSessionId || message.sourceSessionId === terminal.threadId));
    const startedAtMs = timestampMs(sourceMessage?.timestamp);
    terminalItems.push({
      id: `terminal:${terminal.threadId}:${terminal.processId}`,
      runKey: `${terminal.threadId}:terminal:${terminal.processId}`,
      kind: "terminal",
      name: backgroundCommandName(terminal.command),
      threadId: terminal.threadId,
      startedAtMs,
      elapsed: startedAtMs === undefined ? "" : backgroundWorkElapsed(nowMs - startedAtMs),
      command: terminal.command,
      outputTail: messageOutput(sourceMessage),
      processId: terminal.processId,
      sourceItemId: sourceMessage?.id ?? (isSyntheticOs ? undefined : terminal.itemId),
      status: "running",
      canStop: true,
      cwd: terminal.cwd,
      osPid: terminal.osPid,
      processes: group.members,
      helperCount: group.helperCount,
      memberProcessIds: group.processIds,
      memberItemIds: group.itemIds,
    });
  }

  const agents = subagentsVisible && rootThreadId ? agentWork(messages, rootThreadId, nowMs, options.authority) : [];
  const agentKeys = new Set(agents.flatMap((item) => [item.threadId, ...(item.rawId ? [item.rawId] : [])]));
  const extraNativeAgents = subagentsVisible
    ? nativeAgents.filter((item) => !agentKeys.has(item.threadId) && (!item.rawId || !agentKeys.has(item.rawId)))
    : [];

  return [...terminalItems, ...nativeShells, ...agents, ...extraNativeAgents]
    .sort((a, b) => (a.startedAtMs ?? Infinity) - (b.startedAtMs ?? Infinity));
}

export function isRunningWork(item: ComposerBackgroundWorkItem): boolean {
  return item.status === "running" || item.status === "started";
}

export function composerBackgroundWorkBubble(items: readonly ComposerBackgroundWorkItem[]): ComposerBackgroundWorkBubble | null {
  const unmatched = items.filter((item) => item.unmatched);
  const running = items.filter((item) => isRunningWork(item) && !item.unmatched);
  const unknown = items.filter((item) => item.status === "unknown");
  const commandCount = running.filter((item) => item.kind === "terminal" || item.kind === "shell").length;
  const subagentCount = running.filter((item) => item.kind === "agent").length;
  const count = running.length;
  const unknownCount = unknown.length;
  if (count === 0 && unknownCount === 0) return null;
  return {
    count,
    commandCount,
    subagentCount,
    unknownCount,
    unknownCommandCount: unknown.filter((item) => item.kind === "terminal" || item.kind === "shell").length,
    unknownOnly: count === 0 && unknownCount > 0,
    items: [...running, ...unknown, ...unmatched],
  };
}

/**
 * While the provider reports its own running commands, processes the host observes belong to them. They join the
 * command they match, or the only one running; with several and no match they are listed as unmatched.
 */
function foldObservedProcesses(items: ComposerBackgroundWorkItem[]): ComposerBackgroundWorkItem[] {
  const isObserved = (item: ComposerBackgroundWorkItem) =>
    item.kind === "terminal" && item.processId !== undefined && isObservedProcess(item.processId);
  const commands = items.filter((item) => item.kind === "shell" && isRunningWork(item));
  if (commands.length === 0 || !items.some(isObserved)) return items;
  const folded = new Map(commands.map((item) => [item.id, item]));
  const unmatched: ComposerBackgroundWorkItem[] = [];
  for (const observed of items.filter(isObserved)) {
    const text = normalizeComparableCommand(observed.command);
    const open = [...folded.values()];
    const owner = open.find((item) => !item.processes && text !== null && normalizeComparableCommand(item.command) === text)
      ?? (open.length === 1 ? open[0] : undefined);
    if (!owner) {
      unmatched.push({ ...observed, unmatched: true });
      continue;
    }
    const held = owner.processes ?? [];
    const processes = [...held, ...(observed.processes ?? []).map((member) => held.length ? { ...member, role: "helper" as const } : member)];
    folded.set(owner.id, {
      ...owner,
      osPid: owner.osPid ?? observed.osPid,
      processes,
      helperCount: Math.max(0, processes.length - 1),
      memberProcessIds: [...(owner.memberProcessIds ?? []), ...(observed.memberProcessIds ?? [])],
      memberItemIds: [...(owner.memberItemIds ?? []), ...(observed.memberItemIds ?? [])],
    });
  }
  return [...items.filter((item) => !isObserved(item)).map((item) => folded.get(item.id) ?? item), ...unmatched];
}

function numberUnnamedSubagents(items: ComposerBackgroundWorkItem[]): ComposerBackgroundWorkItem[] {
  let ordinal = 0;
  return items.map((item) => item.kind === "agent" && item.name === SUBAGENT_NAME ? { ...item, ordinal: ++ordinal } : item);
}

function unwrapToolEvents(event: ToolEvent): ToolEvent[] {
  if (event.stream?.members.length) return event.stream.members.flatMap(unwrapToolEvents);
  if (event.commandBatch?.length) return event.commandBatch.flatMap(unwrapToolEvents);
  if (event.toolRun?.members.length) return event.toolRun.members.flatMap(unwrapToolEvents);
  return [event];
}

function providerBackgroundCommands(messages: readonly NormalizedChatMessage[], rootThreadId: string, ids: ReadonlySet<string>): Map<string, string> {
  const results = messages.filter(message => message.sourceSessionId === rootThreadId
    && message.toolBackgroundTaskId && ids.has(message.toolBackgroundTaskId));
  if (!results.length) return new Map();
  const sourceIds = new Set(results.flatMap(message => message.toolCallSourceId ? [message.toolCallSourceId] : []));
  const toolIds = new Set(results.flatMap(message => message.toolId ? [message.toolId] : []));
  const outcomes = new Set(results);
  const relevant = messages.filter(message => message.sourceSessionId === rootThreadId && (outcomes.has(message)
    || message.type === "tool_call" && message.toolKind === "command"
      && (message.toolCallSourceId && sourceIds.has(message.toolCallSourceId) || message.toolId && toolIds.has(message.toolId))));
  const commands = new Map<string, string>();
  for (const item of reduceToolEvents(relevant)) {
    if (item.kind !== "tool") continue;
    for (const event of unwrapToolEvents(item.event)) {
      if (event.kind !== "command" || !event.backgroundTaskId) continue;
      const command = toolCommand(event).command.trim();
      if (command) commands.set(event.backgroundTaskId, command);
    }
  }
  const callsByToolId = new Map<string, NormalizedChatMessage[]>();
  for (const message of relevant) {
    if (message.type !== "tool_call" || message.toolKind !== "command" || !message.toolId) continue;
    const list = callsByToolId.get(message.toolId);
    if (list) list.push(message);
    else callsByToolId.set(message.toolId, [message]);
  }
  for (const result of results) {
    const taskId = result.toolBackgroundTaskId;
    if (!taskId || commands.has(taskId) || !result.toolId) continue;
    const matches = callsByToolId.get(result.toolId);
    if (matches?.length !== 1) continue;
    const event = materializeToolEvent(matches[0]);
    const command = event ? toolCommand(event).command.trim() : "";
    if (command) commands.set(taskId, command);
  }
  return commands;
}

export function withProviderBackgroundWork(
  items: ComposerBackgroundWorkItem[],
  roster: ExtendedProviderBackgroundRoster | undefined,
  rootThreadId?: string,
  messages: readonly NormalizedChatMessage[] = [],
): ComposerBackgroundWorkItem[] {
  if (!rootThreadId || !roster) return numberUnnamedSubagents(foldObservedProcesses(items));
  const { running, unknown = {}, kinds = {}, tool_use_ids: toolUseIds = {} } = roster;
  const shellIds = new Set([...Object.keys(running), ...Object.keys(unknown)].filter(id => kinds[id] === "shell"));
  const commands = shellIds.size ? providerBackgroundCommands(messages, rootThreadId, shellIds) : new Map<string, string>();
  const known = new Set(items.flatMap(item => [
    ...(item.memberProcessIds ?? []),
    ...(item.memberItemIds ?? []),
    ...(item.nativeStopTaskId ? [item.nativeStopTaskId] : []),
    ...(item.transcriptThreadId ? [item.transcriptThreadId] : []),
    item.processId ?? item.rawId ?? item.threadId,
  ]));
  // Prevent stale JSONL roster entries from reviving tasks already marked terminal on the live SDK stream.
  const liveTerminalIds = new Set<string>();
  for (const message of messages) {
    if (message.type !== "custom" || message.toolName !== "background_task") continue;
    if (message.sourceSessionId && message.sourceSessionId !== rootThreadId) continue;
    const source = record(message.toolInput);
    const id = string(source?.background_task_id);
    const agentId = string(source?.background_agent_id);
    const st = normalizeWorkStatus(string(source?.background_status));
    if (!id || !st) continue;
    if (st === "completed" || st === "failed" || st === "stopped") {
      liveTerminalIds.add(id);
      if (agentId) liveTerminalIds.add(agentId);
    } else if (st === "running" || st === "started") {
      liveTerminalIds.delete(id);
      if (agentId) liveTerminalIds.delete(agentId);
    }
  }
  return numberUnnamedSubagents(foldObservedProcesses([...items, ...[
    ...Object.entries(running).map(([id, label]) => ({id, label: label.trim(), status: "running"})),
    ...Object.entries(unknown).map(([id, label]) => ({id, label: label.trim(), status: "unknown"})),
  ].filter(({id}) => !known.has(id) && !liveTerminalIds.has(id)).map(({id, label, status}): ComposerBackgroundWorkItem => {
    const kind = kinds[id] === "shell" ? "shell" : kinds[id] === "subagent" ? "agent" : "unknown";
    const command = kind === "shell" ? (commands.get(id) || (label || undefined)) : undefined;
    const name = kind === "shell"
      ? (command ? backgroundCommandName(command) : BACKGROUND_PROCESS_NAME)
      : kind === "agent"
        ? (label || SUBAGENT_NAME)
        : (label || BACKGROUND_TASK_NAME);
    const sourceItemId = toolUseIds[id];
    return {
      id: `provider:${rootThreadId}:${id}`,
      runKey: `${rootThreadId}:provider:${id}`,
      kind,
      rawId: id,
      name,
      command,
      threadId: id,
      elapsed: "",
      status,
      ...(sourceItemId ? { sourceItemId } : {}),
      prompt: kind === "shell" ? undefined : (label || undefined),
    };
  })]));
}

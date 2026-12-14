import { randomBytes } from "node:crypto";
import { RPC_ERROR, makeRpcNotification, redactText } from "./protocol.mjs";

const TASK_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const RUN_TOKEN_RE = /^[A-Za-z0-9_-]{8,160}$/;
const HOST_INSTANCE_NONCE = randomBytes(8).toString("hex");
let globalRunSeq = 0;

const MAX_TASKS = 64;
const MAX_REMEMBERED_TOOLS = 128;
const MAX_RECENT_STEPS = 12;
const MAX_LABEL_CHARS = 256;
const MAX_PROGRESS_CHARS = 240;
const MAX_SUMMARY_CHARS = 2048;
const MAX_OUTPUT_PREVIEW_BYTES = 32 * 1024;

function validId(value) {
  return typeof value === "string" && TASK_ID_RE.test(value.trim()) ? value.trim() : null;
}

function validRunToken(value) {
  return typeof value === "string" && RUN_TOKEN_RE.test(value.trim()) ? value.trim() : null;
}

function mintRunToken(generation) {
  globalRunSeq += 1;
  return `bg_${HOST_INSTANCE_NONCE}_${generation}_${globalRunSeq}`;
}

const AUTH_HEADER_SECRET_RE = /\b(authorization\s*[:=]\s*(?:bearer|basic|token|digest)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)/gi;
const KEY_VALUE_SECRET_RE = /("?[A-Za-z0-9_.-]*(?:token|secret|api[_-]?key|apikey|password|passwd|authorization|credential|cookie|session[_-]?key)"?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)/gi;
const CLI_FLAG_SECRET_RE = /(--(?:[a-z0-9-]*-)?(?:token|secret|api-key|apikey|password|passwd|auth)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>]+)/gi;
const STANDALONE_SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

function redactBackgroundText(value, secrets = []) {
  let out = redactText(value, secrets);
  out = out.replace(AUTH_HEADER_SECRET_RE, "$1<redacted>");
  out = out.replace(KEY_VALUE_SECRET_RE, "$1<redacted>");
  out = out.replace(CLI_FLAG_SECRET_RE, "$1<redacted>");
  out = out.replace(STANDALONE_SECRET_RE, "<redacted>");
  return out;
}

function boundedText(value, secrets, limit) {
  if (typeof value !== "string") return undefined;
  const trimmed = redactBackgroundText(value, secrets).trim();
  if (!trimmed) return undefined;
  return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed;
}

function boundedTailUtf8(text, secrets, maxBytes = MAX_OUTPUT_PREVIEW_BYTES) {
  if (typeof text !== "string") return "";
  // Redact before slicing so secrets straddling the tail boundary cannot leak partially.
  const redacted = redactBackgroundText(text, secrets);
  if (Buffer.byteLength(redacted, "utf8") <= maxBytes) return redacted;
  let slice = redacted.slice(-maxBytes);
  while (Buffer.byteLength(slice, "utf8") > maxBytes && slice.length > 0) {
    slice = slice.slice(Math.max(1, Math.floor(slice.length / 8)));
  }
  return slice;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function normalizeTerminalTaskStatus(status) {
  const s = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (s === "completed" || s === "finished" || s === "done") return "completed";
  if (s === "stopped" || s === "killed" || s === "cancelled" || s === "canceled") return "stopped";
  if (s === "failed" || s === "error") return "failed";
  return null;
}

export function classifySdkTaskKind(taskType, { hasAgentId = false, toolKind = null } = {}) {
  const normalized = typeof taskType === "string" ? taskType.trim().toLowerCase() : "";
  if (
    normalized === "local_bash"
    || normalized === "bash"
    || normalized === "shell"
    || normalized === "command"
    || normalized === "monitor"
  ) {
    return "shell";
  }
  if (
    normalized === "local_agent"
    || normalized === "remote_agent"
    || normalized === "in_process_teammate"
    || normalized === "subagent"
    || normalized === "agent"
  ) {
    return "subagent";
  }
  if (!normalized && hasAgentId) return "subagent";
  if (toolKind === "shell" || toolKind === "subagent") return toolKind;
  return "unknown";
}

function validShellOutputPath(rawPath, sessionId, taskId) {
  if (typeof rawPath !== "string" || typeof sessionId !== "string" || !taskId) return undefined;
  const parts = rawPath.split(/[\\/]/).slice(-5);
  const [root, key, owner, directory, filename] = parts;
  return /^claude(?:-[0-9]+)?$/.test(root ?? "")
    && Boolean(key)
    && owner === sessionId
    && directory === "tasks"
    && filename === `${taskId}.output`
    ? rawPath
    : undefined;
}

function extractShellOutputPathFromText(content, sessionId, taskId) {
  if (typeof content !== "string" || !sessionId || !taskId) return undefined;
  const prefix = `Command running in background with ID: ${taskId}. Output is being written to: `;
  if (!content.startsWith(prefix)) return undefined;
  const end = content.indexOf(". You will be notified", prefix.length);
  if (end < 0) return undefined;
  return validShellOutputPath(content.slice(prefix.length, end), sessionId, taskId);
}

export function createBackgroundTaskLedger() {
  return {
    tasks: new Map(),
    liveMembership: new Set(),
    hasMembershipSnapshot: false,
    toolCalls: new Map(),
    toolUseByTaskId: new Map(),
    handleGeneration: 0,
  };
}

function enforceBoundedMap(map, limit) {
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function recordObservedToolCall(session, toolUseId, toolName, input) {
  const ledger = session?.backgroundTasks;
  const id = validId(toolUseId);
  if (!ledger || !id || typeof toolName !== "string") return;
  const trimmedName = toolName.trim();
  const lower = trimmedName.toLowerCase();
  const obj = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  let kind = null;
  let command;
  let description;
  if (lower === "bash" || lower === "shell" || lower === "exec" || lower === "powershell" || lower === "pwsh" || lower === "monitor") {
    kind = "shell";
    command = typeof obj.command === "string" && obj.command.trim() ? obj.command.trim().slice(0, 1024) : undefined;
    description = typeof obj.description === "string" && obj.description.trim() ? obj.description.trim().slice(0, MAX_LABEL_CHARS) : undefined;
  } else if (trimmedName === "Agent" || trimmedName === "Task") {
    kind = "subagent";
    description = typeof obj.description === "string" && obj.description.trim()
      ? obj.description.trim().slice(0, MAX_LABEL_CHARS)
      : undefined;
  } else {
    return;
  }
  ledger.toolCalls.set(id, {
    toolUseId: id,
    toolName: trimmedName,
    kind,
    command,
    description,
    model: typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : undefined,
    runInBackground: obj.run_in_background === true,
  });
  enforceBoundedMap(ledger.toolCalls, MAX_REMEMBERED_TOOLS);
}

function projectTask(task, currentGeneration) {
  const isLiveOnCurrentHandle = task.status === "running"
    && task.isBackgrounded === true
    && task.handleGeneration === currentGeneration
    && currentGeneration > 0
    && Boolean(task.nativeTaskId)
    && Boolean(task.runToken);
  return {
    taskId: task.taskId,
    ...(task.nativeTaskId ? { nativeTaskId: task.nativeTaskId } : {}),
    ...(task.runToken ? { runToken: task.runToken } : {}),
    ...(task.agentId ? { agentId: task.agentId } : {}),
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
    kind: task.kind,
    status: task.status,
    isBackgrounded: task.isBackgrounded === true,
    canStop: isLiveOnCurrentHandle && !task.stopping && !task.stopUnconfirmed,
    stopping: task.stopping === true && task.status === "running",
    ...(task.stopUnconfirmed && task.status === "running" ? { stopUnconfirmed: true } : {}),
    ...(task.label ? { label: task.label } : {}),
    ...(task.command ? { command: task.command } : {}),
    ...(task.description ? { description: task.description } : {}),
    ...(task.progress ? { progress: task.progress } : {}),
    ...(task.summary ? { summary: task.summary } : {}),
    ...(task.model ? { model: task.model } : {}),
    ...(typeof task.exitCode === "number" ? { exitCode: task.exitCode } : {}),
    ...(typeof task.startedAtMs === "number" ? { startedAtMs: task.startedAtMs } : {}),
    ...(typeof task.completedAtMs === "number" ? { completedAtMs: task.completedAtMs } : {}),
    ...(task.outputPath ? { outputPath: task.outputPath } : {}),
    ...(task.outputTail !== undefined ? { outputTail: task.outputTail } : {}),
    ...(typeof task.outputSeq === "number" && task.outputSeq > 0 ? { outputSeq: task.outputSeq } : {}),
    ...(task.recentSteps?.length ? { recentSteps: [...task.recentSteps] } : {}),
    handleGeneration: task.handleGeneration,
  };
}

function emitTaskUpdated(emit, threadId, turnId, task, currentGeneration) {
  if (!threadId || !task) return;
  emit(makeRpcNotification("background/taskUpdated", {
    threadId,
    ...(turnId ? { turnId } : {}),
    task: projectTask(task, currentGeneration),
  }));
}

function emitSubagentIfApplicable(emit, session, threadId, turnId, task) {
  if (!session || task.kind !== "subagent") return;
  const childId = task.agentId || task.taskId;
  if (!childId || childId === threadId) return;
  let child = session.knownChildren.get(childId);
  if (!child) {
    if (session.knownChildren.size >= MAX_TASKS) return;
    child = {
      agentId: childId,
      parentThreadId: threadId,
      ordinal: ++session.childOrdinal,
      description: task.description || task.label || "",
      model: task.model,
    };
    session.knownChildren.set(childId, child);
  } else {
    if (task.description && !child.description) child.description = task.description;
    if (task.model && !child.model) child.model = task.model;
  }
  const currentGen = session.backgroundTasks?.handleGeneration ?? 0;
  const isLiveOnCurrentHandle = task.status === "running"
    && task.isBackgrounded === true
    && task.handleGeneration === currentGen
    && currentGen > 0
    && Boolean(task.nativeTaskId)
    && Boolean(task.runToken);
  emit(makeRpcNotification("subagent/updated", {
    threadId,
    ...(turnId ? { turnId } : {}),
    agentId: child.agentId,
    parentThreadId: child.parentThreadId,
    ordinal: child.ordinal,
    state: task.status,
    ...(task.nativeTaskId ? { taskId: task.nativeTaskId } : {}),
    ...(task.runToken ? { runToken: task.runToken } : {}),
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
    isBackgrounded: task.isBackgrounded === true,
    canStop: isLiveOnCurrentHandle && !task.stopping && !task.stopUnconfirmed,
    stopping: task.stopping === true && task.status === "running",
    ...(task.stopUnconfirmed && task.status === "running" ? { stopUnconfirmed: true } : {}),
    ...(child.description ? { description: child.description } : {}),
    ...(child.model ? { model: child.model } : {}),
    ...(task.progress ? { progress: task.progress } : {}),
    ...(task.summary ? { summary: task.summary } : {}),
    ...(typeof task.startedAtMs === "number" ? { startedAtMs: task.startedAtMs } : {}),
    ...(typeof task.completedAtMs === "number" ? { completedAtMs: task.completedAtMs } : {}),
    ...(task.recentSteps?.length ? { recentSteps: [...task.recentSteps] } : {}),
    handleGeneration: task.handleGeneration,
  }));
}

function emitFullSnapshot(emit, session, threadId, turnId, reason) {
  const ledger = session?.backgroundTasks;
  if (!ledger || !threadId) return;
  const tasks = [];
  for (const task of ledger.tasks.values()) {
    if (!task.isBackgrounded && !isTerminal(task.status)) continue;
    tasks.push(projectTask(task, ledger.handleGeneration));
  }
  emit(makeRpcNotification("background/tasksChanged", {
    threadId,
    ...(turnId ? { turnId } : {}),
    reason,
    handleGeneration: ledger.handleGeneration,
    tasks,
  }));
}

/** Work that outlived the conversation belongs to the new thread's list. */
export function emitReplacedSessionTasks(emit, session) {
  if (hasLiveBackgroundTasks(session)) emitFullSnapshot(emit, session, session.sessionId, null, "session_replaced");
}

function appendRecentStep(task, stepText) {
  if (!stepText) return;
  task.recentSteps ??= [];
  if (task.recentSteps[task.recentSteps.length - 1] === stepText) return;
  task.recentSteps.push(stepText);
  if (task.recentSteps.length > MAX_RECENT_STEPS) {
    task.recentSteps.splice(0, task.recentSteps.length - MAX_RECENT_STEPS);
  }
}

export function syncBackgroundHandleGeneration(session, generation, emit, threadId, reason = "process_changed") {
  const ledger = session?.backgroundTasks;
  if (!ledger || !generation) return;
  if (ledger.handleGeneration === generation) return;
  const hadLive = [...ledger.tasks.values()].some((task) => task.status === "running" && task.isBackgrounded);
  if (ledger.handleGeneration !== 0) {
    for (const task of ledger.tasks.values()) {
      if (task.status === "running") {
        task.status = "unknown";
        task.stopping = false;
        task.stopUnconfirmed = false;
      }
    }
    ledger.liveMembership.clear();
    ledger.hasMembershipSnapshot = false;
  }
  ledger.handleGeneration = generation;
  if (hadLive && emit && threadId) {
    emitFullSnapshot(emit, session, threadId, null, reason);
  }
}

export function invalidateSessionBackgroundTasks(session, emit, threadId, reason = "session_boundary") {
  const ledger = session?.backgroundTasks;
  if (!ledger) return;
  let changed = false;
  for (const task of ledger.tasks.values()) {
    if (task.status === "running") {
      task.status = "unknown";
      task.stopping = false;
      task.stopUnconfirmed = false;
      changed = true;
    }
  }
  ledger.liveMembership.clear();
  ledger.hasMembershipSnapshot = false;
  if (changed && emit && threadId) {
    emitFullSnapshot(emit, session, threadId, null, reason);
  }
}

/** Marks running work stopped by the owner: foreground work, or all of it. Returns the background count. */
export function settleStoppedTasks(session, emit, threadId, turnId, { includeBackground = false } = {}) {
  const ledger = session?.backgroundTasks;
  let ended = 0;
  for (const task of ledger?.tasks.values() ?? []) {
    if (task.status !== "running" || (task.isBackgrounded && !includeBackground)) continue;
    if (task.isBackgrounded) ended += 1;
    task.status = "stopped";
    task.stopping = false;
    task.stopUnconfirmed = false;
    task.completedAtMs = Date.now();
    ledger.liveMembership.delete(task.taskId);
    emitTaskUpdated(emit, threadId, turnId, task, ledger.handleGeneration);
    emitSubagentIfApplicable(emit, session, threadId, turnId, task);
  }
  return ended;
}

export function hasLiveBackgroundTasks(session) {
  const ledger = session?.backgroundTasks;
  if (!ledger || ledger.handleGeneration <= 0) return false;
  for (const task of ledger.tasks.values()) {
    if (task.status === "running" && task.isBackgrounded && task.handleGeneration === ledger.handleGeneration) {
      return true;
    }
  }
  return false;
}

function isTerminal(status) {
  return status === "completed" || status === "failed" || status === "stopped";
}

function createTaskRecord({ taskId, nativeTaskId, agentId, toolUseId, kind, generation }) {
  return {
    taskId,
    nativeTaskId: nativeTaskId || null,
    runToken: mintRunToken(generation),
    agentId: agentId || null,
    toolUseId: toolUseId || null,
    runId: null,
    kind,
    status: "running",
    isBackgrounded: false,
    stopping: false,
    stopUnconfirmed: false,
    label: undefined,
    command: undefined,
    description: undefined,
    progress: undefined,
    summary: undefined,
    model: undefined,
    exitCode: undefined,
    startedAtMs: undefined,
    completedAtMs: undefined,
    outputPath: undefined,
    outputTail: undefined,
    outputSeq: 0,
    recentSteps: [],
    handleGeneration: generation,
  };
}

function replaceTaskRecord(ledger, params) {
  const fresh = createTaskRecord(params);
  ledger.tasks.set(params.taskId, fresh);
  return fresh;
}

function resolveOrCreateTask(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation, replaceOnNewGeneration = false }) {
  let existing = ledger.tasks.get(taskId);
  if (!existing && agentId) {
    for (const candidate of ledger.tasks.values()) {
      if (candidate.agentId === agentId) {
        existing = candidate;
        break;
      }
    }
  }
  if (!existing && toolUseId) {
    for (const candidate of ledger.tasks.values()) {
      if (candidate.toolUseId === toolUseId && !isTerminal(candidate.status)) {
        existing = candidate;
        break;
      }
    }
  }
  if (existing) {
    if (replaceOnNewGeneration && generation > 0 && existing.handleGeneration !== generation) {
      if (existing.taskId !== taskId) ledger.tasks.delete(existing.taskId);
      return replaceTaskRecord(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation });
    }
    if (nativeTaskId && !existing.nativeTaskId) existing.nativeTaskId = nativeTaskId;
    if (agentId && !existing.agentId) existing.agentId = agentId;
    if (toolUseId && !existing.toolUseId) existing.toolUseId = toolUseId;
    if (kind !== "unknown" && existing.kind === "unknown") existing.kind = kind;
    return existing;
  }
  if (ledger.tasks.size >= MAX_TASKS) {
    for (const [key, candidate] of ledger.tasks.entries()) {
      if (isTerminal(candidate.status) || candidate.status === "unknown") {
        ledger.tasks.delete(key);
        break;
      }
    }
    if (ledger.tasks.size >= MAX_TASKS) return null;
  }
  return replaceTaskRecord(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation });
}

export function handleSdkTaskMessage(ctx, threadId, turnId, msg, handleGeneration = 0) {
  const { emit, session, secrets = [] } = ctx;
  const ledger = session?.backgroundTasks;
  if (!ledger || !threadId || !msg || typeof msg !== "object") return false;
  if (handleGeneration > 0 && ledger.handleGeneration === 0) {
    ledger.handleGeneration = handleGeneration;
  }
  const activeGen = handleGeneration > 0 ? handleGeneration : ledger.handleGeneration;
  const subtype = msg.type === "system" ? (typeof msg.subtype === "string" ? msg.subtype : "") : msg.type;

  if (subtype === "background_tasks_changed") {
    const rawList = Array.isArray(msg.tasks)
      ? msg.tasks
      : Array.isArray(msg.background_tasks)
        ? msg.background_tasks
        : Array.isArray(msg.task_ids)
          ? msg.task_ids
          : null;
    if (!rawList) return true;
    const nextLive = new Set();
    const nowMs = Date.now();
    for (const entry of rawList) {
      const obj = typeof entry === "string" ? { task_id: entry } : (entry && typeof entry === "object" ? entry : null);
      if (!obj) continue;
      const nativeTaskId = validId(obj.task_id ?? obj.id);
      const agentId = validId(obj.agent_id ?? obj.subagent_id);
      const taskId = nativeTaskId ?? agentId;
      if (!taskId || taskId === threadId) continue;
      const toolUseId = validId(obj.tool_use_id) ?? ledger.toolUseByTaskId.get(taskId) ?? null;
      const knownTool = toolUseId ? ledger.toolCalls.get(toolUseId) : null;
      const kind = classifySdkTaskKind(obj.task_type ?? obj.type ?? obj.kind, {
        hasAgentId: Boolean(agentId),
        toolKind: knownTool?.kind ?? null,
      });
      const terminalInSnapshot = normalizeTerminalTaskStatus(obj.status);
      const task = resolveOrCreateTask(ledger, {
        taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen,
        replaceOnNewGeneration: !terminalInSnapshot,
      });
      if (!task) continue;
      if (toolUseId) ledger.toolUseByTaskId.set(taskId, toolUseId);
      const command = boundedText(obj.command ?? knownTool?.command, secrets, 1024);
      const description = boundedText(obj.description ?? knownTool?.description, secrets, MAX_LABEL_CHARS);
      if (command && !task.command) task.command = command;
      if (description && !task.description) task.description = description;
      if (!task.label) task.label = kind === "shell" ? (description || command) : (description || command);
      const outputPath = kind === "shell"
        ? validShellOutputPath(obj.output_file ?? obj.output_path, threadId, taskId)
        : undefined;
      if (outputPath && !task.outputPath) task.outputPath = outputPath;
      const startedAt = parseTimestampMs(obj.started_at ?? obj.startedAt);
      if (startedAt && !task.startedAtMs) task.startedAtMs = startedAt;
      if (!task.startedAtMs) task.startedAtMs = nowMs;
      task.isBackgrounded = true;
      if (terminalInSnapshot) {
        if (!isTerminal(task.status)) {
          task.status = terminalInSnapshot;
          task.stopping = false;
          task.stopUnconfirmed = false;
          task.completedAtMs = nowMs;
        }
        continue;
      }
      // Do not revive a task that already received a terminal outcome edge for this same run.
      if (isTerminal(task.status)) continue;
      task.status = "running";
      task.handleGeneration = activeGen;
      nextLive.add(task.taskId);
    }

    // Replace rather than accumulate: any previously live task missing from membership is no longer running.
    // Empty/absent membership alone never proves success; mark outcome unknown unless a terminal edge arrived.
    // Preserve stopping and stopUnconfirmed internally so a membership drop + re-list of the same run cannot
    // duplicate an in-flight/pending stop or unblock an uncertain stop; projection hides them while unknown.
    for (const task of ledger.tasks.values()) {
      if (task.status === "running" && task.isBackgrounded && !nextLive.has(task.taskId)) {
        task.status = "unknown";
      }
    }
    ledger.liveMembership = nextLive;
    ledger.hasMembershipSnapshot = true;
    emitFullSnapshot(emit, session, threadId, turnId, "membership_snapshot");
    return true;
  }

  if (subtype === "task_started") {
    const nativeTaskId = validId(msg.task_id);
    const agentId = validId(msg.agent_id ?? msg.subagent_id);
    const taskId = nativeTaskId ?? agentId;
    if (!taskId || taskId === threadId) return true;
    const toolUseId = validId(msg.tool_use_id) ?? ledger.toolUseByTaskId.get(taskId) ?? null;
    if (toolUseId) {
      ledger.toolUseByTaskId.set(taskId, toolUseId);
      enforceBoundedMap(ledger.toolUseByTaskId, MAX_REMEMBERED_TOOLS);
    }
    const knownTool = toolUseId ? ledger.toolCalls.get(toolUseId) : null;
    const kind = classifySdkTaskKind(msg.task_type, {
      hasAgentId: Boolean(agentId),
      toolKind: knownTool?.kind ?? null,
    });
    const outputPath = kind === "shell"
      ? validShellOutputPath(msg.output_file ?? msg.output_path, threadId, taskId)
      : undefined;
    const explicitFlag = typeof msg.is_backgrounded === "boolean"
      ? msg.is_backgrounded
      : typeof msg.run_in_background === "boolean"
        ? msg.run_in_background
        : null;
    const isBackgrounded = explicitFlag !== null
      ? explicitFlag
      : knownTool
        ? knownTool.runInBackground === true || Boolean(outputPath)
        : (kind === "shell" || kind === "subagent");

    const existing = ledger.tasks.get(taskId);
    const nextRunId = validId(msg.run_id) ?? toolUseId;
    let task;
    if (existing) {
      if (isTerminal(existing.status)) {
        const sameRun = nextRunId !== null && (existing.runId === nextRunId || existing.toolUseId === nextRunId);
        if (sameRun && msg.reopen !== true) {
          return true;
        }
        // Always replace with a fresh object and runToken so stale closures cannot target the new run.
        task = replaceTaskRecord(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen });
      } else {
        const distinctRun = existing.status === "unknown"
          || (activeGen > 0 && existing.handleGeneration !== activeGen)
          || (nextRunId !== null && existing.runId !== null && nextRunId !== existing.runId)
          || (toolUseId !== null && existing.toolUseId !== null && toolUseId !== existing.toolUseId);
        task = distinctRun
          ? replaceTaskRecord(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen })
          : resolveOrCreateTask(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen });
      }
    } else {
      task = resolveOrCreateTask(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen });
    }
    if (!task) return true;
    task.handleGeneration = activeGen;
    task.runId = nextRunId ?? task.runId;
    task.isBackgrounded = task.isBackgrounded || isBackgrounded;
    const command = boundedText(msg.command ?? knownTool?.command, secrets, 1024);
    const description = boundedText(msg.description ?? knownTool?.description, secrets, MAX_LABEL_CHARS);
    if (command) task.command = command;
    if (description) task.description = description;
    task.label = description || command || task.label;
    if (typeof msg.model === "string" && msg.model.trim()) task.model = msg.model.trim();
    else if (knownTool?.model && !task.model) task.model = knownTool.model;
    if (outputPath) task.outputPath = outputPath;
    task.startedAtMs = parseTimestampMs(msg.started_at ?? msg.timestamp) ?? task.startedAtMs ?? Date.now();
    if (task.isBackgrounded) {
      ledger.liveMembership.add(task.taskId);
      emitTaskUpdated(emit, threadId, turnId, task, activeGen);
    }
    if (kind === "subagent") {
      emitSubagentIfApplicable(emit, session, threadId, turnId, task);
    }
    return true;
  }

  if (subtype === "task_updated") {
    const patch = msg.patch && typeof msg.patch === "object" && !Array.isArray(msg.patch) ? msg.patch : {};
    const nativeTaskId = validId(msg.task_id ?? patch.task_id);
    const agentId = validId(msg.agent_id ?? msg.subagent_id ?? patch.agent_id);
    const taskId = nativeTaskId ?? agentId;
    if (!taskId || taskId === threadId) return true;
    const toolUseId = validId(msg.tool_use_id ?? patch.tool_use_id) ?? ledger.toolUseByTaskId.get(taskId) ?? null;
    const knownTool = toolUseId ? ledger.toolCalls.get(toolUseId) : null;
    const kind = classifySdkTaskKind(patch.task_type ?? msg.task_type, {
      hasAgentId: Boolean(agentId),
      toolKind: knownTool?.kind ?? null,
    });
    const endStatus = normalizeTerminalTaskStatus(patch.status ?? msg.status);
    const existing = ledger.tasks.get(taskId);
    if (existing && isTerminal(existing.status) && !endStatus) {
      return true;
    }
    const task = resolveOrCreateTask(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen });
    if (!task) return true;
    const command = boundedText(patch.command ?? msg.command ?? knownTool?.command, secrets, 1024);
    const description = boundedText(patch.description ?? msg.description ?? knownTool?.description, secrets, MAX_LABEL_CHARS);
    if (command) task.command = command;
    if (description) task.description = description;
    if (description || command) task.label = description || command;
    const outputPath = task.kind === "shell"
      ? validShellOutputPath(patch.output_file ?? patch.output_path ?? msg.output_file ?? msg.output_path, threadId, taskId)
      : undefined;
    if (outputPath) task.outputPath = outputPath;
    if (patch.is_backgrounded === true || msg.is_backgrounded === true) {
      task.isBackgrounded = true;
      task.handleGeneration = activeGen;
      if (!task.startedAtMs) task.startedAtMs = parseTimestampMs(msg.timestamp) ?? Date.now();
      if (!isTerminal(task.status)) {
        task.status = "running";
        ledger.liveMembership.add(task.taskId);
      }
    }
    if (endStatus) {
      task.status = endStatus;
      task.stopping = false;
      task.stopUnconfirmed = false;
      task.completedAtMs = parseTimestampMs(msg.timestamp) ?? Date.now();
      ledger.liveMembership.delete(task.taskId);
      const summary = boundedText(patch.summary ?? patch.error ?? msg.summary, secrets, MAX_SUMMARY_CHARS);
      if (summary) task.summary = summary;
      if (typeof patch.exit_code === "number" && Number.isSafeInteger(patch.exit_code)) {
        task.exitCode = patch.exit_code;
      }
    }
    if (task.isBackgrounded || endStatus) {
      emitTaskUpdated(emit, threadId, turnId, task, activeGen);
    }
    if (task.kind === "subagent") {
      emitSubagentIfApplicable(emit, session, threadId, turnId, task);
    }
    return true;
  }

  if (subtype === "task_progress") {
    const nativeTaskId = validId(msg.task_id);
    const agentId = validId(msg.agent_id ?? msg.subagent_id);
    const taskId = nativeTaskId ?? agentId;
    if (!taskId || taskId === threadId) return true;
    const existing = ledger.tasks.get(taskId);
    // Late progress cannot revive terminal work or fabricate an unbackgrounded task.
    if (existing && isTerminal(existing.status)) return true;
    if (!existing) {
      if (msg.is_backgrounded === false) return true;
      const toolUseId = validId(msg.tool_use_id) ?? ledger.toolUseByTaskId.get(taskId) ?? null;
      const knownTool = toolUseId ? ledger.toolCalls.get(toolUseId) : null;
      const kind = classifySdkTaskKind(msg.task_type, {
        hasAgentId: Boolean(agentId),
        toolKind: knownTool?.kind ?? null,
      });
      if (kind !== "subagent" && msg.is_backgrounded !== true) return true;
      const created = resolveOrCreateTask(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen });
      if (!created) return true;
      created.isBackgrounded = msg.is_backgrounded === true || kind === "subagent";
      created.startedAtMs = Date.now();
    }
    const task = ledger.tasks.get(taskId);
    if (!task || isTerminal(task.status)) return true;
    const progressText = boundedText(msg.summary ?? msg.description ?? msg.last_tool_name, secrets, MAX_PROGRESS_CHARS);
    if (progressText) {
      task.progress = progressText;
      if (task.kind === "subagent") appendRecentStep(task, progressText);
    }
    if (task.isBackgrounded) {
      emitTaskUpdated(emit, threadId, turnId, task, activeGen);
    }
    if (task.kind === "subagent") {
      emitSubagentIfApplicable(emit, session, threadId, turnId, task);
    }
    return true;
  }

  if (subtype === "task_notification") {
    const nativeTaskId = validId(msg.task_id);
    const agentId = validId(msg.agent_id ?? msg.subagent_id);
    const taskId = nativeTaskId ?? agentId;
    if (!taskId || taskId === threadId) return true;
    const endStatus = normalizeTerminalTaskStatus(msg.status) ?? "completed";
    const toolUseId = validId(msg.tool_use_id) ?? ledger.toolUseByTaskId.get(taskId) ?? null;
    const knownTool = toolUseId ? ledger.toolCalls.get(toolUseId) : null;
    const kind = classifySdkTaskKind(msg.task_type, {
      hasAgentId: Boolean(agentId),
      toolKind: knownTool?.kind ?? null,
    });
    const task = resolveOrCreateTask(ledger, { taskId, nativeTaskId, agentId, toolUseId, kind, generation: activeGen });
    if (!task) return true;
    task.status = endStatus;
    task.stopping = false;
    task.stopUnconfirmed = false;
    task.completedAtMs = parseTimestampMs(msg.timestamp) ?? Date.now();
    ledger.liveMembership.delete(task.taskId);
    const summary = boundedText(msg.summary ?? msg.error, secrets, MAX_SUMMARY_CHARS);
    if (summary) task.summary = summary;
    if (typeof msg.exit_code === "number" && Number.isSafeInteger(msg.exit_code)) {
      task.exitCode = msg.exit_code;
    }
    const outputPath = task.kind === "shell"
      ? validShellOutputPath(msg.output_file ?? msg.output_path, threadId, taskId)
      : undefined;
    if (outputPath) task.outputPath = outputPath;
    if (task.isBackgrounded || task.kind === "shell") {
      emitTaskUpdated(emit, threadId, turnId, task, activeGen);
    }
    if (task.kind === "subagent") {
      emitSubagentIfApplicable(emit, session, threadId, turnId, task);
    }
    return true;
  }

  return false;
}

export function routeIdleSdkTaskMessage(ctx, session, idleThreadId, msg, idleGen) {
  if (msg?.type === "system" || msg?.type === "background_tasks_changed") {
    handleSdkTaskMessage(ctx, idleThreadId, null, msg, idleGen);
  }
}

export function reconcileToolResultBackgroundWork(ctx, threadId, turnId, toolUseId, block, toolUseResult, handleGeneration = 0) {
  const { emit, session, secrets = [] } = ctx;
  const ledger = session?.backgroundTasks;
  if (!ledger || !threadId || !toolUseResult || typeof toolUseResult !== "object") return null;
  const activeGen = handleGeneration > 0 ? handleGeneration : ledger.handleGeneration;
  const knownTool = toolUseId ? ledger.toolCalls.get(toolUseId) : null;

  const shellId = validId(toolUseResult.backgroundTaskId);
  if (shellId && shellId !== threadId) {
    const existingShell = ledger.tasks.get(shellId);
    const replaceShell = existingShell
      && ((activeGen > 0 && existingShell.handleGeneration !== activeGen)
        || (toolUseId && existingShell.toolUseId && existingShell.toolUseId !== toolUseId));
    const task = replaceShell
      ? replaceTaskRecord(ledger, {
        taskId: shellId,
        nativeTaskId: shellId,
        agentId: null,
        toolUseId,
        kind: "shell",
        generation: activeGen,
      })
      : resolveOrCreateTask(ledger, {
        taskId: shellId,
        nativeTaskId: shellId,
        agentId: null,
        toolUseId,
        kind: "shell",
        generation: activeGen,
      });
    if (task && task.status === "running") {
      task.isBackgrounded = true;
      task.handleGeneration = activeGen;
      if (toolUseId) ledger.toolUseByTaskId.set(shellId, toolUseId);
      const command = boundedText(toolUseResult.command ?? knownTool?.command, secrets, 1024);
      const description = boundedText(knownTool?.description, secrets, MAX_LABEL_CHARS);
      if (command) task.command = command;
      if (description) task.description = description;
      if (!task.label) task.label = description || command;
      const outPath = extractShellOutputPathFromText(block?.content, threadId, shellId);
      if (outPath) task.outputPath = outPath;
      if (!task.startedAtMs) task.startedAtMs = Date.now();
      ledger.liveMembership.add(task.taskId);
      emitTaskUpdated(emit, threadId, turnId, task, activeGen);
    }
    return shellId;
  }

  const stoppedId = validId(toolUseResult.task_id);
  if (stoppedId && toolUseResult.task_type === "local_bash" && block?.is_error !== true) {
    const task = ledger.tasks.get(stoppedId);
    if (task && !isTerminal(task.status) && (activeGen === 0 || task.handleGeneration === activeGen)) {
      task.status = "stopped";
      task.stopping = false;
      task.stopUnconfirmed = false;
      task.completedAtMs = Date.now();
      ledger.liveMembership.delete(task.taskId);
      emitTaskUpdated(emit, threadId, turnId, task, activeGen);
    }
    return null;
  }

  const agentId = validId(toolUseResult.agentId);
  if (agentId && agentId !== threadId) {
    const status = toolUseResult.status === "async_launched"
      ? "running"
      : normalizeTerminalTaskStatus(toolUseResult.status);
    if (status) {
      const existingAgent = ledger.tasks.get(agentId)
        ?? [...ledger.tasks.values()].find((candidate) => candidate.agentId === agentId);
      const replaceAgent = existingAgent
        && status === "running"
        && ((activeGen > 0 && existingAgent.handleGeneration !== activeGen)
          || (toolUseId && existingAgent.toolUseId && existingAgent.toolUseId !== toolUseId));
      const nativeTaskId = validId(toolUseResult.task_id);
      if (replaceAgent && existingAgent.taskId !== (nativeTaskId ?? agentId)) {
        ledger.tasks.delete(existingAgent.taskId);
      }
      const task = replaceAgent
        ? replaceTaskRecord(ledger, {
          taskId: nativeTaskId ?? agentId,
          nativeTaskId,
          agentId,
          toolUseId,
          kind: "subagent",
          generation: activeGen,
        })
        : resolveOrCreateTask(ledger, {
          taskId: nativeTaskId ?? agentId,
          nativeTaskId,
          agentId,
          toolUseId,
          kind: "subagent",
          generation: activeGen,
        });
      if (task) {
        let shouldEmit = false;
        if (status === "running" && task.status === "running") {
          task.isBackgrounded = true;
          task.handleGeneration = activeGen;
          if (!task.startedAtMs) task.startedAtMs = Date.now();
          ledger.liveMembership.add(task.taskId);
          shouldEmit = true;
        } else if (isTerminal(status) && !isTerminal(task.status)) {
          task.status = status;
          task.stopping = false;
          task.stopUnconfirmed = false;
          task.completedAtMs = Date.now();
          ledger.liveMembership.delete(task.taskId);
          shouldEmit = true;
        }
        if (shouldEmit) {
          const desc = boundedText(toolUseResult.description ?? knownTool?.description, secrets, MAX_LABEL_CHARS);
          if (desc && !task.description) task.description = desc;
          if (desc && !task.label) task.label = desc;
          emitTaskUpdated(emit, threadId, turnId, task, activeGen);
          emitSubagentIfApplicable(emit, session, threadId, turnId, task);
        }
      }
    }
  }
  return null;
}

function isAuthoritativeStopRefusal(error) {
  if (
    !(error instanceof Error)
    || !Object.hasOwn(error, "errorClass")
    || error.errorClass !== "control_request_failed"
  ) {
    return false;
  }
  if (Object.hasOwn(error, "telemetryMessage") && typeof error.telemetryMessage === "string") {
    return error.telemetryMessage === "Claude Code control request failed (stop_task)";
  }
  return true;
}

function assertBoundLiveAnchor(getState, anchor, taskId, task, runToken, stage, fail) {
  const now = getState();
  if (
    now.closed
    || !now.initialized
    || now.session !== anchor.sessionRef
    || now.session?.sessionId !== anchor.sessionId
  ) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, `Claude session superseded while ${stage}`);
  }
  if (
    !now.liveHandle
    || now.liveHandle.queryHandle !== anchor.queryHandle
    || now.liveHandle.generation !== anchor.generation
  ) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, `Claude live handle superseded while ${stage}`);
  }
  if (now.reusableQuery?.queryHandle === anchor.queryHandle && now.reusableQuery.isDead()) {
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, `Claude live handle closed while ${stage}`);
  }
  const current = now.session.backgroundTasks?.tasks.get(taskId);
  if (
    !current
    || current !== task
    || current.nativeTaskId !== taskId
    || current.runToken !== runToken
    || current.handleGeneration !== anchor.generation
  ) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, `Background task run changed while ${stage}`);
  }
  return now;
}

export async function executeLiveStopTask({
  params = {},
  getState,
  assertAuthority,
  onAuthorityLoss,
  onDeadReusable,
  emit,
  withTimeout,
  timeoutMs,
  fail,
}) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    fail(RPC_ERROR.INVALID_PARAMS, "Stop task parameters must be an object");
  }
  const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
  const taskId = validId(params.taskId);
  const runToken = validRunToken(params.runToken);
  const expectedGeneration = params.expectedGeneration;
  if (!threadId) fail(RPC_ERROR.INVALID_PARAMS, "Stop task requires threadId");
  if (!taskId) fail(RPC_ERROR.INVALID_PARAMS, "Stop task requires a valid native taskId");
  if (!runToken) fail(RPC_ERROR.INVALID_PARAMS, "Stop task requires an exact runToken");
  if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
    fail(RPC_ERROR.INVALID_PARAMS, "Stop task requires a positive expectedGeneration");
  }

  const initial = getState();
  if (initial.closed) fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime has closed");
  if (!initial.initialized) fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime is not initialized");
  if (!initial.session || initial.session.sessionId !== threadId) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "Stop task requires the exact bound Claude session");
  }
  const liveHandle = initial.liveHandle;
  if (!liveHandle || !liveHandle.queryHandle) {
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "No live Claude session handle is active");
  }
  if (liveHandle.generation !== expectedGeneration) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "Stop task targets a stale live handle generation");
  }
  if (typeof liveHandle.queryHandle.stopTask !== "function") {
    fail(RPC_ERROR.METHOD_NOT_FOUND, "Native task stop is not supported by this Claude SDK runtime");
  }

  const ledger = initial.session.backgroundTasks;
  const task = ledger?.tasks.get(taskId);
  if (!task || task.nativeTaskId !== taskId || task.runToken !== runToken) {
    fail(RPC_ERROR.INVALID_PARAMS, "Background task does not match an active native run");
  }
  if (!task.isBackgrounded) {
    fail(RPC_ERROR.INVALID_PARAMS, "Foreground tasks cannot be stopped via background task control");
  }
  if (isTerminal(task.status)) {
    fail(RPC_ERROR.INVALID_PARAMS, "Background task has already finished");
  }
  if (task.stopping || task.stopUnconfirmed) {
    fail(RPC_ERROR.INVALID_PARAMS, "Stop request for this background task is already pending or unconfirmed");
  }
  if (task.status !== "running" || task.handleGeneration !== liveHandle.generation) {
    fail(RPC_ERROR.INVALID_PARAMS, "Background task is stale or no longer active on the live handle");
  }

  const anchor = {
    sessionRef: initial.session,
    sessionId: threadId,
    queryHandle: liveHandle.queryHandle,
    generation: liveHandle.generation,
  };

  if (typeof assertAuthority === "function") {
    try {
      await assertAuthority({
        ...params,
        hostTurnOrigin: params.hostControlOrigin ?? params.hostTurnOrigin,
      });
    } catch (error) {
      if (typeof onAuthorityLoss === "function") await onAuthorityLoss(anchor);
      throw error;
    }
  }

  // Final synchronous identity and state verification immediately before side effect.
  assertBoundLiveAnchor(getState, anchor, taskId, task, runToken, "preparing stopTask", fail);
  if (!task.isBackgrounded) {
    fail(RPC_ERROR.INVALID_PARAMS, "Foreground tasks cannot be stopped via background task control");
  }
  if (isTerminal(task.status)) {
    fail(RPC_ERROR.INVALID_PARAMS, "Background task has already finished");
  }
  if (task.stopping || task.stopUnconfirmed) {
    fail(RPC_ERROR.INVALID_PARAMS, "Stop request for this background task is already pending or unconfirmed");
  }
  if (task.status !== "running") {
    fail(RPC_ERROR.INVALID_PARAMS, "Background task is no longer running");
  }

  task.stopping = true;
  task.stopUnconfirmed = false;
  emitTaskUpdated(emit, threadId, null, task, anchor.generation);
  if (task.kind === "subagent") {
    emitSubagentIfApplicable(emit, anchor.sessionRef, threadId, null, task);
  }

  try {
    await withTimeout(
      Promise.resolve(anchor.queryHandle.stopTask(taskId)),
      timeoutMs,
      "Query.stopTask",
    );
  } catch (error) {
    const now = getState();
    const deadReusable = now.reusableQuery?.queryHandle === anchor.queryHandle && now.reusableQuery.isDead();
    if (deadReusable) {
      onDeadReusable?.(anchor.queryHandle);
    }
    const stillBound = !now.closed
      && !deadReusable
      && now.session === anchor.sessionRef
      && now.session?.sessionId === anchor.sessionId
      && now.liveHandle?.queryHandle === anchor.queryHandle
      && now.liveHandle.generation === anchor.generation
      && now.session.backgroundTasks?.tasks.get(taskId) === task
      && task.nativeTaskId === taskId
      && task.runToken === runToken
      && task.handleGeneration === anchor.generation;
    const authoritativeRefusal = isAuthoritativeStopRefusal(error);
    if (stillBound && !isTerminal(task.status)) {
      task.stopping = false;
      task.stopUnconfirmed = !authoritativeRefusal;
      if (task.status === "running") {
        emitTaskUpdated(emit, threadId, null, task, anchor.generation);
        if (task.kind === "subagent") {
          emitSubagentIfApplicable(emit, anchor.sessionRef, threadId, null, task);
        }
      }
    }
    if (authoritativeRefusal) {
      const safeReason = stillBound && !isTerminal(task.status)
        ? boundedText(error.message, now.secrets ?? [], 160)
        : undefined;
      fail(
        RPC_ERROR.INTERNAL_ERROR,
        safeReason
          ? `Stop task request was refused by the live runtime: ${safeReason}`
          : "Stop task request was refused by the live runtime",
      );
    }
    const detail = error instanceof Error && /timed out/i.test(error.message)
      ? "Stop task request timed out; outcome is unconfirmed"
      : "Stop task request outcome is unconfirmed";
    fail(RPC_ERROR.INTERNAL_ERROR, detail);
  }

  assertBoundLiveAnchor(getState, anchor, taskId, task, runToken, "confirming stopTask", fail);
  const outcome = isTerminal(task.status) ? task.status : "pending";
  return { threadId, taskId, runToken, status: outcome, generation: anchor.generation };
}

export async function executeLiveTaskOutput({
  params = {},
  getState,
  assertAuthority,
  onAuthorityLoss,
  onDeadReusable,
  emit,
  withTimeout,
  timeoutMs,
  fail,
}) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    fail(RPC_ERROR.INVALID_PARAMS, "Task output parameters must be an object");
  }
  const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
  const taskId = validId(params.taskId);
  const runToken = validRunToken(params.runToken);
  const expectedGeneration = params.expectedGeneration;
  if (!threadId || !taskId) {
    fail(RPC_ERROR.INVALID_PARAMS, "Task output requires threadId and valid taskId");
  }
  if (!runToken) {
    fail(RPC_ERROR.INVALID_PARAMS, "Task output requires an exact runToken");
  }
  if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
    fail(RPC_ERROR.INVALID_PARAMS, "Task output requires a positive expectedGeneration");
  }
  const initial = getState();
  if (initial.closed || !initial.initialized || !initial.session || initial.session.sessionId !== threadId) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "Task output requires the exact bound Claude session");
  }
  const liveHandle = initial.liveHandle;
  if (!liveHandle?.queryHandle) {
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "No live Claude session handle is active");
  }
  if (liveHandle.generation !== expectedGeneration) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "Task output targets a stale live handle generation");
  }
  if (typeof liveHandle.queryHandle.getTaskOutput !== "function") {
    fail(RPC_ERROR.METHOD_NOT_FOUND, "Task output preview is not supported by this Claude SDK runtime");
  }
  const ledger = initial.session.backgroundTasks;
  const task = ledger?.tasks.get(taskId);
  if (!task || task.nativeTaskId !== taskId || task.runToken !== runToken || !task.isBackgrounded) {
    fail(RPC_ERROR.INVALID_PARAMS, "Task output is only available for an exact known background run");
  }
  if (task.handleGeneration !== liveHandle.generation) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "Task output targets a stale live handle");
  }

  const anchor = {
    sessionRef: initial.session,
    sessionId: threadId,
    queryHandle: liveHandle.queryHandle,
    generation: liveHandle.generation,
  };

  if (typeof assertAuthority === "function") {
    try {
      await assertAuthority({
        ...params,
        hostTurnOrigin: params.hostControlOrigin ?? params.hostTurnOrigin,
      });
    } catch (error) {
      if (typeof onAuthorityLoss === "function") await onAuthorityLoss(anchor);
      throw error;
    }
  }

  assertBoundLiveAnchor(getState, anchor, taskId, task, runToken, "preparing taskOutput", fail);
  let raw;
  try {
    raw = await withTimeout(
      Promise.resolve(anchor.queryHandle.getTaskOutput(taskId)),
      timeoutMs,
      "Query.getTaskOutput",
    );
  } catch {
    const now = getState();
    if (now.reusableQuery?.queryHandle === anchor.queryHandle && now.reusableQuery.isDead()) {
      onDeadReusable?.(anchor.queryHandle);
    }
    fail(RPC_ERROR.INTERNAL_ERROR, "Task output preview is unavailable");
  }

  // Re-verify exact run and handle after await so stale output can never mutate or publish into a replacement run.
  const after = assertBoundLiveAnchor(getState, anchor, taskId, task, runToken, "reading taskOutput", fail);
  const text = typeof raw === "string"
    ? raw
    : typeof raw?.output === "string"
      ? raw.output
      : typeof raw?.content === "string"
        ? raw.content
        : typeof raw?.text === "string"
          ? raw.text
          : "";
  const redacted = boundedTailUtf8(text, after.secrets);
  task.outputTail = redacted;
  task.outputSeq = (task.outputSeq ?? 0) + 1;
  emitTaskUpdated(emit, threadId, null, task, anchor.generation);
  return {
    threadId,
    taskId,
    runToken,
    generation: anchor.generation,
    output: redacted,
    outputSeq: task.outputSeq,
  };
}

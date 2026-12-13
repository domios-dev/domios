import type { AgentProvider } from "@codeterm/plugin-sdk";

type BackgroundWorkObservation = ReturnType<NonNullable<AgentProvider["parseBackgroundWork"]>>[number];
type BackgroundToolCall = ReturnType<NonNullable<AgentProvider["parseBackgroundToolCalls"]>>[number];

const TASK_ID = /^[A-Za-z0-9_-]{1,256}$/;

function notificationEndState(status: string | undefined): "completed" | "killed" | "failed" | undefined {
  if (status === "completed" || status === "killed" || status === "failed") return status;
  if (status === "stopped") return "killed";
  if (status === "error") return "failed";
  return undefined;
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function validId(value: unknown): string | undefined {
  return typeof value === "string" && TASK_ID.test(value) ? value : undefined;
}

function validShellOutputPath(path: unknown, session: unknown, id: string): string | undefined {
  if (typeof path !== "string" || typeof session !== "string") return undefined;
  const [root, key, owner, directory, filename] = path.split(/[\\/]/).slice(-5);
  return /^claude(?:-[0-9]+)?$/.test(root ?? "") && key && owner === session
    && directory === "tasks" && filename === `${id}.output` ? path : undefined;
}

function shellOutputPath(content: unknown, session: unknown, id: string): string | undefined {
  if (!Array.isArray(content) || typeof session !== "string") return;
  const prefix = `Command running in background with ID: ${id}. Output is being written to: `;
  for (const value of content) {
    const block = object(value);
    if (block?.type !== "tool_result" || block.is_error === true || typeof block.content !== "string") continue;
    if (!block.content.startsWith(prefix)) continue;
    const end = block.content.indexOf(". You will be notified", prefix.length);
    if (end < 0) continue;
    return validShellOutputPath(block.content.slice(prefix.length, end), session, id);
  }
}

function classifyTaskKind(taskType: unknown, hasAgentId: boolean): "shell" | "subagent" | undefined {
  const normalized = typeof taskType === "string" ? taskType.trim().toLowerCase() : "";
  if (normalized === "local_bash" || normalized === "bash" || normalized === "shell"
    || normalized === "command" || normalized === "monitor") {
    return "shell";
  }
  if (normalized === "local_agent" || normalized === "remote_agent"
    || normalized === "in_process_teammate" || normalized === "subagent" || normalized === "agent") {
    return "subagent";
  }
  return !normalized && hasAgentId ? "subagent" : undefined;
}

function systemTaskId(row: Record<string, unknown>, patch: Record<string, unknown> | null, kind: "shell" | "subagent" | undefined): string | undefined {
  const direct = validId(row.task_id) ?? validId(patch?.task_id);
  if (direct) return direct;
  if (kind === "subagent") {
    return validId(row.agent_id) ?? validId(row.subagent_id) ?? validId(patch?.agent_id);
  }
  return undefined;
}

function boundedLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return [...trimmed].slice(0, 256).join("");
}

function singleToolResultUseId(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const results = content.map(object).filter((block): block is Record<string, unknown> => block?.type === "tool_result");
  if (results.length !== 1 || results[0].is_error === true) return undefined;
  const id = results[0].tool_use_id;
  return typeof id === "string" && TASK_ID.test(id) ? id : undefined;
}

export function parseBackgroundToolCalls(value: unknown): BackgroundToolCall[] {
  const row = object(value);
  if (!row || row.type !== "assistant") return [];
  const content = object(row.message)?.content;
  if (!Array.isArray(content)) return [];
  const calls: BackgroundToolCall[] = [];
  for (const item of content) {
    const block = object(item);
    if (block?.type !== "tool_use" || typeof block.id !== "string" || !TASK_ID.test(block.id)) continue;
    const name = typeof block.name === "string" ? block.name.trim() : "";
    const lower = name.toLowerCase();
    const input = object(block.input);
    if (lower === "bash" || lower === "shell" || lower === "exec" || lower === "powershell" || lower === "pwsh") {
      const command = boundedLabel(input?.command);
      if (command) calls.push({ id: block.id, label: command, kind: "shell" });
    } else if ((name === "Agent" || name === "Task") && typeof input?.prompt === "string") {
      const description = boundedLabel(input.description);
      if (description) calls.push({ id: block.id, label: description, kind: "subagent" });
    }
  }
  return calls;
}

export function parseBackgroundWork(value: unknown): BackgroundWorkObservation[] {
  const row = object(value);
  if (!row) return [];
  if (row.type === "summary" || row.isCompactSummary === true
    || (row.type === "system" && ["compact_boundary", "init", "resume"].includes(String(row.subtype)))) {
    return [{ id: "", state: "session_boundary" }];
  }
  if (row.type === "system") {
    const subtype = typeof row.subtype === "string" ? row.subtype : "";
    const session = row.sessionId ?? row.session_id;
    if (subtype === "task_started") {
      if (row.is_backgrounded === false) return [];
      const kind = classifyTaskKind(row.task_type, Boolean(validId(row.agent_id) || validId(row.subagent_id)));
      const id = systemTaskId(row, null, kind);
      if (!id) return [];
      const label = kind === "shell"
        ? boundedLabel(row.command ?? row.description)
        : boundedLabel(row.description ?? row.command);
      const toolUseId = validId(row.tool_use_id);
      const outputPath = kind === "shell" ? validShellOutputPath(row.output_file ?? row.output_path, session, id) : undefined;
      return [{
        id,
        state: "running",
        ...(kind && { kind }),
        ...(label && { label }),
        ...(toolUseId && { tool_use_id: toolUseId }),
        ...(outputPath && { output_path: outputPath }),
      }];
    }
    if (subtype === "task_updated") {
      const patch = object(row.patch);
      if (!patch) return [];
      const kind = classifyTaskKind(
        patch.task_type ?? row.task_type,
        Boolean(validId(row.agent_id) || validId(row.subagent_id) || validId(patch.agent_id)),
      );
      const id = systemTaskId(row, patch, kind);
      if (!id) return [];
      const toolUseId = validId(row.tool_use_id ?? patch.tool_use_id);
      const label = kind === "shell"
        ? boundedLabel(patch.command ?? row.command ?? patch.description ?? row.description)
        : boundedLabel(patch.description ?? row.description ?? patch.command ?? row.command);
      const endState = notificationEndState(typeof patch.status === "string" ? patch.status : undefined);
      if (endState) {
        return [{
          id,
          state: endState,
          ...(kind && { kind }),
          ...(label && { label }),
          ...(toolUseId && { tool_use_id: toolUseId }),
        }];
      }
      if (patch.is_backgrounded === true) {
        const outputPath = kind === "shell"
          ? validShellOutputPath(patch.output_file ?? patch.output_path ?? row.output_file ?? row.output_path, session, id)
          : undefined;
        return [{
          id,
          state: "running",
          ...(kind && { kind }),
          ...(label && { label }),
          ...(toolUseId && { tool_use_id: toolUseId }),
          ...(outputPath && { output_path: outputPath }),
        }];
      }
      return [];
    }
    if (subtype === "task_notification") {
      const endState = notificationEndState(typeof row.status === "string" ? row.status : undefined);
      if (!endState) return [];
      const kind = classifyTaskKind(row.task_type, Boolean(validId(row.agent_id) || validId(row.subagent_id)));
      const id = systemTaskId(row, null, kind);
      if (!id) return [];
      const toolUseId = validId(row.tool_use_id);
      const label = boundedLabel(row.description ?? row.command);
      return [{
        id,
        state: endState,
        ...(kind && { kind }),
        ...(label && { label }),
        ...(toolUseId && { tool_use_id: toolUseId }),
      }];
    }
    return [];
  }
  const result = object(row.toolUseResult);
  const content = object(row.message)?.content;
  const events: BackgroundWorkObservation[] = [];
  const resultToolUseId = singleToolResultUseId(content);
  const shellId = result?.backgroundTaskId;
  if (typeof shellId === "string" && TASK_ID.test(shellId)) {
    const label = boundedLabel(result?.command);
    const outputPath = shellOutputPath(content, row.sessionId, shellId);
    events.push({
      id: shellId, state: "running", kind: "shell",
      ...(label && { label }),
      ...(resultToolUseId && { tool_use_id: resultToolUseId }),
      ...(outputPath && { output_path: outputPath }),
    });
  }
  const agentId = result?.agentId;
  const agentStatus = result?.status === "async_launched" ? "running" : result?.status;
  if (typeof agentId === "string" && TASK_ID.test(agentId)
    && (agentStatus === "running" || agentStatus === "completed" || agentStatus === "killed" || agentStatus === "failed")) {
    const label = boundedLabel(result?.description);
    events.push({
      id: agentId, state: agentStatus, kind: "subagent",
      ...(label && { label }),
      ...(resultToolUseId && { tool_use_id: resultToolUseId }),
    });
  }
  const stoppedId = result?.task_id;
  if (row.type === "user" && result?.task_type === "local_bash" && typeof result.command === "string"
    && typeof stoppedId === "string" && TASK_ID.test(stoppedId)
    && !(Array.isArray(content) && content.some(block => object(block)?.is_error === true))) {
    const label = boundedLabel(result.command);
    events.push({ id: stoppedId, state: "killed", kind: "shell", ...(label && { label }) });
  }
  const attachment = object(row.attachment);
  const origin = object(row.origin);
  const attachmentOrigin = object(attachment?.origin);
  const notification = row.type === "attachment" && attachment?.type === "queued_command"
    && (attachment.commandMode === "task-notification" || attachmentOrigin?.kind === "task-notification")
    ? attachment.prompt
    : row.type === "user" && (row.isMeta === true || origin?.kind === "task-notification") ? content : undefined;
  if (typeof notification === "string") {
    for (const block of notification.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []) {
      const status = /<status>([^<]+)<\/status>/.exec(block)?.[1].trim();
      const state = notificationEndState(status);
      if (!state) continue;
      for (const match of block.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
        const id = match[1].trim();
        if (TASK_ID.test(id)) events.push({ id, state });
      }
    }
  }
  return events;
}

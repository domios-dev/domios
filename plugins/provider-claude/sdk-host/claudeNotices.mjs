import { adoptMode } from "./planMode.mjs";
import { makeRpcNotification, redactText } from "./protocol.mjs";

const NOTICE_LIMIT = 2_000;
const URGENT = new Set(["high", "immediate"]);
const OUTPUT_TAG = /^<local-command-(?:stdout|stderr)>([\s\S]*)<\/local-command-(?:stdout|stderr)>$/;

function say({ emit, secrets }, threadId, text) {
  const message = typeof text === "string" ? redactText(text, secrets).trim().slice(0, NOTICE_LIMIT) : "";
  if (message) emit(makeRpcNotification("session/notice", { threadId, message }));
}

export function compactionFailure(reason) {
  const detail = typeof reason === "string" ? reason.trim().replace(/[.\s]+$/, "") : "";
  return `Claude could not compact the conversation${detail ? `: ${detail}` : ""}. Nothing was lost; you can go on or try /compact again.`;
}

/** Init names the commands only; what they do was told before and stays known. */
export function withKnownDetails(commands, known = []) {
  const details = new Map(known.map((command) => [command.name, command]));
  return commands.map((command) => ({ ...details.get(command.name), ...command }));
}

/** The terminal says at the start which MCP servers failed; every turn repeats the list. */
export function reportFailedServers(ctx, threadId, servers) {
  const { session } = ctx;
  if (!session || !Array.isArray(servers)) return;
  const told = session.failedServers ?? new Set();
  session.failedServers = new Set(servers
    .filter((server) => server?.status === "failed" && typeof server.name === "string")
    .map((server) => server.name));
  const names = [...session.failedServers].filter((name) => !told.has(name));
  if (names.length === 0) return;
  say(ctx, threadId, names.length === 1
    ? `The MCP server ${names[0]} did not start, so its tools are missing. Open MCP servers in the tab menu to see why.`
    : `These MCP servers did not start, so their tools are missing: ${names.join(", ")}. Open MCP servers in the tab menu to see why.`);
}

function followStatus(ctx, threadId, turnId, msg) {
  const { emit, session } = ctx;
  if (typeof msg.permissionMode === "string" && msg.permissionMode && session
    && msg.permissionMode !== session.permissionMode) {
    adoptMode(msg.permissionMode, session, { noteObservedState: (state) => ctx.onObservedRuntimeState?.(state) }, ctx.onSessionUpdated);
  }
  const compacting = msg.status === "compacting";
  if (session && turnId && compacting !== (session.compactingTurn === turnId)) {
    session.compactingTurn = compacting ? turnId : null;
    emit(makeRpcNotification("turn/compacting", { threadId, turnId, compacting }));
  }
  if (msg.compact_result === "failed") say(ctx, threadId, compactionFailure(msg.compact_error));
}

/** What Claude tells the person beside its answer. Returns false for a message of another kind. */
export function handleClaudeNotice(ctx, threadId, turnId, msg, readCommands) {
  switch (msg?.type === "system" ? msg.subtype : null) {
    case "local_command_output": {
      const raw = typeof msg.content === "string" ? msg.content.trim() : "";
      const content = redactText((OUTPUT_TAG.exec(raw)?.[1] ?? raw).trim(), ctx.secrets);
      if (content) {
        ctx.emit(makeRpcNotification("item/completed", {
          threadId,
          ...(turnId ? { turnId } : {}),
          item: { id: msg.uuid || `${turnId ?? threadId}:command-output`, type: "local_command", tagName: "local-command-stdout", content },
        }));
      }
      return true;
    }
    case "status":
      followStatus(ctx, threadId, turnId, msg);
      return true;
    case "informational":
      // Claude keeps its `info` level out of the conversation too.
      if (msg.level !== "info") say(ctx, threadId, msg.content);
      return true;
    case "notification":
      if (URGENT.has(msg.priority)) say(ctx, threadId, msg.text);
      return true;
    case "commands_changed": {
      const commands = readCommands(msg.commands);
      if (commands.length > 0) {
        ctx.setCommands(commands);
        ctx.onSessionUpdated();
      }
      return true;
    }
    default:
      return false;
  }
}

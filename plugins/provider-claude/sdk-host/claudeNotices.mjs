import crypto from "node:crypto";
import { validateRequestedModel } from "./controls.mjs";
import { followMode } from "./planMode.mjs";
import { makeRpcNotification, redactSecrets } from "./protocol.mjs";

const NOTICE_LIMIT = 2_000;
const URGENT = new Set(["high", "immediate"]);
const TOLD_LIMIT = 64;
const OUTPUT_TAGS = /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/g;
const ANSI_CSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const LOCAL_STDERR = /^\s*<local-command-stderr>[\s\S]*<\/local-command-stderr>\s*$/;
const LOCAL_STDOUT = /^\s*<local-command-stdout>([\s\S]*)<\/local-command-stdout>\s*$/;
const MODEL_FAMILIES = /^(opus|sonnet|haiku|fable)\b/i;
const LOCAL_PATHS = [
  /\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*([^\\\s"'<>|]+)/g,
  /\b[A-Za-z]:\/(?:[^\s/"'<>|]+\/)*([^\s/"'<>|]+)/g,
  /(?<![\w:/.~])~?\/(?:[^\s/"'<>|]+\/)+([^\s/"'<>|]+)/g,
];

/** The folders of this machine say nothing to the reader; the file name is enough. */
const withoutFolders = (text) => LOCAL_PATHS.reduce((shown, path) => shown.replace(path, "$1"), text);

function say({ emit, secrets }, threadId, text, { paths = false, once = false } = {}) {
  if (typeof text !== "string") return;
  const safe = redactSecrets(text, secrets).trim();
  const message = (paths ? safe : withoutFolders(safe)).slice(0, NOTICE_LIMIT);
  // A standing warning keeps one row in the chat, also after a restart.
  const key = once ? crypto.createHash("sha256").update(message).digest("hex").slice(0, 16) : undefined;
  if (message) emit(makeRpcNotification("session/notice", {
    threadId, message, timestamp: new Date().toISOString(), ...(key ? { key } : {}),
  }));
}

/** Claude repeats a standing warning with every turn. */
function sayOnce(ctx, threadId, text, options) {
  const told = ctx.session ? (ctx.session.toldNotices ??= new Set()) : new Set();
  if (told.has(text)) return;
  if (told.size >= TOLD_LIMIT) told.delete(told.values().next().value);
  told.add(text);
  say(ctx, threadId, text, { ...options, once: true });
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
  const names = [...session.failedServers].filter((name) => !told.has(name)).sort();
  if (names.length === 0) return;
  say(ctx, threadId, names.length === 1
    ? `The MCP server ${names[0]} did not start, so its tools are missing. Open MCP servers in the tab menu to see why.`
    : `These MCP servers did not start, so their tools are missing: ${names.join(", ")}. Open MCP servers in the tab menu to see why.`, { once: true });
}

function followStatus(ctx, threadId, turnId, msg) {
  const { emit, session } = ctx;
  followMode(msg.permissionMode, session, ctx);
  const compacting = msg.status === "compacting";
  if (session && turnId && compacting !== (session.compactingTurn === turnId)) {
    session.compactingTurn = compacting ? turnId : null;
    emit(makeRpcNotification("turn/compacting", { threadId, turnId, compacting }));
  }
  if (msg.compact_result === "failed") say(ctx, threadId, compactionFailure(msg.compact_error));
}

function unwrapLocalStdout(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || LOCAL_STDERR.test(trimmed)) return null;
  const matched = LOCAL_STDOUT.exec(trimmed);
  const inner = matched ? matched[1] : trimmed;
  if (inner.includes("</local-command-stdout>") || inner.includes("<local-command-stderr>")) return null;
  return inner.replace(ANSI_CSI, "").trim() || null;
}

function extractModelLabel(rest) {
  const trimmed = rest.trim();
  const backtick = /^(`+)([^`\r\n]+?)\1/.exec(trimmed);
  const label = backtick
    ? backtick[2].trim()
    : trimmed.split(/\s+(?:for this session only\b|and saved as your default\b|with\b|·)/i)[0]?.trim();
  return label && !/[\u0000-\u001f\u007f]/.test(label) ? label : null;
}

const normLabel = (value) => value.trim().replace(/\s+/g, " ").toLowerCase();

function resolveReportedModel(label, liveModels) {
  const unwrapped = /^default\s*\(([^)]+)\)$/i.exec(label)?.[1]?.trim() || label;
  if (!unwrapped || unwrapped.toLowerCase() === "default") return null;
  const target = normLabel(unwrapped);
  if (Array.isArray(liveModels)) {
    const byId = liveModels.find((entry) => typeof entry?.id === "string" && entry.id.toLowerCase() === target);
    if (byId) return byId.id;
    const byName = liveModels.find((entry) => typeof entry?.display_name === "string" && normLabel(entry.display_name) === target);
    if (byName) return byName.id;
  }
  const direct = validateRequestedModel(unwrapped);
  if (direct.ok) return direct.model;
  const family = MODEL_FAMILIES.exec(unwrapped)?.[1]?.toLowerCase();
  if (family) return /\b1m\b/i.test(unwrapped) ? `${family}[1m]` : family;
  return null;
}

/** Reads Claude's own local-command confirmation for /model or /effort; kept/error lines return null. */
export function parseLocalCommandSettings(raw, liveModels = null) {
  const stdout = unwrapLocalStdout(raw);
  if (!stdout) return null;
  const modelMatch = /^Set model to\s+([^\r\n]+)/i.exec(stdout);
  if (modelMatch) {
    const label = extractModelLabel(modelMatch[1]);
    const model = label ? resolveReportedModel(label, liveModels) : null;
    return model ? { model } : null;
  }
  const effortMatch = /^Set effort level to\s+(`?)([A-Za-z0-9_-]{1,32})\1(?:\s*(?:\(|:|$|\bfor\b|\band\b))/i.exec(stdout);
  if (effortMatch) return { effort: effortMatch[2].toLowerCase() };
  return null;
}

export function applyLocalCommandSettings(ctx, raw) {
  if (!ctx.session) return;
  const chosen = parseLocalCommandSettings(raw, ctx.liveModels?.());
  if (!chosen) return;
  if (chosen.model) {
    ctx.session.model = chosen.model;
    ctx.onAdoptedSettings?.({ model: chosen.model });
    ctx.onSessionUpdated?.({ chosenModel: true });
  }
  if (chosen.effort) {
    ctx.session.effort = chosen.effort;
    ctx.onAdoptedSettings?.({ effort: chosen.effort });
    ctx.onSessionUpdated?.({ chosenEffort: true });
  }
}

/** What Claude tells the person beside its answer. Returns false for a message of another kind. */
export function handleClaudeNotice(ctx, threadId, turnId, msg, readCommands) {
  switch (msg?.type === "system" ? msg.subtype : null) {
    case "local_command_output": {
      const raw = typeof msg.content === "string" ? msg.content.trim() : "";
      const content = redactSecrets(raw.replace(OUTPUT_TAGS, "$2").trim(), ctx.secrets);
      if (content) {
        ctx.emit(makeRpcNotification("item/completed", {
          threadId,
          ...(turnId ? { turnId } : {}),
          item: { id: msg.uuid || `command-output:${crypto.randomUUID()}`, type: "local_command", tagName: "local-command-stdout", content },
        }));
      }
      applyLocalCommandSettings(ctx, raw);
      return true;
    }
    case "status":
      followStatus(ctx, threadId, turnId, msg);
      return true;
    case "informational":
      // A warning names the settings file to repair, so its path stays.
      if (msg.prevent_continuation === true) say(ctx, threadId, msg.content, { paths: true });
      else if (msg.level === "warning") sayOnce(ctx, threadId, msg.content, { paths: true });
      return true;
    case "notification":
      if (URGENT.has(msg.priority)) sayOnce(ctx, threadId, msg.text);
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

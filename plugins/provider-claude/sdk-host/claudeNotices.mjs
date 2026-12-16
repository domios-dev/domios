import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateRequestedModel } from "./controls.mjs";
import { followMode } from "./planMode.mjs";
import { makeRpcNotification, redactSecrets } from "./protocol.mjs";

const NOTICE_LIMIT = 2_000;
const URGENT = new Set(["high", "immediate"]);
const TOLD_LIMIT = 64;
const MAX_LEDGER_SESSIONS = 16;
const MAX_LEDGER_SERVERS = 64;
const MAX_LEDGER_BYTES = 32 * 1024;
const MAX_PROVENANCE_ENTRIES = 128;
const NOTICE_LEDGER_FILE = ".domios-claude-notices.json";
const HEX16_RE = /^[0-9a-f]{16}$/;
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
const withoutFolders = (text) => LOCAL_PATHS.reduce((shown, pattern) => shown.replace(pattern, "$1"), text);
const hashKey = (value) => crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16);

function claimBounded(set, key, limit = MAX_LEDGER_SERVERS) {
  if (set.has(key)) return false;
  if (set.size >= limit) set.delete(set.values().next().value);
  set.add(key);
  return true;
}

function resolveVerifiedPadDir(env, fsPort) {
  const raw = typeof env?.CODETERM_PAD_DIR === "string" ? env.CODETERM_PAD_DIR.trim() : "";
  if (!raw || !path.isAbsolute(raw) || typeof fsPort?.lstatSync !== "function") return null;
  try {
    const stat = fsPort.lstatSync(raw);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    return raw;
  } catch {
    return null;
  }
}

function readLedgerSessions(env, fsPort) {
  const sessions = new Map();
  const padDir = resolveVerifiedPadDir(env, fsPort);
  if (!padDir || typeof fsPort?.readFileSync !== "function") return sessions;
  const filePath = path.join(padDir, NOTICE_LEDGER_FILE);
  try {
    const stat = fsPort.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LEDGER_BYTES) return sessions;
    const parsed = JSON.parse(String(fsPort.readFileSync(filePath, "utf8")));
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !parsed.sessions || typeof parsed.sessions !== "object") {
      return sessions;
    }
    for (const [sidKey, rawList] of Object.entries(parsed.sessions)) {
      if (sessions.size >= MAX_LEDGER_SESSIONS) break;
      if (!HEX16_RE.test(sidKey) || !Array.isArray(rawList)) continue;
      const servers = new Set(
        rawList.filter((v) => typeof v === "string" && HEX16_RE.test(v)).slice(-MAX_LEDGER_SERVERS),
      );
      if (servers.size > 0) sessions.set(sidKey, servers);
    }
  } catch {
    // Missing or unreadable pad ledger falls back cleanly to in-memory tracking.
  }
  return sessions;
}

function isNonLinkTarget(filePath, fsPort) {
  try {
    const stat = fsPort.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

function writeLedgerSessions(env, sessions, fsPort) {
  const padDir = resolveVerifiedPadDir(env, fsPort);
  if (!padDir || typeof fsPort?.writeFileSync !== "function" || typeof fsPort?.renameSync !== "function") return;
  const filePath = path.join(padDir, NOTICE_LEDGER_FILE);
  if (!isNonLinkTarget(filePath, fsPort)) return;

  const entries = [...sessions.entries()]
    .filter(([, set]) => set.size > 0)
    .slice(-MAX_LEDGER_SESSIONS);
  let serialized = "";
  while (entries.length > 0) {
    serialized = JSON.stringify({
      version: 1,
      sessions: Object.fromEntries(entries.map(([sidKey, set]) => [sidKey, [...set].slice(-MAX_LEDGER_SERVERS)])),
    });
    if (Buffer.byteLength(serialized, "utf8") <= MAX_LEDGER_BYTES) break;
    entries.shift();
  }
  if (!serialized || Buffer.byteLength(serialized, "utf8") > MAX_LEDGER_BYTES) return;

  const tmp = path.join(padDir, `${NOTICE_LEDGER_FILE}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    fsPort.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (!resolveVerifiedPadDir(env, fsPort) || !isNonLinkTarget(filePath, fsPort)) {
      try { fsPort.unlinkSync?.(tmp); } catch { /* ignore cleanup error */ }
      return;
    }
    fsPort.renameSync(tmp, filePath);
  } catch {
    try { fsPort.unlinkSync?.(tmp); } catch { /* ignore cleanup error */ }
  }
}

/** Per-tab ledger of failed MCP servers already told in a chat (hashed, bounded, symlink-safe). */
export function createNoticeLedger({ env = {}, fsPort = fs } = {}) {
  const sessions = readLedgerSessions(env, fsPort);

  const ensure = (sidKey) => {
    let set = sessions.get(sidKey);
    if (!set) {
      if (sessions.size >= MAX_LEDGER_SESSIONS) sessions.delete(sessions.keys().next().value);
      set = new Set();
      sessions.set(sidKey, set);
    }
    return set;
  };

  const mergeFromDisk = () => {
    for (const [sidKey, disk] of readLedgerSessions(env, fsPort)) {
      const mem = ensure(sidKey);
      for (const h of disk) claimBounded(mem, h);
    }
  };

  return {
    unseenServers(sessionId, names) {
      if (!sessionId || !Array.isArray(names) || names.length === 0) return [];
      mergeFromDisk();
      const set = sessions.get(hashKey(sessionId));
      return names.filter((name) => !set?.has(hashKey(name)));
    },
    recordServers(sessionId, names) {
      if (!sessionId || !Array.isArray(names) || names.length === 0) return;
      mergeFromDisk();
      const set = ensure(hashKey(sessionId));
      let added = false;
      for (const name of names) {
        if (claimBounded(set, hashKey(name))) added = true;
      }
      if (added) writeLedgerSessions(env, sessions, fsPort);
    },
  };
}

function say({ emit, secrets }, threadId, text, { paths = false, once = false, standing = false } = {}) {
  if (typeof text !== "string") return;
  const safe = redactSecrets(text, secrets).trim();
  const message = (paths ? safe : withoutFolders(safe)).slice(0, NOTICE_LIMIT);
  // A standing warning keeps one row in the chat, also after a restart.
  const key = once ? hashKey(message) : undefined;
  if (message) emit(makeRpcNotification("session/notice", {
    threadId, message, timestamp: new Date().toISOString(), ...(key ? { key } : {}), ...(standing ? { standing: true } : {}),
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

function extractProvenance(server) {
  if (!server || typeof server !== "object") return null;
  const source = typeof server.source === "string" ? server.source.trim().toLowerCase() : "";
  const scope = typeof server.scope === "string" ? server.scope.trim().toLowerCase() : "";
  const transport = typeof server.config?.type === "string"
    ? server.config.type.trim().toLowerCase()
    : typeof server.type === "string"
      ? server.type.trim().toLowerCase()
      : "";
  if (!source && !scope && !transport) return null;
  return { source, scope, transport };
}

/** Caches structural server provenance observed on init or mcpServerStatus (never name-based). */
export function recordMcpProvenance(session, servers) {
  if (!session || !Array.isArray(servers)) return;
  const map = (session.mcpProvenance ??= new Map());
  for (const server of servers) {
    const name = typeof server?.name === "string" ? server.name.trim() : "";
    if (!name) continue;
    const prov = extractProvenance(server);
    if (!prov) continue;
    if (!map.has(name) && map.size >= MAX_PROVENANCE_ENTRIES) {
      map.delete(map.keys().next().value);
    }
    map.set(name, prov);
  }
}

function isClaudeAiConnector(server, knownProvenance) {
  const prov = extractProvenance(server) ?? (
    typeof server?.name === "string" ? knownProvenance?.get(server.name.trim()) ?? null : null
  );
  if (!prov) return false;
  if (prov.source) return prov.source === "claudeai";
  if (prov.scope) return prov.scope === "claudeai";
  if (prov.transport) return prov.transport === "claudeai-proxy";
  return false;
}

/** The terminal says at the start which MCP servers failed; every turn repeats the list. */
export function reportFailedServers(ctx, threadId, servers) {
  const { session } = ctx;
  if (!session || !Array.isArray(servers)) return;
  recordMcpProvenance(session, servers);
  const failed = [...new Set(servers
    .filter((server) => server?.status === "failed" && typeof server.name === "string" && server.name.trim() && !isClaudeAiConnector(server, session.mcpProvenance))
    .map((server) => server.name.trim()))].sort();
  if (failed.length === 0) return;
  const sid = threadId || session.sessionId;
  const names = ctx.noticeLedger && sid
    ? ctx.noticeLedger.unseenServers(sid, failed)
    : failed.filter((name) => !(session.toldFailedServers?.has(hashKey(name))));
  if (names.length === 0) return;
  const text = names.length === 1
    ? `The MCP server ${names[0]} did not start, so its tools are missing. Open MCP servers in the tab menu to see why.`
    : `These MCP servers did not start, so their tools are missing: ${names.join(", ")}. Open MCP servers in the tab menu to see why.`;
  // Emit before persisting so a crash before stdout never swallows the warning forever.
  say(ctx, threadId, text, { once: true, standing: true });
  if (ctx.noticeLedger && sid) {
    ctx.noticeLedger.recordServers(sid, names);
  } else {
    const told = (session.toldFailedServers ??= new Set());
    for (const name of names) claimBounded(told, hashKey(name));
  }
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

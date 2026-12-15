import { computeToolDiffs, summarizeToolCall } from "./messages.mjs";
import { FULL_ACCESS } from "./planMode.mjs";
import { redactText } from "./protocol.mjs";

const SUBJECT_LIMIT = 2000;
const TEXT_LIMIT = 8000;
const SHOWN_VALUES = 8;
const SHOWN_RULES = 5;

const SAVED_IN = Object.freeze({
  session: "until this session ends",
  cliArg: "until this session ends",
  localSettings: "in this project, also in later sessions",
  projectSettings: "in this project for everybody who uses it, also in later sessions",
  userSettings: "in all your projects, also in later sessions",
});
const MODE_NAMES = Object.freeze({
  default: "Approval required",
  acceptEdits: "Auto accept edits",
  auto: "Auto",
  plan: "Plan",
});

/** Text from a tool or a model, safe to show: no control characters, and a visible mark when it is shortened. */
export function readable(value, limit = 1024) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f​-‏‪-‮⁠-⁩﻿]/g, "").trim();
  if (clean.length <= limit) return clean;
  const cut = /[\uD800-\uDBFF]/.test(clean[limit - 1]) ? limit - 1 : limit;
  return `${clean.slice(0, cut)}… (${clean.length - cut} more characters)`;
}

export function oneLine(value, limit = 300) {
  return readable(typeof value === "string" ? value.replace(/\s+/g, " ") : value, limit);
}

function plainValue(value) {
  if (typeof value === "string") return oneLine(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) return oneLine(value.map(plainValue).join(", "));
  if (value && typeof value === "object") {
    return oneLine(Object.entries(value).map(([key, entry]) => `${key}: ${plainValue(entry)}`).join(", "));
  }
  return value === null || value === undefined ? "none" : String(value);
}

/** What a tool is called in words; `mcp__server__tool` names its server too. */
export function toolWords(toolName, options = {}) {
  const parts = /^mcp__(.+?)__(.+)$/.exec(typeof toolName === "string" ? toolName : "");
  return {
    tool: oneLine(options.displayName, 120) || oneLine(parts ? parts[2] : toolName, 120) || "a tool",
    server: oneLine(options.mcpServer?.name, 120) || (parts ? oneLine(parts[1], 120) : ""),
  };
}

function fallbackTitle(action, toolName, words) {
  if (words.server) return `Use ${words.tool} from ${words.server}?`;
  if (action === "command") return "Run this command?";
  if (action === "write") return "Change this file?";
  return toolName === "Read" ? "Read this file?" : `Use ${words.tool}?`;
}

/** What the tool is about to do, in full words rather than as its JSON. */
export function toolSubject(toolName, input) {
  const values = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const { toolKind } = summarizeToolCall(toolName, values);
  if (toolKind === "command" && typeof values.command === "string") return [readable(values.command, SUBJECT_LIMIT)];
  if (toolKind === "edit") return [oneLine(values.file_path ?? values.notebook_path ?? values.path, 1024)];
  const entries = Object.entries(values).filter(([, value]) => value !== undefined && value !== "");
  const lines = entries.slice(0, SHOWN_VALUES).map(([name, value]) => `${name.replaceAll("_", " ")}: ${plainValue(value)}`);
  const rest = entries.length - lines.length;
  return rest > 0 ? [...lines, `Note: ${rest} more values are not shown.`] : lines;
}

function scopeOf(update) {
  const saved = SAVED_IN[update?.destination];
  if (!saved) return null;
  switch (update.type) {
    case "addRules": {
      if (update.behavior !== "allow" || !Array.isArray(update.rules) || !update.rules.length) return null;
      const rules = update.rules.slice(0, SHOWN_RULES).map((rule) => (
        rule?.ruleContent ? `${oneLine(rule.toolName, 120)} (${oneLine(rule.ruleContent)})` : `every use of ${oneLine(rule?.toolName, 120)}`
      ));
      const more = update.rules.length - rules.length;
      return `${rules.join(", ")}${more > 0 ? ` and ${more} more rules` : ""}, ${saved}`;
    }
    case "addDirectories":
      return Array.isArray(update.directories) && update.directories.length
        ? `files in ${update.directories.map((item) => oneLine(item, 1024)).join(", ")}, ${saved}` : null;
    case "setMode":
      // Only the person gives Full access, and not from a question about something else.
      return update.mode !== FULL_ACCESS && MODE_NAMES[update.mode] ? `everything the mode "${MODE_NAMES[update.mode]}" allows, ${saved}` : null;
    default:
      return null;
  }
}

/** The lasting permission Claude proposes, offered only when all of it can be said in words. */
function lastingChoice(options) {
  const updates = Array.isArray(options?.suggestions) ? options.suggestions : [];
  if (!updates.length || options.suppressAlwaysAllowRule === true || options.autoModeUnchecked === true) return null;
  const scopes = updates.map(scopeOf);
  if (scopes.some((scope) => scope === null)) return null;
  const lasts = updates.some((update) => !["session", "cliArg"].includes(update.destination));
  const label = lasts ? "Always allow" : "Allow for this session";
  return { label, note: `Note: "${label}" covers ${scopes.join("; ")}.` };
}

function reasonLine(options) {
  if (options?.autoModeUnchecked === true) return "Reason: Auto mode could not check whether this is safe, so it is your decision.";
  const reason = oneLine(options?.decisionReason, 600);
  // A single word is an internal code, not a reason a person can use.
  if (/\s/.test(reason)) return `Reason: ${reason}`;
  return options?.matchedAskRule ? "Reason: Your settings say to ask before this." : "";
}

export function buildPermissionRequestParams({
  threadId,
  turnId,
  requestId,
  toolName,
  input,
  options,
  session = null,
  secrets = [],
}) {
  const { permissionAction } = summarizeToolCall(toolName, input);
  const fileDiffs = computeToolDiffs(toolName, input, null);
  const words = toolWords(toolName, options);
  const title = oneLine(options?.title) || fallbackTitle(permissionAction, toolName, words);
  const lasting = lastingChoice(options);
  const agent = options?.agentID ? oneLine(session?.knownChildren?.get(options.agentID)?.description, 120) : "";
  const blockedPath = oneLine(options?.blockedPath, 1024);
  const purpose = oneLine(options?.description, 600) || (permissionAction === "command" ? oneLine(input?.description, 600) : "");
  const summary = [
    title,
    ...toolSubject(toolName, input),
    purpose && `Purpose: ${purpose}`,
    reasonLine(options),
    blockedPath && `Note: Claude asks because of this path: ${blockedPath}`,
    words.server && !title.toLowerCase().includes(words.server.toLowerCase()) && `Note: This tool comes from the MCP server ${words.server}.`,
    options?.agentID && (agent ? `Note: A sub-agent asks for this: ${agent}` : "Note: A sub-agent asks for this."),
    lasting?.note,
  ].filter(Boolean).join("\n");
  return {
    threadId,
    turnId,
    requestId,
    ...(typeof options?.toolUseID === "string" ? { toolUseId: options.toolUseID } : {}),
    toolName,
    action: permissionAction,
    summary: readable(redactText(summary, secrets), TEXT_LIMIT),
    allowAlways: lasting !== null,
    ...(lasting ? { allowAlwaysLabel: lasting.label } : {}),
    ...(options?.defaultToNo === true ? { defaultToNo: true } : {}),
    ...(fileDiffs?.length ? { fileDiffs } : {}),
    input: input && typeof input === "object" ? input : {},
  };
}

export function parsePermissionReply(result, error, { input, toolUseID, options }) {
  const tool = toolUseID ? { toolUseID } : {};
  const deny = (message) => ({ behavior: "deny", message, ...tool });
  if (error || !result || typeof result !== "object") return deny("Permission request was cancelled or refused.");
  const lasting = result.decision === "allow_always" && lastingChoice(options) !== null;
  if (result.decision !== "allow_once" && !lasting) {
    return deny(readable(result.message, 512) || "Denied by owner.");
  }
  return {
    behavior: "allow",
    updatedInput: input && typeof input === "object" ? input : {},
    ...tool,
    ...(lasting ? { updatedPermissions: options.suggestions } : {}),
  };
}

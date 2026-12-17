import type { ChatMsg } from "@codeterm/plugin-sdk";
import { list, object, text } from "./runtimeProtocol";
import { oneLine } from "./plainText";
import { mcpReason } from "./runtimeMcp";

type Row = ChatMsg & {id:string};

const HOOK_MOMENTS: Record<string,string> = {
  preModelRequest:"before a model request",postModelRequest:"after a model request",preToolUse:"before a tool ran",
  permissionRequest:"when Codex asked for permission",postToolUse:"after a tool ran",preCompact:"before the chat was compacted",
  postCompact:"after the chat was compacted",sessionStart:"when the session started",sessionEnd:"when the session ended",
  userPromptSubmit:"when you sent a message",subagentStart:"when a helper agent started",subagentStop:"when a helper agent finished",
  stop:"when Codex finished",interrupt:"when Codex was stopped",
};

function warning(id: string, seq: number, content: string): Row {
  return {id,seq,type:"system",systemSubtype:"runtime_warning",content};
}

/** Deterministic 64-bit FNV-1a pair (QuickJS-safe, no Node crypto). */
export function setupWarningHash(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

export interface SetupWarning {
  key: string;
  words: string;
}

export interface McpStartupFailure {
  name: string;
  needsAuth: boolean;
  why: string;
}

export type McpStartupUpdate =
  | { name: string; status: "starting" | "settled" }
  | { name: string; status: "failed"; failure: McpStartupFailure };

export const MCP_STARTUP_STATUS = "mcpServer/startupStatus/updated";

/** Words for a settings or rules file Codex could not read; its routine notes about settings stay silent. */
function configWarningWords(params: Record<string,unknown>): string | undefined {
  const summary = oneLine(params.summary);
  const path = oneLine(params.path,400);
  const settings = /^invalid configuration/i.test(summary);
  const rules = /^error parsing rules/i.test(summary);
  if (!settings && !rules) return undefined;
  const line = object(object(params.range).start).line;
  const where = path ? `${path}${typeof line === "number" ? `, line ${line}` : ""}` : "";
  const details = oneLine(params.details,300);
  const effect = settings ? "Codex could not read its settings, so it is using the default ones." : "Codex could not read a rules file, so your own rules are not applied.";
  return [effect,`Fix ${where || (settings ? "the Codex config.toml" : "the rules file")} and restart this agent.`,details && `Codex says: ${details}`].filter(Boolean).join(" ");
}

/** Setup warning with a stable per-chat deduplication key. */
export function setupWarning(method: string, params: Record<string,unknown>): SetupWarning | undefined {
  if (method === "configWarning") {
    const words = configWarningWords(params);
    return words ? {key:`config:${words}`,words} : undefined;
  }
  if (method === "windows/worldWritableWarning") {
    const folders = list(params.samplePaths).map(path => oneLine(path,200)).filter(Boolean).slice(0,3);
    const more = typeof params.extraCount === "number" && params.extraCount > 0 ? " and others" : "";
    const words = folders.length ? `Codex cannot protect folders that everyone on this computer may change: ${folders.join(", ")}${more}. To protect them, remove the write permission for Everyone in their Windows properties.` : undefined;
    return words ? {key:`worldWritable:${words}`,words} : undefined;
  }
  if (method === "deprecationNotice") {
    const summary = oneLine(params.summary,300), details = oneLine(params.details,300);
    const words = summary ? [`Codex will stop supporting something you use: ${summary}`,details].filter(Boolean).join(" ") : undefined;
    return words ? {key:`deprecation:${words}`,words} : undefined;
  }
  return undefined;
}

export function parseMcpStartupUpdate(params: Record<string,unknown>): McpStartupUpdate | undefined {
  const name = oneLine(params.name,128);
  if (!name) return undefined;
  if (params.status === "starting") return {name,status:"starting"};
  if (params.status === "ready" || params.status === "cancelled") return {name,status:"settled"};
  if (params.status !== "failed") return undefined;
  const needsAuth = params.failureReason === "reauthenticationRequired";
  return {name,status:"failed",failure:{name,needsAuth,why:needsAuth ? "" : mcpReason(params.error)}};
}

/** One combined row per chat for failed MCP servers (names all that failed, sorted). */
export function mcpStartupWarningRow(sessionId: string, failures: readonly McpStartupFailure[], seq: number): Row | undefined {
  const byName = new Map<string,McpStartupFailure>();
  for (const failure of failures) if (!byName.has(failure.name)) byName.set(failure.name,failure);
  const sorted = [...byName.values()].sort((a,b) => a.name.localeCompare(b.name));
  if (!sorted.length) return undefined;
  let words: string;
  if (sorted.length === 1) {
    const [only] = sorted;
    words = only.needsAuth
      ? `The MCP server ${only.name} needs you to sign in again, so its tools are missing. Open MCP servers in the tab menu and choose Sign in.`
      : `The MCP server ${only.name} did not start, so its tools are missing${only.why ? `: ${only.why.replace(/\.$/,"")}` : ""}. You can check it under MCP servers in the tab menu.`;
  } else {
    const names = sorted.map(item => item.name).join(", ");
    words = sorted.every(item => item.needsAuth)
      ? `These MCP servers need you to sign in again, so their tools are missing: ${names}. Open MCP servers in the tab menu and choose Sign in.`
      : `These MCP servers did not start, so their tools are missing: ${names}. You can check them under MCP servers in the tab menu.`;
  }
  return warning(`${sessionId}:setup-warning:mcp-failed`,seq,words);
}

/** Words for a warning about the setup, which can come before there is a chat to show it in. */
export function setupWarningWords(method: string, params: Record<string,unknown>): string | undefined {
  if (method === MCP_STARTUP_STATUS) {
    const parsed = parseMcpStartupUpdate(params);
    return parsed?.status === "failed" ? mcpStartupWarningRow("preview",[parsed.failure],0)?.content : undefined;
  }
  return setupWarning(method, params)?.words;
}

export const SETUP_WARNINGS: readonly string[] = ["configWarning","windows/worldWritableWarning","deprecationNotice"];

export function setupWarningRow(sessionId: string, keyHash: string, words: string, seq: number): Row {
  return warning(`${sessionId}:setup-warning:${keyHash}`,seq,words);
}

/** A hook that broke, or that ended the work; a hook that only refused one tool is already told by that tool's row. */
export function hookWarningRow(params: Record<string,unknown>, seq: number): Row | undefined {
  const run = object(params.run);
  const id = text(run.id);
  const refusedMessage = run.status === "blocked" && run.eventName === "userPromptSubmit";
  if (!id || run.status !== "failed" && run.status !== "stopped" && !refusedMessage) return undefined;
  const moment = HOOK_MOMENTS[String(run.eventName)];
  const said = list(run.entries).map(object).filter(entry => entry.kind !== "context" && entry.kind !== "warning")
    .map(entry => oneLine(entry.text,300)).find(Boolean) || oneLine(run.statusMessage,300);
  const what = run.status === "failed" ? `A hook failed${moment ? ` ${moment}` : ""}.`
    : refusedMessage ? "A hook refused your message, so Codex did not get it." : `A hook stopped Codex${moment ? ` ${moment}` : ""}.`;
  const source = oneLine(run.sourcePath,400);
  return warning(`codex-hook:${text(params.turnId) ?? "session"}:${id}`,seq,
    [what,source && `You can change it in ${source}.`,said && `It says: ${said}`].filter(Boolean).join(" "));
}

/** One line per turn: signing in again, then signed in. A failed sign-in has its own error. */
export function signInRow(method: string, params: Record<string,unknown>, turnId: string | undefined, seq: number): Row {
  const provider = oneLine(params.provider,80) || "the model provider";
  return warning(`${turnId ?? "thread"}:sign-in-recovery`,seq,method === SIGN_IN_STARTED
    ? `Your sign-in to ${provider} has expired. Codex is signing in again; if a browser window opens, finish there.`
    : `Signed in to ${provider} again. Codex is continuing.`);
}

export const SIGN_IN_STARTED = "modelProvider/authRecoveryStarted";
export const SIGN_IN_COMPLETED = "modelProvider/authRecoveryCompleted";

const WINDOWS_STORE_SHELL_WARNING =
  "Codex couldn't start the Microsoft Store version of PowerShell in its Windows sandbox, so this command did not run. Install PowerShell 7 with the installer from Microsoft (MSI), then restart this tab.";
const CREATE_PROCESS_ACCESS_DENIED = /\bCreateProcessAsUserW failed:\s*5(?:\D|$)/;
const WINDOWS_APPS_SEGMENT = "\\microsoft\\windowsapps\\";
const STORE_SHELL_OUTPUT_SCAN_LIMIT = 1024;

function shellExecutablePath(command: unknown): string | undefined {
  if (Array.isArray(command)) return typeof command[0] === "string" ? command[0].trim() : undefined;
  if (typeof command !== "string") return undefined;
  const trimmed = command.trimStart();
  if (!trimmed) return undefined;
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let i = 1;
    while (i < trimmed.length) {
      if (quote === '"' && trimmed[i] === "\\" && i + 1 < trimmed.length && (trimmed[i + 1] === '"' || trimmed[i + 1] === "\\")) {
        i += 2;
        continue;
      }
      if (trimmed[i] === quote) {
        const token = trimmed.slice(0, i + 1);
        if (quote === '"') {
          try {
            const decoded = JSON.parse(token);
            if (typeof decoded === "string") return decoded;
          } catch { /* plain Windows double-quoted path */ }
        }
        return trimmed.slice(1, i);
      }
      i++;
    }
    return trimmed.slice(1);
  }
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) {
    const exe = /^([^"'|;\r\n]+?\.exe)(?=\s|$)/i.exec(trimmed);
    if (exe && !/\s(?:[-/]|[A-Za-z]:[\\/]|\\\\)/.test(exe[1]) && !/\.(?:cmd|bat|ps1|sh)\s/i.test(exe[1])) return exe[1];
  }
  return trimmed.split(/\s/, 1)[0];
}

function isWindowsAppsShell(command: unknown): boolean {
  const exe = shellExecutablePath(command);
  return !!exe && exe.replace(/[\\/]+/g, "\\").toLowerCase().includes(WINDOWS_APPS_SEGMENT);
}

/** Plain notice when the Windows sandbox refuses to spawn a Microsoft Store shell from WindowsApps. */
export function windowsStoreShellWarningRow(
  rawItem: unknown,
  sessionId: string,
  seq: number,
  fallbackOutput?: string,
): Row | undefined {
  const item = object(rawItem);
  if (item.type !== "commandExecution" && item.type !== "CommandExecution") return undefined;
  const exitCode = typeof item.exitCode === "number" ? item.exitCode
    : typeof item.exit_code === "number" ? item.exit_code : undefined;
  const failed = item.status === "failed" || (item.status == null && exitCode !== undefined && exitCode !== 0);
  if (!failed) return undefined;
  if (!isWindowsAppsShell(item.command)) return undefined;
  const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput
    : typeof item.aggregated_output === "string" ? item.aggregated_output
    : fallbackOutput ?? "";
  if (!CREATE_PROCESS_ACCESS_DENIED.test(output.slice(0, STORE_SHELL_OUTPUT_SCAN_LIMIT))) return undefined;
  return warning(`${sessionId}:windows-store-shell`, seq, WINDOWS_STORE_SHELL_WARNING);
}

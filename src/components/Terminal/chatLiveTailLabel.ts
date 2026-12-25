import { msg } from "../../i18n";
import { commandArgvStart,
  commandBasename,
  parseShellComposition,
  unwrapShellLauncher,
  type NormalizedChatMessage,
  type ShellDialect,
  type ShellSegment, t } from "@codeterm/chat-core";
import { chatLiveOperationFullLabel } from "./chatTranscriptActivity";

export interface ChatLiveTailPresentation {
  label: string;
  summary?: string;
}

const MAX_LABEL_CHARS = 64;
const MAX_SUMMARY_CHARS = 80;
const MAX_QUERY_CHARS = 32;
const MAX_PARSE_CHARS = 16_384;
const MAX_PARSE_ARGV = 256;
const MAX_ACTIONS = 32;
const FALLBACK_COMMAND_LABEL = msg("Running command");

const POSIX_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const POWERSHELL_SHELLS = new Set(["pwsh", "powershell"]);
const SHELL_LAUNCHERS = new Set([...POSIX_SHELLS, ...POWERSHELL_SHELLS, "cmd"]);
const SCRIPT_INTERPRETERS = new Set([
  "python", "python3", "python2", "py", "node", "bun", "deno", "tsx", "ts-node", "ruby", "perl", "php",
]);
const PACKAGE_RUNNERS = new Set(["npx", "pnpm", "npm", "yarn", "bun", "bunx"]);
const DOMIOS_BINARIES = new Set(["domios", "codeterm", "codeterm-dev"]);
const READERS = new Set(["cat", "get-content", "gc", "type", "head", "tail", "nl"]);
const SEARCHERS = new Set(["rg", "grep", "select-string", "findstr"]);
const LISTERS = new Set(["ls", "dir", "get-childitem", "gci", "fd", "find"]);
const WRITERS = new Set(["set-content", "add-content", "out-file"]);
const TEST_RUNNERS = new Set(["vitest", "jest", "pytest", "playwright"]);
const SETUP_GETTERS = new Set([
  "pwd", "get-location", "mktemp", "resolve-path", "join-path", "split-path", "get-item", "test-path",
]);
const GERUND_PREFIX = /^(?:Running|Reading|Searching|Listing|Checking|Editing|Writing|Building)\b/;
const SECRET_PATTERN = /(?:^|[\s"'=:/])(?:sk-|sk_|pk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[bpoa]-|AI[A-Za-z0-9_-]{12,}|AKIA|ASIA|eyJ[A-Za-z0-9_-]{8,}\.)|\b(?:authorization\s*:|bearer\s+\S|basic\s+[A-Za-z0-9+/=]{8,})|\b(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie)\s*[:=]\s*\S|[a-z][a-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]+@/i;
const SHELL_EXPANSION = /[$`]|%[A-Za-z_][A-Za-z0-9_]*%/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_ID_PATTERN = /^(?:\d{4,}|(?=[0-9a-f]*\d)[0-9a-f]{7,}|[0-9a-f]{16,}|(?:task|pl|sec|attempt|tab|ws|msg|exec|call|turn|item)[_-][a-z0-9_-]{4,})$/i;
const SAFE_BASENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,47}$/;
const SAFE_PATH_SEGMENT_PATTERN = /^\.?[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SAFE_PROGRAM_PATTERN = /^[A-Za-z][A-Za-z0-9._+-]{0,31}$/;
const SAFE_SUBCOMMAND_PATTERN = /^[A-Za-z][A-Za-z0-9:_-]{0,23}$/;
const SAFE_MODULE_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const GENERIC_PLACEHOLDER = /^(?:command|commandexecution|working|tool activity|bash|shell|run command|running command)$/i;
const RAW_SHELL_SUMMARY = /^["']?(?:[\\/].*?[\\/])?(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?\b|^(?:set-location|cd|pushd|chdir|export|set\s+[-+])\b|[;|]\s*(?:set-location|cd|\$|export)\b|\bWindowsApps\b|[A-Za-z]:[\\/]/i;

const RG_VALUE_FLAGS = new Set([
  "-e", "--regexp", "-f", "--file", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not",
  "-m", "--max-count", "-A", "--after-context", "-B", "--before-context", "-C", "--context",
  "--color", "--max-depth", "-j", "--threads", "--engine", "--encoding",
]);
const INTERPRETER_VALUE_FLAGS = new Set([
  "-w", "-x", "-c", "--require", "-r", "--import", "--loader", "--conditions",
  "-executionpolicy", "-ex", "-ep", "-workingdirectory", "-wd", "-windowstyle",
]);
const PS_VALUE_FLAGS = new Set([
  "-value", "-encoding", "-totalcount", "-first", "-head", "-tail", "-last",
  "-readcount", "-delimiter", "-filter", "-include", "-exclude", "-width", "-inputobject",
]);
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function compactLine(value: string): string {
  return value.split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
}

function clip(value: string, max = MAX_LABEL_CHARS): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const head = chars.slice(0, max - 1).join("");
  const boundary = head.lastIndexOf(" ");
  return `${(boundary > Math.floor(max / 2) ? head.slice(0, boundary) : head).trimEnd()}…`;
}

function normalizeCompare(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function hasSecret(value: string): boolean {
  return SECRET_PATTERN.test(value);
}

function hasExpansion(value: string): boolean {
  return SHELL_EXPANSION.test(value);
}

function isOpaqueId(value: string): boolean {
  return UUID_PATTERN.test(value) || OPAQUE_ID_PATTERN.test(value);
}

function safeBasename(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed || /[\r\n*?=&|;]/.test(trimmed) || hasExpansion(trimmed) || hasSecret(trimmed)) return null;
  const leaf = trimmed.split(/[\\/]/).pop() ?? "";
  if (!leaf || leaf === "." || leaf === ".." || isOpaqueId(leaf) || !SAFE_BASENAME_PATTERN.test(leaf)) return null;
  return leaf;
}

function safeShortPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed || /[\r\n*?=&|;]/.test(trimmed) || hasExpansion(trimmed) || hasSecret(trimmed)) return null;
  const normalized = trimmed.replace(/\\/g, "/");
  const absolute = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/") || normalized.startsWith("~") || trimmed.startsWith("\\\\");
  const segments = normalized.replace(/^\.\//, "").split("/").filter(Boolean);
  if (segments.length === 0 || segments.includes("..")) return null;
  if (absolute || segments.length > 2) return safeBasename(segments[segments.length - 1]);
  if (!segments.every((part) => part !== "." && SAFE_PATH_SEGMENT_PATTERN.test(part) && !isOpaqueId(part))) return null;
  const joined = segments.join("/");
  return joined.length <= 28 ? joined : safeBasename(segments[segments.length - 1]);
}

function safeSearchQuery(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.length > MAX_QUERY_CHARS) return null;
  if (trimmed.startsWith("-") || hasExpansion(trimmed) || hasSecret(trimmed)) return null;
  const compacted = trimmed.replace(/\s+/g, " ");
  return /[A-Za-z0-9]/.test(compacted) ? compacted : null;
}

function safeProgramName(raw: string | undefined): string | null {
  if (!raw || /[\s\r\n(){};|&=<>]/.test(raw) || hasExpansion(raw) || hasSecret(raw)) return null;
  const leaf = (raw.split(/[\\/]/).pop() ?? "").replace(/\.(?:exe|cmd|bat|com)$/i, "");
  if (!leaf || SHELL_LAUNCHERS.has(leaf.toLowerCase()) || isOpaqueId(leaf) || !SAFE_PROGRAM_PATTERN.test(leaf)) return null;
  return leaf;
}

function safeSubcommandWord(token: string | undefined): string | null {
  if (!token || token.startsWith("-") || hasExpansion(token) || hasSecret(token) || isOpaqueId(token)) return null;
  return SAFE_SUBCOMMAND_PATTERN.test(token) ? token : null;
}

function isCommandBacked(message: NormalizedChatMessage, fields: Record<string, unknown>): boolean {
  return message.toolKind === "command"
    || message.toolKind === "codeterm"
    || fields.cmd !== undefined
    || fields.command !== undefined
    || fields.CommandLine !== undefined
    || fields.commandLine !== undefined
    || fields.command_line !== undefined
    || (Array.isArray(fields.commandActions) && fields.commandActions.length > 0);
}

function meaningfulHumanSummary(candidate: unknown, rawCommand: string): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.length > 160) return undefined;
  const text = compactLine(trimmed);
  if (!text || GENERIC_PLACEHOLDER.test(text) || /^[{\[]/.test(text)) return undefined;
  if (rawCommand && normalizeCompare(text) === normalizeCompare(rawCommand)) return undefined;
  if (hasSecret(text) || hasExpansion(text) || RAW_SHELL_SUMMARY.test(text)) return undefined;
  return clip(text, MAX_SUMMARY_CHARS);
}

function boundedRawCommand(
  message: NormalizedChatMessage,
  fields: Record<string, unknown>,
): { command: string; argv?: string[]; oversized: boolean } {
  const rawField = fields.cmd ?? fields.command ?? fields.CommandLine ?? fields.commandLine ?? fields.command_line;
  if (Array.isArray(rawField)) {
    if (rawField.length > MAX_PARSE_ARGV) return { command: "", oversized: true };
    const parts: string[] = [];
    let total = 0;
    for (const entry of rawField) {
      if (typeof entry !== "string") return { command: "", oversized: false };
      total += entry.length;
      if (total > MAX_PARSE_CHARS) return { command: "", oversized: true };
      parts.push(entry);
    }
    return { command: parts.join(" "), argv: parts, oversized: false };
  }
  let argv: string[] | undefined;
  if (Array.isArray(fields.argv) && fields.argv.length > 0 && fields.argv.every((value): value is string => typeof value === "string")) {
    if (fields.argv.length > MAX_PARSE_ARGV || fields.argv.reduce((sum, item) => sum + item.length, 0) > MAX_PARSE_CHARS) {
      return { command: "", oversized: true };
    }
    argv = fields.argv;
  }
  const rawString = typeof rawField === "string"
    ? rawField
    : typeof message.toolDetail === "string"
      ? message.toolDetail
      : "";
  if (rawString.length > MAX_PARSE_CHARS) return { command: "", oversized: true };
  return { command: rawString.trim(), ...(argv ? { argv } : {}), oversized: false };
}

function isSetupSegment(segment: ShellSegment, dialect: ShellDialect): boolean {
  if (segment.redirects.length > 0 || segment.script || segment.assignment) return false;
  const { argv } = segment;
  const head = argv[0] ?? "";
  if (!head) return true;
  const lower = head.toLowerCase();
  if (/^(?:cd|set-location|sl|pushd|chdir)$/.test(lower)) return argv.length <= 4;
  if (lower === "chcp" || lower === "shopt") return true;
  if (head === "set") {
    if (dialect === "cmd") return argv.length >= 2 && argv[1].includes("=");
    return argv.length > 1 && argv.slice(1).every((option) => /^[-+][A-Za-z]+$/.test(option) || /^[a-z]+$/.test(option));
  }
  if (head === "export" || head === "unset" || head === "local" || head === "declare") {
    return argv.length > 1 && argv.slice(1).every((word) => word.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*(?:=|$)/.test(word));
  }
  if (argv.every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))) return true;
  if (/^\$(?:(?:env|script|global|local):)?[A-Za-z_][A-Za-z0-9_]*(?:=|$)/i.test(head)) {
    return head.includes("=") || (argv.length >= 2 && argv[1].startsWith("="));
  }
  if (/^\[[^\]]+\]::[A-Za-z_][A-Za-z0-9_.]*$/i.test(head)) return argv[1] === "=";
  return false;
}

function isSetupAssignmentCapture(segment: ShellSegment): boolean {
  if (!segment.assignment || segment.script) return false;
  const start = commandArgvStart(segment.argv);
  const head = segment.argv[start] ? commandBasename(segment.argv[start]) : "";
  if (SETUP_GETTERS.has(head)) return true;
  return DOMIOS_BINARIES.has(head) && segment.argv[start + 1] === "pad" && segment.argv[start + 2] === "path";
}

function isDynamicWriteSegment(segment: ShellSegment): boolean {
  const start = commandArgvStart(segment.argv);
  const head = segment.argv[start] ? commandBasename(segment.argv[start]) : "";
  if (!WRITERS.has(head)) return false;
  return extractPowerShellPath(segment.argv.slice(start + 1)) === null;
}

function isDomiosSegment(segment: ShellSegment): boolean {
  const start = commandArgvStart(segment.argv);
  return segment.argv[start] != null && DOMIOS_BINARIES.has(commandBasename(segment.argv[start]));
}

function splitPipelines(segments: readonly ShellSegment[]): ShellSegment[][] {
  const chains: ShellSegment[][] = [];
  let current: ShellSegment[] = [];
  for (const segment of segments) {
    current.push(segment);
    if (segment.operator !== "pipe") {
      chains.push(current);
      current = [];
    }
  }
  if (current.length > 0) chains.push(current);
  return chains;
}

function extractPowerShellPath(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const lower = args[i].toLowerCase();
    if ((lower === "-literalpath" || lower === "-path" || lower === "-filepath") && args[i + 1] != null) {
      return safeBasename(args[i + 1]);
    }
    if (lower.startsWith("-literalpath:") || lower.startsWith("-path:") || lower.startsWith("-filepath:")) {
      return safeBasename(args[i].slice(args[i].indexOf(":") + 1));
    }
  }
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (!lower.includes(":") && !lower.includes("=") && PS_VALUE_FLAGS.has(lower) && args[i + 1] != null) i++;
      continue;
    }
    return safeBasename(token);
  }
  return null;
}

function formatReadTokens(exeLower: string, tokens: readonly string[]): string {
  const args = tokens.slice(1);
  if (exeLower === "get-content" || exeLower === "gc") {
    const file = extractPowerShellPath(args);
    return file ? `Reading ${file}` : "Reading files";
  }
  if (exeLower === "sed") {
    let sawExpr = false;
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if (token === "-e" || token === "--expression") {
        sawExpr = true;
        i++;
        continue;
      }
      if (token.startsWith("-")) continue;
      if (!sawExpr) {
        sawExpr = true;
        continue;
      }
      const file = safeBasename(token);
      return file ? `Reading ${file}` : "Reading files";
    }
    return "Reading files";
  }
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if ((exeLower === "head" || exeLower === "tail") && (token === "-n" || token === "-c")) {
      i++;
      continue;
    }
    if (token.startsWith("-")) continue;
    const file = safeBasename(token);
    return file ? `Reading ${file}` : "Reading files";
  }
  return "Reading files";
}

function formatSearchTokens(exeLower: string, tokens: readonly string[]): string {
  const args = tokens.slice(1);
  let rawQuery: string | undefined;
  let rawPath: string | undefined;
  if (exeLower === "select-string") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if (lower === "-pattern" && args[i + 1] != null) { rawQuery ??= args[++i]; continue; }
      if ((lower === "-path" || lower === "-literalpath") && args[i + 1] != null) { rawPath ??= args[++i]; continue; }
      if (args[i].startsWith("-")) continue;
      if (rawQuery === undefined) rawQuery = args[i];
      else if (rawPath === undefined) rawPath = args[i];
    }
  } else {
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if (token === "--") {
        if (rawQuery === undefined && args[i + 1] != null) rawQuery = args[++i];
        if (rawPath === undefined && args[i + 1] != null) rawPath = args[++i];
        break;
      }
      if ((token === "-e" || token === "--regexp") && args[i + 1] != null) {
        rawQuery ??= args[++i];
        continue;
      }
      if (token.startsWith("-")) {
        if (!token.includes("=") && RG_VALUE_FLAGS.has(token) && args[i + 1] != null) i++;
        continue;
      }
      if (rawQuery === undefined) rawQuery = token;
      else if (rawPath === undefined) rawPath = token;
    }
  }
  return formatSearchLabel(rawQuery, rawPath);
}

function formatSearchLabel(rawQuery: unknown, rawPath: unknown): string {
  const query = safeSearchQuery(rawQuery);
  const path = safeShortPath(rawPath);
  if (query && path) return t("Searching for {query} in {path}", { query, path });
  if (query) return t("Searching for {query}", { query });
  if (path) return t("Searching in {path}", { path });
  return t("Searching");
}

function formatListTokens(exeLower: string, tokens: readonly string[]): string {
  const args = tokens.slice(1);
  if (exeLower === "get-childitem" || exeLower === "gci") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if ((lower === "-path" || lower === "-literalpath") && args[i + 1] != null) {
        const target = safeShortPath(args[++i]);
        return target ? `Listing ${target}` : "Listing files";
      }
    }
  }
  for (const token of args) {
    if (token.startsWith("-")) continue;
    const target = safeShortPath(token);
    return target ? `Listing ${target}` : "Listing files";
  }
  return "Listing files";
}

function formatTestRunnerTokens(tokens: readonly string[]): string {
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "run" || token === "watch" || token === "--") continue;
    if (token.startsWith("-")) {
      if (!token.includes("=") && ["-c", "--config", "-p", "--project", "-t", "--testNamePattern", "-k"].includes(token)) i++;
      continue;
    }
    const file = safeBasename(token);
    if (file && /\.(?:test|spec)\.[A-Za-z0-9]+$|^test_.*\.py$|_test\.[A-Za-z0-9]+$/i.test(file)) {
      return `Running ${file}`;
    }
  }
  return "Running tests";
}

function formatInterpreterTokens(exeLower: string, tokens: readonly string[]): string | null {
  const args = tokens.slice(1);
  if (exeLower === "blender") {
    let blendFile: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if ((token === "--python" || token === "-P") && args[i + 1] != null) {
        const script = safeBasename(args[i + 1]);
        if (script) return `Running ${script}`;
        i++;
        continue;
      }
      if (!token.startsWith("-") && /\.blend$/i.test(token)) blendFile ??= safeBasename(token);
    }
    return blendFile ? `Running ${blendFile}` : "Running blender";
  }
  if (POWERSHELL_SHELLS.has(exeLower)) {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if ((lower === "-file" || lower === "-f") && args[i + 1] != null) {
        const script = safeBasename(args[i + 1]);
        return script ? `Running ${script}` : null;
      }
    }
    return null;
  }
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const lower = token.toLowerCase();
    if (["python", "python3", "python2", "py"].includes(exeLower) && token === "-m" && args[i + 1] != null) {
      const mod = args[i + 1];
      if (mod === "pytest" || mod === "unittest") return formatTestRunnerTokens(args.slice(i + 1));
      return SAFE_MODULE_PATTERN.test(mod) ? `Running ${mod}` : `Running ${exeLower}`;
    }
    if (["-c", "-e", "--eval", "-p", "--print"].includes(lower) || (exeLower === "php" && lower === "-r")) {
      return SHELL_LAUNCHERS.has(exeLower) ? null : `Running ${exeLower}`;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && INTERPRETER_VALUE_FLAGS.has(lower)) i++;
      continue;
    }
    const script = safeBasename(token);
    if (script) return `Running ${script}`;
    break;
  }
  return SHELL_LAUNCHERS.has(exeLower) ? null : `Running ${safeProgramName(tokens[0]) ?? exeLower}`;
}

function formatCargoTokens(tokens: readonly string[]): string {
  let index = 1;
  while (index < tokens.length && (tokens[index].startsWith("+") || tokens[index].startsWith("-"))) index++;
  const sub = safeSubcommandWord(tokens[index]);
  if (!sub) return "Running cargo";
  const lower = sub.toLowerCase();
  if (lower === "test" || lower === "nextest") {
    for (let i = index + 1; i < tokens.length; i++) {
      if ((tokens[i] === "-p" || tokens[i] === "--package") && tokens[i + 1] != null) {
        const crate = safeSubcommandWord(tokens[i + 1]);
        if (crate) return `Running tests (${crate})`;
      }
    }
    return "Running tests";
  }
  return `Running cargo ${lower}`;
}

function formatPackageRunnerTokens(exeLower: string, tokens: readonly string[]): string | null {
  let index = 1;
  if (tokens[index] === "exec" || tokens[index] === "run" || tokens[index] === "x") index++;
  const inner = tokens.slice(index);
  if (inner.length === 0) return `Running ${exeLower}`;
  if (exeLower === "bun" && index === 1 && /\.(?:[cm]?[jt]sx?)$/i.test(inner[0])) {
    return formatInterpreterTokens("bun", tokens);
  }
  const innerExe = commandBasename(inner[0]);
  if (innerExe === "tsc") return "Checking types";
  if (TEST_RUNNERS.has(innerExe) || innerExe === "test" || innerExe.startsWith("test:")) {
    return formatTestRunnerTokens(inner);
  }
  if (["biome", "eslint", "prettier", "tsx", "ts-node"].includes(innerExe)) {
    return formatTokens(inner, "");
  }
  const script = safeSubcommandWord(inner[0]);
  return script ? `Running ${exeLower} ${script}` : `Running ${exeLower}`;
}

function formatTokens(rawTokens: readonly string[], segmentText: string): string | null {
  let tokens = [...rawTokens];
  if (tokens.length === 0) return null;
  if (POSIX_SHELLS.has(commandBasename(tokens[0])) && /build\.(?:sh|ps1)$/i.test(tokens[1] ?? "")) {
    tokens = tokens.slice(1);
  }
  const exeLower = commandBasename(tokens[0]);
  if (PACKAGE_RUNNERS.has(exeLower)) return formatPackageRunnerTokens(exeLower, tokens);
  if (exeLower === "tsc") return "Checking types";
  if (exeLower === "build.sh" || exeLower === "build.ps1") {
    const sub = safeSubcommandWord(tokens[1]);
    return sub ? `Build: ${sub}` : "Building";
  }
  if (TEST_RUNNERS.has(exeLower) || (exeLower === "node" && tokens.includes("--test"))) {
    return formatTestRunnerTokens(tokens);
  }
  if (exeLower === "cargo") return formatCargoTokens(tokens);
  if (exeLower === "git") {
    let index = 1;
    while (index < tokens.length && tokens[index].startsWith("-")) {
      index += !tokens[index].includes("=") && GIT_VALUE_FLAGS.has(tokens[index]) ? 2 : 1;
    }
    const sub = safeSubcommandWord(tokens[index]);
    return sub ? `git ${sub}` : "Running git";
  }
  if (exeLower === "apply_patch") {
    const match = segmentText.match(/\*\*\* (?:Update|Add|Delete) File: ([^\r\n]+)/);
    const file = safeBasename(match?.[1]);
    return file ? `Editing ${file}` : "Editing files";
  }
  if (DOMIOS_BINARIES.has(exeLower)) {
    const subs: string[] = [];
    for (let i = 1; i < tokens.length && subs.length < 3; i++) {
      const word = safeSubcommandWord(tokens[i]);
      if (!word) break;
      subs.push(word);
    }
    return subs.length ? `domios ${subs.join(" ")}` : "Running domios";
  }
  if (READERS.has(exeLower) || (exeLower === "sed" && tokens[1] === "-n")) return formatReadTokens(exeLower, tokens);
  if (SEARCHERS.has(exeLower)) return formatSearchTokens(exeLower, tokens);
  if (LISTERS.has(exeLower)) return formatListTokens(exeLower, tokens);
  if (WRITERS.has(exeLower)) {
    const file = extractPowerShellPath(tokens.slice(1));
    return file ? `Writing ${file}` : `Running ${safeProgramName(tokens[0]) ?? "command"}`;
  }
  if (SCRIPT_INTERPRETERS.has(exeLower) || SHELL_LAUNCHERS.has(exeLower) || exeLower === "blender") {
    return formatInterpreterTokens(exeLower, tokens);
  }
  const program = safeProgramName(tokens[0]);
  return program ? `Running ${program}` : null;
}

function formatSegment(segment: ShellSegment): string | null {
  let start = commandArgvStart(segment.argv);
  while (start < segment.argv.length && (segment.argv[start] === "command" || segment.argv[start] === "nohup")) start++;
  if (segment.script) {
    const program = safeProgramName(segment.argv[start]);
    return program ? `Running ${program}` : null;
  }
  return formatTokens(segment.argv.slice(start), segment.text);
}

function parseCommandWithDialect(command: string, argv: readonly string[] | undefined, dialectHint?: ShellDialect) {
  const direct = parseShellComposition(command, argv);
  if (direct || argv) return direct;
  if (dialectHint === "powershell") return parseShellComposition(command, ["pwsh", "-Command", command]);
  if (dialectHint === "cmd") return parseShellComposition(command, ["cmd", "/c", command]);
  return null;
}

function summarizeCommandString(
  command: string,
  argv?: readonly string[],
  dialectHint?: ShellDialect,
): string | null {
  if (!command || command.length > MAX_PARSE_CHARS) return null;
  const composition = parseCommandWithDialect(command, argv, dialectHint);
  if (!composition) return null;
  let chains = splitPipelines(composition.segments).filter(
    (chain) => !(chain.length === 1 && isSetupSegment(chain[0], composition.dialect)),
  );
  while (chains.length > 1 && chains[0].length === 1 && isSetupAssignmentCapture(chains[0][0])) {
    chains = chains.slice(1);
  }
  if (chains.length === 0) return null;
  let primary = chains[0];
  if (chains.length > 1 && isDynamicWriteSegment(chains[0][0])) {
    const domiosChain = chains.find((chain) => isDomiosSegment(chain[0]));
    if (domiosChain) primary = domiosChain;
  }
  const label = formatSegment(primary[0]);
  if (!label) return null;
  return clip(chains.length > 1 ? `${label} +${chains.length - 1}` : label);
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const key = normalizeCompare(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function formatStructuredActions(
  rawActions: unknown,
  outerDialect: ShellDialect,
): { label: string; structured: boolean } | null {
  if (!Array.isArray(rawActions) || rawActions.length === 0) return null;
  const actions = rawActions.slice(0, MAX_ACTIONS).map(asRecord);
  if (actions.every((action) => action.type === "read")) {
    const names = uniqueStrings(actions.map((action) => safeBasename(action.name) ?? safeBasename(action.path)));
    const label = names.length > 1
      ? t("Reading {name} +{more}", { name: names[0], more: names.length - 1 })
      : names.length === 1
        ? t("Reading {name}", { name: names[0] })
        : t("Reading files");
    return { label: clip(label), structured: true };
  }
  if (actions.every((action) => action.type === "listFiles")) {
    const paths = uniqueStrings(actions.map((action) => safeShortPath(action.path)));
    const label = paths.length > 1
      ? t("Listing {path} +{more}", { path: paths[0], more: paths.length - 1 })
      : paths.length === 1
        ? t("Listing {path}", { path: paths[0] })
        : t("Listing files");
    return { label: clip(label), structured: true };
  }
  if (actions.every((action) => action.type === "search" || action.type === "listFiles")) {
    const labels = uniqueStrings(actions.map((action) => {
      if (action.type === "listFiles") {
        const path = safeShortPath(action.path);
        return path ? `Listing ${path}` : "Listing files";
      }
      return formatSearchLabel(action.query, action.path);
    }));
    const label = labels.length ? `${labels[0]}${labels.length > 1 ? ` +${labels.length - 1}` : ""}` : t("Searching");
    return { label: clip(label), structured: true };
  }
  const labels = uniqueStrings(actions.map((action) => {
    if (action.type === "read") {
      const name = safeBasename(action.name) ?? safeBasename(action.path);
      return name ? `Reading ${name}` : "Reading files";
    }
    if (action.type === "listFiles") {
      const path = safeShortPath(action.path);
      return path ? `Listing ${path}` : "Listing files";
    }
    if (action.type === "search") return formatSearchLabel(action.query, action.path);
    return typeof action.command === "string"
      ? summarizeCommandString(action.command, undefined, outerDialect)
      : null;
  }));
  if (labels.length === 0) return null;
  return {
    label: clip(labels.length > 1 ? `${labels[0]} +${labels.length - 1}` : labels[0]),
    structured: false,
  };
}

function projectedNonCommandKindLabel(message: NormalizedChatMessage, rawCommand: string): string | null {
  const title = typeof message.toolTitle === "string" ? compactLine(message.toolTitle) : "";
  if (message.toolKind === "read") {
    if (/^read\s+/i.test(title)) {
      const target = title.replace(/^read\s+/i, "").trim();
      if (target && !hasSecret(target) && !hasExpansion(target)) return clip(`Reading ${target}`);
    }
    const cleanTitle = meaningfulHumanSummary(title, rawCommand);
    if (cleanTitle) return clip(cleanTitle);
    const file = safeBasename(message.toolSummary);
    return file ? clip(`Reading ${file}`) : t("Reading files");
  }
  if (message.toolKind === "search") {
    if (/^search\s+/i.test(title)) {
      const target = title.replace(/^search\s+/i, "").trim();
      if (target && !hasSecret(target) && !hasExpansion(target)) return clip(`Searching for ${target}`);
    }
    const cleanTitle = meaningfulHumanSummary(title, rawCommand);
    if (cleanTitle) return clip(cleanTitle);
    const query = safeSearchQuery(message.toolSummary);
    return query ? clip(`Searching for ${query}`) : t("Searching");
  }
  return null;
}

export function chatLiveTailAriaLabel(label: string): string {
  return GERUND_PREFIX.test(label) ? t("Still {lowerCase}{slice}", { lowerCase: label[0].toLowerCase(), slice: label.slice(1) }) : t("Still running {label}", { label });
}

export function chatLiveTailPresentation(message: NormalizedChatMessage): ChatLiveTailPresentation {
  const fields = asRecord(message.toolInput);
  if (!isCommandBacked(message, fields)) {
    const label = chatLiveOperationFullLabel(message);
    const rawSummary = typeof fields.toolSummary === "string" ? fields.toolSummary.trim() : "";
    const summary = rawSummary && normalizeCompare(rawSummary) !== normalizeCompare(label) ? rawSummary : undefined;
    return { label, ...(summary ? { summary } : {}) };
  }

  const raw = boundedRawCommand(message, fields);
  const outerDialect: ShellDialect = !raw.oversized && raw.command
    ? unwrapShellLauncher(raw.command, raw.argv).dialect
    : "posix";

  const explicitSummaries = uniqueStrings([
    meaningfulHumanSummary(message.toolDescription, raw.command),
    meaningfulHumanSummary(fields.toolSummary, raw.command),
    meaningfulHumanSummary(fields.description, raw.command),
  ]);

  const actions = formatStructuredActions(fields.commandActions, outerDialect);
  if (actions?.structured) {
    const extra = explicitSummaries.find((item) => normalizeCompare(item) !== normalizeCompare(actions.label));
    return { label: actions.label, ...(extra ? { summary: extra } : {}) };
  }

  const projected = projectedNonCommandKindLabel(message, raw.command);
  if (projected) {
    const extra = explicitSummaries.find((item) => normalizeCompare(item) !== normalizeCompare(projected));
    return { label: projected, ...(extra ? { summary: extra } : {}) };
  }

  if (explicitSummaries.length > 0) {
    const [primary, secondary] = explicitSummaries;
    return { label: clip(primary), ...(secondary ? { summary: secondary } : {}) };
  }

  if (actions) return { label: actions.label };

  if (!raw.oversized && raw.command) {
    const parsed = summarizeCommandString(raw.command, raw.argv, outerDialect);
    if (parsed) return { label: parsed };
  }

  // Only inspect toolSummary when no raw command was supplied, avoiding raw-script fallback dumps.
  if (!raw.oversized && !raw.command && typeof message.toolSummary === "string" && message.toolSummary.trim()) {
    const cleanSummary = meaningfulHumanSummary(message.toolSummary, "");
    if (cleanSummary) return { label: clip(cleanSummary) };
    const parsedSummary = summarizeCommandString(message.toolSummary);
    if (parsedSummary) return { label: parsedSummary };
  }

  return { label: FALLBACK_COMMAND_LABEL };
}

export function chatLiveTailLabel(message: NormalizedChatMessage): string {
  return chatLiveTailPresentation(message).label;
}

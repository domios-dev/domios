import { commandArgvStart,
  commandBasename,
  getLocale,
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

type LiveTailOp =
  | { kind: "read"; target?: string; more?: number }
  | { kind: "list"; target?: string; more?: number }
  | { kind: "search"; query?: string; path?: string; more?: number }
  | { kind: "run"; target?: string; more?: number }
  | { kind: "tests"; crate?: string; more?: number }
  | { kind: "check_types"; more?: number }
  | { kind: "build"; sub?: string; more?: number }
  | { kind: "edit"; target?: string; more?: number }
  | { kind: "write"; target?: string; more?: number }
  | { kind: "custom"; text: string; more?: number };

const MAX_LABEL_CHARS = 64;
const MAX_SUMMARY_CHARS = 80;
const MAX_QUERY_CHARS = 32;
const MAX_PARSE_CHARS = 16_384;
const MAX_PARSE_ARGV = 256;
const MAX_ACTIONS = 32;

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
const CONTROL_OR_BIDI_PATTERN = /[\p{Cc}\p{Cf}]/u;
const SECRET_PATTERN = /(?:^|[^A-Za-z0-9])(?:sk-|sk_|pk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[bpoa]-|AI[A-Za-z0-9_-]{12,}|AKIA|ASIA|eyJ[A-Za-z0-9_-]{8,}\.)|(?:^|[^A-Za-z0-9])(?:authorization\s*:|bearer\s+\S|basic\s+[A-Za-z0-9+/=]{8,})|(?:^|[^A-Za-z0-9])(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie)\s*[:=]\s*\S|[a-z][a-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]+@/i;
const SHELL_EXPANSION = /[$`]|%[A-Za-z_][A-Za-z0-9_]*%/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_ID_PATTERN = /^(?:\d{4,}|(?=[0-9a-f]*\d)[0-9a-f]{7,}|[0-9a-f]{16,}|(?:task|pl|sec|attempt|tab|ws|msg|exec|call|turn|item)[_-][a-z0-9_-]{4,})$/i;
const EMBEDDED_OPAQUE_ID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:^|[^A-Za-z0-9])(?:(?=[0-9a-f]*\d)[0-9a-f]{7,}|[0-9a-f]{16,}|\d{6,}|(?:task|pl|sec|attempt|tab|ws|msg|exec|call|turn|item)[_-][a-z0-9_-]{4,})(?=$|[^A-Za-z0-9])/i;
const SAFE_BASENAME_PATTERN = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}._+-]{0,47}$/u;
const SAFE_STRUCTURED_BASENAME_PATTERN = /^[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}._+\- ()[\]]{0,46}[\p{L}\p{N}\p{M}._+\-)\]])?$/u;
const SAFE_PATH_SEGMENT_PATTERN = /^\.?[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}._-]{0,31}$/u;
const SAFE_STRUCTURED_PATH_SEGMENT_PATTERN = /^\.?[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}._\- ()[\]]{0,30}[\p{L}\p{N}\p{M}._\-)\]])?$/u;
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

function containsOpaqueId(value: string): boolean {
  return isOpaqueId(value) || EMBEDDED_OPAQUE_ID_PATTERN.test(value);
}

function hasControlOrBidi(value: string): boolean {
  return CONTROL_OR_BIDI_PATTERN.test(value);
}

function safeBasename(raw: unknown, structured = false): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed || /[*?=&|;]/.test(trimmed) || hasControlOrBidi(trimmed) || hasExpansion(trimmed) || hasSecret(trimmed)) return null;
  const leaf = trimmed.split(/[\\/]/).pop() ?? "";
  const pattern = structured ? SAFE_STRUCTURED_BASENAME_PATTERN : SAFE_BASENAME_PATTERN;
  if (!leaf || leaf === "." || leaf === ".." || containsOpaqueId(leaf) || !pattern.test(leaf)) return null;
  return leaf;
}

function safeShortPath(raw: unknown, structured = false): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed || /[*?=&|;]/.test(trimmed) || hasControlOrBidi(trimmed) || hasExpansion(trimmed) || hasSecret(trimmed)) return null;
  const normalized = trimmed.replace(/\\/g, "/");
  const absolute = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/") || normalized.startsWith("~") || trimmed.startsWith("\\\\");
  const segments = normalized.replace(/^\.\//, "").split("/").filter(Boolean);
  if (segments.length === 0 || segments.includes("..")) return null;
  if (absolute || segments.length > 2) return safeBasename(segments[segments.length - 1], structured);
  const segPattern = structured ? SAFE_STRUCTURED_PATH_SEGMENT_PATTERN : SAFE_PATH_SEGMENT_PATTERN;
  if (!segments.every((part) => part !== "." && segPattern.test(part) && !containsOpaqueId(part))) return null;
  const joined = segments.join("/");
  return joined.length <= 28 ? joined : safeBasename(segments[segments.length - 1], structured);
}

function safeSearchQuery(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrBidi(trimmed) || trimmed.length > MAX_QUERY_CHARS) return null;
  if (trimmed.startsWith("-") || hasExpansion(trimmed) || hasSecret(trimmed) || containsOpaqueId(trimmed)) return null;
  const compacted = trimmed.replace(/\s+/g, " ");
  return /[\p{L}\p{N}]/u.test(compacted) ? compacted : null;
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
  if (!trimmed || hasControlOrBidi(trimmed) || trimmed.length > 160) return undefined;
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

function appendMore(text: string, more?: number): string {
  return more && more > 0 ? `${text} +${more}` : text;
}

function formatLiveTailOpLabel(op: LiveTailOp): string {
  let text: string;
  switch (op.kind) {
    case "read":
      text = op.target && op.more
        ? t("Reading {name} +{more}", { name: op.target, more: op.more })
        : op.target
          ? t("Reading {name}", { name: op.target })
          : appendMore(t("Reading files"), op.more);
      return clip(text);
    case "list":
      text = op.target && op.more
        ? t("Listing {path} +{more}", { path: op.target, more: op.more })
        : op.target
          ? t("Listing {path}", { path: op.target })
          : appendMore(t("Listing files"), op.more);
      return clip(text);
    case "search":
      text = op.query && op.path
        ? t("Searching for {query} in {path}", { query: op.query, path: op.path })
        : op.query
          ? t("Searching for {query}", { query: op.query })
          : op.path
            ? t("Searching in {path}", { path: op.path })
            : t("Searching");
      return clip(appendMore(text, op.more));
    case "run":
      text = op.target ? t("Running {target}", { target: op.target }) : t("Running command");
      return clip(appendMore(text, op.more));
    case "tests":
      text = op.crate ? t("Running tests ({crate})", { crate: op.crate }) : t("Running tests");
      return clip(appendMore(text, op.more));
    case "check_types":
      return clip(appendMore(t("Checking types"), op.more));
    case "build":
      text = op.sub ? t("Build: {sub}", { sub: op.sub }) : t("Building");
      return clip(appendMore(text, op.more));
    case "edit":
      text = op.target ? t("Editing {name}", { name: op.target }) : t("Editing files");
      return clip(appendMore(text, op.more));
    case "write":
      text = op.target ? t("Writing {name}", { name: op.target }) : t("Running command");
      return clip(appendMore(text, op.more));
    case "custom":
      return clip(appendMore(op.text, op.more));
  }
}

function formatLiveTailOpAriaLabel(op: LiveTailOp): string {
  switch (op.kind) {
    case "read":
      if (op.target && op.more) return t("Still reading {name} +{more}", { name: op.target, more: op.more });
      if (op.target) return t("Still reading {name}", { name: op.target });
      return appendMore(t("Still reading files"), op.more);
    case "list":
      if (op.target && op.more) return t("Still listing {path} +{more}", { path: op.target, more: op.more });
      if (op.target) return t("Still listing {path}", { path: op.target });
      return appendMore(t("Still listing files"), op.more);
    case "search": {
      const base = op.query && op.path
        ? t("Still searching for {query} in {path}", { query: op.query, path: op.path })
        : op.query
          ? t("Still searching for {query}", { query: op.query })
          : op.path
            ? t("Still searching in {path}", { path: op.path })
            : t("Still searching");
      return appendMore(base, op.more);
    }
    case "run":
      return appendMore(op.target ? t("Still running {target}", { target: op.target }) : t("Still running command"), op.more);
    case "tests":
      return appendMore(op.crate ? t("Still running tests ({crate})", { crate: op.crate }) : t("Still running tests"), op.more);
    case "check_types":
      return appendMore(t("Still checking types"), op.more);
    case "build":
      return appendMore(op.sub ? t("Still building ({sub})", { sub: op.sub }) : t("Still building"), op.more);
    case "edit":
      return appendMore(op.target ? t("Still editing {name}", { name: op.target }) : t("Still editing files"), op.more);
    case "write":
      return appendMore(op.target ? t("Still writing {name}", { name: op.target }) : t("Still running command"), op.more);
    case "custom":
      return t("Still running {label}", { label: formatLiveTailOpLabel(op) });
  }
}

function formatReadOp(exeLower: string, tokens: readonly string[]): LiveTailOp {
  const args = tokens.slice(1);
  if (exeLower === "get-content" || exeLower === "gc") {
    const file = extractPowerShellPath(args);
    return file ? { kind: "read", target: file } : { kind: "read" };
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
      return file ? { kind: "read", target: file } : { kind: "read" };
    }
    return { kind: "read" };
  }
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if ((exeLower === "head" || exeLower === "tail") && (token === "-n" || token === "-c")) {
      i++;
      continue;
    }
    if (token.startsWith("-")) continue;
    const file = safeBasename(token);
    return file ? { kind: "read", target: file } : { kind: "read" };
  }
  return { kind: "read" };
}

function formatSearchOp(exeLower: string, tokens: readonly string[]): LiveTailOp {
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
  return buildSearchOp(rawQuery, rawPath);
}

function buildSearchOp(rawQuery: unknown, rawPath: unknown, structuredPath = false): LiveTailOp {
  const query = safeSearchQuery(rawQuery) ?? undefined;
  const path = safeShortPath(rawPath, structuredPath) ?? undefined;
  return { kind: "search", ...(query ? { query } : {}), ...(path ? { path } : {}) };
}

function formatListOp(exeLower: string, tokens: readonly string[]): LiveTailOp {
  const args = tokens.slice(1);
  if (exeLower === "get-childitem" || exeLower === "gci") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if ((lower === "-path" || lower === "-literalpath") && args[i + 1] != null) {
        const target = safeShortPath(args[++i]);
        return target ? { kind: "list", target } : { kind: "list" };
      }
    }
  }
  for (const token of args) {
    if (token.startsWith("-")) continue;
    const target = safeShortPath(token);
    return target ? { kind: "list", target } : { kind: "list" };
  }
  return { kind: "list" };
}

function formatTestRunnerOp(tokens: readonly string[]): LiveTailOp {
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "run" || token === "watch" || token === "--") continue;
    if (token.startsWith("-")) {
      if (!token.includes("=") && ["-c", "--config", "-p", "--project", "-t", "--testNamePattern", "-k"].includes(token)) i++;
      continue;
    }
    const file = safeBasename(token);
    if (file && /\.(?:test|spec)\.[A-Za-z0-9]+$|^test_.*\.py$|_test\.[A-Za-z0-9]+$/i.test(file)) {
      return { kind: "run", target: file };
    }
  }
  return { kind: "tests" };
}

function formatInterpreterOp(exeLower: string, tokens: readonly string[]): LiveTailOp | null {
  const args = tokens.slice(1);
  if (exeLower === "blender") {
    let blendFile: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if ((token === "--python" || token === "-P") && args[i + 1] != null) {
        const script = safeBasename(args[i + 1]);
        if (script) return { kind: "run", target: script };
        i++;
        continue;
      }
      if (!token.startsWith("-") && /\.blend$/i.test(token)) blendFile ??= safeBasename(token);
    }
    return { kind: "run", target: blendFile ?? "blender" };
  }
  if (POWERSHELL_SHELLS.has(exeLower)) {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if ((lower === "-file" || lower === "-f") && args[i + 1] != null) {
        const script = safeBasename(args[i + 1]);
        return script ? { kind: "run", target: script } : null;
      }
    }
    return null;
  }
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const lower = token.toLowerCase();
    if (["python", "python3", "python2", "py"].includes(exeLower) && token === "-m" && args[i + 1] != null) {
      const mod = args[i + 1];
      if (mod === "pytest" || mod === "unittest") return formatTestRunnerOp(args.slice(i + 1));
      return { kind: "run", target: SAFE_MODULE_PATTERN.test(mod) ? mod : exeLower };
    }
    if (["-c", "-e", "--eval", "-p", "--print"].includes(lower) || (exeLower === "php" && lower === "-r")) {
      return SHELL_LAUNCHERS.has(exeLower) ? null : { kind: "run", target: exeLower };
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && INTERPRETER_VALUE_FLAGS.has(lower)) i++;
      continue;
    }
    const script = safeBasename(token);
    if (script) return { kind: "run", target: script };
    break;
  }
  return SHELL_LAUNCHERS.has(exeLower) ? null : { kind: "run", target: safeProgramName(tokens[0]) ?? exeLower };
}

function formatCargoOp(tokens: readonly string[]): LiveTailOp {
  let index = 1;
  while (index < tokens.length && (tokens[index].startsWith("+") || tokens[index].startsWith("-"))) index++;
  const sub = safeSubcommandWord(tokens[index]);
  if (!sub) return { kind: "run", target: "cargo" };
  const lower = sub.toLowerCase();
  if (lower === "test" || lower === "nextest") {
    for (let i = index + 1; i < tokens.length; i++) {
      if ((tokens[i] === "-p" || tokens[i] === "--package") && tokens[i + 1] != null) {
        const crate = safeSubcommandWord(tokens[i + 1]);
        if (crate) return { kind: "tests", crate };
      }
    }
    return { kind: "tests" };
  }
  return { kind: "run", target: `cargo ${lower}` };
}

function formatPackageRunnerOp(exeLower: string, tokens: readonly string[]): LiveTailOp | null {
  let index = 1;
  if (tokens[index] === "exec" || tokens[index] === "run" || tokens[index] === "x") index++;
  const inner = tokens.slice(index);
  if (inner.length === 0) return { kind: "run", target: exeLower };
  if (exeLower === "bun" && index === 1 && /\.(?:[cm]?[jt]sx?)$/i.test(inner[0])) {
    return formatInterpreterOp("bun", tokens);
  }
  const innerExe = commandBasename(inner[0]);
  if (innerExe === "tsc") return { kind: "check_types" };
  if (TEST_RUNNERS.has(innerExe) || innerExe === "test" || innerExe.startsWith("test:")) {
    return formatTestRunnerOp(inner);
  }
  if (["biome", "eslint", "prettier", "tsx", "ts-node"].includes(innerExe)) {
    return formatTokensOp(inner, "");
  }
  const script = safeSubcommandWord(inner[0]);
  return { kind: "run", target: script ? `${exeLower} ${script}` : exeLower };
}

function formatTokensOp(rawTokens: readonly string[], segmentText: string): LiveTailOp | null {
  let tokens = [...rawTokens];
  if (tokens.length === 0) return null;
  if (POSIX_SHELLS.has(commandBasename(tokens[0])) && /build\.(?:sh|ps1)$/i.test(tokens[1] ?? "")) {
    tokens = tokens.slice(1);
  }
  const exeLower = commandBasename(tokens[0]);
  if (PACKAGE_RUNNERS.has(exeLower)) return formatPackageRunnerOp(exeLower, tokens);
  if (exeLower === "tsc") return { kind: "check_types" };
  if (exeLower === "build.sh" || exeLower === "build.ps1") {
    const sub = safeSubcommandWord(tokens[1]);
    return sub ? { kind: "build", sub } : { kind: "build" };
  }
  if (TEST_RUNNERS.has(exeLower) || (exeLower === "node" && tokens.includes("--test"))) {
    return formatTestRunnerOp(tokens);
  }
  if (exeLower === "cargo") return formatCargoOp(tokens);
  if (exeLower === "git") {
    let index = 1;
    while (index < tokens.length && tokens[index].startsWith("-")) {
      index += !tokens[index].includes("=") && GIT_VALUE_FLAGS.has(tokens[index]) ? 2 : 1;
    }
    const sub = safeSubcommandWord(tokens[index]);
    return sub ? { kind: "custom", text: `git ${sub}` } : { kind: "run", target: "git" };
  }
  if (exeLower === "apply_patch") {
    const match = segmentText.match(/\*\*\* (?:Update|Add|Delete) File: ([^\r\n]+)/);
    const file = safeBasename(match?.[1]);
    return file ? { kind: "edit", target: file } : { kind: "edit" };
  }
  if (DOMIOS_BINARIES.has(exeLower)) {
    const subs: string[] = [];
    for (let i = 1; i < tokens.length && subs.length < 3; i++) {
      const word = safeSubcommandWord(tokens[i]);
      if (!word) break;
      subs.push(word);
    }
    return subs.length ? { kind: "custom", text: `domios ${subs.join(" ")}` } : { kind: "run", target: "domios" };
  }
  if (READERS.has(exeLower) || (exeLower === "sed" && tokens[1] === "-n")) return formatReadOp(exeLower, tokens);
  if (SEARCHERS.has(exeLower)) return formatSearchOp(exeLower, tokens);
  if (LISTERS.has(exeLower)) return formatListOp(exeLower, tokens);
  if (WRITERS.has(exeLower)) {
    const file = extractPowerShellPath(tokens.slice(1));
    if (file) return { kind: "write", target: file };
    const program = safeProgramName(tokens[0]);
    return program ? { kind: "run", target: program } : { kind: "run" };
  }
  if (SCRIPT_INTERPRETERS.has(exeLower) || SHELL_LAUNCHERS.has(exeLower) || exeLower === "blender") {
    return formatInterpreterOp(exeLower, tokens);
  }
  const program = safeProgramName(tokens[0]);
  return program ? { kind: "run", target: program } : null;
}

function formatSegmentOp(segment: ShellSegment): LiveTailOp | null {
  let start = commandArgvStart(segment.argv);
  while (start < segment.argv.length && (segment.argv[start] === "command" || segment.argv[start] === "nohup")) start++;
  if (segment.script) {
    const program = safeProgramName(segment.argv[start]);
    return program ? { kind: "run", target: program } : null;
  }
  return formatTokensOp(segment.argv.slice(start), segment.text);
}

function parseCommandWithDialect(command: string, argv: readonly string[] | undefined, dialectHint?: ShellDialect) {
  const direct = parseShellComposition(command, argv);
  if (direct || argv) return direct;
  if (dialectHint === "powershell") return parseShellComposition(command, ["pwsh", "-Command", command]);
  if (dialectHint === "cmd") return parseShellComposition(command, ["cmd", "/c", command]);
  return null;
}

function summarizeCommandOp(
  command: string,
  argv?: readonly string[],
  dialectHint?: ShellDialect,
): LiveTailOp | null {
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
  const op = formatSegmentOp(primary[0]);
  if (!op) return null;
  return chains.length > 1 ? { ...op, more: chains.length - 1 } : op;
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

function uniqueOps(ops: readonly (LiveTailOp | null)[]): LiveTailOp[] {
  const seen = new Set<string>();
  const out: LiveTailOp[] = [];
  for (const op of ops) {
    if (!op) continue;
    const key = normalizeCompare(formatLiveTailOpLabel(op));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(op);
  }
  return out;
}

function formatStructuredActions(
  rawActions: unknown,
  outerDialect: ShellDialect,
): { op: LiveTailOp; structured: boolean } | null {
  if (!Array.isArray(rawActions) || rawActions.length === 0) return null;
  const actions = rawActions.slice(0, MAX_ACTIONS).map(asRecord);
  if (actions.every((action) => action.type === "read")) {
    const names = uniqueStrings(actions.map((action) => safeBasename(action.name, true) ?? safeBasename(action.path, true)));
    const op: LiveTailOp = names.length > 1
      ? { kind: "read", target: names[0], more: names.length - 1 }
      : names.length === 1
        ? { kind: "read", target: names[0] }
        : { kind: "read" };
    return { op, structured: true };
  }
  if (actions.every((action) => action.type === "listFiles")) {
    const paths = uniqueStrings(actions.map((action) => safeShortPath(action.path, true)));
    const op: LiveTailOp = paths.length > 1
      ? { kind: "list", target: paths[0], more: paths.length - 1 }
      : paths.length === 1
        ? { kind: "list", target: paths[0] }
        : { kind: "list" };
    return { op, structured: true };
  }
  if (actions.every((action) => action.type === "search" || action.type === "listFiles")) {
    const ops = uniqueOps(actions.map((action): LiveTailOp => {
      if (action.type === "listFiles") {
        const path = safeShortPath(action.path, true);
        return path ? { kind: "list", target: path } : { kind: "list" };
      }
      return buildSearchOp(action.query, action.path, true);
    }));
    const first = ops[0] ?? { kind: "search" as const };
    const op: LiveTailOp = ops.length > 1 ? { ...first, more: ops.length - 1 } : first;
    return { op, structured: true };
  }
  const ops = uniqueOps(actions.map((action): LiveTailOp | null => {
    if (action.type === "read") {
      const name = safeBasename(action.name, true) ?? safeBasename(action.path, true);
      return name ? { kind: "read", target: name } : { kind: "read" };
    }
    if (action.type === "listFiles") {
      const path = safeShortPath(action.path, true);
      return path ? { kind: "list", target: path } : { kind: "list" };
    }
    if (action.type === "search") return buildSearchOp(action.query, action.path, true);
    return typeof action.command === "string"
      ? summarizeCommandOp(action.command, undefined, outerDialect)
      : null;
  }));
  if (ops.length === 0) return null;
  const op: LiveTailOp = ops.length > 1 ? { ...ops[0], more: ops.length - 1 } : ops[0];
  return { op, structured: false };
}

function projectedNonCommandKindOp(message: NormalizedChatMessage, rawCommand: string): LiveTailOp | null {
  const title = typeof message.toolTitle === "string" ? compactLine(message.toolTitle) : "";
  if (message.toolKind === "read") {
    if (/^read\s+/i.test(title)) {
      const target = title.replace(/^read\s+/i, "").trim();
      if (target && !hasControlOrBidi(target) && !hasSecret(target) && !hasExpansion(target) && !containsOpaqueId(target)) {
        return { kind: "read", target };
      }
    }
    const cleanTitle = meaningfulHumanSummary(title, rawCommand);
    if (cleanTitle) return { kind: "custom", text: cleanTitle };
    const file = safeBasename(message.toolSummary, true);
    return file ? { kind: "read", target: file } : { kind: "read" };
  }
  if (message.toolKind === "search") {
    if (/^search\s+/i.test(title)) {
      const target = title.replace(/^search\s+/i, "").trim();
      if (target && !hasControlOrBidi(target) && !hasSecret(target) && !hasExpansion(target) && !containsOpaqueId(target)) {
        return { kind: "search", query: target };
      }
    }
    const cleanTitle = meaningfulHumanSummary(title, rawCommand);
    if (cleanTitle) return { kind: "custom", text: cleanTitle };
    const query = safeSearchQuery(message.toolSummary);
    return query ? { kind: "search", query } : { kind: "search" };
  }
  return null;
}

function resolveLiveTailOp(message: NormalizedChatMessage): { op: LiveTailOp; summary?: string } {
  const fields = asRecord(message.toolInput);
  if (!isCommandBacked(message, fields)) {
    const label = chatLiveOperationFullLabel(message);
    const rawSummary = typeof fields.toolSummary === "string" ? fields.toolSummary.trim() : "";
    const summary = rawSummary && normalizeCompare(rawSummary) !== normalizeCompare(label) ? rawSummary : undefined;
    return { op: { kind: "custom", text: label }, ...(summary ? { summary } : {}) };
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
    const label = formatLiveTailOpLabel(actions.op);
    const extra = explicitSummaries.find((item) => normalizeCompare(item) !== normalizeCompare(label));
    return { op: actions.op, ...(extra ? { summary: extra } : {}) };
  }

  const projected = projectedNonCommandKindOp(message, raw.command);
  if (projected) {
    const label = formatLiveTailOpLabel(projected);
    const extra = explicitSummaries.find((item) => normalizeCompare(item) !== normalizeCompare(label));
    return { op: projected, ...(extra ? { summary: extra } : {}) };
  }

  if (explicitSummaries.length > 0) {
    const [primary, secondary] = explicitSummaries;
    return { op: { kind: "custom", text: primary }, ...(secondary ? { summary: secondary } : {}) };
  }

  if (actions) return { op: actions.op };

  if (!raw.oversized && raw.command) {
    const parsed = summarizeCommandOp(raw.command, raw.argv, outerDialect);
    if (parsed) return { op: parsed };
  }

  // Only inspect toolSummary when no raw command was supplied, avoiding raw-script fallback dumps.
  if (!raw.oversized && !raw.command && typeof message.toolSummary === "string" && message.toolSummary.trim()) {
    const cleanSummary = meaningfulHumanSummary(message.toolSummary, "");
    if (cleanSummary) return { op: { kind: "custom", text: cleanSummary } };
    const parsedSummary = summarizeCommandOp(message.toolSummary);
    if (parsedSummary) return { op: parsedSummary };
  }

  return { op: { kind: "run" } };
}

export function chatLiveTailAriaLabel(input: string | NormalizedChatMessage): string {
  if (typeof input !== "string") {
    return formatLiveTailOpAriaLabel(resolveLiveTailOp(input).op);
  }
  if (getLocale() === "en" && GERUND_PREFIX.test(input)) {
    // i18n-ignore: English-only gerund compatibility branch for legacy string overload; structured message path translates whole phrases
    return `Still ${input[0].toLowerCase()}${input.slice(1)}`;
  }
  return t("Still running {label}", { label: input });
}

export function chatLiveTailPresentation(message: NormalizedChatMessage): ChatLiveTailPresentation {
  const { op, summary } = resolveLiveTailOp(message);
  return { label: formatLiveTailOpLabel(op), ...(summary ? { summary } : {}) };
}

export function chatLiveTailLabel(message: NormalizedChatMessage): string {
  return chatLiveTailPresentation(message).label;
}

function resolveNonCommandLiveOp(message: NormalizedChatMessage, fields: Record<string, unknown>): LiveTailOp {
  const name = (message.toolName ?? "").trim();
  const diffPath = Array.isArray(message.fileDiffs) && message.fileDiffs.length > 0 && typeof message.fileDiffs[0]?.path === "string"
    ? message.fileDiffs[0].path
    : undefined;
  const locPath = Array.isArray(message.toolLocations) && message.toolLocations.length > 0 && typeof message.toolLocations[0]?.path === "string"
    ? message.toolLocations[0].path
    : undefined;
  const rawFile = diffPath ?? locPath ?? fields.file_path ?? fields.filePath ?? fields.path ?? fields.target_file ?? fields.TargetFile;
  const file = safeBasename(rawFile, true) ?? safeBasename(message.toolSummary, true);

  if (message.toolKind === "read" || /^(?:Read|read_file|view_file)$/i.test(name)) {
    return file ? { kind: "read", target: file } : { kind: "read" };
  }
  if (/^(?:Write|write_file|write_to_file)$/i.test(name)) {
    return file ? { kind: "write", target: file } : { kind: "write" };
  }
  if (message.toolKind === "edit" || /apply_patch|^(?:Edit|MultiEdit|replace_file_content|multi_replace_file_content)$/i.test(name)) {
    return file ? { kind: "edit", target: file } : { kind: "edit" };
  }
  if (message.toolKind === "search" || /^(?:Grep|Glob|grep_search|find_by_name|list_dir)$/i.test(name)) {
    if (/^(?:Glob|find_by_name|list_dir)$/i.test(name)) {
      const target = safeShortPath(fields.path ?? fields.DirectoryPath ?? fields.SearchDirectory ?? message.toolSummary, true);
      return target ? { kind: "list", target } : { kind: "list" };
    }
    const query = safeSearchQuery(fields.pattern ?? fields.query ?? fields.Query ?? message.toolSummary) ?? undefined;
    const path = safeShortPath(fields.path ?? fields.SearchPath, true) ?? undefined;
    return { kind: "search", ...(query ? { query } : {}), ...(path ? { path } : {}) };
  }
  const title = meaningfulHumanSummary(message.toolTitle, "")
    ?? meaningfulHumanSummary(message.toolDescription, "")
    ?? meaningfulHumanSummary(name, "");
  return title ? { kind: "custom", text: title } : { kind: "custom", text: "" };
}

function formatLiveTurnOp(op: LiveTailOp, verbOnly: boolean, extraCount: number, commandBacked: boolean): string {
  const more = (op.more ?? 0) + (extraCount > 0 ? extraCount : 0);
  const moreOpt = more > 0 ? more : undefined;
  let text: string;
  switch (op.kind) {
    case "read":
      text = !verbOnly && op.target && moreOpt
        ? t("Reading {name} +{more}", { name: op.target, more: moreOpt }, "live")
        : !verbOnly && op.target
          ? t("Reading {name}", { name: op.target }, "live")
          : appendMore(t("Reading files", undefined, "live"), moreOpt);
      return clip(text);
    case "edit":
      text = !verbOnly && op.target && moreOpt
        ? t("Editing {name} +{more}", { name: op.target, more: moreOpt }, "live")
        : !verbOnly && op.target
          ? t("Editing {name}", { name: op.target }, "live")
          : appendMore(t("Editing files", undefined, "live"), moreOpt);
      return clip(text);
    case "write":
      text = !verbOnly && op.target && moreOpt
        ? t("Writing {name} +{more}", { name: op.target, more: moreOpt }, "live")
        : !verbOnly && op.target
          ? t("Writing {name}", { name: op.target }, "live")
          : appendMore(t("Writing files", undefined, "live"), moreOpt);
      return clip(text);
    case "search":
      text = verbOnly
        ? t("Searching", undefined, "live")
        : op.query && op.path
          ? t("Searching for {query} in {path}", { query: op.query, path: op.path }, "live")
          : op.query
            ? t("Searching for {query}", { query: op.query }, "live")
            : op.path
              ? t("Searching in {path}", { path: op.path }, "live")
              : t("Searching", undefined, "live");
      return clip(appendMore(text, moreOpt));
    case "list":
      text = !verbOnly && op.target && moreOpt
        ? t("Listing {path} +{more}", { path: op.target, more: moreOpt }, "live")
        : !verbOnly && op.target
          ? t("Listing {path}", { path: op.target }, "live")
          : appendMore(t("Listing files", undefined, "live"), moreOpt);
      return clip(text);
    case "tests":
      text = !verbOnly && op.crate
        ? t("Running tests ({crate})", { crate: op.crate }, "live")
        : t("Running tests", undefined, "live");
      return clip(appendMore(text, moreOpt));
    case "check_types":
      return clip(appendMore(t("Checking types", undefined, "live"), moreOpt));
    case "build":
      text = !verbOnly && op.sub
        ? t("Building ({sub})", { sub: op.sub }, "live")
        : t("Building", undefined, "live");
      return clip(appendMore(text, moreOpt));
    case "run":
      text = !verbOnly && op.target
        ? t("Running: {command}", { command: op.target }, "live")
        : t("Running a command", undefined, "live");
      return clip(appendMore(text, moreOpt));
    case "custom":
      if (verbOnly || !op.text) {
        return clip(appendMore(
          commandBacked ? t("Running a command", undefined, "live") : t("Using a tool", undefined, "live"),
          moreOpt,
        ));
      }
      text = commandBacked
        ? t("Running: {command}", { command: op.text }, "live")
        : t("Using {title}", { title: op.text }, "live");
      return clip(appendMore(text, moreOpt));
  }
}

/** First-person live-line label for a running tool call, with safe naming and optional verb-only mode. */
export function formatLiveTurnToolLabel(
  message: NormalizedChatMessage,
  options?: { verbOnly?: boolean; extraCount?: number },
): string {
  const fields = asRecord(message.toolInput);
  const commandBacked = isCommandBacked(message, fields);
  const op = commandBacked ? resolveLiveTailOp(message).op : resolveNonCommandLiveOp(message, fields);
  return formatLiveTurnOp(op, options?.verbOnly === true, options?.extraCount ?? 0, commandBacked);
}

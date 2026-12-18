// Reading and editing the MCP servers in a harness's own settings files. Each provider supplies a
// dialect; hidden values never leave this module and nothing is written unless the whole edit holds.

import { ioFileTransaction } from "../../packages/plugin-sdk/src/ioPrograms";
import type { HostIo, HostIoSteps } from "../../packages/plugin-sdk/src/io";
import { withoutSecrets } from "./redact";

export const MASK = "••••";
const CHECK_TIMEOUT_MS = 10_000;
const MAX_FILE = 4 * 1024 * 1024;

export type McpScope = "user" | "local" | "project";
export type Raw = Record<string, unknown>;

export interface McpFields {
  command?: string;
  args: string[];
  url?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  /** Names forwarded from the environment, for harnesses that declare them apart from values. */
  envFrom: string[];
  cwd?: string;
  enabled: boolean;
}

export interface McpSource { scope: McpScope; path: string }

/** One settings file, parsed far enough to list and replace server entries. */
export interface McpDocument {
  servers: Record<string, Raw>;
  /** The file with that one server replaced, added or (null) removed. */
  replace(name: string, raw: Raw | null): string;
  /** How one entry reads in the file, for the preview. */
  show(name: string, raw: Raw): string;
}

export interface McpPlace {
  cwd: string;
  home: string;
  /** The config folder of the tab's own account, when the host resolved one. */
  configHome?: string;
  windows: boolean;
  env(name: string): string | null;
}

export interface McpDialect {
  /** Whether a server can be turned off in the file itself. */
  toggle: boolean;
  /** How to refer to an environment variable instead of typing a value. */
  envHint: string;
  sources(place: McpPlace): HostIoSteps<McpSource[]>;
  open(source: McpSource, text: string | null, place: McpPlace): McpDocument;
  read(raw: Raw): McpFields;
  write(fields: McpFields, previous: Raw | undefined): Raw;
  expand?(value: string, place: McpPlace): string;
}

export interface McpDraftValue { name: string; value: string | null }

export type McpChange =
  | { kind: "put"; scope: McpScope; name: string; create: boolean; command?: string; args?: string[]; url?: string; env?: McpDraftValue[]; headers?: McpDraftValue[] }
  | { kind: "remove"; scope: McpScope; name: string }
  | { kind: "enable"; scope: McpScope; name: string; enabled: boolean };

export interface McpEntry {
  name: string;
  scope: McpScope;
  file: string;
  transport: "stdio" | "http";
  command?: string;
  args: string[];
  url?: string;
  env: string[];
  headers: string[];
  envFrom: string[];
  enabled: boolean;
}

export interface McpFile { scope: McpScope; path: string; exists: boolean; error?: string }

export type McpConfigResult =
  | { ok: true; op: "list"; files: McpFile[]; servers: McpEntry[]; toggle: boolean; envHint: string }
  | { ok: true; op: "plan"; path: string; before: string | null; after: string | null; revision: string }
  | { ok: true; op: "apply"; path: string }
  | { ok: true; op: "check"; answered: boolean; summary: string; output: string }
  | { ok: false; error: string };

export interface McpHost {
  io: HostIo;
  homeDir(): string | null;
  envGet(name: string): string | null;
  platform(): string;
}

export interface McpConfigRequest {
  op: "list" | "plan" | "apply" | "check";
  cwd: string;
  configHome?: string;
  change?: McpChange;
  revision?: string;
  scope?: McpScope;
  name?: string;
}

class Refusal extends Error {}

export function refuse(message: string): never {
  throw new Refusal(message);
}

export function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function stringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
}

export function joinPath(root: string, ...parts: string[]): string {
  return [root.replace(/[\\/]+$/, ""), ...parts].join("/");
}

export function expandHome(path: string, home: string): string {
  return path.replace(/^~(?=$|[\\/])/, home);
}

// ── hidden values ────────────────────────────────────────────────────────────

const SECRET_NAME = /(token|secret|passw|pwd|credential|auth|cookie|api[_-]?key|access[_-]?key|(^|[-_])key$)/i;
const KNOWN_KEY = /(sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[baprs]-[\w-]{10,}|A[KS]IA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,}|glpat-[\w-]{16,}|hf_[A-Za-z0-9]{16,}|eyJ[\w-]{10,}(\.[\w-]+)+)/;

export function maskUrl(url: string): string {
  const [head, ...query] = url.split("?");
  const bare = head
    .replace(/(\/\/)[^/]*@/, `$1${MASK}@`)
    .replace(/(?<=\/)(?=[^/]*\d)(?=[^/]*[A-Za-z])[A-Za-z0-9_-]{24,}(?=\/|$)/g, MASK);
  if (!query.length) return bare;
  return `${bare}?${query.join("?").replace(/=[^&#]*/g, `=${MASK}`)}`;
}

function maskArg(arg: string, previous: string): string {
  if (/^--?[\w-]+$/.test(previous) && SECRET_NAME.test(previous) && !arg.startsWith("-")) return MASK;
  const pair = /^([^=\s:]+=)(.+)$/s.exec(arg);
  if (pair && SECRET_NAME.test(pair[1])) return pair[1] + MASK;
  const header = /^([\w-]+:\s*)(.+)$/s.exec(arg);
  if (header && SECRET_NAME.test(header[1])) return header[1] + MASK;
  if (/\b(bearer|basic)\s+\S/i.test(arg) || KNOWN_KEY.test(arg)) return MASK;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(arg) ? maskUrl(arg) : arg;
}

export function maskArgs(args: readonly string[]): string[] {
  return args.map((arg, i) => maskArg(arg, args[i - 1] ?? ""));
}

/** The submitted arguments with each untouched hidden one put back. */
function restoreArgs(next: readonly string[], previous: readonly string[]): string[] {
  const shown = maskArgs(previous);
  return next.map((arg, i) => {
    if (!arg.includes(MASK)) return arg;
    if (shown[i] === arg) return previous[i];
    const matches = shown.flatMap((item, at) => item === arg ? [previous[at]] : []);
    if (new Set(matches).size === 1) return matches[0];
    return refuse(`Type the hidden value in argument ${i + 1} again.`);
  });
}

function restoreUrl(next: string, previous: string | undefined): string {
  if (!next.includes(MASK)) return next;
  if (previous && maskUrl(previous) === next) return previous;
  return refuse("Type the hidden part of the address again.");
}

function restoreValues(
  draft: McpDraftValue[] | undefined,
  previous: Record<string, string>,
  what: string,
  valid: RegExp,
): Record<string, string> {
  const out: Record<string, string> = {};
  const has = (record: Record<string, string>, key: string) => Object.prototype.hasOwnProperty.call(record, key);
  for (const { name, value } of draft ?? []) {
    if (!valid.test(name) || name === "__proto__") refuse(`"${name}" is not a usable ${what} name.`);
    if (has(out, name)) refuse(`The ${what} "${name}" is listed twice.`);
    if (value === null && !has(previous, name)) refuse(`Type a value for ${name}.`);
    if (value !== null && value.includes(MASK)) refuse(`Type the value for ${name} again.`);
    out[name] = value ?? previous[name];
  }
  return out;
}

/** An entry as it may be shown: every value that could be a secret is replaced. */
export function maskRaw(raw: unknown, key = ""): unknown {
  if (Array.isArray(raw)) {
    const texts = raw.every((item) => typeof item === "string");
    if (!texts) return raw.map((item) => maskRaw(item));
    // Names of forwarded variables are not values.
    return key === "env_vars" ? raw : maskArgs(raw as string[]);
  }
  if (isRecord(raw)) {
    // A table such as env_http_headers holds variable names, not values.
    if (/^env_/i.test(key)) return raw;
    const values = /^(env|environment|headers|http_headers)$/i.test(key);
    return Object.fromEntries(Object.entries(raw).map(([name, item]) => [
      name,
      values && typeof item === "string" ? MASK : maskRaw(item, name),
    ]));
  }
  if (typeof raw !== "string") return raw;
  if (/^url$/i.test(key)) return maskUrl(raw);
  if (key === "command") return maskArg(raw, "");
  // A field that only names an environment variable holds no value of its own.
  if (/env_?(var|headers?)/i.test(key)) return raw;
  return SECRET_NAME.test(key) || KNOWN_KEY.test(raw) ? MASK : raw;
}

// ── list, preview, write ─────────────────────────────────────────────────────

function revisionOf(text: string | null): string {
  if (text === null) return "absent";
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function entryOf(dialect: McpDialect, source: McpSource, name: string, raw: Raw): McpEntry {
  const fields = dialect.read(raw);
  return {
    name,
    scope: source.scope,
    file: source.path,
    transport: fields.url ? "http" : "stdio",
    ...(fields.command ? { command: maskArg(fields.command, "") } : {}),
    args: maskArgs(fields.args),
    ...(fields.url ? { url: maskUrl(fields.url) } : {}),
    env: Object.keys(fields.env),
    headers: Object.keys(fields.headers),
    envFrom: fields.envFrom,
    enabled: fields.enabled,
  };
}

/** The whole edit, computed from the file's text alone. */
export function planChange(dialect: McpDialect, source: McpSource, text: string | null, change: McpChange, place: McpPlace) {
  const document = dialect.open(source, text, place);
  const { name } = change;
  const previous = Object.prototype.hasOwnProperty.call(document.servers, name) ? document.servers[name] : undefined;
  let next: Raw | null = null;
  if (change.kind === "put") {
    if (change.create && previous) refuse(`A server named ${name} is already in this file.`);
    if (change.create && !/^[A-Za-z0-9_-]{1,64}$/.test(name)) refuse("Use letters, digits, - or _ in the name.");
    if (name === "__proto__") refuse("Choose another name.");
    if (!change.create && !previous) refuse(`${name} is no longer in this file.`);
    const before = previous ? dialect.read(previous) : undefined;
    const command = change.command?.trim();
    const url = change.url?.trim();
    if (!command === !url) refuse("Give either a command or an address.");
    if (url && !/^https?:\/\/[^\s/]+/i.test(url)) refuse("The address must start with http:// or https://.");
    next = dialect.write({
      command: command ? restoreArgs([command], before?.command ? [before.command] : [])[0] : undefined,
      args: command ? restoreArgs(change.args ?? [], before?.args ?? []) : [],
      url: url ? restoreUrl(url, before?.url) : undefined,
      env: command ? restoreValues(change.env, before?.env ?? {}, "variable", /^[A-Za-z_][A-Za-z0-9_]*$/) : {},
      headers: url ? restoreValues(change.headers, before?.headers ?? {}, "header", /^[A-Za-z0-9-]+$/) : {},
      envFrom: [],
      cwd: before?.cwd,
      enabled: before?.enabled ?? true,
    }, previous);
  } else {
    if (!previous) refuse(`${name} is no longer in this file.`);
    if (change.kind === "enable") {
      if (!dialect.toggle) refuse("This harness cannot turn a server off in its settings file.");
      next = dialect.write({ ...dialect.read(previous!), enabled: change.enabled }, previous);
    }
  }
  const show = (raw: Raw | undefined | null) => raw ? document.show(name, maskRaw(raw) as Raw) : null;
  return { text: document.replace(name, next), before: show(previous), after: show(next) };
}

function* readText(io: HostIo, path: string): HostIoSteps<string | null> {
  if (!(yield* io.fs.fileExists(path))) return null;
  const size = io.fs.fileSize ? yield* io.fs.fileSize(path) : null;
  if (size !== null && size > MAX_FILE) refuse(`${path} is too large to edit here.`);
  const text = yield* io.fs.readFile(path);
  if (text === null) refuse(`${path} cannot be read.`);
  return text;
}

/** The file a write must land in; a linked project file could point anywhere, so it is refused. */
function* writablePath(io: HostIo, source: McpSource): HostIoSteps<string> {
  if (!(yield* io.fs.isSymlink(source.path))) return source.path;
  if (source.scope !== "user") refuse("This project file is a link. Edit it by hand.");
  const real = yield* io.fs.canonicalPath(source.path);
  return real ?? refuse("This settings file is a link to a file that cannot be found.");
}

function* listServers(io: HostIo, dialect: McpDialect, place: McpPlace): HostIoSteps<McpConfigResult> {
  const files: McpFile[] = [];
  const servers: McpEntry[] = [];
  for (const source of yield* dialect.sources(place)) {
    const file: McpFile = { ...source, exists: false };
    files.push(file);
    try {
      const text = yield* readText(io, source.path);
      file.exists = text !== null;
      for (const [name, raw] of Object.entries(dialect.open(source, text, place).servers)) {
        if (isRecord(raw)) servers.push(entryOf(dialect, source, name, raw));
      }
    } catch (error) {
      file.error = messageOf(error);
    }
  }
  return { ok: true, op: "list", files, servers, toggle: dialect.toggle, envHint: dialect.envHint };
}

function messageOf(error: unknown): string {
  if (error instanceof Refusal) return error.message;
  const said = error instanceof Error ? error.message : String(error);
  // A parser's own words can quote the file, so only this module's sentences pass as they are.
  return /^(The settings file|This file|This entry)/.test(said) ? said : "The settings file could not be read.";
}

function* sourceFor(dialect: McpDialect, place: McpPlace, scope: McpScope | undefined): HostIoSteps<McpSource> {
  const source = (yield* dialect.sources(place)).find((item) => item.scope === scope);
  return source ?? refuse("This harness has no settings file for that scope.");
}

function* edit(io: HostIo, dialect: McpDialect, place: McpPlace, request: McpConfigRequest): HostIoSteps<McpConfigResult> {
  const change = request.change ?? refuse("There is no change to make.");
  const source = yield* sourceFor(dialect, place, change.scope);
  if (request.op === "plan") {
    const text = yield* readText(io, source.path);
    const plan = planChange(dialect, source, text, change, place);
    return { ok: true, op: "plan", path: source.path, before: plan.before, after: plan.after, revision: revisionOf(text) };
  }
  const path = yield* writablePath(io, source);
  // The host's lock opens and locks the file it is given, so it never gets the settings file itself.
  const lock = joinPath(place.home, ".domios", "mcp-config.lock");
  return yield* ioFileTransaction(io.fs, [lock], function* (): HostIoSteps<McpConfigResult> {
    const text = yield* readText(io, path);
    if (revisionOf(text) !== request.revision) refuse("The file changed since you saw this. Review the change again.");
    const plan = planChange(dialect, source, text, change, place);
    const folder = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
    if (folder && !(yield* io.fs.makeDirs(folder))) refuse(`${folder} could not be created. Nothing changed.`);
    if (!(yield* io.fs.writeFileAtomic(path, plan.text))) refuse(`${path} could not be written. Nothing changed.`);
    return { ok: true, op: "apply", path: source.path };
  });
}

// ── run a server once ────────────────────────────────────────────────────────

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "domios-check", version: "1" } },
});

/** A server's own words with everything that could be a key taken out. */
export function safeOutput(text: string, hidden: readonly string[]): string {
  let out = text;
  for (const value of [...hidden].sort((a, b) => b.length - a.length)) {
    if (value.length >= 4) out = out.split(value).join(MASK);
  }
  return out.split("\n").map((line) => withoutSecrets(line.trimEnd())).filter(Boolean).slice(-20).join("\n").slice(-4000);
}

function answeredInitialize(stdout: string): boolean {
  return stdout.split("\n").some((line) => {
    try {
      const message = JSON.parse(line) as { id?: unknown; result?: unknown };
      return message.id === 1 && message.result !== undefined;
    } catch {
      return false;
    }
  });
}

function* runOnce(io: HostIo, dialect: McpDialect, place: McpPlace, request: McpConfigRequest): HostIoSteps<McpConfigResult> {
  const source = yield* sourceFor(dialect, place, request.scope);
  const text = yield* readText(io, source.path);
  const servers = dialect.open(source, text, place).servers;
  const name = request.name ?? "";
  const raw = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : refuse(`${name} is no longer in this file.`);
  const fields = dialect.read(raw);
  const expand = (value: string) => dialect.expand?.(value, place) ?? value;
  const env = Object.fromEntries(Object.entries(fields.env).map(([key, value]) => [key, expand(value)]));
  const headers = Object.fromEntries(Object.entries(fields.headers).map(([key, value]) => [key, expand(value)]));
  const args = fields.args.map(expand);
  const hidden = [
    ...Object.values(env),
    ...Object.values(headers),
    ...args.filter((arg, i) => maskArg(arg, args[i - 1] ?? "") !== arg),
  ];
  if (fields.url) return yield* checkAddress(io, expand(fields.url), headers, [...hidden, expand(fields.url)]);
  const command = expand(fields.command ?? refuse("This server has no command."));
  const base = fields.cwd || place.cwd;
  const local = (value: string) => /^\.\.?[\\/]/.test(value) ? joinPath(base, value) : value;
  const ran = yield* io.exec({
    bin: local(command),
    args: args.map(local),
    env,
    conversation: [{ stdin: `${INITIALIZE}\n`, awaitResponseIds: [1] }],
    timeoutMs: CHECK_TIMEOUT_MS,
  });
  const stdout = ran.stdout ?? "";
  const answered = answeredInitialize(stdout);
  const notProtocol = stdout.split("\n").filter((line) => line.trim() && !line.trim().startsWith("{")).join("\n");
  const failure = ran.error ?? "";
  const summary = answered
    ? "It started and answered."
    : ran.code === undefined
      ? "The program could not be started. Check that it is installed and the command is right."
      : /timed out/.test(failure)
        ? `No answer in ${CHECK_TIMEOUT_MS / 1000} seconds.`
        : `It stopped with exit code ${ran.code} before answering.`;
  const said = [notProtocol, ran.stderr ?? "", ran.code === undefined ? failure : ""].filter(Boolean).join("\n");
  return { ok: true, op: "check", answered, summary, output: answered ? "" : safeOutput(said, hidden) };
}

function* checkAddress(io: HostIo, url: string, headers: Record<string, string>, hidden: string[]): HostIoSteps<McpConfigResult> {
  const reply = yield* io.fetch({
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: INITIALIZE,
    timeoutMs: CHECK_TIMEOUT_MS,
  });
  const status = reply.status ?? 0;
  const answered = status >= 200 && status < 300;
  const summary = answered
    ? "The address answered."
    : status === 401 || status === 403
      ? `The address answered HTTP ${status}. It needs a sign-in or a key.`
      : status
        ? `The address answered HTTP ${status}.`
        : "The address could not be reached.";
  const said = answered ? "" : (reply.body || reply.error || "");
  return { ok: true, op: "check", answered, summary, output: safeOutput(said, hidden) };
}

export function* runMcpConfig(host: McpHost, dialect: McpDialect, request: McpConfigRequest): HostIoSteps<McpConfigResult> {
  try {
    const home = host.homeDir() ?? refuse("The home folder is unavailable.");
    const place: McpPlace = {
      cwd: request.cwd,
      home,
      configHome: request.configHome,
      windows: host.platform() === "windows",
      env: (name) => host.envGet(name),
    };
    if (!place.cwd) refuse("This tab has no working folder.");
    if (request.op === "list") return yield* listServers(host.io, dialect, place);
    if (request.op === "check") return yield* runOnce(host.io, dialect, place, request);
    if (request.op === "plan" || request.op === "apply") return yield* edit(host.io, dialect, place, request);
    return refuse("Unknown request.");
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

// ── JSON settings ────────────────────────────────────────────────────────────

/** A JSON settings file whose servers sit at `key`; everything else is written back as it was. */
export function jsonDocument(text: string | null, key: string[]): McpDocument {
  let root: Raw = {};
  if (text?.trim()) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) throw new Error();
      root = parsed;
    } catch {
      refuse("The settings file is not plain JSON (comments or a syntax error). Edit it by hand.");
    }
  }
  let at: unknown = root;
  for (const part of key) at = isRecord(at) ? at[part] : undefined;
  const servers = isRecord(at) ? (at as Record<string, Raw>) : {};
  return {
    servers,
    show: (name, raw) => JSON.stringify({ [name]: raw }, null, 2),
    replace(name, raw) {
      let parent = root;
      for (const part of key) {
        if (parent[part] === undefined) parent[part] = {};
        const next = parent[part];
        if (!isRecord(next)) refuse(`The settings file holds something else under "${part}". Edit it by hand.`);
        parent = next as Raw;
      }
      if (raw) parent[name] = raw;
      else delete parent[name];
      const indent = /\n([ \t]+)\S/.exec(text ?? "")?.[1] ?? "  ";
      const out = JSON.stringify(root, null, indent);
      return (text === null || text.endsWith("\n") ? `${out}\n` : out).replace(/\n/g, text?.includes("\r\n") ? "\r\n" : "\n");
    },
  };
}

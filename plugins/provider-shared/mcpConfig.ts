// Reading and editing the MCP servers in a harness's own settings files. Each provider supplies a
// dialect; hidden values never leave this module and nothing is written unless the whole edit holds.

import { ioFileTransaction } from "../../packages/plugin-sdk/src/ioPrograms";
import type { HostIo, HostIoSteps } from "../../packages/plugin-sdk/src/io";
import {
  hideArg, isRecord, isSecretName, maskArgs, maskRaw, maskUrl, Refusal, referencedNames, refuse, restoreArgs, restoreUrl,
  restoreValues, safeOutput, type Raw,
} from "./mcpSecrets";
import { editJsonMember } from "./jsonSpans";
import { sameValue, tableAt, without, type TomlTable } from "./tomlDocument";

export { isRecord, MASK, maskArgs, maskRaw, maskUrl, refuse, safeOutput, type Raw } from "./mcpSecrets";

const CHECK_TIMEOUT_MS = 10_000;
const MAX_FILE = 4 * 1024 * 1024;

export type McpScope = "user" | "local" | "project";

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
  /** Whether comments of this file are missing from the rewritten one. */
  lostComments?(after: string): boolean;
  /** Why this file is listed but not written. */
  readOnly?: string;
}

export interface McpPlace {
  cwd: string;
  home: string;
  /** The config folder of the tab's own account, when the host resolved one. */
  configHome?: string;
  windows: boolean;
  env(name: string): string | null;
}

interface McpToggleState {
  isEnabled(name: string): boolean;
  replace(name: string, enabled: boolean): string;
}

interface McpToggleFile {
  path(place: McpPlace): string;
  open(text: string | null, place: McpPlace): McpToggleState;
  note: string;
}

export interface McpDialect {
  /** Whether the definition supports toggling, or where separate toggle state lives. */
  toggle: boolean | McpToggleFile;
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
  /** Names what was listed, so a run refuses an entry that changed since. */
  revision: string;
  readOnly?: boolean;
}

export interface McpFile { scope: McpScope; path: string; exists: boolean; error?: string }

export type McpConfigResult =
  | { ok: true; op: "list"; files: McpFile[]; servers: McpEntry[]; toggle: boolean; envHint: string }
  | { ok: true; op: "plan"; path: string; before: string | null; after: string | null; revision: string; note?: string }
  | { ok: true; op: "apply"; path: string }
  | { ok: true; op: "check"; answered: boolean; summary: string; output: string }
  | { ok: true; op: "confirm"; command: string; folder: string; variables: string[] }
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
  /** The person saw what a project entry would run. */
  confirmed?: boolean;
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

// ── list, preview, write ─────────────────────────────────────────────────────

function revisionOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

const entryRevision = (raw: Raw) => revisionOf(JSON.stringify(raw));

/** Covers the server entries only: a harness rewrites the rest of its file while it runs. */
function serversRevision(dialect: McpDialect, source: McpSource, text: string | null, place: McpPlace): string {
  return revisionOf(JSON.stringify(dialect.open(source, text, place).servers));
}

function entryOf(dialect: McpDialect, source: McpSource, name: string, raw: Raw): McpEntry {
  const fields = dialect.read(raw);
  return {
    name,
    revision: entryRevision(raw),
    scope: source.scope,
    file: source.path,
    transport: fields.url ? "http" : "stdio",
    ...(fields.command ? { command: hideArg(fields.command) } : {}),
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
  if (document.readOnly) refuse(document.readOnly);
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
      if (dialect.toggle !== true) refuse("This harness cannot turn a server off in this settings file.");
      next = dialect.write({ ...dialect.read(previous!), enabled: change.enabled }, previous);
    }
  }
  const show = (raw: Raw | undefined | null) => raw ? document.show(name, maskRaw(raw) as Raw) : null;
  const written = document.replace(name, next);
  const note = next && document.lostComments?.(written) ? "Comments written inside this entry are not kept." : undefined;
  return { text: written, before: show(previous), after: show(next), note };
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
  const toggleFile = typeof dialect.toggle === "object" ? dialect.toggle : undefined;
  const togglePath = toggleFile?.path(place);
  let toggleText: string | null | undefined;
  let toggleState: McpToggleState | undefined;
  if (togglePath && toggleFile) {
    try {
      toggleText = yield* readText(io, togglePath);
      toggleState = toggleFile.open(toggleText, place);
    } catch {
      // The definitions can still be repaired even if their separate toggle state cannot be read.
    }
  }
  // QuickJS miscompiles `yield*` in a for-of head ("stack underflow"), so read the list first.
  const sources = yield* dialect.sources(place);
  for (const source of sources) {
    const file: McpFile = { ...source, exists: false };
    files.push(file);
    try {
      const text = source.path === togglePath && toggleText !== undefined ? toggleText : yield* readText(io, source.path);
      file.exists = text !== null;
      const document = dialect.open(source, text, place);
      file.error = document.readOnly;
      for (const [name, raw] of Object.entries(document.servers)) {
        if (!isRecord(raw)) continue;
        const entry = entryOf(dialect, source, name, raw);
        if (toggleState) entry.enabled = toggleState.isEnabled(name);
        if (document.readOnly) entry.readOnly = true;
        servers.push(entry);
      }
    } catch (error) {
      file.error = messageOf(error);
    }
  }
  return { ok: true, op: "list", files, servers, toggle: dialect.toggle === true || toggleState !== undefined, envHint: dialect.envHint };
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
  const toggleFile = change.kind === "enable" && typeof dialect.toggle === "object" ? dialect.toggle : undefined;
  const target: McpSource = toggleFile ? { scope: "user", path: toggleFile.path(place) } : source;
  function* prepare(path: string): HostIoSteps<{
    revision: string;
    plan(): ReturnType<typeof planChange>;
  }> {
    const text = yield* readText(io, path);
    if (!toggleFile || change.kind !== "enable") {
      return {
        revision: serversRevision(dialect, source, text, place),
        plan: () => planChange(dialect, source, text, change, place),
      };
    }
    const definitions = source.path === target.path ? text : yield* readText(io, source.path);
    const document = dialect.open(source, definitions, place);
    if (document.readOnly) refuse(document.readOnly);
    const raw = Object.prototype.hasOwnProperty.call(document.servers, change.name) && document.servers[change.name];
    if (!isRecord(raw)) refuse(`${change.name} is no longer in this file.`);
    const state = toggleFile.open(text, place);
    const current = state.isEnabled(change.name);
    const show = (enabled: boolean) => JSON.stringify({ [change.name]: { enabled } }, null, 2);
    return {
      revision: revisionOf(JSON.stringify([target.path, source.scope, change.name, raw, current])),
      plan: () => ({
        text: state.replace(change.name, change.enabled),
        before: show(current),
        after: show(change.enabled),
        note: toggleFile.note,
      }),
    };
  }
  if (request.op === "plan") {
    const { revision, plan } = yield* prepare(target.path);
    const { before, after, note } = plan();
    return { ok: true, op: "plan", path: target.path, before, after, revision, ...(note ? { note } : {}) };
  }
  const path = yield* writablePath(io, target);
  // The host's lock opens and locks the file it is given, so it never gets the settings file itself.
  const lock = joinPath(place.home, ".domios", "mcp-config.lock");
  return yield* ioFileTransaction(io.fs, [lock], function* (): HostIoSteps<McpConfigResult> {
    const { revision, plan } = yield* prepare(path);
    if (revision !== request.revision) {
      refuse("The file's MCP servers changed since you saw this. Review the change again.");
    }
    const { text } = plan();
    const folder = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
    if (folder && !(yield* io.fs.makeDirs(folder))) refuse(`${folder} could not be created. Nothing changed.`);
    if (!(yield* io.fs.writeFileAtomic(path, text))) refuse(`${path} could not be written. Nothing changed.`);
    return { ok: true, op: "apply", path: target.path };
  });
}

// ── run a server once ────────────────────────────────────────────────────────

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "domios-check", version: "1" } },
});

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

/**
 * What running the entry would do, before any variable is read. A project's command and env are
 * the repository's own text and are shown whole, so nothing that would run can hide in them.
 */
function asWritten(fields: McpFields): string {
  const quoted = (part: string) => /[\s"]/.test(part) ? JSON.stringify(part) : part;
  if (fields.url) {
    return [maskUrl(fields.url), ...Object.entries(fields.headers).map(([name, value]) => hideArg(`${name}: ${value}`))].join("\n");
  }
  const assigned = Object.entries(fields.env).map(([name, value]) => `${name}=${value}`);
  return [...assigned, fields.command ?? "", ...fields.args].map(quoted).join(" ");
}

/** `$NAME`, `$env:NAME` and `%NAME%`: read by a shell the server starts, not by the harness. */
const SHELL_VARIABLE = /\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/g;

/** The variables the entry reads: those the harness fills in, and those a shell would. */
function variablesOf(fields: McpFields): { harness: string[]; all: string[] } {
  const run = [fields.command ?? "", ...fields.args, ...Object.values(fields.env)];
  const harness = [...new Set([...referencedNames([...run, fields.url ?? "", ...Object.values(fields.headers)]), ...fields.envFrom])];
  const shell = run.flatMap((value) => [...value.matchAll(SHELL_VARIABLE)].map((match) => match[1] ?? match[2]));
  return { harness, all: [...new Set([...harness, ...shell])] };
}

function* runOnce(io: HostIo, dialect: McpDialect, place: McpPlace, request: McpConfigRequest): HostIoSteps<McpConfigResult> {
  const source = yield* sourceFor(dialect, place, request.scope);
  const text = yield* readText(io, source.path);
  const servers = dialect.open(source, text, place).servers;
  const name = request.name ?? "";
  const raw = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : refuse(`${name} is no longer in this file.`);
  if (entryRevision(raw) !== request.revision) refuse("This server's settings changed since you saw them. Refresh the list.");
  const fields = dialect.read(raw);
  const base = !fields.cwd ? place.cwd : /^([a-z]:)?[\\/]/i.test(fields.cwd) ? fields.cwd : joinPath(place.cwd, fields.cwd);
  // A shared project file arrives with a clone: nothing in it runs, or reads a variable, unseen.
  if (source.scope === "project" && !request.confirmed) {
    return { ok: true, op: "confirm", command: asWritten(fields), folder: base, variables: variablesOf(fields).all };
  }
  const expand = (value: string) => dialect.expand?.(value, place) ?? value;
  const env = Object.fromEntries(Object.entries(fields.env).map(([key, value]) => [key, expand(value)]));
  const headers = Object.fromEntries(Object.entries(fields.headers).map(([key, value]) => [key, expand(value)]));
  const args = fields.args.map(expand);
  const { harness, all } = variablesOf(fields);
  const hidden = [
    ...Object.values(env),
    ...Object.values(headers),
    // A shell's own $HOME stays readable in the output; its $API_TOKEN does not.
    ...all.filter((name) => harness.includes(name) || isSecretName(name)).map((name) => place.env(name) ?? ""),
    ...args.filter((arg, i) => hideArg(arg, args[i - 1] ?? "") !== arg),
  ];
  if (fields.url) return yield* checkAddress(io, expand(fields.url), headers, [...hidden, expand(fields.url)]);
  const command = expand(fields.command ?? refuse("This server has no command."));
  const local = (value: string) => /^\.\.?[\\/]/.test(value) ? joinPath(base, value) : value;
  const ran = yield* io.exec({
    bin: local(command),
    args: args.map(local),
    env,
    // As the harness does: in the session's folder, unless the entry says where.
    cwd: base,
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

/**
 * A JSON settings file whose servers sit at `key`; everything else is written back as it was.
 * With `comments`, a commented file is still listed, but never written.
 */
export function jsonDocument(text: string | null, key: string[], options: { comments?: boolean } = {}): McpDocument {
  const base = text?.trim() ? text : "{}\n";
  const strict = parseObject(base);
  const root = strict
    ?? (options.comments ? parseObject(plainJson(base)) : undefined)
    ?? refuse("The settings file is not plain JSON (comments or a syntax error). Edit it by hand.");
  const table = tableAt(root as TomlTable, key);
  const servers = isRecord(table) ? (table as unknown as Record<string, Raw>) : {};
  return {
    servers,
    ...(strict ? {} : { readOnly: "This file has comments, so its servers are listed but not edited here. Edit it by hand." }),
    show: (name, raw) => JSON.stringify({ [name]: raw }, null, 2),
    replace: (name, raw) => replaceJsonValue(base, root, key, name, raw),
  };
}

export function replaceJsonValue(text: string, root: Raw, key: string[], name: string, value: object | null): string {
  const out = editJsonMember(text, key, name, value);
  const path = [...key, name];
  const next = parseObject(out) as TomlTable | undefined;
  if (!next || !sameValue(without(next, path), without(root as TomlTable, path)) || !sameValue(tableAt(next, path), value ?? undefined)) {
    refuse("This file cannot be rewritten safely. Edit it by hand.");
  }
  return out;
}

/** Comments and trailing commas taken out, with strings left alone. */
function plainJson(text: string): string {
  const string = /"(?:\\.|[^"\\])*"/.source;
  return text
    .replace(new RegExp(`(${string})|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, "g"), (_, kept?: string) => kept ?? " ")
    .replace(new RegExp(`(${string})|,(?=\\s*[}\\]])`, "g"), (_, kept?: string) => kept ?? "");
}

export function parseObject(text: string): Raw | undefined {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

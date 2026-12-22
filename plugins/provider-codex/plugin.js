"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins/provider-codex/src/plugin.ts
var plugin_exports = {};
__export(plugin_exports, {
  codexProfileInstanceId: () => codexProfileInstanceId,
  codexProfileTabId: () => codexProfileTabId,
  default: () => plugin_default,
  inspectCodexProfiles: () => inspectCodexProfiles,
  manageCodexProfiles: () => manageCodexProfiles,
  releaseCodexProfile: () => releaseCodexProfile,
  sweepCodexProfiles: () => sweepCodexProfiles
});
module.exports = __toCommonJS(plugin_exports);

// plugins/provider-shared/usageRecord.ts
var object = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
var count = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : void 0;
function timestamp(value, now) {
  const seconds = count(value.timestamp);
  if (seconds !== void 0) return seconds;
  if (typeof value.timestamp === "string" && value.timestamp.endsWith("Z")) {
    const ms = Date.parse(value.timestamp);
    if (Number.isFinite(ms) && ms >= 0) return Math.floor(ms / 1e3);
  }
  const created = count(object(value.time).created);
  return created === void 0 ? now : Math.floor(created / 1e3);
}

// plugins/provider-codex/src/usageRecord.ts
function tokens(raw) {
  const usage3 = object(raw), input = count(usage3.input_tokens);
  if (input === void 0) return null;
  return { input, uncached_input: Math.max(0, input - (count(usage3.cached_input_tokens) ?? 0)), output: count(usage3.output_tokens) ?? 0 };
}
function parseUsageRecord(raw, now) {
  const value = object(raw), at = timestamp(value, now);
  if (value.type === "compacted") return { kind: "compaction", timestamp: at };
  const info = object(object(value.payload).info), cumulative = object(info.total_token_usage), input = count(cumulative.input_tokens), last = tokens(info.last_token_usage);
  if (input !== void 0) {
    const output = count(cumulative.output_tokens) ?? 0;
    return { kind: "cumulative", timestamp: at, total: { input, cached_input: count(cumulative.cached_input_tokens) ?? 0, output, total: count(cumulative.total_tokens) ?? input + output }, last };
  }
  return last ? { kind: "response", timestamp: at, response_id: null, tokens: last } : null;
}

// packages/plugin-sdk/src/fileDiffs.ts
function recordedPatchDiff(path, patch, kind) {
  if (!path.trim()) return [];
  const hunks = [];
  let current;
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      current = { oldStart: Number(header[1]), oldLines: Number(header[2] ?? 1), newStart: Number(header[3]), newLines: Number(header[4] ?? 1), lines: [] };
      hunks.push(current);
    } else if (current) {
      if (!/^[ +\-\\]/.test(line)) return [];
      current.lines.push(line);
    }
  }
  if (hunks.some((h) => h.lines.filter((l) => /^[ -]/.test(l)).length !== h.oldLines || h.lines.filter((l) => /^[ +]/.test(l)).length !== h.newLines)) return [];
  if (!hunks.length && kind === "modify") return [];
  const lines2 = hunks.flatMap((h) => h.lines);
  return [{
    path,
    kind,
    additions: lines2.filter((l) => l.startsWith("+")).length,
    deletions: lines2.filter((l) => l.startsWith("-")).length,
    hunks
  }];
}

// packages/plugin-sdk/src/ioPrograms.ts
function* ioValue(request2) {
  return yield request2;
}
function* ioMap(values, project) {
  const result = [];
  for (let index = 0; index < values.length; index++) result.push(yield* project(values[index], index));
  return result;
}
function* ioFilter(values, predicate) {
  const result = [];
  for (let index = 0; index < values.length; index++) if (yield* predicate(values[index], index)) result.push(values[index]);
  return result;
}
function defineProviderIo(source, io) {
  const exports = { ...source };
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (typeof value !== "function") continue;
    exports[key] = function(...args) {
      const result = value.apply(source, args);
      return result && typeof result.next === "function" ? io().run(result) : result;
    };
  }
  return exports;
}
function* ioEncoded(steps) {
  return JSON.stringify(yield* steps);
}
function* ioJson(request2, nullable = false) {
  const value = yield* ioValue(request2);
  return nullable && value == null ? null : JSON.stringify(value);
}
function* ioResolve(value) {
  if (value && typeof value.next === "function") return yield* value;
  return value;
}
function* ioFileTransaction(fs, paths, work) {
  const locks = [];
  try {
    for (const path of [...new Set(paths)].sort()) {
      const parent = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
      if (parent && !(yield* fs.makeDirs(parent))) return { ok: false, error: "integration directory is unavailable" };
      const lock = yield* fs.lockFile(path);
      if (!lock) return { ok: false, error: "integration files are busy" };
      locks.push(lock);
    }
    return yield* work();
  } finally {
    for (const lock of locks.reverse()) yield* fs.unlockFile(lock);
  }
}

// packages/plugin-sdk/src/remoteTasks.ts
var RemoteTaskController = class {
  constructor(storage, backend, assertCurrent = () => {
  }) {
    this.storage = storage;
    this.backend = backend;
    this.assertCurrent = assertCurrent;
  }
  *create(tabId, providerId, environment, branch, prompt) {
    this.assertCurrent();
    if (this.backend.capability.availability.status !== "available") {
      throw new Error(this.backend.capability.availability.reason);
    }
    if (!branch.trim() || !prompt.trim()) throw new Error("A branch and task are required");
    const environments = this.backend.environments();
    if (!environments.some((row3) => row3.id === environment.id && row3.accountRef === environment.accountRef)) {
      throw new Error("Choose an environment available to this account");
    }
    const claim = {
      revision: 0,
      providerId,
      executionMode: this.backend.capability.mode,
      backend: this.backend.capability.backend,
      environmentId: environment.id,
      accountRef: environment.accountRef,
      branch,
      phase: "creating",
      snapshot: null
    };
    if (!(yield* ioResolve(this.storage.compareExchange(tabId, null, claim)))) {
      throw new Error("This tab already has a remote task; creation was not repeated");
    }
    let acknowledgement;
    this.assertCurrent();
    try {
      acknowledgement = yield* ioResolve(this.backend.create({ environmentId: environment.id, accountRef: environment.accountRef, branch, prompt }));
      if (!acknowledgement.taskId) throw new Error("Missing remote task acknowledgement");
    } catch {
      this.assertCurrent();
      const uncertain = { ...claim, revision: 1, phase: "create_uncertain" };
      yield* ioResolve(this.storage.compareExchange(tabId, claim.revision, uncertain));
      return uncertain;
    }
    const bound = {
      ...claim,
      revision: 1,
      phase: "bound",
      snapshot: { taskId: acknowledgement.taskId, attempt: null, status: "pending", result: "", diff: null, cursor: null, error: null }
    };
    this.assertCurrent();
    if (!(yield* ioResolve(this.storage.compareExchange(tabId, claim.revision, bound)))) {
      throw new Error("Remote creation was acknowledged but its binding could not be saved; do not submit again");
    }
    return bound;
  }
  *restore(tabId) {
    this.assertCurrent();
    const binding = yield* ioResolve(this.storage.read(tabId));
    this.assertCurrent();
    if (!binding) return null;
    if (binding.executionMode !== this.backend.capability.mode) throw new Error("Remote execution mode does not match the stored tab");
    if (binding.backend !== this.backend.capability.backend) throw new Error("Remote backend does not match the stored tab");
    if (binding.phase !== "bound" || !binding.snapshot) {
      if (binding.phase === "create_uncertain") return binding;
      const uncertain = { ...binding, revision: binding.revision + 1, phase: "create_uncertain" };
      if (!(yield* ioResolve(this.storage.compareExchange(tabId, binding.revision, uncertain)))) return yield* ioResolve(this.storage.read(tabId));
      return uncertain;
    }
    const snapshot = yield* ioResolve(this.backend.read(binding));
    this.assertCurrent();
    if (snapshot.taskId !== binding.snapshot.taskId) throw new Error("Remote response belongs to a different task");
    const updated = { ...binding, revision: binding.revision + 1, snapshot };
    if (!(yield* ioResolve(this.storage.compareExchange(tabId, binding.revision, updated)))) return yield* ioResolve(this.storage.read(tabId));
    return updated;
  }
};

// packages/plugin-sdk/src/remoteTaskStorage.ts
var RemoteTaskFileStorage = class {
  constructor(fs, root) {
    this.fs = fs;
    this.root = root;
  }
  path(tabId) {
    if (!/^[a-zA-Z0-9_-]+$/.test(tabId)) throw new Error("Invalid remote tab storage identity");
    return `${this.root}/${tabId}.json`;
  }
  *read(tabId) {
    return yield* this.readFile(this.path(tabId));
  }
  *readFile(path) {
    const raw = yield* this.fs.readFile(path);
    if (raw === null) return null;
    const binding = JSON.parse(raw);
    if (!binding || !Number.isSafeInteger(binding.revision) || binding.revision < 0 || !["creating", "create_uncertain", "bound"].includes(binding.phase) || ![binding.providerId, binding.executionMode, binding.backend, binding.environmentId, binding.accountRef, binding.branch].every((value) => typeof value === "string" && value.length > 0) || binding.phase === "bound" && (!binding.snapshot || typeof binding.snapshot.taskId !== "string" || !binding.snapshot.taskId)) {
      throw new Error("Stored remote task binding is invalid; creation was not repeated");
    }
    return binding;
  }
  *compareExchange(tabId, revision, next) {
    const path = this.path(tabId);
    if (!(yield* this.fs.makeDirs(this.root))) throw new Error("Remote task storage is unavailable");
    const lock = yield* this.fs.lockFile(`${path}.lock`);
    if (!lock) throw new Error("Remote task storage is busy; creation was not repeated");
    try {
      if (((yield* this.readFile(path))?.revision ?? null) !== revision) return false;
      if (!(yield* this.fs.writeFileAtomic(path, JSON.stringify(next)))) throw new Error("Remote task binding could not be saved");
      return true;
    } finally {
      yield* this.fs.unlockFile(lock);
    }
  }
};

// packages/plugin-sdk/src/activityLabel.ts
var MAX_LABEL_CHARS = 60;
var POWERSHELL = /* @__PURE__ */ new Set(["pwsh", "powershell"]);
var POSIX_SHELLS = /* @__PURE__ */ new Set(["bash", "sh", "zsh"]);
function executableName(token) {
  const leaf = token.split(/[\\/]+/).filter(Boolean).pop() ?? token;
  return leaf.replace(/\.(exe|cmd|bat|com)$/i, "");
}
function unquoteWhole(value) {
  const trimmed = value.trim();
  if (trimmed.length < 2 || !['"', "'"].includes(trimmed[0]) || trimmed[0] !== trimmed[trimmed.length - 1]) return trimmed;
  if (!/^"(?:[^"\\]|\\.)*"$/.test(trimmed) && !/^'[^']*'$/.test(trimmed)) return trimmed;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "string" ? parsed : trimmed;
  } catch {
    return trimmed.slice(1, -1);
  }
}
function tokenize(source) {
  const tokens2 = [];
  const starts = [];
  let current = "";
  let open = false;
  let quote = "";
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === "\\" && quote === '"' && source[i + 1] === '"') current += source[++i];
      else if (char === quote) quote = "";
      else current += char;
    } else if (char === '"' || char === "'") {
      if (!open) {
        starts.push(i);
        open = true;
      }
      quote = char;
    } else if (/\s/.test(char)) {
      if (open) {
        tokens2.push(current);
        current = "";
        open = false;
      }
    } else {
      if (!open) {
        starts.push(i);
        open = true;
      }
      current += char;
    }
  }
  if (open) tokens2.push(current);
  return { tokens: tokens2, rest: (index) => index < starts.length ? source.slice(starts[index]) : "" };
}
function argvParsed(argv) {
  const display2 = argv.map((argument) => argument === "" || /[\s"']/.test(argument) ? JSON.stringify(argument) : argument);
  return { tokens: argv, rest: (index) => display2.slice(index).join(" ") };
}
function isCommandSwitch(name, option) {
  const flag = option.toLowerCase();
  if (POWERSHELL.has(name)) return flag === "-command" || flag === "-c";
  if (POSIX_SHELLS.has(name)) return /^-[a-z]*c$/.test(flag);
  return name === "cmd" && (flag === "/c" || flag === "/k");
}
function innerCommand(parsed) {
  const name = executableName(parsed.tokens[0] ?? "").toLowerCase();
  if (!POWERSHELL.has(name) && !POSIX_SHELLS.has(name) && name !== "cmd") return null;
  for (let i = 1; i < parsed.tokens.length; i++) {
    if (!isCommandSwitch(name, parsed.tokens[i])) continue;
    const inner = POSIX_SHELLS.has(name) ? parsed.tokens[i + 1] ?? "" : parsed.rest(i + 1);
    return inner.trim() ? unquoteWhole(inner) : null;
  }
  return null;
}
function compact(value) {
  return value.split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
}
function clip(value) {
  const chars = Array.from(value);
  if (chars.length <= MAX_LABEL_CHARS) return value;
  const head = chars.slice(0, MAX_LABEL_CHARS - 1).join("");
  const boundary = head.lastIndexOf(" ");
  return (boundary > 30 ? head.slice(0, boundary) : head).trimEnd() + "\u2026";
}
function unwrapCommand(command, depth = 0) {
  let parsed;
  if (Array.isArray(command) && command.length > 0 && command.every((part2) => typeof part2 === "string")) {
    parsed = argvParsed(command);
  } else if (typeof command === "string") {
    parsed = tokenize(unquoteWhole(command).replace(/^&\s+/, ""));
  } else {
    return "";
  }
  if (parsed.tokens.length === 0) return "";
  const inner = innerCommand(parsed);
  if (inner !== null && depth < 8) return unwrapCommand(inner, depth + 1);
  const source = parsed.rest(0);
  const stripped = source.replace(/^(?:Set-Location|cd)\s+(?:"[^"]*"|'[^']*'|[^;&\r\n]+)\s*(?:&&|;)\s*/i, "");
  if (stripped !== source && depth < 8) return unwrapCommand(stripped, depth + 1);
  const rest = parsed.rest(1);
  return compact(`${executableName(parsed.tokens[0])}${rest ? " " + rest : ""}`);
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function activityCommand(tool) {
  const input = record(tool.toolInput);
  const command = input.cmd ?? input.command ?? input.CommandLine ?? input.commandLine ?? input.command_line ?? tool.toolDetail ?? (tool.toolKind === "command" ? tool.toolSummary : void 0);
  return Array.isArray(command) ? argvParsed(command.map(String)).rest(0) : typeof command === "string" ? command : "";
}
function basename(value) {
  return value.split(/[\\/]/).pop() || "file";
}
function activityLabel(tool) {
  const input = record(tool.toolInput);
  const name = tool.toolName ?? "";
  const file = (Array.isArray(tool.fileDiffs) ? record(tool.fileDiffs[0]).path : void 0) ?? input.file_path ?? input.path;
  if (tool.toolKind === "edit" || /apply_patch|^(?:Edit|Write|MultiEdit)$/i.test(name)) {
    const patch = typeof tool.toolInput === "string" ? tool.toolInput : String(input.patch ?? input.input ?? "");
    const path = typeof file === "string" ? file : patch.match(/\*\*\* (?:Update|Add|Delete) File: (.+)/)?.[1] ?? tool.toolSummary;
    return path ? clip(`Editing ${basename(path.split(/\r?\n/)[0])}`) : "Editing files";
  }
  if (tool.toolKind === "read" || /^(?:Read|read_file)$/i.test(name)) {
    return typeof file === "string" ? clip(`Reading ${basename(file)}`) : "Reading files";
  }
  if (tool.toolKind !== "command" && input.cmd === void 0 && input.command === void 0) {
    return clip(compact(tool.toolTitle || name || "Working"));
  }
  const command = activityCommand(tool);
  if (!command) return clip(compact(tool.toolTitle || name || "Working"));
  const unwrapped = unwrapCommand(command);
  const parsed = tokenize(unwrapped);
  let tokens2 = parsed.tokens;
  if (POSIX_SHELLS.has(executableName(tokens2[0] ?? "")) && /build\.(?:sh|ps1)$/i.test(tokens2[1] ?? "")) tokens2 = tokens2.slice(1);
  if (["npx", "pnpm", "npm", "yarn", "bun"].includes(executableName(tokens2[0] ?? "").toLowerCase())) {
    tokens2 = tokens2.slice(1);
    if (["exec", "run", "x"].includes(tokens2[0])) tokens2 = tokens2.slice(1);
  }
  const exe = executableName(tokens2[0] ?? "").toLowerCase();
  if (exe === "tsc") return "Checking types";
  if (["vitest", "jest", "test"].includes(exe) || exe === "node" && tokens2.includes("--test")) return "Running tests";
  if (exe === "build.sh" || exe === "build.ps1") return clip(`Build: ${tokens2[1] || "build"}`);
  if (exe === "git") {
    let index = 1;
    while (tokens2[index]?.startsWith("-")) index += ["-C", "-c", "--git-dir", "--work-tree"].includes(tokens2[index]) ? 2 : 1;
    return clip(`git ${tokens2[index] || ""}`.trim());
  }
  if (exe === "apply_patch") {
    const path = command.match(/\*\*\* (?:Update|Add|Delete) File: ([^\r\n]+)/)?.[1];
    return path ? clip(`Editing ${basename(path)}`) : "Editing files";
  }
  if (exe === "rg" || exe === "grep") return "Searching";
  if (["cat", "get-content"].includes(exe) || exe === "sed" && tokens2[1] === "-n") {
    const args = tokens2.slice(exe === "sed" ? 3 : 1);
    const path = args.find((token) => !token.startsWith("-"));
    return path ? clip(`Reading ${basename(path)}`) : "Reading files";
  }
  return clip(unwrapped) || "Working";
}

// plugins/provider-shared/runPromptStep.ts
function bytes(text8) {
  let count3 = 0;
  for (const point of text8) {
    const code = point.codePointAt(0);
    count3 += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  }
  return count3;
}
function bounded(text8) {
  if (bytes(JSON.stringify(text8)) <= 60 * 1024) return text8;
  let points = Array.from(text8);
  while (bytes(JSON.stringify(points.join("") + "\n[truncated]")) > 60 * 1024) points = points.slice(0, Math.floor(points.length * 0.9));
  return points.join("") + "\n[truncated]";
}
function runPromptSteps(getHost, options = {}) {
  function update2(job, reply) {
    if (reply.state === "running") return { job, state: "running", outcome: null, outputs: {} };
    if (reply.state === "unknown" || reply.state === "canceled") return { job, state: reply.state, outcome: null, outputs: {} };
    const done = reply.state === "done" && typeof reply.text === "string" && reply.text.trim().length > 0;
    return { job, state: "succeeded", outcome: done ? "done" : "failed", outputs: { text: [{ kind: "text", text: bounded(done ? reply.text : "The agent run failed.") }] } };
  }
  return {
    blueprintSubmit(request2) {
      const params = request2.params;
      const failed2 = () => update2(request2.context.operation, { state: "failed" });
      if (typeof params.prompt !== "string" || !params.prompt.trim() || params.prompt.length > 32768 || typeof params.cwd !== "string" || params.cwd.length > 1024 || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(params.cwd) || params.model !== void 0 && (typeof params.model !== "string" || !params.model.trim() || params.model.length > 128)) return failed2();
      const timeout = params.timeout_ms ?? 6e5;
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 36e5) return failed2();
      const context = request2.inputs.context?.[0];
      let prompt = params.prompt;
      if (context) {
        if (context.kind !== "text") return failed2();
        const fence = "`".repeat(Math.max(3, ...Array.from(context.text.matchAll(/`+/g), (match) => match[0].length + 1)));
        prompt += `

Context:
${fence}text
${context.text}
${fence}`;
      }
      if (bytes(prompt) > 48 * 1024) return failed2();
      return getHost().start({ prompt, cwd: params.cwd, model: params.model, timeoutMs: timeout, ...options }, (reply) => {
        if (reply.error === "launch_unconfirmed" || reply.error === "transport_unconfirmed") return update2(request2.context.operation, { state: "unknown" });
        return typeof reply.run === "string" ? { job: reply.run, state: "running", outcome: null, outputs: {} } : failed2();
      });
    },
    blueprintReconcile(request2) {
      const job = request2.job ?? request2.context.operation;
      return getHost().await(job, (reply) => update2(job, reply));
    },
    blueprintCancel(request2) {
      const job = request2.job ?? request2.context.operation;
      return getHost().cancel(job, (reply) => update2(job, reply));
    }
  };
}

// plugins/provider-shared/sessionRecords.ts
function* sessionRecords(input, accepts) {
  if (typeof input !== "string") {
    for (const record7 of input) yield { row: record7.row, value: record7.value };
    return;
  }
  const lines2 = String(input || "").split("\n");
  for (let row3 = 0; row3 < lines2.length; row3++) {
    const line = lines2[row3];
    if (!line || accepts && !accepts(line)) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    yield { row: row3, value };
  }
}

// plugins/provider-shared/readHome.ts
function effectiveReadPath(inheritedHome, fallback, subpath, separator) {
  if (!inheritedHome) return fallback;
  if (!subpath) return inheritedHome;
  return inheritedHome + (/[\\/]$/.test(inheritedHome) ? "" : separator) + subpath;
}

// plugins/provider-codex/src/sessions.ts
var sessionStoreOverrides = {
  root: "CODETERM_CODEX_SESSIONS_ROOT",
  index: "CODETERM_CODEX_SESSION_INDEX_PATH",
  state: "CODETERM_CODEX_STATE_DB_PATH"
};
var STATE_DB_NAME = /^state_(\d+)\.sqlite$/;
function foldSessionIndex(contents) {
  const folded = /* @__PURE__ */ new Map();
  const lines2 = String(contents || "").split("\n");
  for (let i = 0; i < lines2.length; i++) {
    const line = lines2[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) continue;
    if (typeof entry.thread_name !== "string" || typeof entry.updated_at !== "string") continue;
    const current = folded.get(entry.id);
    if (!current || sessionTimestamp(entry.updated_at) > sessionTimestamp(current.updated_at)) {
      folded.set(entry.id, {
        id: entry.id,
        thread_name: entry.thread_name,
        updated_at: entry.updated_at
      });
    }
  }
  return Array.from(folded.values());
}
function* sessionFilePath(_cwd, sessionId) {
  const path = trimmedField(yield* threadRow(sessionId), "rollout_path");
  return path && (yield* host.io.fs.fileExists(path)) ? path : null;
}
function* sessionExists(_cwd, sessionId) {
  if (!sessionId) return false;
  if ((yield* threadRow(sessionId)) !== null) return true;
  const store = codexSessionStore();
  return store !== null && (yield* sessionIndexEntry(store.indexPath, sessionId)) !== null;
}
function* detectSessionId(cwd, exclude, maxAgeMs) {
  if (!cwd || !(yield* host.io.fs.fileExists(cwd))) return null;
  const store = codexSessionStore();
  if (!store) return null;
  const entries = yield* readSessionIndex(store.indexPath);
  if (entries.length === 0) return null;
  const excluded = new Set(Array.isArray(exclude) ? exclude : exclude ? [exclude] : []);
  const now = host.unixNowMs ? host.unixNowMs() : Date.now();
  const ageLimit = Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : 3e5;
  const matching = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (excluded.has(entry.id)) continue;
    const updatedMs = sessionTimestamp(entry.updated_at);
    if (updatedMs > 0 && now - updatedMs > ageLimit) continue;
    const project = yield* readThreadCwd(entry.id);
    if (project && host.path.equal(project, cwd)) matching.push(entry.id);
  }
  return matching.length === 1 ? matching[0] : null;
}
function* enumerateSessions() {
  const store = codexSessionStore();
  if (!store) return [];
  const entries = yield* readSessionIndex(store.indexPath);
  return yield* ioMap(entries, function* (entry) {
    return {
      sessionId: entry.id,
      provider: "codex",
      projectPath: yield* readThreadCwd(entry.id),
      title: entry.thread_name || null,
      summary: null,
      filePath: store.indexPath,
      createdTs: null,
      modifiedTs: sessionTimestamp(entry.updated_at) > 0 ? Math.floor(sessionTimestamp(entry.updated_at) / 1e3) : null
    };
  });
}
function* findSession(sessionId) {
  const row3 = yield* queryThreadRow(sessionId, "SELECT * FROM threads WHERE id = ? LIMIT 1");
  if (!row3) return null;
  const store = codexSessionStore();
  return {
    sessionId,
    provider: "codex",
    projectPath: yield* resolveThreadCwd(sessionId, row3),
    title: trimmedField(row3, "name") || trimmedField(row3, "title"),
    summary: null,
    filePath: store ? store.indexPath : (yield* codexStateDbPath()) || "",
    createdTs: unixSeconds(row3.created_at),
    modifiedTs: unixSeconds(row3.updated_at)
  };
}
function* detectSessionModel(_cwd, sessionId) {
  return trimmedField(yield* threadRow(sessionId), "model");
}
function* detectSessionReasoningEffort(_cwd, sessionId) {
  const path = yield* sessionFilePath(_cwd, sessionId);
  if (!path) return null;
  const contents = yield* host.io.fs.readFileTail(path, 4 * 1024 * 1024);
  if (typeof contents !== "string") return null;
  const lines2 = contents.split("\n");
  for (let index = lines2.length - 1; index >= 0; index--) {
    let entry;
    try {
      entry = JSON.parse(lines2[index]);
    } catch (_) {
      continue;
    }
    if (entry.type !== "turn_context" || typeof entry.payload?.effort !== "string") continue;
    const effort = entry.payload.effort.trim();
    if (effort) return effort;
  }
  return null;
}
function* threadRow(sessionId) {
  return yield* queryThreadRow(sessionId, "SELECT model, rollout_path, cwd FROM threads WHERE id = ? LIMIT 1");
}
function* queryThreadRow(sessionId, sql) {
  if (!sessionId) return null;
  const db = yield* codexStateDbPath();
  if (!db || !(yield* host.io.fs.fileExists(db))) return null;
  try {
    const rows2 = yield* host.io.fs.sqliteQuery(db, sql, [sessionId]);
    return rows2.length > 0 ? rows2[0] : null;
  } catch (_) {
    return null;
  }
}
function unixSeconds(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}
function trimmedField(row3, field2) {
  const value = row3 ? row3[field2] : null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function* codexStateDbPath() {
  const override = host.envGet(sessionStoreOverrides.state);
  if (override) return override;
  const sep = host.platform() === "windows" ? "\\" : "/";
  const selectedSqliteHome = host.envGet("CODEX_SQLITE_HOME");
  const root = selectedSqliteHome ? trimTrailingSeparators(selectedSqliteHome) : codexSessionsRoot(sep);
  if (!root) return null;
  let entries;
  try {
    entries = yield* host.io.fs.readDir(root);
  } catch (_) {
    return null;
  }
  let best = null;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || !entry.isFile) continue;
    const match = STATE_DB_NAME.exec(entry.name);
    if (!match) continue;
    const version = parseInt(match[1], 10);
    if (!best || version > best.version) best = { name: entry.name, version };
  }
  return best ? root + sep + best.name : null;
}
function extractSessionUuid(stem) {
  if (typeof stem !== "string") return null;
  const prefix = "rollout-";
  if (stem.indexOf(prefix) !== 0) return null;
  const rest = stem.substring(prefix.length);
  if (rest.length <= 20 || rest.charAt(19) !== "-") return null;
  return rest.substring(20);
}
function codexSessionStore() {
  const indexOverride = host.envGet(sessionStoreOverrides.index);
  if (indexOverride) return { indexPath: indexOverride };
  const sep = host.platform() === "windows" ? "\\" : "/";
  const root = codexSessionsRoot(sep);
  if (!root) return null;
  return {
    indexPath: indexOverride || root + sep + "session_index.jsonl"
  };
}
function trimTrailingSeparators(path) {
  let end = path.length;
  while (end > 1 && (path.charAt(end - 1) === "/" || path.charAt(end - 1) === "\\")) end--;
  return path.substring(0, end);
}
function codexSessionsRoot(sep) {
  const override = host.envGet(sessionStoreOverrides.root);
  if (override) return trimTrailingSeparators(override);
  const home = host.homeDir();
  return effectiveReadPath(host.envGet("CODEX_HOME"), home ? home + sep + ".codex" : null, "", sep);
}
function* readSessionIndex(path) {
  if (!(yield* host.io.fs.fileExists(path))) return [];
  const contents = yield* host.io.fs.readFile(path);
  return typeof contents === "string" ? foldSessionIndex(contents) : [];
}
function* sessionIndexEntry(path, sessionId) {
  const entries = yield* readSessionIndex(path);
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].id === sessionId) return entries[i];
  }
  return null;
}
var unresolvedCwdDiagnostics = /* @__PURE__ */ new Set();
function* readThreadCwd(sessionId) {
  return yield* resolveThreadCwd(sessionId, yield* threadRow(sessionId));
}
function* resolveThreadCwd(sessionId, row3) {
  if (!row3) {
    logUnresolvedCwd(sessionId, "no_row");
    return null;
  }
  const cwd = trimmedField(row3, "cwd");
  if (!cwd) {
    logUnresolvedCwd(sessionId, "no_cwd");
    return null;
  }
  if (!(yield* host.io.fs.fileExists(cwd))) {
    logUnresolvedCwd(sessionId, "cwd_absent");
    return null;
  }
  return cwd;
}
function logUnresolvedCwd(sessionId, cause) {
  const key = sessionId + "\0" + cause;
  if (unresolvedCwdDiagnostics.has(key)) return;
  unresolvedCwdDiagnostics.add(key);
  host.log("warn", JSON.stringify({
    provider: "codex",
    event: "session_cwd_unresolved",
    sessionId,
    cause
  }));
}
function sessionTimestamp(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// plugins/provider-codex/src/launchSession.ts
var MARKER_PREFIX = "codeterm-launch-marker:";
var MIN_MARKER_LENGTH = 16;
var ROLLOUT_HEAD_BYTES = 262144;
var EARLY_RECORDS = 24;
var CANDIDATE_THREADS = 64;
function withLaunchMarker(instructions, marker) {
  if (!marker) return instructions;
  return instructions + "\n\n<!-- " + MARKER_PREFIX + " " + marker + " -->\n";
}
function* detectCodexLaunchSession(evidence) {
  const marker = evidence && typeof evidence.launchMarker === "string" ? evidence.launchMarker : "";
  if (marker.length < MIN_MARKER_LENGTH) return null;
  const db = yield* codexStateDbPath();
  if (!db || !(yield* host.io.fs.fileExists(db))) return null;
  const since = Math.floor(Math.max(0, Number(evidence.launchedAtMs) || 0) / 1e3);
  const rows2 = yield* host.io.fs.sqliteQuery(db, "SELECT id, rollout_path FROM threads WHERE created_at >= ? ORDER BY created_at DESC LIMIT " + CANDIDATE_THREADS, [since]);
  const matches = [];
  for (let i = 0; i < rows2.length; i++) {
    const id = typeof rows2[i].id === "string" ? rows2[i].id : "";
    const path = typeof rows2[i].rollout_path === "string" ? rows2[i].rollout_path : "";
    if (!id || !path || matches.indexOf(id) !== -1) continue;
    if (yield* rolloutCarriesMarker(path, id, marker)) matches.push(id);
  }
  return matches.length === 1 ? { sessionId: matches[0], source: "launch_marker" } : null;
}
function* rolloutCarriesMarker(path, id, marker) {
  const head = yield* host.io.fs.readFileHead(path, ROLLOUT_HEAD_BYTES);
  if (typeof head !== "string") return false;
  const lines2 = head.split("\n");
  let records = 0;
  for (let i = 0; i < lines2.length && records < EARLY_RECORDS; i++) {
    if (!lines2[i].trim()) continue;
    records++;
    let entry;
    try {
      entry = JSON.parse(lines2[i]);
    } catch (_) {
      if (records === 1) return false;
      continue;
    }
    const payload = entry && entry.payload;
    if (records === 1) {
      if (entry.type !== "session_meta" || !payload || payload.id !== id) return false;
      continue;
    }
    if (entry.type !== "response_item" || !payload || payload.type !== "message") continue;
    if (payload.role !== "developer" && payload.role !== "user") continue;
    const content = Array.isArray(payload.content) ? payload.content : [];
    for (let j = 0; j < content.length; j++) {
      const text8 = content[j] && content[j].text;
      if (typeof text8 === "string" && text8.indexOf(marker) !== -1) return true;
    }
  }
  return false;
}

// plugins/provider-codex/src/launchSpec.ts
var CODEX_LAUNCH_CONFIG = ["-c", "check_for_update_on_startup=false", "-c", "project_doc_max_bytes=65536"];
var POSIX_ARGV_BUDGET = 256 * 1024;
function hostOwnedCodexLaunchArgs(hostOwned) {
  return hostOwned?.questions ? ["--disable", "default_mode_request_user_input"] : [];
}
function utf8Bytes(value) {
  let bytes2 = 0;
  for (const character of value) {
    const code = character.codePointAt(0);
    bytes2 += code <= 127 ? 1 : code <= 2047 ? 2 : code <= 65535 ? 3 : 4;
  }
  return bytes2;
}
function* supportsDirectResume() {
  try {
    const minimum = "0.159.0";
    const observed = JSON.parse(yield* ioJson({ op: "providerVersion" }));
    if (observed?.status !== "detected" || typeof minimum !== "string") return false;
    const parse = (value) => /^(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1).map(Number);
    const version = parse(String(observed.version));
    const bound = parse(minimum);
    if (!version || !bound) return false;
    for (let index = 0; index < 3; index++) {
      if (version[index] !== bound[index]) return version[index] > bound[index];
    }
    return true;
  } catch {
    return false;
  }
}
function* buildCodexLaunchSpec(input, starter) {
  const platform = host.platform();
  if (platform === "windows") return null;
  const hostOwned = "resume" in input ? input.resume?.hostOwned : input.hostOwned;
  const args = [...CODEX_LAUNCH_CONFIG];
  if ("resume" in input) {
    const resume = input.resume;
    if (!resume || typeof resume.sessionId !== "string" || !(yield* supportsDirectResume())) return null;
    args.push("resume");
    if (resume.skipPermissions) args.push("--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust");
    args.push(extractSessionUuid(resume.sessionId) || resume.sessionId, "--no-daemon", ...resume.args || []);
    args.push(...hostOwnedCodexLaunchArgs(hostOwned));
  } else {
    if (input.skipPermissions) args.push("--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust");
    args.push(...input.args || []);
    args.push(...hostOwnedCodexLaunchArgs(hostOwned));
    if (input.task?.trim()) {
      const instructions = withLaunchMarker(input.task, input.launchMarker).replace(/\n+$/, "");
      args.push("-c", "developer_instructions=" + instructions);
      const prompt = starter(input);
      if (prompt) args.push("--", prompt);
    }
  }
  const values = ["codex", ...args];
  if (values.some((value) => value.includes("\0"))) return null;
  if (values.reduce((bytes2, value) => bytes2 + utf8Bytes(value) + 1, 0) > POSIX_ARGV_BUDGET) return null;
  if (platform === "linux" && values.some((value) => utf8Bytes(value) + 1 > 128 * 1024)) return null;
  let exclusions;
  try {
    exclusions = JSON.parse(host.manifestJson() || "null")?.capabilities?.agentRuntime?.inheritedEnvironmentExclusions;
  } catch {
    return null;
  }
  if (!Array.isArray(exclusions) || exclusions.some((value) => typeof value !== "string")) return null;
  return { program: "codex", args, envSet: {}, envUnset: [...exclusions] };
}
function codexCommandFromSpec(spec) {
  const quote = (value) => host.shell.quoteFor(value, host.platform());
  const unset = spec.envUnset.length ? "unset " + spec.envUnset.map(quote).join(" ") + " && " : "";
  return unset + [spec.program, ...spec.args].map((value) => /^[A-Za-z0-9_\-.,:=@/+%]+$/.test(value) ? value : quote(value)).join(" ");
}

// plugins/provider-shared/redact.ts
var HIDDEN = "[hidden]";
var VALUE = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)`;
var SECRET = "(?:token|secret|api[_-]?key|access[_-]?key|session[_-]?key|(?<![a-z])key|pass(?:word|wd|phrase)?|pwd|credential)";
var FOLDER = String.raw`[^\s\\/:*?"'<>|,;)]+`;
var RULES = [
  [/\b((?:proxy-)?authorization|(?:set-)?cookie)(["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, `$1$2${HIDDEN}`],
  [/\b(bearer)\s+(?!auth|token)[^\s"'<>,;]+/gi, `$1 ${HIDDEN}`],
  [new RegExp(`("?[\\w.-]*${SECRET}"?\\s*[:=]\\s*)${VALUE}`, "gi"), `$1${HIDDEN}`],
  [new RegExp(`(--(?:[a-z0-9-]*-)?(?:${SECRET}|auth)\\s+)${VALUE}`, "gi"), `$1${HIDDEN}`],
  [new RegExp(String.raw`\b(?:sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[baprs]-[\w-]{10,}|${["AI", "za"].join("")}[\w-]{20,}|A[KS]IA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,}|glpat-[\w-]{16,}|hf_[A-Za-z0-9]{16,}|eyJ[\w-]{10,}(?:\.[\w-]+)+)`, "g"), HIDDEN],
  // A name may have spaces, so it runs to the next separator; without one only a likely name is taken.
  [new RegExp(String.raw`(?<![\w.~-])(?:(?:\/mnt)?\/[a-z]|[A-Za-z]:)?[\\/]+(?:[Uu]sers|home)[\\/]+${FOLDER}(?: [^\s\\/:*?"'<>|]+){0,3}(?=[\\/])`, "g"), "~"],
  [new RegExp(String.raw`(?<!\w)[A-Za-z]:[\\/]+[Uu]sers[\\/]+${FOLDER}(?: [A-Z][a-z][\w-]*){0,2}(?: [a-z][\w-]*(?=$|["'\r\n,;:.)]))?`, "g"), "~"],
  [new RegExp(String.raw`(?<![\w.~-])(?:(?:\/mnt)?\/[a-z])?[\\/]+(?:[Uu]sers|home)[\\/]+${FOLDER}`, "g"), "~"]
];
var PLAIN_HOST = /^(?:[\w-]+(?:\.[\w-]+)+|(?:localhost|\d+(?:\.\d+){3})(?::\d+)?)(?=[/?#])/;
function cutAddresses(value) {
  return value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(\S*)/gi, (_, scheme, rest) => {
    const address = PLAIN_HOST.test(rest) ? rest : rest.slice(rest.lastIndexOf("@") + 1);
    const host2 = /^[^/?#"'<>)]*/.exec(address)[0];
    return scheme + host2 + cutAddresses(address.slice(/^[^"'<>)]*/.exec(address)[0].length));
  });
}
function hideSpokenKeys(value) {
  return value.replace(/\b(token|api-?key|pat|basic|digest)\s+([^\s"'<>,;]{4,})/gi, (all, name, word) => /[\d=+_]|[a-z][A-Z]/.test(word) || word.length >= 20 ? `${name} ${HIDDEN}` : all);
}
function withoutSecrets(value) {
  const paths = value.replace(/\bfile:\/\/(?:\/(?=[a-z]:)|(?=\/))/gi, "");
  return RULES.reduce((words, [pattern, safe]) => words.replace(pattern, safe), hideSpokenKeys(cutAddresses(paths)));
}

// plugins/provider-shared/mcpSecrets.ts
var MASK = "\u2022\u2022\u2022\u2022";
var Refusal = class extends Error {
};
function refuse(message) {
  throw new Refusal(message);
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var KNOWN_KEY = /(sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[baprs]-[\w-]{10,}|A[KS]IA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,}|glpat-[\w-]{16,}|hf_[A-Za-z0-9]{16,}|eyJ[\w-]{10,}(\.[\w-]+)+)/;
var REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
var PLAIN_HOST2 = /^(?:[\w-]+(?:\.[\w-]+)+|localhost|\[[^\]]+\])(?::\d+)?(?=\/|$)/;
var NAMED = /([A-Za-z0-9_.-]+)(["']?\s*[:=]\s*["']?)/g;
var VALUE2 = /^(?:\$\{[^}]*\}|\{env:[^}]*\}|[^\s"',;&}])+/;
function isSecretName(name) {
  return /(token|secret|passw|pwd|credential|auth|cookie)/i.test(name) || /key$/i.test(name);
}
function referencedNames(values) {
  const names = values.flatMap((value) => [...value.matchAll(REFERENCE)].map((match) => match[1] ?? match[3]));
  return [...new Set(names)];
}
function isReference(value) {
  if (!referencedNames([value]).length) return false;
  return !value.replace(REFERENCE, "").replace(/\b(bearer|basic)\b/gi, "").replace(/[\s:@/]/g, "");
}
var DEFAULT = /(\$\{([A-Za-z_][A-Za-z0-9_]*):-)((?:(?!\$\{)[^}])+)\}/g;
function hide(value) {
  if (!isReference(value)) return MASK;
  return value.replace(DEFAULT, (_, head) => `${head}${MASK}}`);
}
function hideDefaults(text8) {
  return text8.replace(DEFAULT, (all, head, name, fallback) => isSecretName(name) || KNOWN_KEY.test(fallback) ? `${head}${MASK}}` : all);
}
function maskUrl(url) {
  const cut = url.search(/[?#]/);
  const head = cut < 0 ? url : url.slice(0, cut);
  const tail2 = cut < 0 ? "" : url.slice(cut);
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/is.exec(head);
  let bare = head;
  if (parts) {
    const [, scheme, rest] = parts;
    const at = PLAIN_HOST2.test(rest) ? -1 : rest.lastIndexOf("@");
    bare = scheme + (at < 0 ? rest : hide(rest.slice(0, at)) + rest.slice(at));
  }
  bare = bare.replace(/(?<=\/)(?=[^/]*\d)(?=[^/]*[A-Za-z])[A-Za-z0-9_-]{24,}(?=\/|$)/g, MASK);
  return hideDefaults(bare + tail2.replace(/=([^&#]+)/g, (_, value) => `=${hide(value)}`));
}
function hideNamed(text8) {
  const names = new RegExp(NAMED.source, "g");
  let out = "";
  let from = 0;
  for (let match = names.exec(text8); match; match = names.exec(text8)) {
    if (!isSecretName(match[1]) || text8.slice(match.index - 2, match.index) === "${") continue;
    const start = names.lastIndex;
    const value = VALUE2.exec(text8.slice(start))?.[0];
    if (!value || value.includes(MASK) || /^(bearer|basic)$/i.test(value)) continue;
    const shown3 = hide(value);
    if (shown3 === value) continue;
    out += text8.slice(from, start) + shown3;
    from = start + value.length;
    names.lastIndex = from;
  }
  return out + text8.slice(from);
}
function hideArg(arg, previous = "") {
  if (/^--?[\w.-]+$/.test(previous) && isSecretName(previous) && !arg.startsWith("-")) return hide(arg);
  const whole = /^([\w.-]+)(=|:(?!\/\/)\s*)(.+)$/s.exec(arg);
  if (whole && isSecretName(whole[1])) return whole[1] + whole[2] + hide(whole[3]);
  const spoken = arg.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, (url) => maskUrl(url)).replace(/\b(bearer|basic)(\s+)([^\s"']+)/gi, (_, word, gap, value) => word + gap + hide(value));
  return hideDefaults(hideNamed(spoken).replace(new RegExp(KNOWN_KEY.source, "g"), MASK));
}
function maskArgs(args) {
  return args.map((arg, i) => hideArg(arg, args[i - 1] ?? ""));
}
function restoreArgs(next, previous) {
  const shown3 = maskArgs(previous);
  if (next.length === shown3.length && next.every((arg, i) => arg === shown3[i])) return [...previous];
  return next.map((arg, i) => {
    if (!arg.includes(MASK)) return arg;
    const keyed = /^[\w.-]+[=:]|:\/\//.test(arg);
    const matches = shown3.flatMap((item, at) => item === arg && (keyed || (shown3[at - 1] ?? "") === (next[i - 1] ?? "")) ? [previous[at]] : []);
    if (new Set(matches).size === 1) return matches[0];
    return refuse(`Type the hidden value in argument ${i + 1} again.`);
  });
}
function restoreUrl(next, previous) {
  if (!next.includes(MASK)) return next;
  if (previous && maskUrl(previous) === next) return previous;
  return refuse("Type the hidden part of the address again.");
}
function restoreValues(draft2, previous, what, valid) {
  const out = {};
  const has = (record7, key) => Object.prototype.hasOwnProperty.call(record7, key);
  for (const { name, value } of draft2 ?? []) {
    if (!valid.test(name) || name === "__proto__") refuse(`"${name}" is not a usable ${what} name.`);
    if (has(out, name)) refuse(`The ${what} "${name}" is listed twice.`);
    if (value === null && !has(previous, name)) refuse(`Type a value for ${name}.`);
    if (value !== null && value.includes(MASK)) refuse(`Type the value for ${name} again.`);
    out[name] = value ?? previous[name];
  }
  return out;
}
function maskRaw(raw, key = "") {
  if (Array.isArray(raw)) {
    const texts = raw.every((item) => typeof item === "string");
    if (!texts) return raw.map((item) => maskRaw(item));
    return key === "env_vars" ? raw : maskArgs(raw);
  }
  if (isRecord(raw)) {
    if (/^env_/i.test(key)) return raw;
    const values = /^(env|environment|headers|http_headers)$/i.test(key);
    return Object.fromEntries(Object.entries(raw).map(([name, item]) => [
      name,
      values && typeof item === "string" ? hide(item) : maskRaw(item, name)
    ]));
  }
  if (typeof raw !== "string") return raw;
  if (/^url$/i.test(key)) return maskUrl(raw);
  if (key === "command") return hideArg(raw);
  if (/env_?(var|headers?)/i.test(key)) return raw;
  return isSecretName(key) || KNOWN_KEY.test(raw) ? hide(raw) : hideDefaults(raw);
}
function safeOutput(text8, hidden) {
  let out = text8;
  for (const value of [...hidden].sort((a, b) => b.length - a.length)) {
    if (value.length >= 4) out = out.split(value).join(MASK);
  }
  return out.split("\n").map((line) => withoutSecrets(line.trimEnd())).filter(Boolean).slice(-20).join("\n").slice(-4e3);
}

// plugins/provider-shared/tomlDocument.ts
var BARE = /^[A-Za-z0-9_-]+/;
var ESCAPES = { b: "\b", t: "	", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\", e: "\x1B" };
var Reader = class {
  constructor(text8) {
    this.text = text8;
    this.at = 0;
    this.comments = 0;
  }
  fail() {
    const line = this.text.slice(0, this.at).split("\n").length;
    throw new Error(`The settings file has a TOML error near line ${line}.`);
  }
  space(newlines) {
    for (; ; ) {
      const c = this.text[this.at];
      if (c === " " || c === "	" || c === "\r" || newlines && c === "\n") this.at += 1;
      else if (c === "#") {
        this.comments += 1;
        while (this.at < this.text.length && this.text[this.at] !== "\n") this.at += 1;
      } else return;
    }
  }
  expect(c) {
    if (this.text[this.at] !== c) this.fail();
    this.at += 1;
  }
  key() {
    const parts = [];
    for (; ; ) {
      this.space(false);
      const c = this.text[this.at];
      if (c === '"' || c === "'") parts.push(this.string());
      else {
        const bare = BARE.exec(this.text.slice(this.at, this.at + 256));
        if (!bare) this.fail();
        parts.push(bare[0]);
        this.at += bare[0].length;
      }
      this.space(false);
      if (this.text[this.at] !== ".") return parts;
      this.at += 1;
    }
  }
  string() {
    const quote = this.text[this.at];
    const triple = this.text.startsWith(quote.repeat(3), this.at);
    this.at += triple ? 3 : 1;
    if (triple && this.text[this.at] === "\r") this.at += 1;
    if (triple && this.text[this.at] === "\n") this.at += 1;
    let out = "";
    while (this.at < this.text.length) {
      if (this.text.startsWith(triple ? quote.repeat(3) : quote, this.at)) {
        this.at += triple ? 3 : 1;
        while (triple && this.text[this.at] === quote) {
          out += quote;
          this.at += 1;
        }
        return out;
      }
      const c = this.text[this.at];
      if (!triple && c === "\n") this.fail();
      if (c !== "\\" || quote === "'") {
        out += c;
        this.at += 1;
        continue;
      }
      const next = this.text[this.at + 1];
      if (next === "u" || next === "U") {
        const size2 = next === "u" ? 4 : 8;
        const code = parseInt(this.text.slice(this.at + 2, this.at + 2 + size2), 16);
        if (Number.isNaN(code)) this.fail();
        out += String.fromCodePoint(code);
        this.at += 2 + size2;
      } else if (triple && /\s/.test(next)) {
        this.at += 1;
        while (/\s/.test(this.text[this.at] ?? "")) this.at += 1;
      } else {
        if (!(next in ESCAPES)) this.fail();
        out += ESCAPES[next];
        this.at += 2;
      }
    }
    return this.fail();
  }
  value() {
    this.space(false);
    const c = this.text[this.at];
    if (c === '"' || c === "'") return this.string();
    if (c === "[") {
      this.at += 1;
      const items = [];
      for (; ; ) {
        this.space(true);
        if (this.text[this.at] === "]") {
          this.at += 1;
          return items;
        }
        items.push(this.value());
        this.space(true);
        if (this.text[this.at] === ",") this.at += 1;
        else if (this.text[this.at] !== "]") this.fail();
      }
    }
    if (c === "{") {
      this.at += 1;
      const table = {};
      for (; ; ) {
        this.space(true);
        if (this.text[this.at] === "}") {
          this.at += 1;
          return table;
        }
        const key = this.key();
        this.expect("=");
        assign(table, key, this.value());
        this.space(true);
        if (this.text[this.at] === ",") this.at += 1;
        else if (this.text[this.at] !== "}") this.fail();
      }
    }
    const word = /^[^,\]}#\r\n]+/.exec(this.text.slice(this.at, this.at + 128))?.[0].trimEnd() ?? "";
    if (!word) this.fail();
    this.at += word.length;
    if (word === "true" || word === "false") return word === "true";
    const number = Number(word.replace(/_/g, ""));
    return Number.isFinite(number) ? number : word;
  }
};
function assign(root, path, value) {
  let table = root;
  for (const part2 of path.slice(0, -1)) table = child(table, part2);
  Object.defineProperty(table, path[path.length - 1], { value, enumerable: true, writable: true, configurable: true });
}
function child(table, key) {
  const current = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : void 0;
  const last = Array.isArray(current) ? current[current.length - 1] : current;
  if (last !== void 0 && typeof last === "object" && !Array.isArray(last)) return last;
  const next = {};
  Object.defineProperty(table, key, { value: next, enumerable: true, writable: true, configurable: true });
  return next;
}
function readToml(text8) {
  const reader = new Reader(text8);
  const data = {};
  const sections = [];
  let table = data;
  let section;
  for (; ; ) {
    reader.space(true);
    if (reader.at >= text8.length) return { data, sections, comments: reader.comments };
    const start = text8.lastIndexOf("\n", reader.at) + 1;
    if (text8[reader.at] === "[") {
      const array = text8[reader.at + 1] === "[";
      reader.at += array ? 2 : 1;
      const path = reader.key();
      reader.expect("]");
      if (array) reader.expect("]");
      let parent = data;
      for (const part2 of path.slice(0, -1)) parent = child(parent, part2);
      const name = path[path.length - 1];
      if (array) {
        const list2 = Array.isArray(parent[name]) ? parent[name] : [];
        table = {};
        list2.push(table);
        parent[name] = list2;
      } else table = child(parent, name);
      section = { path, start, body: -1, end: start, keys: [] };
      sections.push(section);
    } else {
      const key = reader.key();
      reader.expect("=");
      reader.space(false);
      const valueStart = reader.at;
      assign(table, key, reader.value());
      section?.keys.push({ name: key.join("."), valueStart, valueEnd: reader.at });
    }
    reader.space(false);
    if (reader.at < text8.length && text8[reader.at] !== "\n") reader.fail();
    if (section) {
      section.end = Math.min(text8.length, reader.at + 1);
      if (section.body < 0) section.body = section.end;
    }
  }
}
function tomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}
function inline(value) {
  if (typeof value === "string") return JSON.stringify(value).replace(/\x7f/g, "\\u007f");
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (typeof value === "object") {
    const rows2 = Object.entries(value).map(([key, item]) => `${tomlKey(key)} = ${inline(item)}`);
    return rows2.length ? `{ ${rows2.join(", ")} }` : "{}";
  }
  return String(value);
}
function writeTomlTable(path, table) {
  const own = [];
  const nested = [];
  for (const [key, value] of Object.entries(table)) {
    if (typeof value === "object" && !Array.isArray(value)) nested.push(writeTomlTable([...path, key], value));
    else own.push(`${tomlKey(key)} = ${inline(value)}`);
  }
  const header = `[${path.map(tomlKey).join(".")}]`;
  return [`${header}
${own.map((row3) => `${row3}
`).join("")}`, ...nested].join("\n");
}
function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameValue(a[key], b[key]));
}
function tableAt(data, path) {
  let value = data;
  for (const part2 of path) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return void 0;
    value = Object.prototype.hasOwnProperty.call(value, part2) ? value[part2] : void 0;
  }
  return value;
}
function without(data, path) {
  const [head, ...rest] = path;
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (key !== head) out[key] = value;
    else if (rest.length && value && typeof value === "object" && !Array.isArray(value)) {
      const left = without(value, rest);
      if (Object.keys(left).length) out[key] = left;
    }
  }
  return out;
}
function setTomlValue(text8, path, key, value) {
  const { data, sections } = readToml(text8);
  const section = sections.find((item) => item.path.length === path.length && path.every((part2, i) => item.path[i] === part2));
  const current = tableAt(data, path);
  if (!section || !current || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("This entry is written in a form Domios does not rewrite. Edit the file by hand.");
  }
  const eol = text8.includes("\r\n") ? "\r\n" : "\n";
  const found = section.keys.find((item) => item.name === key);
  const glue = text8[section.body - 1] === "\n" ? "" : eol;
  const out = found ? text8.slice(0, found.valueStart) + inline(value) + text8.slice(found.valueEnd) : `${text8.slice(0, section.body)}${glue}${tomlKey(key)} = ${inline(value)}${eol}${text8.slice(section.body)}`;
  const next = readToml(out).data;
  if (!sameValue(without(next, path), without(data, path)) || !sameValue(tableAt(next, path), { ...current, [key]: value })) {
    throw new Error("This file cannot be rewritten safely. Edit it by hand.");
  }
  return out;
}
function replaceTomlTable(text8, path, table) {
  const { data, sections } = readToml(text8);
  const own = sections.filter((section) => path.every((part2, i) => section.path[i] === part2));
  const eol = text8.includes("\r\n") ? "\r\n" : "\n";
  const block = table ? writeTomlTable(path, table).replace(/\n/g, eol) : "";
  let out = "";
  let rest = "";
  let from = 0;
  own.forEach((section, i) => {
    out += text8.slice(from, section.start) + (i === 0 ? block : "");
    rest += text8.slice(from, section.start);
    from = section.end;
    if (!table && (!out || out.endsWith(eol + eol)) && text8.startsWith(eol, from)) from += eol.length;
  });
  out += text8.slice(from);
  rest += text8.slice(from);
  if (!table && own.length && from >= text8.length && out.endsWith(eol + eol)) out = out.slice(0, -eol.length);
  if (tableAt(readToml(rest).data, path) !== void 0) {
    throw new Error("This entry is written in a form Domios does not rewrite. Edit the file by hand.");
  }
  if (!own.length && block) {
    const gap = !out ? "" : out.endsWith(eol + eol) ? "" : out.endsWith("\n") ? eol : eol + eol;
    out += gap + block;
  }
  const next = readToml(out).data;
  if (!sameValue(without(next, path), without(data, path)) || !sameValue(tableAt(next, path), table ?? void 0)) {
    throw new Error("This file cannot be rewritten safely. Edit it by hand.");
  }
  return out;
}

// plugins/provider-shared/mcpConfig.ts
var CHECK_TIMEOUT_MS = 1e4;
var MAX_FILE = 1024 * 1024;
function stringsOf(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function stringMap(value) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
}
function joinPath(root, ...parts) {
  return [root.replace(/[\\/]+$/, ""), ...parts].join("/");
}
function revisionOf(text8) {
  let hash = 2166136261;
  for (let i = 0; i < text8.length; i += 1) hash = Math.imul(hash ^ text8.charCodeAt(i), 16777619);
  return `${text8.length}:${(hash >>> 0).toString(16)}`;
}
var entryRevision = (raw) => revisionOf(JSON.stringify(raw));
function serversRevision(dialect, source, text8, place2) {
  return revisionOf(JSON.stringify([place2.cwd, source.scope, source.path, dialect.open(source, text8, place2).servers]));
}
function entryOf(dialect, source, name, raw) {
  const fields = dialect.read(raw);
  return {
    name,
    revision: entryRevision(raw),
    scope: source.scope,
    file: source.path,
    transport: fields.url ? "http" : "stdio",
    ...fields.command ? { command: hideArg(fields.command) } : {},
    args: maskArgs(fields.args),
    ...fields.url ? { url: maskUrl(fields.url) } : {},
    env: Object.keys(fields.env),
    headers: Object.keys(fields.headers),
    envFrom: fields.envFrom,
    enabled: fields.enabled
  };
}
function planChange(dialect, source, text8, change, place2) {
  const document = dialect.open(source, text8, place2);
  if (document.readOnly) refuse(document.readOnly);
  const { name } = change;
  const previous = Object.prototype.hasOwnProperty.call(document.servers, name) ? document.servers[name] : void 0;
  let next = null;
  if (change.kind === "put") {
    if (change.create && previous) refuse(`A server named ${name} is already in this file.`);
    if (change.create && !/^[A-Za-z0-9_-]{1,64}$/.test(name)) refuse("Use letters, digits, - or _ in the name.");
    if (name === "__proto__") refuse("Choose another name.");
    if (!change.create && !previous) refuse(`${name} is no longer in this file.`);
    const before = previous ? dialect.read(previous) : void 0;
    const command = change.command?.trim();
    const url = change.url?.trim();
    if (!command === !url) refuse("Give either a command or an address.");
    if (url && !/^https?:\/\/[^\s/]+/i.test(url)) refuse("The address must start with http:// or https://.");
    next = dialect.write({
      command: command ? restoreArgs([command], before?.command ? [before.command] : [])[0] : void 0,
      args: command ? restoreArgs(change.args ?? [], before?.args ?? []) : [],
      url: url ? restoreUrl(url, before?.url) : void 0,
      env: command ? restoreValues(change.env, before?.env ?? {}, "variable", /^[A-Za-z_][A-Za-z0-9_]*$/) : {},
      headers: url ? restoreValues(change.headers, before?.headers ?? {}, "header", /^[A-Za-z0-9-]+$/) : {},
      envFrom: [],
      cwd: before?.cwd,
      enabled: before?.enabled ?? true
    }, previous);
  } else {
    if (!previous) refuse(`${name} is no longer in this file.`);
    if (change.kind === "enable") {
      if (!dialect.toggle) refuse(dialect.toggleStatus?.hint ?? "This harness cannot turn a server off in its settings file.");
      next = dialect.write({ ...dialect.read(previous), enabled: change.enabled }, previous);
    }
  }
  const show = (raw) => raw ? document.show(name, maskRaw(raw)) : null;
  const written = document.replace(name, next);
  const note = next && document.lostComments?.(written) ? "Comments written inside this entry are not kept." : void 0;
  return { text: written, before: show(previous), after: show(next), note };
}
function* readText(io, path) {
  if (!(yield* io.fs.fileExists(path))) return null;
  const size2 = io.fs.fileSize ? yield* io.fs.fileSize(path) : null;
  if (size2 !== null && size2 > MAX_FILE) refuse(`${path} is too large to edit here.`);
  const text8 = yield* io.fs.readFile(path);
  if (text8 === null) refuse(`${path} cannot be read.`);
  return text8;
}
function* writablePath(io, source) {
  if (!(yield* io.fs.isSymlink(source.path))) return source.path;
  if (source.scope !== "user") refuse("This project file is a link. Edit it by hand.");
  const real = yield* io.fs.canonicalPath(source.path);
  return real ?? refuse("This settings file is a link to a file that cannot be found.");
}
function* listServers(io, dialect, place2) {
  const files = [];
  const servers = [];
  const status = dialect.toggleStatus;
  const statusPath = status?.path(place2);
  let toggleNote = status?.hint;
  let statusText;
  let isEnabled;
  if (status && statusPath) {
    try {
      statusText = yield* readText(io, statusPath);
      isEnabled = status.read(statusText, place2);
    } catch (error) {
      toggleNote = `Saved toggle status is unavailable. ${messageOf(error)} ${status.hint}`;
    }
  }
  const sources = yield* dialect.sources(place2);
  for (const source of sources) {
    const file = { ...source, exists: false };
    files.push(file);
    try {
      const text8 = source.path === statusPath && statusText !== void 0 ? statusText : yield* readText(io, source.path);
      file.exists = text8 !== null;
      const document = dialect.open(source, text8, place2);
      file.error = document.readOnly;
      for (const [name, raw] of Object.entries(document.servers)) {
        if (!isRecord(raw)) continue;
        const entry = entryOf(dialect, source, name, raw);
        if (isEnabled) entry.enabled = isEnabled(name);
        if (document.readOnly) entry.readOnly = true;
        servers.push(entry);
      }
    } catch (error) {
      file.error = messageOf(error);
    }
  }
  return { ok: true, op: "list", files, servers, toggle: dialect.toggle, ...toggleNote ? { toggleNote } : {}, envHint: dialect.envHint };
}
function messageOf(error) {
  if (error instanceof Refusal) return error.message;
  const said = error instanceof Error ? error.message : String(error);
  return /^(The settings file|This file|This entry)/.test(said) ? said : "The settings file could not be read.";
}
function* sourceFor(dialect, place2, scope) {
  const source = (yield* dialect.sources(place2)).find((item) => item.scope === scope);
  return source ?? refuse("This harness has no settings file for that scope.");
}
function checkWriteSize(text8) {
  let bytes2 = 0;
  for (const character of text8) {
    const code = character.codePointAt(0);
    bytes2 += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (bytes2 > MAX_FILE) refuse("This edit would make the settings file larger than 1 MiB. Nothing changed.");
  }
}
function* edit(io, dialect, place2, request2) {
  const change = request2.change ?? refuse("There is no change to make.");
  if (change.kind === "enable" && !dialect.toggle && dialect.toggleStatus) refuse(dialect.toggleStatus.hint);
  const source = yield* sourceFor(dialect, place2, change.scope);
  if (request2.op === "plan") {
    const text8 = yield* readText(io, source.path);
    const plan = planChange(dialect, source, text8, change, place2);
    checkWriteSize(plan.text);
    const revision = serversRevision(dialect, source, text8, place2);
    return { ok: true, op: "plan", path: source.path, before: plan.before, after: plan.after, revision, ...plan.note ? { note: plan.note } : {} };
  }
  const path = yield* writablePath(io, source);
  const lock = joinPath(place2.home, ".domios", "mcp-config.lock");
  return yield* ioFileTransaction(io.fs, [lock], function* () {
    const text8 = yield* readText(io, path);
    if (serversRevision(dialect, source, text8, place2) !== request2.revision) {
      refuse("The file's MCP servers changed since you saw this. Review the change again.");
    }
    const plan = planChange(dialect, source, text8, change, place2);
    if (plan.text === text8) return { ok: true, op: "apply", path: source.path };
    checkWriteSize(plan.text);
    const folder = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
    if (folder && !(yield* io.fs.makeDirs(folder))) refuse(`${folder} could not be created. Nothing changed.`);
    if (!(yield* io.fs.writeFileAtomic(path, plan.text))) refuse(`${path} could not be written. Nothing changed.`);
    return { ok: true, op: "apply", path: source.path };
  });
}
var INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "domios-check", version: "1" } }
});
function answeredInitialize(stdout) {
  return stdout.split("\n").some((line) => {
    try {
      const message = JSON.parse(line);
      return message.id === 1 && message.result !== void 0;
    } catch {
      return false;
    }
  });
}
function asWritten(fields) {
  const quoted2 = (part2) => /[\s"]/.test(part2) ? JSON.stringify(part2) : part2;
  if (fields.url) {
    return [maskUrl(fields.url), ...Object.entries(fields.headers).map(([name, value]) => hideArg(`${name}: ${value}`))].join("\n");
  }
  const assigned = Object.entries(fields.env).map(([name, value]) => `${name}=${value}`);
  return [...assigned, fields.command ?? "", ...fields.args].map(quoted2).join(" ");
}
var SHELL_VARIABLE = /\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/g;
function variablesOf(fields) {
  const run = [fields.command ?? "", ...fields.args, ...Object.values(fields.env)];
  const harness = [.../* @__PURE__ */ new Set([...referencedNames([...run, fields.url ?? "", ...Object.values(fields.headers)]), ...fields.envFrom])];
  const shell = run.flatMap((value) => [...value.matchAll(SHELL_VARIABLE)].map((match) => match[1] ?? match[2]));
  return { harness, all: [.../* @__PURE__ */ new Set([...harness, ...shell])] };
}
function* runOnce(io, dialect, place2, request2) {
  const source = yield* sourceFor(dialect, place2, request2.scope);
  const text8 = yield* readText(io, source.path);
  const servers = dialect.open(source, text8, place2).servers;
  const name = request2.name ?? "";
  const raw = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : refuse(`${name} is no longer in this file.`);
  if (entryRevision(raw) !== request2.revision) refuse("This server's settings changed since you saw them. Refresh the list.");
  const fields = dialect.read(raw);
  const base = !fields.cwd ? place2.cwd : /^([a-z]:)?[\\/]/i.test(fields.cwd) ? fields.cwd : joinPath(place2.cwd, fields.cwd);
  if (source.scope === "project" && !request2.confirmed) {
    return { ok: true, op: "confirm", command: asWritten(fields), folder: base, variables: variablesOf(fields).all };
  }
  const expand = (value) => dialect.expand?.(value, place2) ?? value;
  const env = Object.fromEntries(Object.entries(fields.env).map(([key, value]) => [key, expand(value)]));
  const headers = Object.fromEntries(Object.entries(fields.headers).map(([key, value]) => [key, expand(value)]));
  const args = fields.args.map(expand);
  const { harness, all } = variablesOf(fields);
  const hidden = [
    ...Object.values(env),
    ...Object.values(headers),
    // A shell's own $HOME stays readable in the output; its $API_TOKEN does not.
    ...all.filter((name2) => harness.includes(name2) || isSecretName(name2)).map((name2) => place2.env(name2) ?? ""),
    ...args.filter((arg, i) => hideArg(arg, args[i - 1] ?? "") !== arg)
  ];
  if (fields.url) return yield* checkAddress(io, expand(fields.url), headers, [...hidden, expand(fields.url)]);
  const command = expand(fields.command ?? refuse("This server has no command."));
  const local = (value) => /^\.\.?[\\/]/.test(value) ? joinPath(base, value) : value;
  const ran = yield* io.exec({
    bin: local(command),
    args: args.map(local),
    env,
    // As the harness does: in the session's folder, unless the entry says where.
    cwd: base,
    conversation: [{ stdin: `${INITIALIZE}
`, awaitResponseIds: [1] }],
    timeoutMs: CHECK_TIMEOUT_MS
  });
  const stdout = ran.stdout ?? "";
  const answered = answeredInitialize(stdout);
  const notProtocol = stdout.split("\n").filter((line) => line.trim() && !line.trim().startsWith("{")).join("\n");
  const failure2 = ran.error ?? "";
  const summary = answered ? "It started and answered." : ran.code === void 0 ? "The program could not be started. Check that it is installed and the command is right." : /timed out/.test(failure2) ? `No answer in ${CHECK_TIMEOUT_MS / 1e3} seconds.` : `It stopped with exit code ${ran.code} before answering.`;
  const said = [notProtocol, ran.stderr ?? "", ran.code === void 0 ? failure2 : ""].filter(Boolean).join("\n");
  return { ok: true, op: "check", answered, summary, output: answered ? "" : safeOutput(said, hidden) };
}
function* checkAddress(io, url, headers, hidden) {
  const reply = yield* io.fetch({
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: INITIALIZE,
    timeoutMs: CHECK_TIMEOUT_MS
  });
  const status = reply.status ?? 0;
  const answered = status >= 200 && status < 300;
  const summary = answered ? "The address answered." : status === 401 || status === 403 ? `The address answered HTTP ${status}. It needs a sign-in or a key.` : status ? `The address answered HTTP ${status}.` : "The address could not be reached.";
  const said = answered ? "" : reply.body || reply.error || "";
  return { ok: true, op: "check", answered, summary, output: safeOutput(said, hidden) };
}
function* runMcpConfig(host2, dialect, request2) {
  try {
    const home = host2.homeDir() ?? refuse("The home folder is unavailable.");
    if (!request2.cwd) refuse("This tab has no working folder.");
    const cwd = dialect.resolveCwd ? yield* dialect.resolveCwd(host2.io, request2.cwd) : request2.cwd;
    const place2 = {
      cwd,
      home,
      configHome: request2.configHome,
      windows: host2.platform() === "windows",
      env: (name) => host2.envGet(name)
    };
    if (request2.op === "list") return yield* listServers(host2.io, dialect, place2);
    if (request2.op === "check") return yield* runOnce(host2.io, dialect, place2, request2);
    if (request2.op === "plan" || request2.op === "apply") return yield* edit(host2.io, dialect, place2, request2);
    return refuse("Unknown request.");
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

// plugins/provider-codex/src/mcpConfig.ts
function userConfig(place2) {
  return joinPath(place2.configHome || place2.env("CODEX_HOME") || joinPath(place2.home, ".codex"), "config.toml");
}
function set(raw, key, value) {
  const empty = value === void 0 || Array.isArray(value) && !value.length || isRecord(value) && !Object.keys(value).length;
  if (empty) delete raw[key];
  else raw[key] = value;
}
var codexMcpDialect = {
  toggle: true,
  envHint: "Leave a value empty to pass that variable through from your environment.",
  // eslint-disable-next-line require-yield
  *sources(place2) {
    const user = userConfig(place2);
    const project = joinPath(place2.cwd, ".codex", "config.toml");
    const slashes = (path) => path.replace(/\\/g, "/");
    return [
      { scope: "user", path: user },
      ...slashes(project) === slashes(user) ? [] : [{ scope: "project", path: project }]
    ];
  },
  open(_source, text8) {
    const file = readToml(text8 ?? "");
    const table = file.data.mcp_servers;
    const servers = isRecord(table) ? table : {};
    return {
      servers,
      replace(name, raw) {
        const path = ["mcp_servers", name];
        const current = servers[name];
        if (current && raw && typeof raw.enabled === "boolean" && sameValue({ ...current, enabled: raw.enabled }, raw)) {
          return setTomlValue(text8 ?? "", path, "enabled", raw.enabled);
        }
        return replaceTomlTable(text8 ?? "", path, raw);
      },
      lostComments: (after) => readToml(after).comments < file.comments,
      show: (name, raw) => writeTomlTable(["mcp_servers", name], raw).trimEnd()
    };
  },
  read(raw) {
    return {
      command: typeof raw.command === "string" ? raw.command : void 0,
      args: stringsOf(raw.args),
      url: typeof raw.url === "string" ? raw.url : void 0,
      env: stringMap(raw.env),
      headers: stringMap(raw.http_headers),
      envFrom: stringsOf(raw.env_vars),
      cwd: typeof raw.cwd === "string" ? raw.cwd : void 0,
      enabled: raw.enabled !== false
    };
  },
  write(fields, previous) {
    const raw = { ...previous };
    if (fields.url) {
      for (const key of ["command", "args", "env", "env_vars"]) delete raw[key];
      raw.url = fields.url;
      set(raw, "http_headers", fields.headers);
    } else {
      delete raw.url;
      delete raw.http_headers;
      const kept = stringMap(previous?.env);
      const forwarded = Object.keys(fields.env).filter((name) => fields.env[name] === "" && !(name in kept));
      const names = [.../* @__PURE__ */ new Set([...fields.envFrom, ...forwarded])].filter((name) => !fields.env[name]);
      const structured = Array.isArray(previous?.env_vars) ? previous.env_vars.filter(isRecord) : [];
      raw.command = fields.command;
      set(raw, "args", fields.args);
      set(raw, "env", Object.fromEntries(Object.entries(fields.env).filter(([name]) => !forwarded.includes(name))));
      set(raw, "env_vars", [...structured, ...names]);
    }
    if (!fields.enabled) raw.enabled = false;
    else if (previous && "enabled" in previous) raw.enabled = true;
    return raw;
  }
};

// plugins/provider-codex/src/cloud/backend.ts
var row = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
var rows = (value) => Array.isArray(value) ? value.map(row) : [];
var text = (value) => typeof value === "string" ? value : null;
var CODEX_CLOUD_ACCOUNT_REF = "codexAuth";
var CLOUD_SIGN_IN_REASON = "Sign in to Codex to use Cloud environments.";
function cloudTaskPath(environmentId, taskId) {
  const taskPath = environmentId.startsWith("asenvcfg_") ? "/api/codex/tasks" : "/wham/tasks";
  return taskId === void 0 ? taskPath : `${taskPath}/${encodeURIComponent(taskId)}`;
}
function cloudEnvironmentList(value) {
  if (!Array.isArray(value)) throw new Error("Cloud environment response is invalid");
  return value.flatMap((entry) => {
    const environment = row(entry);
    const id = text(environment.id);
    const label = text(environment.label) ?? id;
    return id && label ? [{ id, label, accountRef: CODEX_CLOUD_ACCOUNT_REF }] : [];
  });
}
function cloudEnvironmentConfigList(value) {
  const response = row(value);
  const data = row(response.data);
  const collection = Array.isArray(value) ? value : [
    response.items,
    response.environmentConfigs,
    response.environment_configs,
    data.items,
    data.environmentConfigs,
    data.environment_configs
  ].find(Array.isArray);
  if (!Array.isArray(collection)) throw new Error("Codex Cloud settings response is invalid");
  const environments = rows(collection).flatMap((environment) => {
    const id = text(environment.id) ?? text(environment.environmentConfigId) ?? text(environment.environment_config_id);
    const label = text(environment.name) ?? text(environment.displayName) ?? text(environment.display_name) ?? text(environment.label) ?? id;
    return id && label ? [{ id, label, accountRef: CODEX_CLOUD_ACCOUNT_REF }] : [];
  });
  if (collection.length > 0 && environments.length === 0) throw new Error("Codex Cloud settings response is invalid");
  return environments;
}
function cloudTaskRequest(environmentId, branch, prompt) {
  return {
    new_task: { environment_id: environmentId, branch, run_environment_in_qa_mode: false },
    input_items: [{ type: "message", role: "user", content: [{ content_type: "text", text: prompt }] }]
  };
}
function cloudTaskSnapshot(value, binding) {
  const details = row(value);
  const task = row(details.task);
  const taskId = text(task.id);
  if (!taskId || taskId !== binding.snapshot?.taskId) throw new Error("Cloud task response does not match this tab");
  if (task.environment_id !== void 0 && task.environment_id !== binding.environmentId) throw new Error("Cloud task environment does not match this tab");
  const assistant = row(details.current_assistant_turn);
  const error = row(assistant.error);
  const display2 = row(details.task_status_display ?? task.task_status_display);
  const turn = row(display2.latest_turn_status_display);
  const status = text(turn.turn_status) ?? text(assistant.turn_status) ?? text(display2.state);
  const output = rows(assistant.output_items);
  const result = output.filter((item) => item.type === "message").flatMap(
    (item) => Array.isArray(item.content) ? item.content.map((fragment) => typeof fragment === "string" ? fragment : text(row(fragment).text) ?? "") : []
  ).filter(Boolean).join("\n");
  const diffs = [...rows(row(details.current_diff_task_turn).output_items), ...output];
  const diff = diffs.map((item) => text(row(item.output_diff).diff) ?? text(item.diff)).find(Boolean) ?? null;
  const failed2 = Object.keys(error).length > 0 || ["failed", "cancelled", "error"].includes(status ?? "");
  return {
    taskId,
    attempt: text(assistant.id),
    status: failed2 ? "error" : ["completed", "ready", "applied"].includes(status ?? "") ? "ready" : status === "in_progress" ? "running" : "pending",
    result,
    diff,
    cursor: null,
    error: failed2 ? "Remote task failed" : null
  };
}
function cloudTaskBackend(capability, transport) {
  return {
    capability,
    environments: () => capability.environments,
    *create(input) {
      const response = row(yield* ioResolve(transport.request("POST", cloudTaskPath(input.environmentId), input.accountRef, cloudTaskRequest(input.environmentId, input.branch, input.prompt))));
      const taskId = text(row(response.task).id) ?? text(response.id);
      if (!taskId) throw new Error("Cloud did not acknowledge a task identity");
      return { taskId };
    },
    *read(binding) {
      if (!binding.snapshot) throw new Error("Cloud task identity is missing");
      return cloudTaskSnapshot(yield* ioResolve(transport.request("GET", cloudTaskPath(binding.environmentId, binding.snapshot.taskId), binding.accountRef)), binding);
    }
  };
}

// plugins/provider-codex/src/cloud/chatBackend.ts
function taskMessages(binding) {
  if (!binding) return [];
  if (binding.phase !== "bound" || !binding.snapshot) {
    return [{ id: "remote-create-uncertain", type: "assistant", content: "Remote task creation is unconfirmed. Check your Cloud task list before submitting another task. This tab will not resubmit it." }];
  }
  const task = binding.snapshot;
  const content = [
    `Remote task: ${task.status}`,
    task.error,
    task.result,
    task.diff ? `\`\`\`diff
${task.diff}
\`\`\`` : task.status === "ready" ? "No diff was produced." : null
  ].filter(Boolean).join("\n\n");
  return [{ id: `${task.taskId}:${binding.revision}`, type: "assistant", content }];
}
function remoteChatBackend(storage, backend, providerId) {
  const epochs = /* @__PURE__ */ new Map();
  const requireCurrent = (id, epoch) => {
    if (epochs.get(id) !== epoch) throw new Error("Remote task tab closed during operation");
  };
  const controllerFor = (id) => {
    const epoch = epochs.get(id);
    return new RemoteTaskController(storage, backend, () => requireCurrent(id, epoch));
  };
  const sessions = /* @__PURE__ */ new Map();
  return {
    *openSession(ctx) {
      const epoch = {};
      epochs.set(ctx.tabId, epoch);
      if (ctx.config?.executionMode !== backend.capability.mode) throw new Error("Choose the declared Cloud execution mode");
      if (backend.capability.availability.status === "unavailable") throw new Error(backend.capability.availability.reason);
      const saved = yield* ioResolve(storage.read(ctx.tabId));
      if (saved && saved.providerId !== providerId) throw new Error("Stored task belongs to another provider");
      requireCurrent(ctx.tabId, epoch);
      const existing = yield* controllerFor(ctx.tabId).restore(ctx.tabId);
      requireCurrent(ctx.tabId, epoch);
      if (!existing && !backend.capability.environments.some((environment) => environment.id === ctx.preset)) {
        throw new Error("Choose a Cloud environment before opening a remote task");
      }
      sessions.set(ctx.tabId, ctx);
      if (!existing && ctx.systemPrompt?.trim()) {
        const environment = backend.capability.environments.find((environment2) => environment2.id === ctx.preset);
        if (!environment) throw new Error("The selected environment is unavailable");
        try {
          yield* controllerFor(ctx.tabId).create(ctx.tabId, providerId, environment, "master", ctx.systemPrompt);
        } catch (error) {
          requireCurrent(ctx.tabId, epoch);
          if (!(yield* ioResolve(storage.read(ctx.tabId)))) throw error;
        }
      }
      requireCurrent(ctx.tabId, epoch);
      return { sessionId: ctx.tabId };
    },
    *sendMessage(sessionId, prompt) {
      const ctx = sessions.get(sessionId);
      if (!ctx) throw new Error("Remote task tab is not open");
      const environment = backend.capability.environments.find((environment2) => environment2.id === ctx.preset);
      if (!environment) throw new Error("The selected environment is unavailable");
      yield* controllerFor(sessionId).create(sessionId, providerId, environment, "master", prompt);
    },
    *poll(sessionId, cursor) {
      const epoch = epochs.get(sessionId);
      if (!sessions.has(sessionId)) throw new Error("Remote task tab is not open");
      const binding = yield* ioResolve(storage.read(sessionId));
      requireCurrent(sessionId, epoch);
      const messages = taskMessages(binding);
      const next = JSON.stringify(messages);
      return { messages: cursor === next ? [] : messages, cursor: next, done: binding?.snapshot?.status === "ready" || binding?.snapshot?.status === "error" };
    },
    closeSession(sessionId) {
      epochs.delete(sessionId);
      sessions.delete(sessionId);
    },
    listModels: () => [],
    listPresets: () => backend.capability.environments.map((environment) => ({ id: environment.id, name: environment.label })),
    *viewCall(method, args, _context) {
      const input = args;
      const sessionId = input?.sessionId;
      if (!sessionId) throw new Error("Remote task tab is not open");
      if (method === "read") {
        const epoch = epochs.get(sessionId);
        const binding = yield* ioResolve(storage.read(sessionId));
        requireCurrent(sessionId, epoch);
        if (binding && (binding.executionMode !== backend.capability.mode || binding.providerId !== providerId)) throw new Error("Stored execution mode does not match Cloud");
        return binding;
      }
      if (method === "refresh") return yield* controllerFor(sessionId).restore(sessionId);
      if (method === "submit") {
        if (!sessions.has(sessionId)) throw new Error("Remote task tab must reopen before submission");
        const environment = backend.capability.environments.find((environment2) => environment2.id === sessions.get(sessionId)?.preset);
        if (!environment) throw new Error("The selected environment is unavailable");
        return yield* controllerFor(sessionId).create(sessionId, providerId, environment, input?.branch ?? "master", input?.prompt ?? "");
      }
      throw new Error("This remote task operation is unsupported");
    }
  };
}

// plugins/provider-codex/src/cloud/transport.ts
var CODEX_AUTH_CREDENTIAL = "codexAuth";
var CODEX_ACCOUNT_HEADER = "ChatGPT-Account-Id";
var CLOUD_BASE_URL = "https://chatgpt.com/backend-api";
var SETTINGS_BASE_URL = "https://chatgpt.com";
var SETTINGS_ENVIRONMENTS_PATH = "/api/codex-cloud/v1/environment-configs?scope=user&limit=100&omitDraft=true";
var REPOSITORY_ENVIRONMENTS_PATH = "/wham/environments/by-repo/github/rollacode/codeterm";
var ENVIRONMENTS_PATH = "/wham/environments";
var REQUEST_FAILURE = "Codex Cloud request failed.";
var CloudTransportError = class extends Error {
  constructor(status) {
    super(status === 401 || status === 403 ? CLOUD_SIGN_IN_REASON : REQUEST_FAILURE);
    this.status = status;
  }
};
function record2(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function* publicAccountId() {
  let credential = null;
  try {
    const raw = yield* ioJson({ op: "credentialPublic", id: CODEX_AUTH_CREDENTIAL }, true);
    credential = raw ? record2(JSON.parse(raw)) : null;
  } catch {
    credential = null;
  }
  const accountId = credential?.accountId;
  if (typeof accountId !== "string" || !accountId) throw new CloudTransportError(401);
  return accountId;
}
function readBody(response) {
  if (typeof response.body !== "string") throw new CloudTransportError();
  try {
    return JSON.parse(response.body);
  } catch {
    throw new CloudTransportError();
  }
}
function isCodexTaskPath(method, path) {
  if (method === "POST") return path === "/api/codex/tasks";
  return path === "/api/codex/tasks/list" || /^\/api\/codex\/tasks\/list\?[^#]*$/.test(path) || /^\/api\/codex\/tasks\/[A-Za-z0-9._-]+$/.test(path);
}
function createCodexCloudTransport(host2) {
  const request2 = function* (method, path, accountRef, body) {
    const settingsRequest = method === "GET" && path === SETTINGS_ENVIRONMENTS_PATH;
    const legacyRequest = path.startsWith("/wham/");
    const codexTaskRequest = isCodexTaskPath(method, path);
    if (accountRef !== CODEX_CLOUD_ACCOUNT_REF || !settingsRequest && !legacyRequest && !codexTaskRequest) throw new CloudTransportError();
    const accountId = yield* publicAccountId();
    let result;
    try {
      result = JSON.parse(yield* ioEncoded(host2.io.fetch({
        url: `${settingsRequest || codexTaskRequest ? SETTINGS_BASE_URL : CLOUD_BASE_URL}${path}`,
        method,
        timeoutMs: 6e3,
        headers: {
          [CODEX_ACCOUNT_HEADER]: accountId,
          "Content-Type": "application/json",
          "User-Agent": "codeterm-codex-cloud/1.14.47"
        },
        ...body === void 0 ? {} : { body: JSON.stringify(body) },
        credential: {
          id: CODEX_AUTH_CREDENTIAL,
          headers: { Authorization: "Bearer {accessToken}" }
        }
      })));
    } catch {
      throw new CloudTransportError();
    }
    const response = record2(result);
    if (!response || typeof response.status !== "number") throw new CloudTransportError();
    const status = response.status;
    if (status < 200 || status >= 300) throw new CloudTransportError(status);
    return readBody(response);
  };
  const discoverRemoteTask = function* () {
    try {
      try {
        const settingsEnvironments = cloudEnvironmentConfigList(yield* request2("GET", SETTINGS_ENVIRONMENTS_PATH, CODEX_CLOUD_ACCOUNT_REF));
        if (settingsEnvironments.length > 0) return { availability: { status: "available" }, environments: settingsEnvironments };
      } catch (error) {
        if (error instanceof CloudTransportError && (error.status === 401 || error.status === 403)) throw error;
      }
      let repoEnvironments = null;
      try {
        repoEnvironments = cloudEnvironmentList(yield* request2("GET", REPOSITORY_ENVIRONMENTS_PATH, CODEX_CLOUD_ACCOUNT_REF));
      } catch (error) {
        if (error instanceof CloudTransportError && (error.status === 401 || error.status === 403)) throw error;
      }
      let allEnvironments = null;
      try {
        allEnvironments = cloudEnvironmentList(yield* request2("GET", ENVIRONMENTS_PATH, CODEX_CLOUD_ACCOUNT_REF));
      } catch (error) {
        if (error instanceof CloudTransportError && (error.status === 401 || error.status === 403)) throw error;
        if (repoEnvironments === null) throw error;
      }
      const environmentsById = new Map((repoEnvironments ?? []).map((environment) => [environment.id, environment]));
      for (const environment of allEnvironments ?? []) {
        if (!environmentsById.has(environment.id)) environmentsById.set(environment.id, environment);
      }
      const environments = [...environmentsById.values()];
      return { availability: { status: "available" }, environments };
    } catch (error) {
      const reason = error instanceof CloudTransportError && (error.status === 401 || error.status === 403) ? CLOUD_SIGN_IN_REASON : "Could not load Codex Cloud environments. Try again.";
      return { availability: { status: "unavailable", reason }, environments: [] };
    }
  };
  return { request: request2, discoverRemoteTask };
}

// plugins/provider-codex/src/cloud/plugin.ts
function cloudExports(hostRef) {
  let backend;
  let capability;
  let transport;
  const get = () => {
    if (backend) return backend;
    const host2 = hostRef();
    const manifest = JSON.parse(host2.manifestJson() ?? "{}");
    const dataRoot = host2.dataDir();
    if (!dataRoot) throw new Error("Cloud task storage is unavailable");
    const root = `${dataRoot.replace(/[\\/]$/, "")}/codex/tasks`;
    capability = manifest.capabilities.remoteTask;
    transport = createCodexCloudTransport(host2);
    backend = remoteChatBackend(new RemoteTaskFileStorage(host2.io.fs, root), cloudTaskBackend(capability, transport), manifest.id);
    return backend;
  };
  const discoverRemoteTask = function* () {
    get();
    const discovery = yield* ioResolve(transport.discoverRemoteTask());
    Object.assign(capability, discovery);
    return discovery;
  };
  return {
    discoverRemoteTask,
    openSession: function* (ctx) {
      const discovery = yield* discoverRemoteTask();
      if (discovery.availability.status === "unavailable") throw new Error(discovery.availability.reason);
      return yield* get().openSession(ctx);
    },
    sendMessage: function* (session, text8) {
      return yield* get().sendMessage(session, text8);
    },
    poll: function* (session, cursor) {
      return yield* get().poll(session, cursor);
    },
    closeSession: (session) => get().closeSession(session),
    viewCall: function* (method, args, context) {
      return yield* get().viewCall(method, args, context);
    }
  };
}

// plugins/provider-shared/textCut.ts
var isHigh = (unit) => unit >= 55296 && unit <= 56319;
var isLow = (unit) => unit >= 56320 && unit <= 57343;
function headUnits(text8, units) {
  if (units >= text8.length) return text8;
  const end = Math.max(0, units);
  return end > 0 && isHigh(text8.charCodeAt(end - 1)) && isLow(text8.charCodeAt(end)) ? text8.slice(0, end - 1) : text8.slice(0, end);
}
function clipCodePoints(text8, limit, marker = "\u2026") {
  if (text8.length <= limit) return text8;
  let kept = 0;
  let count3 = 0;
  for (const point of text8) {
    if (++count3 > limit) break;
    if (count3 <= limit - [...marker].length) kept += point.length;
  }
  return count3 > limit ? text8.slice(0, kept) + marker : text8;
}

// plugins/provider-codex/src/agentTask.ts
var runs = /* @__PURE__ */ new Map();
function failed(error) {
  return { status: "failed", output: null, error };
}
function stopped(run) {
  if (run.cancelled) return { status: "cancelled", output: null };
  if (host.unixNowMs() >= run.deadline) return { status: "deadline_exceeded", output: null };
}
function isCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function readUsage(value) {
  if (isCount(value?.input_tokens) && isCount(value?.output_tokens)) {
    return {
      input_tokens: value.input_tokens,
      cached_input_tokens: isCount(value.cached_input_tokens) ? value.cached_input_tokens : 0,
      output_tokens: value.output_tokens
    };
  }
}
function taskOutput(text8, threadId, usage3) {
  try {
    const parsed = JSON.parse(text8);
    if (parsed !== null && typeof parsed === "object") return parsed;
  } catch {
  }
  return { text: text8, threadId, ...usage3 && { usage: usage3 } };
}
function readResult(result, maxTokens) {
  if (/^codex timed out after \d+ms$/.test(result.error ?? "")) {
    return { status: "deadline_exceeded", output: null };
  }
  if (result.truncated || result.outputTooLarge) return failed("Codex task transcript exceeded the capture limit");
  if (result.done !== true || result.code !== 0 || result.error) {
    return failed(result.error != null ? headUnits(result.error, 512) : "Codex task process failed");
  }
  let threadId;
  let text8;
  let completed = false;
  let usage3;
  for (const line of (result.stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    switch (event.type) {
      case "thread.started":
        if (threadId || !event.thread_id) return failed("Unexpected Codex task thread");
        threadId = event.thread_id;
        break;
      case "turn.completed":
        if (completed) return failed("Unexpected extra Codex task turn");
        completed = true;
        usage3 = readUsage(event.usage);
        break;
      case "turn.failed":
        return failed("Codex task turn failed");
      case "item.completed":
        if (event.item?.type === "agent_message" && typeof event.item.text === "string") {
          text8 = event.item.text;
        }
        break;
    }
  }
  if (!threadId || !completed || !text8?.trim()) return failed("Codex task completed without a final answer");
  if (usage3 && usage3.input_tokens + usage3.output_tokens > maxTokens) return failed("Codex task token budget exceeded");
  const output = taskOutput(text8, threadId, usage3);
  if (JSON.stringify(output).length * 3 > 65e3) return failed("Codex task result exceeds the output limit");
  return { status: "done", output };
}
function* runAgentTask(input) {
  const now = host.unixNowMs();
  for (const [id, run2] of runs) {
    if (run2.deadline <= now) runs.delete(id);
  }
  if (runs.has(input.runId)) return failed("Codex task is already running");
  const cwd = host.homeDir();
  if (!cwd) return failed("Codex task working directory unavailable");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(input.profile)) return failed("Invalid Codex task model");
  const run = { deadline: now + input.timeoutMs, cancelled: false };
  runs.set(input.runId, run);
  try {
    const { jobId, error } = yield* ioValue({
      op: "execStart",
      options: {
        bin: "codex",
        args: [
          "exec",
          "--ephemeral",
          "--json",
          "--ignore-user-config",
          "--skip-git-repo-check",
          "--cd",
          cwd,
          "--sandbox",
          "read-only",
          "--model",
          input.profile,
          "--disable",
          "hooks",
          "--disable",
          "plugins",
          "--disable",
          "shell_tool",
          "--disable",
          "unified_exec",
          "--disable",
          "multi_agent",
          "--disable",
          "multi_agent_v2",
          "-c",
          'approval_policy="never"',
          "-c",
          'web_search="disabled"',
          "-c",
          "project_doc_max_bytes=0",
          "-"
        ],
        stdin: input.input ? `${input.task}

${input.input}` : input.task,
        timeoutMs: input.timeoutMs
      }
    });
    if (jobId) run.job = jobId;
    const interrupted = stopped(run);
    if (interrupted) {
      if (run.job) yield* ioValue({ op: "execClose", job: run.job });
      return interrupted;
    }
    if (!jobId) return failed(error != null ? headUnits(error, 512) : "Codex task could not start");
    const result = yield* ioValue({ op: "awaitJob", job: jobId });
    return stopped(run) ?? readResult(result, input.maxTokens);
  } catch {
    return stopped(run) ?? failed("Codex task execution or transcript parsing failed");
  } finally {
    if (runs.get(input.runId) === run) runs.delete(input.runId);
  }
}
function* abortAgentTask(runId) {
  const run = runs.get(runId);
  if (run) {
    run.cancelled = true;
    runs.delete(runId);
    if (run.job) yield* ioValue({ op: "execClose", job: run.job });
  }
}

// plugins/provider-codex/src/execWrapper.ts
var MAX_SUMMARY_CHARS = 160;
function quotedValue(source, key) {
  const keyMatch = new RegExp("\\b" + key + "\\s*:\\s*").exec(source);
  if (!keyMatch) return null;
  const quoteIndex = keyMatch.index + keyMatch[0].length;
  const quote = source[quoteIndex];
  if (quote !== '"' && quote !== "'") return null;
  let value = "";
  for (let i = quoteIndex + 1; i < source.length; i++) {
    const char = source[i];
    if (char === quote) return decodeString(value, quote);
    if (char === "\\" && i + 1 < source.length) {
      value += char + source[++i];
    } else {
      value += char;
    }
  }
  return null;
}
function decodeString(value, quote) {
  return value.replace(/\\(.)/g, (_match, escaped) => {
    if (escaped === "n") return "\n";
    if (escaped === "r") return "\r";
    if (escaped === "t") return "	";
    if (escaped === "\\" || escaped === '"' || quote === "'" && escaped === "'") return escaped;
    return "\\" + escaped;
  });
}
function callObjectAt(source, start) {
  const open = start < 0 ? -1 : source.indexOf("{", start);
  if (open < 0) return null;
  let depth = 0;
  let quote = "";
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "{") {
      depth++;
    } else if (char === "}" && --depth === 0) {
      return source.substring(open + 1, i);
    }
  }
  return null;
}
function callObjects(source, toolName) {
  const objects = [];
  const needle = `tools.${toolName}`;
  let offset = 0;
  while (offset < source.length) {
    const start = source.indexOf(needle, offset);
    if (start < 0) break;
    const body = callObjectAt(source, start);
    if (body) objects.push(body);
    offset = start + needle.length;
  }
  return objects;
}
function scriptCommands(raw) {
  const commandBodies = [
    ...callObjects(raw, "exec_command"),
    ...callObjects(raw, "shell_command")
  ];
  return commandBodies.map((body) => quotedValue(body, "cmd") || quotedValue(body, "command") || "").filter(Boolean);
}
function commandText(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || value.length === 0 || !value.every((argument) => typeof argument === "string")) return "";
  const argv = value;
  if (!argv[0].trim()) return "";
  return argv.map((argument) => argument === "" || /[\s\"]/.test(argument) ? JSON.stringify(argument) : argument).join(" ");
}
function unwrapCommandExecution(value) {
  if (typeof value === "string") return value.trim() ? { command: value, detail: value } : null;
  if (!Array.isArray(value) || value.length < 3 || !value.every((argument) => typeof argument === "string")) return null;
  const argv = value;
  for (let i = 1; i < argv.length - 1; i++) {
    const option = argv[i].toLowerCase();
    if (option !== "-command" && option !== "-c" && option !== "-lc" && option !== "/c") continue;
    if (!argv[i + 1].trim()) return null;
    return { command: argv[i + 1], detail: commandText(argv) };
  }
  return null;
}
function execScriptCommands(raw) {
  return typeof raw === "string" ? scriptCommands(raw) : [];
}
function jsonCallObject(source) {
  const match = /\btools\.shell_command\(\s*(\{[\s\S]*\})\s*\)\s*;/.exec(source);
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch (_) {
    return null;
  }
}
function unwrapShellCommand(raw) {
  if (typeof raw !== "string") return null;
  try {
    const value = jsonCallObject(raw);
    if (value) {
      const command2 = typeof value.command === "string" ? value.command : typeof value.cmd === "string" ? value.cmd : "";
      if (!command2.trim()) return null;
      const workdir2 = typeof value.workdir === "string" && value.workdir ? value.workdir : void 0;
      const timeout_ms2 = typeof value.timeout_ms === "number" ? value.timeout_ms : void 0;
      return { command: command2, ...workdir2 ? { workdir: workdir2 } : {}, ...timeout_ms2 !== void 0 ? { timeout_ms: timeout_ms2 } : {} };
    }
    const body = callObjects(raw, "shell_command")[0];
    if (!body) return null;
    const command = quotedValue(body, "command") || quotedValue(body, "cmd");
    if (!command || !command.trim()) return null;
    const workdir = quotedValue(body, "workdir") || void 0;
    const timeoutText = /\btimeout_ms\s*:\s*(\d+)/.exec(body);
    const timeout_ms = timeoutText ? Number(timeoutText[1]) : void 0;
    return { command, ...workdir ? { workdir } : {}, ...timeout_ms !== void 0 ? { timeout_ms } : {} };
  } catch (_) {
    return null;
  }
}
function compactCommand(command) {
  return command.replace(/\s+/g, " ").trim();
}
function clipSummary(value, limit = MAX_SUMMARY_CHARS) {
  if (value.length <= limit) return value;
  return headUnits(value, Math.max(1, limit - 3)).trimEnd() + "...";
}
function commandSummary(commands) {
  const compact2 = commands.map(compactCommand).filter(Boolean);
  const first = compact2[0];
  const suffix = compact2.length > 1 ? ` (+${compact2.length - 1} more)` : "";
  const summary = clipSummary(first, MAX_SUMMARY_CHARS - suffix.length) + suffix;
  return { kind: "command", summary, detail: commands.map((value) => value.trim()).join("\n\n") };
}
function readableToolName(name) {
  const leaf = name.split("__").pop() || name;
  return leaf.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}
function fallbackSummary(raw) {
  const nested = /\btools\.([A-Za-z_$][\w$]*)/.exec(raw);
  const firstLine = raw.split(/\r\n?|\n/).map((line) => line.trim()).find(Boolean) || "Tool activity";
  const summary = nested ? readableToolName(nested[1]) : firstLine;
  return { kind: "generic", summary: clipSummary(summary), detail: raw.trim() };
}
function summarizeExecScript(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const commands = scriptCommands(raw);
  if (commands.length > 0) return commandSummary(commands);
  const image = callObjects(raw, "view_image")[0];
  if (image) {
    const path = quotedValue(image, "path");
    if (path) return { kind: "read", summary: clipSummary(path), detail: path };
  }
  const stdin = callObjects(raw, "write_stdin")[0];
  if (stdin) {
    const chars = quotedValue(stdin, "chars");
    const summary = chars ? "Send input to running command" : "Wait for command output";
    return { kind: "generic", summary, detail: summary };
  }
  return fallbackSummary(raw);
}

// plugins/provider-codex/src/runtimeProtocol.ts
function object2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function text2(value) {
  return typeof value === "string" && value.length > 0 ? value : void 0;
}
function list(value) {
  return Array.isArray(value) ? value : [];
}
function userThread(value, expected) {
  const thread = object2(object2(value).thread);
  const id = text2(thread.id);
  if (!id || expected && expected !== id || thread.parentThreadId != null || object2(thread.source).subAgent != null || String(thread.threadSource ?? "").toLowerCase().startsWith("subagent")) return void 0;
  return id;
}
function steerRefused(error, turn) {
  return error.code === -32600 && error.data == null && (error.message === "no active turn to steer" || error.message.startsWith(`expected active turn id \`${turn}\` but found \``) && error.message.endsWith("`"));
}
function archivedResume(message) {
  const words = message.toLowerCase().split(/\s+/).map((word) => word.replace(/^[`"']+|[`"'.:;,]+$/g, ""));
  return words.some((word, index) => word === "codex" && words[index + 1] === "unarchive" || word === "session" && !!words[index + 1] && words[index + 2] === "is" && words[index + 3] === "archived");
}
function missingRollout(error, thread) {
  return error.code === -32600 && error.data == null && error.message === `no rollout found for thread id ${thread}`;
}
var serverRequestMethods = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request"
];

// plugins/provider-codex/src/canonicalJson.ts
function canonicalJson(value, indentation = 0) {
  const normalized = JSON.parse(JSON.stringify(value ?? null));
  const gap = " ".repeat(Math.max(0, Math.min(10, Math.trunc(indentation))));
  const render = (node, depth) => {
    if (node === null || typeof node !== "object") return JSON.stringify(node);
    const parts = Array.isArray(node) ? node.map((entry) => render(entry, depth + 1)) : Object.keys(node).sort().map((key) => `${JSON.stringify(key)}:${gap ? " " : ""}${render(node[key], depth + 1)}`);
    const [open, close] = Array.isArray(node) ? ["[", "]"] : ["{", "}"];
    if (!parts.length) return open + close;
    return gap ? `${open}
${gap.repeat(depth + 1)}${parts.join(`,
${gap.repeat(depth + 1)}`)}
${gap.repeat(depth)}${close}` : open + parts.join(",") + close;
  };
  return render(normalized, 0);
}

// plugins/provider-codex/src/toolOutput.ts
function codexToolOutputText(output) {
  if (typeof output === "string") return output;
  if (output == null) return "";
  if (Array.isArray(output) && output.every((item) => item && typeof item === "object" && typeof item.text === "string")) {
    return output.map((item) => item.text).join("");
  }
  return typeof output === "object" ? canonicalJson(output) : String(output);
}

// plugins/provider-codex/src/runtimeLegacyHistory.ts
function isLegacyRecord(record7) {
  return record7.ordinal === void 0;
}
var SHELL_TOOLS = /* @__PURE__ */ new Set(["exec_command", "shell", "shell_command", "container.exec", "local_shell"]);
var ORCHESTRATION_TOOLS = /* @__PURE__ */ new Set(["send_message", "spawn_agent", "followup_task", "interrupt_agent", "list_agents"]);
function isInternalOrchestrationCall(name) {
  return ORCHESTRATION_TOOLS.has(name);
}
function callArguments(value) {
  if (typeof value !== "string") return object2(value);
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? object2(parsed) : { raw: value };
  } catch {
    return { raw: value };
  }
}
function commandItem(id, command) {
  const line = Array.isArray(command) ? command.map(String).join(" ") : text2(command);
  return line ? { type: "commandExecution", id, command: line } : void 0;
}
function callItem(payload) {
  const id = text2(payload.call_id) ?? text2(payload.id), name = text2(payload.name) ?? "";
  if (!id || isInternalOrchestrationCall(name)) return void 0;
  const input = callArguments(payload.arguments ?? payload.input);
  if (SHELL_TOOLS.has(name)) return commandItem(id, input.cmd ?? input.command) ?? { type: "commandExecution", id, command: name };
  const script = name === "exec" && text2(input.raw) ? summarizeExecScript(String(input.raw)) : null;
  if (script?.kind === "command") return commandItem(id, script.detail);
  return { type: "dynamicToolCall", id, tool: name || "tool", arguments: input };
}
function userItem(payload, id) {
  return { type: "userMessage", id, content: [
    { type: "text", text: text2(payload.message) ?? "" },
    ...list(payload.images).map((url) => ({ type: "image", url })),
    ...list(payload.local_images).map((path) => ({ type: "localImage", path }))
  ] };
}
function mcpItem(payload, id) {
  const call = object2(payload.invocation), result = object2(payload.result);
  return {
    type: "mcpToolCall",
    id,
    server: call.server,
    tool: call.tool,
    arguments: call.arguments,
    ..."Err" in result ? { error: result.Err } : { result: result.Ok ?? payload.result }
  };
}
function legacyItem(record7) {
  const payload = object2(record7.payload), call = text2(payload.call_id);
  const id = (kind) => text2(payload.id) ?? `${kind}:${String(record7.timestamp)}`;
  if (record7.type === "event_msg") switch (payload.type) {
    // A live message is shown under its client id, so the stored copy joins it.
    case "user_message":
      return userItem(payload, text2(payload.client_id) ?? id("user"));
    case "patch_apply_end":
      return call ? {
        type: "fileChange",
        id: call,
        changes: payload.changes,
        status: payload.success === false ? "failed" : "completed"
      } : void 0;
    case "mcp_tool_call_end":
      return call ? mcpItem(payload, call) : void 0;
    case "web_search_end":
      return call ? { type: "webSearch", id: call, query: payload.query, action: payload.action } : void 0;
    case "image_generation_end":
      return call ? {
        type: "imageGeneration",
        id: call,
        status: payload.status,
        revisedPrompt: payload.revised_prompt,
        result: payload.result,
        savedPath: payload.saved_path
      } : void 0;
    case "sub_agent_activity":
      return {
        type: "subAgentActivity",
        id: text2(payload.event_id) ?? id("agent"),
        kind: payload.kind,
        agentThreadId: payload.agent_thread_id,
        agentPath: payload.agent_path
      };
    case "context_compacted":
      return { type: "contextCompaction", id: id("compaction") };
    case "entered_review_mode":
      return { type: "enteredReviewMode", id: id("review"), review: payload.user_facing_hint };
    default:
      return void 0;
  }
  if (record7.type === "response_item") switch (payload.type) {
    case "message":
      return payload.role === "assistant" ? { type: "agentMessage", id: id("assistant"), text: codexToolOutputText(payload.content) } : void 0;
    case "reasoning": {
      const summary = list(payload.summary).map((part2) => text2(object2(part2).text)).filter(Boolean);
      return summary.length ? { type: "reasoning", id: id("reasoning"), summary } : void 0;
    }
    case "function_call":
    case "custom_tool_call":
      return callItem(payload);
    case "local_shell_call":
      return commandItem(call ?? id("shell"), object2(payload.action).command);
    default:
      return void 0;
  }
  return void 0;
}
function legacyOutputRow(record7) {
  const payload = object2(record7.payload), call = text2(payload.call_id);
  if (record7.type !== "response_item" || !call || payload.type !== "function_call_output" && payload.type !== "custom_tool_call_output") return void 0;
  const raw = payload.historyTruncated === true ? "[content truncated: history item exceeds display budget]" : codexToolOutputText(payload.output);
  const wrapped = raw.startsWith("{") ? callArguments(raw) : {};
  const output = text2(wrapped.output) ?? raw;
  const exitCode = object2(wrapped.metadata).exit_code ?? /^Process exited with code (-?\d+)$/m.exec(output)?.[1];
  return {
    id: `${call}:output`,
    seq: 0,
    type: "tool_result",
    content: "",
    toolId: call,
    toolResult: output,
    ...exitCode === void 0 ? {} : { toolExitCode: Number(exitCode), toolError: Number(exitCode) !== 0 }
  };
}

// plugins/provider-codex/src/runtimeHistoryBounds.ts
var HISTORY_CHUNK_BYTES = 512 * 1024;
var ITEM_BYTES = 64 * 1024;
var STRING_BYTES = 16 * 1024;
function utf8Bytes2(value) {
  try {
    return unescape(encodeURIComponent(value)).length;
  } catch {
    return value.length + (value.match(/[\u0080-\u07ff]/g)?.length ?? 0) + 2 * (value.match(/[\u0800-\uffff]/g)?.length ?? 0) - 2 * (value.match(/[\ud800-\udbff][\udc00-\udfff]/g)?.length ?? 0);
  }
}
function serializedBytes(value) {
  return utf8Bytes2(JSON.stringify(value));
}
function boundedString(value) {
  const scrubbed = value.replace(
    /data:image\/[^\s"'<>]*;base64,[A-Za-z0-9+/=_-]*/gi,
    (image) => `[image omitted: ${utf8Bytes2(image)} bytes]`
  );
  const bytes2 = utf8Bytes2(scrubbed);
  if (bytes2 <= STRING_BYTES) return scrubbed;
  return `${headUnits(scrubbed, 2048)}
[content truncated: ${bytes2} bytes total]`;
}
function sanitizeHistory(value) {
  return JSON.parse(JSON.stringify(value, (_key, entry) => {
    if (typeof entry === "string") return boundedString(entry);
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const item = entry;
      if (item.type === "image" && typeof item.data === "string" && !item.data.startsWith("[image omitted:")) {
        const { data, ...rest } = item;
        return { ...rest, data: `[image omitted: ${utf8Bytes2(data)} bytes]` };
      }
      if (item.type === "imageGeneration" && typeof item.result === "string" && !item.result.startsWith("[image omitted:")) {
        return { ...item, result: `[image omitted: ${utf8Bytes2(item.result)} bytes]` };
      }
    }
    return entry;
  }));
}
function historyItem(value) {
  const sanitized = sanitizeHistory(value);
  const bytes2 = serializedBytes(sanitized);
  return bytes2 <= ITEM_BYTES ? sanitized : { id: sanitized.id, type: "error", message: `[history item omitted: ${bytes2} serialized bytes]` };
}
function boundHistoryRows(rows2) {
  const bounded2 = rows2.map((row3) => {
    const sanitized = sanitizeHistory(row3);
    const bytes3 = serializedBytes(sanitized);
    if (sanitized.attachments) {
      sanitized.attachments = sanitized.attachments.map((attachment) => {
        if (!attachment.url?.startsWith("[image omitted:")) return attachment;
        sanitized.content += `
${attachment.url}`;
        const { url, ...chip } = attachment;
        return chip;
      });
    }
    if (bytes3 <= ITEM_BYTES) return sanitized;
    return { id: row3.id, seq: row3.seq, type: "system", content: `[history item omitted: ${bytes3} serialized bytes]` };
  });
  const bytes2 = serializedBytes(bounded2);
  return bytes2 <= ITEM_BYTES || !rows2.length ? bounded2 : [{ id: rows2[0].id, seq: rows2[0].seq, type: "system", content: `[history item omitted: ${bytes2} serialized bytes]` }];
}

// plugins/provider-codex/src/fileDiffs.ts
var LINE_MARKERS = " +-\\";
var HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
function splitLines(text8) {
  const lines2 = text8.split("\n");
  if (lines2[lines2.length - 1] === "") lines2.pop();
  return lines2;
}
function contentHunks(content, marker) {
  const lines2 = content ? splitLines(content) : [];
  if (lines2.length === 0) return [];
  const added = marker === "+";
  return [{
    oldStart: added ? 0 : 1,
    oldLines: added ? 0 : lines2.length,
    newStart: added ? 1 : 0,
    newLines: added ? lines2.length : 0,
    lines: lines2.map((line) => marker + line)
  }];
}
function unifiedHunks(diff) {
  const hunks = [];
  let current = null;
  for (const line of splitLines(diff)) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldLines: header[2] === void 0 ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === void 0 ? 1 : Number(header[4]),
        lines: []
      };
      hunks.push(current);
    } else if (!current) {
      if (line.indexOf("--- ") !== 0 && line.indexOf("+++ ") !== 0) return null;
    } else if (!line || LINE_MARKERS.indexOf(line.charAt(0)) < 0) {
      return null;
    } else {
      current.lines.push(line);
    }
  }
  return hunks.length > 0 ? hunks : null;
}
function fileDiff(path, hunks, movePath) {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.charAt(0) === "+") additions++;
      else if (line.charAt(0) === "-") deletions++;
    }
  }
  return movePath ? { path, movePath, additions, deletions, hunks } : { path, additions, deletions, hunks };
}
function changeDiff(path, value) {
  if (!path.trim() || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const change = value;
  if ((change.type === "add" || change.type === "delete") && typeof change.content === "string") {
    return { ...fileDiff(path, contentHunks(change.content, change.type === "add" ? "+" : "-"), ""), kind: change.type };
  }
  if (change.type !== "update" || typeof change.unified_diff !== "string") return null;
  const movePath = typeof change.move_path === "string" && change.move_path.trim() ? change.move_path : "";
  const binary = /^(Binary files|GIT binary patch)/m.test(change.unified_diff);
  const hunks = unifiedHunks(change.unified_diff) ?? (binary || movePath && !change.unified_diff ? [] : null);
  if (!hunks) return null;
  if (binary) return { ...fileDiff(path, [], movePath), binary: true, kind: movePath ? "rename" : "modify" };
  return { ...fileDiff(path, hunks, movePath), kind: movePath ? "rename" : "modify" };
}
function changedPaths(changes) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) return [];
  return Object.keys(changes).filter((path) => path.trim().length > 0);
}
function codexFileDiffs(changes) {
  const diffs = [];
  for (const path of changedPaths(changes)) {
    const diff = changeDiff(path, changes[path]);
    if (diff) diffs.push(diff);
  }
  return diffs;
}
function diffEdits(diffs) {
  const edits = [];
  for (const diff of diffs) {
    for (const hunk of diff.hunks) {
      const oldLines = hunk.lines.filter((line) => line.charAt(0) === "-").map((line) => line.substring(1));
      const newLines = hunk.lines.filter((line) => line.charAt(0) === "+").map((line) => line.substring(1));
      if (oldLines.length > 0 || newLines.length > 0) edits.push({ path: diff.path, old: oldLines.join("\n"), new: newLines.join("\n") });
    }
  }
  return edits;
}

// plugins/provider-codex/src/runtimeDiffs.ts
function runtimeFileDiffs(changes) {
  if (changes && typeof changes === "object" && !Array.isArray(changes)) return codexFileDiffs(changes);
  return list(changes).map(object2).flatMap((change) => {
    const path = text2(change.path);
    const kind = object2(change.kind);
    const diff = text2(change.diff);
    if (!path || diff === void 0) return [];
    const selected = kind.type === "update" ? "modify" : kind.type === "add" ? "add" : kind.type === "delete" ? "delete" : void 0;
    if (!selected) return [];
    let rows2;
    if (/^Binary files|^GIT binary patch/m.test(diff)) rows2 = [{ path, kind: selected, binary: true, additions: 0, deletions: 0, hunks: [] }];
    else if (selected === "add" || selected === "delete") {
      const lines2 = diff.replace(/\n$/, "").split("\n");
      const add = selected === "add";
      rows2 = [{
        path,
        kind: selected,
        additions: add ? lines2.length : 0,
        deletions: add ? 0 : lines2.length,
        hunks: [{ oldStart: add ? 0 : 1, oldLines: add ? 0 : lines2.length, newStart: add ? 1 : 0, newLines: add ? lines2.length : 0, lines: lines2.map((line) => (add ? "+" : "-") + line) }]
      }];
    } else rows2 = recordedPatchDiff(path, diff, "modify");
    const movePath = text2(kind.move_path);
    return rows2.map((row3) => ({ ...row3, ...movePath ? { kind: "rename", movePath } : {} }));
  });
}

// plugins/provider-codex/src/runtimeQuestions.ts
function nativeOption(value) {
  if (typeof value === "string") return { value, label: value };
  const option = object2(value);
  const label = text2(option.label) ?? text2(option.title);
  const id = text2(option.value) ?? text2(option.id) ?? label;
  return label && id ? { value: id, label } : void 0;
}
function runtimeQuestions(value) {
  return list(value).map(object2).map((question, index) => ({
    id: text2(question.id) ?? String(index),
    text: text2(question.title) ?? text2(question.question) ?? "Choose an answer",
    options: list(question.options).flatMap((option) => {
      const parsed = nativeOption(option);
      return parsed ? [parsed] : [];
    }),
    ...typeof question.multiSelect === "boolean" ? { multiSelect: question.multiSelect } : {},
    ...typeof question.allowFreeText === "boolean" ? { allowFreeText: question.allowFreeText } : {}
  }));
}
function questionAnswerInput(itemId, answers) {
  return { text: canonicalJson({ itemId, answers: answers.map((answer) => ({ questionId: answer.questionId, values: [...answer.values], ...answer.text !== void 0 ? { text: answer.text } : {} })) }), attachments: [] };
}
function answersMatch(questions, raw) {
  const answers = list(raw).map(object2);
  if (answers.length !== questions.length || new Set(answers.map((answer) => answer.questionId)).size !== answers.length) return false;
  return questions.every((question) => {
    const answer = answers.find((answer2) => answer2.questionId === question.id);
    if (!answer || !Array.isArray(answer.values)) return false;
    const values = answer.values;
    if (new Set(values).size !== values.length || values.some((value) => typeof value !== "string" || !question.options.some((option) => option.value === value))) return false;
    if (!question.multiSelect && values.length > 1) return false;
    const freeText = text2(answer.text);
    if (answer.text !== void 0 && (!freeText || question.allowFreeText === false)) return false;
    return values.length > 0 || !!freeText;
  });
}
function reconcileHistoryQuestions(threadId, raw, previous) {
  const item = object2(raw);
  const itemId = text2(item.id);
  if (item.type === "agentMessage" && item.delivery === "async" && itemId && list(item.questions).length) {
    const old = previous.find((question2) => question2.itemId === itemId);
    const question = { threadId, itemId, questions: runtimeQuestions(item.questions), response: "message", ...old?.resolved ? { resolved: true } : {} };
    return [...previous.filter((existing) => existing.itemId !== itemId), question];
  }
  if (item.type !== "userMessage") return [...previous];
  const content = list(item.content).map(object2).filter((part2) => part2.type === "text").map((part2) => part2.text).join("\n");
  let answer;
  try {
    answer = object2(JSON.parse(content));
  } catch {
    return [...previous];
  }
  return previous.map((question) => answer.itemId === question.itemId && answersMatch(question.questions, answer.answers) ? { ...question, resolved: true } : question);
}

// plugins/provider-codex/src/actionTitle.ts
var MAX_TITLE_CHARS = 48;
function clip2(value) {
  const compact2 = value.replace(/\s+/g, " ").trim();
  if (compact2.length <= MAX_TITLE_CHARS) return compact2;
  return headUnits(compact2, MAX_TITLE_CHARS - 3).trimEnd() + "...";
}
function text3(value) {
  return typeof value === "string" ? value : "";
}
function baseName(path) {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || trimmed;
}
function commandHead(command) {
  const tokens2 = command.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const width = tokens2.length > 1 && tokens2[1].charAt(0) !== "-" && tokens2[1].charAt(0) !== '"' ? 2 : 1;
  return tokens2.slice(0, width).join(" ");
}
function actionTitle(fields) {
  const summary = text3(fields.tool_summary);
  const detail = text3(fields.tool_detail);
  if (fields.tool_kind === "command") {
    const more = /\(\+(\d+) more\)$/.exec(summary);
    return clip2(commandHead(detail || summary) + (more ? ` +${more[1]}` : ""));
  }
  if (fields.tool_kind === "read" && summary) return clip2(`Read ${baseName(summary)}`);
  if (fields.tool_kind === "edit") {
    const edits = Array.isArray(fields.tool_edits) ? fields.tool_edits : [];
    const paths = edits.map((edit2) => text3(edit2 && edit2.path)).filter((path, index, all) => path && all.indexOf(path) === index);
    if (paths.length > 0) return clip2(`Patched ${baseName(paths[0])}` + (paths.length > 1 ? ` +${paths.length - 1}` : ""));
  }
  return clip2(summary || "Tool activity");
}

// plugins/provider-codex/src/commandActions.ts
function text4(value) {
  return typeof value === "string" ? value.trim() : "";
}
function unique(values) {
  return values.filter((value, index) => value && values.indexOf(value) === index);
}
function parsedCommandFields(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return {};
  const actions = raw.map((entry) => entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {});
  if (actions.every((action) => action.type === "read")) {
    const paths = unique(actions.map((action) => text4(action.path) || text4(action.name)));
    if (paths.length === 0) return {};
    const names = unique(actions.map((action) => text4(action.name) || baseName(text4(action.path))));
    const summary = paths[0] + (paths.length > 1 ? ` +${paths.length - 1}` : "");
    return {
      toolKind: "read",
      toolSummary: summary,
      toolDetail: paths.join("\n"),
      toolTitle: actionTitle({ tool_kind: "read", tool_summary: names[0] }) + (names.length > 1 ? ` +${names.length - 1}` : "")
    };
  }
  if (actions.every((action) => action.type === "search" || action.type === "listFiles")) {
    const subjects = unique(actions.map((action) => text4(action.query) || text4(action.path)));
    const summary = subjects.length ? subjects[0] + (subjects.length > 1 ? ` +${subjects.length - 1}` : "") : "";
    if (!summary) return { toolKind: "search" };
    return { toolKind: "search", toolSummary: summary, toolTitle: actionTitle({ tool_kind: "search", tool_summary: `Search ${summary}` }) };
  }
  return {};
}

// plugins/provider-codex/src/plainText.ts
function readable(value, limit = 1024) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
  if (clean.length <= limit) return clean;
  const cut = /[\uD800-\uDBFF]/.test(clean[limit - 1]) ? limit - 1 : limit;
  return `${clean.slice(0, cut)}\u2026 (${clean.length - cut} more characters)`;
}
function oneLine(value, limit = 200) {
  return readable(typeof value === "string" ? value.replace(/\s+/g, " ") : value, limit);
}
function plainValue(value, limit = 200) {
  if (value === null || value === void 0) return "none";
  if (typeof value === "string") return oneLine(value, limit);
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) return oneLine(value.map((entry) => plainValue(entry, limit)).join(", "), limit);
  if (typeof value === "object") return oneLine(Object.entries(object2(value)).sort(([a], [b]) => a < b ? -1 : 1).map(([key, entry]) => `${key}: ${plainValue(entry, limit)}`).join(", "), limit);
  return String(value);
}

// plugins/provider-codex/src/runtimeSkills.ts
var MAX_SKILLS = 120;
function skillCommands(value) {
  const seen = /* @__PURE__ */ new Set();
  const commands = [];
  for (const raw of list(object2(value).data).flatMap((entry) => list(object2(entry).skills))) {
    const skill = object2(raw);
    const name = text2(skill.name)?.trim(), path = text2(skill.path);
    if (!name || !path || skill.enabled === false || seen.has(name) || name.length > 200 || commands.length >= MAX_SKILLS) continue;
    seen.add(name);
    const description = text2(object2(skill.interface).shortDescription) ?? text2(skill.shortDescription) ?? text2(skill.description);
    commands.push({ name: `$${name}`, description: oneLine(description, 300), path });
  }
  return commands;
}
function skillInputs(ctx, message) {
  const name = /^\s*[$/](\S+)/.exec(message)?.[1];
  const path = name && ctx.settings.commands?.find((command) => command.name === `$${name}`)?.path;
  return path ? [{ type: "skill", name, path }] : [];
}
function says(message, word) {
  return message.split(/[\s,;()[\]"'`]+/).some((part2) => part2 === word || part2.replace(/[.:!?]+$/, "") === word);
}
function namedInputs(parts, message) {
  return parts.flatMap((part2) => {
    const name = text2(part2.name)?.trim();
    if (!name || part2.type !== "skill" && part2.type !== "mention" || ["$", "/", "@"].some((sign) => says(message, sign + name))) return [];
    return [(part2.type === "skill" ? "$" : "@") + name];
  });
}

// plugins/provider-codex/src/runtimeReview.ts
var NO_RESULT = "Reviewer failed to output a response.";
var SAID_LIMIT = 200;
var REVIEW_COMMAND = {
  name: "review",
  description: "Review your uncommitted changes, a branch or a commit",
  argumentHint: "[branch NAME | commit SHA | your own instructions]"
};
function reviewTarget(argument) {
  const instructions = argument.trim();
  if (!instructions) return { type: "uncommittedChanges" };
  const [kind, name, ...more] = instructions.split(/\s+/);
  if (/^branch$/i.test(kind)) return name && !more.length ? { type: "baseBranch", branch: name } : "To compare with a branch, send only its name, for example /review branch main";
  const sha = !name || /^(?:[0-9a-f]{4,64}|HEAD(?:[~^]\d*)*)$/i.test(name);
  if (/^commit$/i.test(kind) && sha) return name && !more.length ? { type: "commit", sha: name, title: null } : "To review one commit, send only its number, for example /review commit 1a2b3c4";
  return { type: "custom", instructions };
}
function isReviewTurn(error) {
  return error.message === "cannot steer a review turn" || object2(object2(object2(error.data).codexErrorInfo).activeTurnNotSteerable).turnKind === "review";
}
function findings(item) {
  const said = text2(item.review)?.trim() || text2(object2(item.reviewOutput).overallExplanation ?? object2(item.reviewOutput).overall_explanation)?.trim();
  return item.type === "exitedReviewMode" && said && said !== NO_RESULT ? said : void 0;
}
function reviewWords(item) {
  if (item.type === "exitedReviewMode") return findings(item) || Object.keys(object2(item.reviewOutput)).length ? "Review finished" : "The review ended without a result";
  const hint = oneLine(item.review ?? item.userFacingHint, 300);
  return hint ? `Review started: ${hint}` : "Review started";
}
function saidStart(item) {
  return item.type === "agentMessage" ? text2(item.text)?.trim().slice(0, SAID_LIMIT) : void 0;
}
function findingsRow(item, seq, next) {
  const content = findings(item), id = text2(item.id);
  if (!content || !id || next?.startsWith(content.slice(0, SAID_LIMIT).trim())) return void 0;
  return { id: `${id}:findings`, seq, type: "assistant", content };
}

// plugins/provider-codex/src/runtimeToolWords.ts
var ARGUMENT_LIMIT = 4e3;
function nameWords(name) {
  const words = oneLine(name).replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : "";
}
function valueLines(value) {
  if (value === null || value === void 0) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((entry) => plainValue(entry, ARGUMENT_LIMIT)).join("\n");
  if (typeof value !== "object") return plainValue(value);
  const fields = object2(value);
  return Object.keys(fields).sort().map((key) => {
    const entry = fields[key];
    return `${key}: ${typeof entry === "string" ? readable(entry, ARGUMENT_LIMIT) : plainValue(entry, ARGUMENT_LIMIT)}`;
  }).join("\n");
}
function imagePart(url) {
  if (url?.startsWith("data:")) return { type: "image_url", image_url: { url } };
  return { type: "text", text: url?.startsWith("[") ? url : url ? `Image: ${url}` : "Image" };
}
function part(raw) {
  const item = object2(raw);
  switch (item.type) {
    case "text":
    case "inputText":
    case "input_text":
      return { type: "text", text: text2(item.text) ?? "" };
    case "image": {
      const data = text2(item.data);
      return imagePart(data?.startsWith("[") ? data : data ? `data:${item.mimeType};base64,${data}` : void 0);
    }
    case "inputImage":
      return imagePart(text2(item.imageUrl));
    case "input_image":
      return imagePart(text2(item.image_url));
    case "audio":
    case "inputAudio":
    case "input_audio":
      return { type: "text", text: "Audio" };
    case "encrypted_content":
      return void 0;
    case "resource": {
      const resource = object2(item.resource);
      return { type: "text", text: text2(resource.text) ?? `File: ${oneLine(resource.uri, 1024)}` };
    }
    case "resource_link":
      return { type: "text", text: [oneLine(item.title) || oneLine(item.name), oneLine(item.uri, 1024)].filter(Boolean).join(": ") };
    default:
      return { type: "text", text: valueLines(raw) };
  }
}
function toolOutput(value) {
  if (typeof value === "string") return value;
  const result = object2(value);
  const raw = Array.isArray(value) ? value : list(result.content);
  const parts = raw.map(part).filter((entry) => !!entry && (entry.type !== "text" || !!entry.text.trim()));
  if (parts.some((entry) => entry.type === "image_url")) return canonicalJson(parts);
  if (parts.length) return parts.map((entry) => entry.type === "text" ? entry.text : "").join("\n");
  return Array.isArray(value) ? "" : valueLines(result.structuredContent);
}
function toolError(value) {
  return text2(object2(value).message) ?? (valueLines(value) || "The tool failed and gave no reason.");
}
function waitWords(milliseconds) {
  const total = Number(milliseconds);
  if (!Number.isFinite(total) || total < 0) return "";
  if (total < 1e3) return "less than a second";
  const unit = (count3, name) => count3 ? `${count3} ${name}${count3 === 1 ? "" : "s"}` : "";
  const seconds = Math.round(total / 1e3);
  return [unit(Math.floor(seconds / 3600), "hour"), unit(Math.floor(seconds / 60) % 60, "minute"), unit(seconds % 60, "second")].filter(Boolean).join(" ");
}
function webActionWords(type) {
  switch (type) {
    case "search":
      return "Search";
    case "openPage":
    case "open_page":
      return "Open a page";
    case "findInPage":
    case "find_in_page":
      return "Find on a page";
    default:
      return void 0;
  }
}
function webResults(results) {
  return list(results).map((entry) => {
    if (typeof entry === "string") return readable(entry, ARGUMENT_LIMIT);
    const result = object2(entry);
    const lines2 = [oneLine(result.title), oneLine(result.url ?? result.link, 1024), readable(result.snippet ?? result.text ?? result.description, 500)].filter(Boolean);
    return lines2.length ? lines2.join("\n") : plainValue(entry, 500);
  }).filter(Boolean).join("\n\n");
}
var AGENT_TOOLS = {
  spawnAgent: "Start an agent",
  sendInput: "Message an agent",
  sendMessage: "Message an agent",
  followupTask: "Give an agent more work",
  resumeAgent: "Resume an agent",
  wait: "Wait for agents",
  closeAgent: "Close an agent",
  interruptAgent: "Stop an agent",
  listAgents: "List agents"
};
function rerouteWords(params) {
  const from = oneLine(params.fromModel);
  const why = params.reason === "highRiskCyberActivity" ? " because it looked like high-risk cybersecurity work" : "";
  return `Codex moved this request${from ? ` from ${from}` : ""} to ${oneLine(params.toModel)}${why}. You can choose the model again in the model menu.`;
}
function agentToolWords(tool) {
  return AGENT_TOOLS[String(tool)] ?? (nameWords(tool) || "Agent activity");
}

// plugins/provider-codex/src/runtimeMessages.ts
function json(value) {
  return JSON.parse(JSON.stringify(value));
}
function display(value) {
  return typeof value === "string" ? value : canonicalJson(value, 2);
}
function runtimeItem(raw, seq, previous) {
  const item = object2(raw);
  const id = text2(item.id);
  if (!id) return void 0;
  const row3 = { id, seq: previous?.seq ?? seq, type: "tool_call", content: "" };
  if (previous?.timestamp) row3.timestamp = previous.timestamp;
  switch (item.type) {
    case "userMessage": {
      row3.type = "user";
      const parts = list(item.content).map(object2);
      const words = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
      row3.content = [namedInputs(parts, words).join(" "), words].filter(Boolean).join("\n");
      const attachments = list(item.content).map(object2).flatMap((p, index) => {
        if (p.type !== "image" && p.type !== "localImage") return [];
        const url = text2(p.url);
        const data = url?.match(/^data:([^;]+);base64,(.*)$/);
        return [{
          id: `${id}-image-${index}`,
          mimeType: data?.[1] ?? "image/png",
          ...data ? { data: data[2] } : url ? { url } : {},
          ...text2(p.path) ? { path: String(p.path) } : {}
        }];
      });
      if (attachments.length) row3.attachments = attachments;
      return row3;
    }
    case "toolFlow":
      return { ...row3, type: "tool_flow", content: String(item.state ?? "") };
    case "sessionIntent":
      return { ...row3, type: "custom", sessionIntent: { ...text2(item.title) ? { title: String(item.title) } : {}, ...text2(item.objective) ? { goal: String(item.objective) } : {} } };
    case "sleep":
      row3.toolTitle = "Wait";
      row3.toolSummary = waitWords(item.durationMs);
      break;
    case "agentMessage":
    case "plan":
      row3.type = "assistant";
      row3.content = typeof item.text === "string" ? item.text : previous?.content ?? "";
      if (item.delivery === "async" && list(item.questions).length) {
        row3.toolInput = item;
        row3.interactive = runtimeQuestions(item.questions).map((question) => ({ type: "question", id: question.id, toolUseId: id, prompt: question.text, options: question.options.map((option) => ({ ...option })), multiSelect: question.multiSelect ?? false }));
      }
      return row3;
    case "reasoning":
      row3.type = "thinking";
      row3.collapsed = true;
      row3.content = list(item.summary).join("\n") || list(item.content).join("\n");
      return row3;
    case "contextCompaction":
      return { ...row3, type: "system", content: "context compacted", systemSubtype: "contextCompaction", timelineMarker: { kind: "context_compaction" } };
    case "error":
      return { ...row3, type: "system", content: String(item.message ?? ""), systemSubtype: "api_error" };
    case "hookPrompt":
      return {
        ...row3,
        type: "system",
        systemSubtype: "hookPrompt",
        toolTitle: "Message from a hook",
        content: list(item.fragments).map(object2).map((p) => p.text ?? "").join("\n")
      };
    case "enteredReviewMode":
    case "exitedReviewMode":
      return { ...row3, type: "system", systemSubtype: String(item.type), toolTitle: "Review", content: reviewWords(item) };
    case "commandExecution":
      row3.toolKind = "command";
      row3.toolDetail = activityCommand({ toolInput: item });
      row3.toolSummary = activityLabel(row3);
      if (typeof item.aggregatedOutput === "string") row3.toolResult = item.aggregatedOutput;
      else if (previous?.toolResult !== void 0) row3.toolResult = previous.toolResult;
      if (typeof item.exitCode === "number") row3.toolExitCode = item.exitCode;
      if (item.status === "interrupted") row3.toolInterrupted = true;
      Object.assign(row3, parsedCommandFields(item.commandActions));
      break;
    case "fileChange": {
      const diffs = runtimeFileDiffs(item.changes);
      row3.toolKind = "edit";
      row3.fileDiffs = diffs;
      row3.toolEdits = diffEdits(diffs);
      row3.toolSummary = diffs.map((diff) => diff.path).join("\n") || "File change";
      row3.toolDetail = display(item);
      break;
    }
    case "mcpToolCall":
    case "dynamicToolCall": {
      const prefix = text2(item.server) ?? text2(item.namespace);
      row3.toolKind = "generic";
      row3.toolName = [prefix, text2(item.tool)].filter(Boolean).join(" \xB7 ");
      row3.toolInput = item.arguments ?? null;
      row3.toolTitle = [prefix, nameWords(item.tool)].filter(Boolean).join(" \xB7 ");
      const args = valueLines(item.arguments);
      if (args) {
        row3.toolSummary = plainValue(item.arguments);
        row3.toolDetail = args;
      }
      if (item.result != null || item.contentItems != null) row3.toolResult = toolOutput(item.result ?? item.contentItems);
      if (item.error != null) {
        row3.toolResult = toolError(item.error);
        row3.toolError = true;
      }
      if (item.success === false || object2(item.result).isError === true) row3.toolError = true;
      break;
    }
    case "functionCallOutput":
      row3.toolKind = "generic";
      row3.toolName = text2(item.name) ?? "input";
      row3.toolTitle = nameWords(item.name) || "Input";
      row3.toolResult = toolOutput(item.output);
      row3.toolSummary = oneLine(row3.toolResult.startsWith("[{") ? "" : row3.toolResult);
      row3.toolInput = json({ name: item.name, namespace: item.namespace });
      row3.toolError = false;
      break;
    case "webSearch": {
      const action = object2(item.action);
      const query = text2(item.query) || text2(action.query) || list(action.queries).filter((entry) => typeof entry === "string").join(", ");
      row3.toolKind = "web";
      row3.toolTitle = webActionWords(action.type) ?? "Web search";
      row3.toolSummary = query || text2(action.url) || "";
      row3.toolRichResult = json({
        kind: "web",
        query: query || void 0,
        action: webActionWords(action.type),
        url: action.url ?? void 0,
        pattern: action.pattern ?? void 0,
        resultCount: Array.isArray(item.results) ? item.results.length : void 0
      });
      if (item.results != null) row3.toolResult = webResults(item.results);
      break;
    }
    case "imageView":
    case "imageGeneration":
      row3.toolKind = "image";
      row3.toolSummary = String(item.savedPath ?? item.path ?? item.revisedPrompt ?? "");
      row3.toolRichResult = json({ kind: "image", origin: item.type === "imageGeneration" ? "generated" : "viewed", path: item.savedPath ?? item.path, prompt: item.revisedPrompt, status: item.status });
      if (text2(item.result)) row3.toolResult = String(item.result).startsWith("data:") || String(item.result).startsWith("[image omitted:") || item.type === "imageView" ? String(item.result) : `data:image/png;base64,${item.result}`;
      break;
    case "collabAgentToolCall":
    case "subAgentActivity": {
      if (item.type === "collabAgentToolCall" && !list(item.receiverThreadIds).length) {
        if (item.tool === "spawnAgent") return void 0;
        row3.toolKind = "generic";
        row3.toolName = text2(item.tool) ?? "collabAgentToolCall";
        row3.toolTitle = agentToolWords(item.tool);
        break;
      }
      const agent = String(item.agentThreadId ?? list(item.receiverThreadIds)[0] ?? id);
      const status = String(item.kind ?? object2(object2(item.agentsStates)[agent]).status ?? "");
      row3.toolKind = "agent";
      row3.toolName = "agent_activity";
      row3.toolSummary = agent;
      row3.toolInput = json({
        agent_id: agent,
        agent_path: item.agentPath,
        agent_state: { pendingInit: "started", errored: "failed", shutdown: "closed" }[status] ?? status,
        agent_call_id: id,
        agent_description: item.prompt,
        agent_model: item.model,
        agent_reasoning_effort: item.reasoningEffort,
        agent_ordinal: item.ordinal,
        agent_result: object2(object2(item.agentsStates)[agent]).message
      });
      break;
    }
    case "planUpdate":
      row3.toolName = "update_plan";
      row3.toolTitle = "Plan";
      row3.toolSummary = String(item.explanation ?? "");
      row3.toolInput = json({ plan: list(item.plan), explanation: item.explanation });
      row3.toolResult = list(item.plan).map(object2).map((step) => `${{ completed: "\u2713", inProgress: "\u2192" }[String(step.status)] ?? "\u25CB"} ${step.step ?? ""}`).join("\n") || "No steps";
      break;
    default:
      return void 0;
  }
  row3.toolId = id;
  row3.toolName ?? (row3.toolName = String(item.type));
  row3.toolInput ?? (row3.toolInput = item);
  if (row3.toolSummary !== void 0) row3.toolArgs = row3.toolKind === "command" ? row3.toolDetail : row3.toolSummary;
  row3.collapsed = true;
  if (typeof item.durationMs === "number") row3.toolDurationMs = item.durationMs;
  if (row3.toolError == null) {
    if (typeof item.exitCode === "number") row3.toolError = item.exitCode !== 0;
    else if (["failed", "declined", "error"].includes(String(item.status))) row3.toolError = true;
    else if (item.status === "completed") row3.toolError = false;
  }
  return row3;
}
function runtimeItems(raw, seq) {
  const item = object2(raw);
  const receivers = list(item.receiverThreadIds);
  if (item.type === "collabAgentToolCall" && receivers.length) return receivers.flatMap((receiver, index) => {
    const row4 = runtimeItem({ ...item, id: `${item.id}:${receiver}`, receiverThreadIds: [receiver], ...item.tool === "spawnAgent" ? { ordinal: index + 1 } : {} }, seq + index);
    return row4 ? [row4] : [];
  });
  const row3 = runtimeItem(raw, seq);
  return row3 ? [row3] : [];
}

// plugins/provider-codex/src/agentActivity.ts
var AGENT_STATES = {
  started: "started",
  pending_init: "started",
  running: "running",
  completed: "completed",
  errored: "failed",
  failed: "failed",
  interrupted: "interrupted",
  shutdown: "closed",
  closed: "closed"
};
function text5(value) {
  return typeof value === "string" ? value.trim() : "";
}
function record3(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function row2(uuid, blocks, ts, timestamp2) {
  if (blocks.length === 0) return null;
  return { role: "assistant", ...uuid ? { uuid } : {}, blocks, ts, timestamp: timestamp2 };
}
function agentBlock(fields, summary, turnId) {
  const input = {};
  for (const key in fields) if (fields[key]) input[key] = fields[key];
  const flowId = text5(turnId);
  return { kind: "tool_use", data: {
    name: "agent_activity",
    input,
    tool_kind: "agent",
    tool_summary: summary,
    tool_status: "success",
    ...flowId ? { tool_flow_id: flowId } : {}
  } };
}
function thoughtRow(id, summaries, ts, timestamp2) {
  const blocks = summaries.filter((summary) => typeof summary === "string" && summary.trim() !== "").map((summary) => ({ kind: "thinking", data: { text: summary } }));
  return row2(text5(id) ? `reasoning-${text5(id)}` : "", blocks, ts, timestamp2);
}
function reasoningItemRow(item, ts, timestamp2) {
  return thoughtRow(item.id, Array.isArray(item.summary_text) ? item.summary_text : [], ts, timestamp2);
}
function reasoningResponseRow(payload, ts, timestamp2) {
  const parts = Array.isArray(payload.summary) ? payload.summary : [];
  const summaries = parts.map((part2) => {
    const entry = record3(part2);
    return entry && entry.type === "summary_text" ? entry.text : void 0;
  });
  return thoughtRow(payload.id, summaries, ts, timestamp2);
}
function subAgentRow(item, id, turnId, ts, timestamp2) {
  const agentId = text5(item.agent_thread_id);
  const agentPath = text5(item.agent_path);
  if (!agentId && !agentPath) return null;
  const state = AGENT_STATES[text5(item.kind)] ?? "unknown";
  const block = agentBlock({ agent_id: agentId, agent_path: agentPath, agent_state: state }, agentPath || agentId, turnId);
  return row2(text5(id) ? `agent-${text5(id)}` : "", [block], ts, timestamp2);
}
function collabCallRow(item, turnId, ts, timestamp2) {
  const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
  const agents = Array.isArray(item.receiver_agents) ? item.receiver_agents.map(record3) : [];
  const states = record3(item.agents_states);
  const seen = [];
  const blocks = [];
  for (const receiver of receivers) {
    const agentId = text5(receiver);
    if (!agentId || seen.indexOf(agentId) !== -1) continue;
    seen.push(agentId);
    const agentPath = text5(agents.find((entry) => entry !== null && text5(entry.thread_id) === agentId)?.agent_path);
    const state = AGENT_STATES[text5(record3(states?.[agentId])?.status)] ?? "unknown";
    blocks.push(agentBlock({ agent_id: agentId, agent_path: agentPath, agent_state: state }, agentPath || agentId, turnId));
  }
  return row2(text5(item.id) ? `collab-${text5(item.id)}` : "", blocks, ts, timestamp2);
}
function agentMessageRow(payload, ts, timestamp2) {
  const from = text5(payload.author);
  const to = text5(payload.recipient);
  if (!from || !to || from === to) return null;
  const turnId = record3(payload.internal_chat_message_metadata_passthrough)?.turn_id;
  const block = agentBlock({ message_from: from, message_to: to }, `${from} \u2192 ${to}`, turnId);
  return row2(text5(payload.id) ? `agent-message-${text5(payload.id)}` : "", [block], ts, timestamp2);
}

// plugins/provider-codex/src/richResults.ts
function text6(value) {
  return typeof value === "string" ? value : "";
}
function record4(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function webFields(source) {
  const action = record4(source.action);
  const rich = { kind: "web" };
  const query = text6(source.query) || text6(action?.query);
  if (query) rich.query = query;
  const actionName = text6(source.action) || text6(action?.type);
  const actionWords = webActionWords(actionName);
  if (actionWords) rich.action = actionWords;
  if (text6(action?.url)) rich.url = text6(action?.url);
  if (text6(action?.pattern)) rich.pattern = text6(action?.pattern);
  if (Array.isArray(source.results)) rich.resultCount = source.results.length;
  return rich;
}
function resultMessage(uuid, id, name, rich, summary, detail, failed2, turnId, ts, timestamp2) {
  return {
    role: "assistant",
    uuid,
    ts,
    timestamp: timestamp2,
    blocks: [{ kind: "tool_use", data: {
      id,
      name,
      tool_kind: rich.kind,
      tool_summary: summary,
      tool_title: summary,
      ...detail ? { tool_detail: detail } : {},
      tool_rich_result: rich,
      ...text6(turnId) ? { tool_flow_id: text6(turnId) } : {},
      tool_status: failed2 ? "error" : "success"
    } }]
  };
}
function webSearchEndResult(payload, ts, timestamp2) {
  const source = record4(payload);
  const id = text6(source?.call_id);
  if (!source || !id) return null;
  const rich = webFields(source);
  const summary = rich.query || rich.url || "";
  if (!summary) return null;
  return resultMessage(`result-${id}`, id, "web_search", rich, summary, summary, false, source.turn_id, ts, timestamp2);
}
function imageGenerationEndResult(payload, ts, timestamp2) {
  const source = record4(payload);
  const id = text6(source?.call_id);
  if (!source || !id) return null;
  const rich = { kind: "image", origin: "generated" };
  const status = text6(source.status);
  const path = text6(source.saved_path);
  const prompt = text6(source.revised_prompt);
  if (status) rich.status = status;
  if (path) rich.path = path;
  if (prompt) rich.prompt = prompt;
  const summary = path && baseName(path) || prompt || status || "image generation";
  return resultMessage(`result-${id}`, id, "image_generation", rich, summary, path || prompt, status === "failed" || status === "error", source.turn_id, ts, timestamp2);
}
function imageViewResult(item, ts, timestamp2, turnId) {
  const id = text6(item.id);
  const path = text6(item.path);
  if (!id || !path) return null;
  const rich = { kind: "image", origin: "viewed", path };
  return resultMessage(`activity-${id}`, id, "image_view", rich, baseName(path) || path, path, false, turnId, ts, timestamp2);
}
function extensionResult(item, ts, timestamp2, turnId) {
  const id = text6(item.id);
  if (!id || !text6(item.kind).startsWith("web.")) return null;
  const rich = webFields(item);
  const summary = rich.query || rich.url || rich.action || "";
  if (!summary) return null;
  return resultMessage(`activity-${id}`, id, "extension", rich, summary, summary, false, turnId, ts, timestamp2);
}

// plugins/provider-codex/src/activity.ts
function parsedReadTitle(value) {
  if (!Array.isArray(value) || value.length === 0) return "";
  const names = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return "";
    const parsed = entry;
    const name = text7(parsed.name) || baseName(text7(parsed.path));
    if (parsed.type !== "read" || !name) return "";
    if (names.indexOf(name) === -1) names.push(name);
  }
  return actionTitle({ tool_summary: `Read ${names[0]}` + (names.length > 1 ? ` +${names.length - 1}` : "") });
}
function text7(value) {
  return typeof value === "string" ? value : "";
}
function exactOutcomeNumber(value, nonnegative) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value)) return void 0;
  if (nonnegative && value < 0) return void 0;
  return value;
}
function durationMilliseconds(item) {
  const numericDuration = exactOutcomeNumber(item.duration_ms, true);
  if (numericDuration !== void 0) return numericDuration;
  if (!item.duration || typeof item.duration !== "object" || Array.isArray(item.duration)) return void 0;
  const duration = item.duration;
  const secs = exactOutcomeNumber(duration.secs, true);
  const nanos = exactOutcomeNumber(duration.nanos, true);
  if (secs === void 0 || nanos === void 0) return void 0;
  return exactOutcomeNumber(secs * 1e3 + Math.round(nanos / 1e6), true);
}
function commandOutcome(item) {
  const outcome2 = {};
  const exitCode = exactOutcomeNumber(item.exit_code, false);
  const durationMs = durationMilliseconds(item);
  if (exitCode !== void 0) outcome2.tool_exit_code = exitCode;
  if (durationMs !== void 0) outcome2.tool_duration_ms = durationMs;
  return outcome2;
}
function completedActivity(value, ts, timestamp2, turnId) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value;
  const id = text7(item.id);
  if (!id) return null;
  const flow = text7(turnId) ? { tool_flow_id: text7(turnId) } : {};
  const message = { role: "assistant", uuid: `activity-${id}`, blocks: [], ts, timestamp: timestamp2 };
  if (item.type === "CommandExecution") {
    const command = commandText(item.command);
    if (!command || item.status !== "completed" && item.status !== "failed") return null;
    const exitCode = exactOutcomeNumber(item.exit_code, false);
    const failed2 = item.status === "failed" || exitCode !== void 0 && exitCode !== 0;
    const output = text7(item.aggregated_output) || [text7(item.stdout), text7(item.stderr)].filter(Boolean).join("\n");
    const fields2 = { tool_kind: "command", tool_summary: command, tool_detail: command };
    const outcome2 = commandOutcome(item);
    message.blocks = [
      { kind: "tool_use", data: {
        id,
        name: "command_execution",
        input: { command, ...Array.isArray(item.command) ? { argv: item.command } : {} },
        ...fields2,
        tool_echo: true,
        tool_title: parsedReadTitle(item.parsed_cmd) || actionTitle(fields2),
        ...outcome2,
        ...flow,
        tool_status: failed2 ? "error" : "success"
      } },
      { kind: "tool_result", data: { tool_use_id: id, content: output, is_error: failed2, ...outcome2 } }
    ];
    return message;
  }
  if (item.type === "FileChange") {
    const paths = changedPaths(item.changes);
    if (paths.length === 0 || item.status !== "completed" && item.status !== "failed") return null;
    const failed2 = item.status === "failed";
    const diffs = codexFileDiffs(item.changes);
    const fields2 = {
      tool_kind: "edit",
      tool_summary: paths[0] + (paths.length > 1 ? ` +${paths.length - 1}` : ""),
      tool_detail: paths.join("\n"),
      tool_edits: diffEdits(diffs)
    };
    message.blocks = [
      { kind: "tool_use", data: {
        id,
        name: "file_change",
        input: { paths },
        ...fields2,
        tool_title: actionTitle({ ...fields2, tool_edits: paths.map((path) => ({ path })) }),
        ...flow,
        ...diffs.length > 0 ? { file_diffs: diffs } : {},
        tool_status: failed2 ? "error" : "success"
      } },
      { kind: "tool_result", data: { tool_use_id: id, content: [text7(item.stdout), text7(item.stderr)].filter(Boolean).join("\n"), is_error: failed2 } }
    ];
    return message;
  }
  if (item.type === "ImageView") return imageViewResult(value, ts, timestamp2, turnId);
  if (item.type === "Extension") return extensionResult(value, ts, timestamp2, turnId);
  const fields = value;
  if (item.type === "SubAgentActivity") return subAgentRow(fields, id, turnId, ts, timestamp2);
  if (item.type === "CollabAgentToolCall") return collabCallRow(fields, turnId, ts, timestamp2);
  if (item.type === "Reasoning") return reasoningItemRow(fields, ts, timestamp2);
  return null;
}

// plugins/provider-codex/src/runtimeMcp.ts
var MCP_SIGN_IN_COMPLETED = "mcpServer/oauthLogin/completed";
var MAX_SERVERS = 64;
var RUNTIME_STATUS = {
  connected: "connected",
  starting: "pending",
  notStarted: "pending",
  authenticationRequired: "needs-auth",
  failed: "failed",
  cancelled: "failed",
  disabled: "disabled"
};
function listCall(threadId, stage = {}) {
  return { method: "mcpServerStatus/list", params: { threadId, limit: MAX_SERVERS, detail: "toolsAndAuthOnly" }, stage: { stage: "mcpList", ...stage } };
}
function mcpCall(threadId, value) {
  const request2 = object2(value);
  if (request2.action === "status") return listCall(threadId);
  if (request2.action === "reload") return { method: "config/mcpServer/reload", params: null, stage: { stage: "mcpReload" } };
  const serverName = text2(request2.serverName);
  return request2.action === "signIn" && serverName ? { method: "mcpServer/oauth/login", params: { name: serverName, threadId }, stage: { stage: "mcpSignIn", serverName } } : void 0;
}
function mcpNextCall(threadId, state, value) {
  const serverName = text2(state.serverName), url = text2(value.authorizationUrl);
  return state.stage === "mcpSignIn" ? listCall(threadId, serverName && url ? { serverName, signInUrl: url } : {}) : void 0;
}
var SIGN_IN_PAGE = /^(?:https:\/\/[^\s/?#@\\]+|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?)(?:[/?#]\S*)?$/i;
function mcpReason(value) {
  const words = text2(value) ?? "";
  return oneLine(withoutSecrets(words.length > 4e3 ? words.slice(0, 4e3).replace(/\S*$/, "") : words), 240);
}
function serverInfo(value) {
  const info = object2(value), name = text2(info.name), version = text2(info.version);
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(name)) return void 0;
  return { name, ...version && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/.test(version) ? { version } : {} };
}
function server(value) {
  const item = object2(value), name = text2(item.name);
  if (!name || name !== name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) return void 0;
  const remote = Boolean(text2(item.httpOrigin) ?? text2(item.httpUrl));
  const signedOut = remote && item.authStatus === "notLoggedIn";
  const tools = Object.keys(object2(item.tools)).length;
  const reported = RUNTIME_STATUS[String(item.runtimeStatus)];
  const status = reported === "disabled" || reported === "connected" ? reported : signedOut ? "needs-auth" : reported ?? (text2(item.toolsError) ? "failed" : "unknown");
  const reason = status === "failed" ? mcpReason(item.toolsError) || "Connection failed" : void 0;
  const info = serverInfo(item.serverInfo);
  return {
    name,
    status,
    transport: remote ? "http" : "stdio",
    ...text2(item.pluginId) ? { scope: "plugin" } : {},
    ...info ? { serverInfo: info } : {},
    ...status === "connected" || tools ? { toolCount: Math.min(tools, 1024) } : {},
    ...reason ? { error: reason } : {},
    canReconnect: false,
    canToggle: false,
    ...remote && status === "needs-auth" ? { canSignIn: true } : {}
  };
}
function mcpResult(ctx, threadId, state, value) {
  const servers = /* @__PURE__ */ new Map();
  for (const item of list(value.data)) {
    const entry = server(item);
    if (entry && !servers.has(entry.name) && servers.size < MAX_SERVERS) servers.set(entry.name, entry);
  }
  const url = text2(state.signInUrl), target = servers.get(text2(state.serverName) ?? "");
  const page = url && url.length <= 8192 ? SIGN_IN_PAGE.exec(url) : null;
  if (target && page && Number(page[1] ?? 0) <= 65535) target.signInUrl = url;
  return { kind: "mcpServers", threadId, available: true, servers: [...servers.values()], generation: Math.max(1, ctx.epoch) };
}
function mcpSignInRow(params, seq) {
  const name = oneLine(params.name, 128);
  if (!name) return void 0;
  const why = mcpReason(params.error);
  return { id: `mcp-sign-in:${text2(params.loginId) ?? `${name}:${seq}`}`, seq, type: "system", systemSubtype: "runtime_warning", content: params.success === true ? `Signed in to ${name}. Codex can use its tools now.` : `One sign-in to ${name} did not finish${why ? `: ${why}` : ""}. If ${name} still needs it, open MCP servers in the tab menu and choose Sign in.` };
}

// plugins/provider-codex/src/runtimeWarnings.ts
var HOOK_MOMENTS = {
  preModelRequest: "before a model request",
  postModelRequest: "after a model request",
  preToolUse: "before a tool ran",
  permissionRequest: "when Codex asked for permission",
  postToolUse: "after a tool ran",
  preCompact: "before the chat was compacted",
  postCompact: "after the chat was compacted",
  sessionStart: "when the session started",
  sessionEnd: "when the session ended",
  userPromptSubmit: "when you sent a message",
  subagentStart: "when a helper agent started",
  subagentStop: "when a helper agent finished",
  stop: "when Codex finished",
  interrupt: "when Codex was stopped"
};
function warning(id, seq, content) {
  return { id, seq, type: "system", systemSubtype: "runtime_warning", content };
}
function setupWarningHash(value) {
  let h1 = 2166136261;
  let h2 = 2654435769;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 16777619);
    h2 = Math.imul(h2 ^ code + i, 2246822507);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}
var MCP_STARTUP_STATUS = "mcpServer/startupStatus/updated";
function configWarningWords(params) {
  const summary = oneLine(params.summary);
  const path = oneLine(params.path, 400);
  const settings = /^invalid configuration/i.test(summary);
  const rules = /^error parsing rules/i.test(summary);
  if (!settings && !rules) return void 0;
  const line = object2(object2(params.range).start).line;
  const where = path ? `${path}${typeof line === "number" ? `, line ${line}` : ""}` : "";
  const details = oneLine(params.details, 300);
  const effect = settings ? "Codex could not read its settings, so it is using the default ones." : "Codex could not read a rules file, so your own rules are not applied.";
  return [effect, `Fix ${where || (settings ? "the Codex config.toml" : "the rules file")} and restart this agent.`, details && `Codex says: ${details}`].filter(Boolean).join(" ");
}
function setupWarning(method, params) {
  if (method === "configWarning") {
    const words = configWarningWords(params);
    return words ? { key: `config:${words}`, words } : void 0;
  }
  if (method === "windows/worldWritableWarning") {
    const folders = list(params.samplePaths).map((path) => oneLine(path, 200)).filter(Boolean).slice(0, 3);
    const more = typeof params.extraCount === "number" && params.extraCount > 0 ? " and others" : "";
    const words = folders.length ? `Codex cannot protect folders that everyone on this computer may change: ${folders.join(", ")}${more}. To protect them, remove the write permission for Everyone in their Windows properties.` : void 0;
    return words ? { key: `worldWritable:${words}`, words } : void 0;
  }
  if (method === "deprecationNotice") {
    const summary = oneLine(params.summary, 300), details = oneLine(params.details, 300);
    const words = summary ? [`Codex will stop supporting something you use: ${summary}`, details].filter(Boolean).join(" ") : void 0;
    return words ? { key: `deprecation:${words}`, words } : void 0;
  }
  return void 0;
}
function parseMcpStartupUpdate(params) {
  const name = oneLine(params.name, 128);
  if (!name) return void 0;
  if (params.status === "starting") return { name, status: "starting" };
  if (params.status === "ready" || params.status === "cancelled") return { name, status: "settled" };
  if (params.status !== "failed") return void 0;
  const needsAuth = params.failureReason === "reauthenticationRequired";
  return { name, status: "failed", failure: { name, needsAuth, why: needsAuth ? "" : mcpReason(params.error) } };
}
function mcpStartupWarningRow(sessionId, failures, seq) {
  const byName = /* @__PURE__ */ new Map();
  for (const failure2 of failures) if (!byName.has(failure2.name)) byName.set(failure2.name, failure2);
  const sorted = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (!sorted.length) return void 0;
  let words;
  if (sorted.length === 1) {
    const [only] = sorted;
    words = only.needsAuth ? `The MCP server ${only.name} needs you to sign in again, so its tools are missing. Open MCP servers in the tab menu and choose Sign in.` : `The MCP server ${only.name} did not start, so its tools are missing${only.why ? `: ${only.why.replace(/\.$/, "")}` : ""}. You can check it under MCP servers in the tab menu.`;
  } else {
    const names = sorted.map((item) => item.name).join(", ");
    words = sorted.every((item) => item.needsAuth) ? `These MCP servers need you to sign in again, so their tools are missing: ${names}. Open MCP servers in the tab menu and choose Sign in.` : `These MCP servers did not start, so their tools are missing: ${names}. You can check them under MCP servers in the tab menu.`;
  }
  return warning(`${sessionId}:setup-warning:mcp-failed`, seq, words);
}
var SETUP_WARNINGS = ["configWarning", "windows/worldWritableWarning", "deprecationNotice"];
function setupWarningRow(sessionId, keyHash, words, seq) {
  return warning(`${sessionId}:setup-warning:${keyHash}`, seq, words);
}
function hookWarningRow(params, seq) {
  const run = object2(params.run);
  const id = text2(run.id);
  const refusedMessage = run.status === "blocked" && run.eventName === "userPromptSubmit";
  if (!id || run.status !== "failed" && run.status !== "stopped" && !refusedMessage) return void 0;
  const moment = HOOK_MOMENTS[String(run.eventName)];
  const said = list(run.entries).map(object2).filter((entry) => entry.kind !== "context" && entry.kind !== "warning").map((entry) => oneLine(entry.text, 300)).find(Boolean) || oneLine(run.statusMessage, 300);
  const what = run.status === "failed" ? `A hook failed${moment ? ` ${moment}` : ""}.` : refusedMessage ? "A hook refused your message, so Codex did not get it." : `A hook stopped Codex${moment ? ` ${moment}` : ""}.`;
  const source = oneLine(run.sourcePath, 400);
  return warning(
    `codex-hook:${text2(params.turnId) ?? "session"}:${id}`,
    seq,
    [what, source && `You can change it in ${source}.`, said && `It says: ${said}`].filter(Boolean).join(" ")
  );
}
function signInRow(method, params, turnId, seq) {
  const provider = oneLine(params.provider, 80) || "the model provider";
  return warning(`${turnId ?? "thread"}:sign-in-recovery`, seq, method === SIGN_IN_STARTED ? `Your sign-in to ${provider} has expired. Codex is signing in again; if a browser window opens, finish there.` : `Signed in to ${provider} again. Codex is continuing.`);
}
var SIGN_IN_STARTED = "modelProvider/authRecoveryStarted";
var SIGN_IN_COMPLETED = "modelProvider/authRecoveryCompleted";
var WINDOWS_STORE_SHELL_WARNING = "Codex couldn't start the Microsoft Store version of PowerShell in its Windows sandbox, so this command did not run. Install PowerShell 7 with the installer from Microsoft (MSI), then restart this tab.";
var CREATE_PROCESS_ACCESS_DENIED = /\bCreateProcessAsUserW failed:\s*5(?:\D|$)/;
var WINDOWS_APPS_SEGMENT = "\\microsoft\\windowsapps\\";
var STORE_SHELL_OUTPUT_SCAN_LIMIT = 1024;
function shellExecutablePath(command) {
  if (Array.isArray(command)) return typeof command[0] === "string" ? command[0].trim() : void 0;
  if (typeof command !== "string") return void 0;
  const trimmed = command.trimStart();
  if (!trimmed) return void 0;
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
          } catch {
          }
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
function isWindowsAppsShell(command) {
  const exe = shellExecutablePath(command);
  return !!exe && exe.replace(/[\\/]+/g, "\\").toLowerCase().includes(WINDOWS_APPS_SEGMENT);
}
function windowsStoreShellWarningRow(rawItem, sessionId, seq, fallbackOutput) {
  const item = object2(rawItem);
  if (item.type !== "commandExecution" && item.type !== "CommandExecution") return void 0;
  const exitCode = typeof item.exitCode === "number" ? item.exitCode : typeof item.exit_code === "number" ? item.exit_code : void 0;
  const failed2 = item.status === "failed" || item.status == null && exitCode !== void 0 && exitCode !== 0;
  if (!failed2) return void 0;
  if (!isWindowsAppsShell(item.command)) return void 0;
  const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : typeof item.aggregated_output === "string" ? item.aggregated_output : fallbackOutput ?? "";
  if (!CREATE_PROCESS_ACCESS_DENIED.test(output.slice(0, STORE_SHELL_OUTPUT_SCAN_LIMIT))) return void 0;
  return warning(`${sessionId}:windows-store-shell`, seq, WINDOWS_STORE_SHELL_WARNING);
}

// plugins/provider-codex/src/runtimeStoredHistory.ts
function storedHistoryAvailable(sessionId, head) {
  if (!sessionId || !head) return false;
  try {
    const record7 = object2(JSON.parse(head.split("\n", 1)[0]));
    const payload = object2(record7.payload);
    return record7.type === "session_meta" && payload.id === sessionId && payload.history_base == null;
  } catch {
    return false;
  }
}
function interruptedTurnRow(turn, seq, timestamp2) {
  return {
    id: `turn-interrupted:${turn}`,
    seq,
    type: "system",
    systemSubtype: "turn_interrupted",
    content: "",
    toolFlowId: turn,
    ...timestamp2 ? { timestamp: timestamp2 } : {}
  };
}
function projectHistoryItem(raw, seq, turn, timestamp2, parent, next) {
  const source = object2(raw);
  const found = findingsRow(source, seq, next);
  const rows2 = source.historyTruncated === true ? [{ id: String(source.id), seq, type: "system", content: "[content truncated: history item exceeds display budget]" }] : boundHistoryRows([...runtimeItems(historyItem(raw), seq), ...found ? [found] : []]);
  for (const row3 of rows2) {
    const spawn = source.type === "collabAgentToolCall" && source.tool === "spawnAgent" && source.senderThreadId === parent;
    const started = source.type === "subAgentActivity" && source.kind === "started" && (source.senderThreadId == null || source.senderThreadId === parent);
    if (parent && (spawn || started) && row3.toolKind === "agent") {
      const input = object2(row3.toolInput);
      row3.toolInput = json({ ...input, agent_parent_thread_id: parent, agent_ordinal: input.agent_ordinal ?? 1 });
    }
    if (turn) row3.toolFlowId = turn;
    if (typeof timestamp2 === "number" && Number.isFinite(timestamp2)) row3.timestamp = new Date(timestamp2).toISOString();
  }
  return rows2;
}
function recordedItem(raw) {
  const item = Object.fromEntries(Object.entries(object2(raw)).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase()),
    value
  ]));
  if (typeof item.type === "string") item.type = item.type.replace(/^./, (letter) => letter.toLowerCase());
  if (item.type === "commandExecution") {
    item.command = commandText(item.command);
    item.aggregatedOutput ?? (item.aggregatedOutput = [item.stdout, item.stderr].filter((value) => typeof value === "string" && value).join("\n"));
    item.durationMs ?? (item.durationMs = durationMilliseconds({ duration: item.duration, duration_ms: item.durationMs }));
  }
  if (Array.isArray(item.changes)) item.changes = item.changes.map((change) => {
    const value = object2(change), kind = object2(value.kind);
    return { ...value, kind: { ...kind, ...typeof kind.type === "string" ? { type: kind.type.toLowerCase() } : {} } };
  });
  if (Array.isArray(item.content)) item.content = item.content.map((part2) => {
    const value = object2(part2);
    return { ...value, ...typeof value.type === "string" ? { type: value.type.replace(/^./, (letter) => letter.toLowerCase()) } : {} };
  });
  if (item.type === "agentMessage" && typeof item.text !== "string" && Array.isArray(item.content)) {
    item.text = item.content.map(object2).filter((part2) => part2.type === "text" && typeof part2.text === "string").map((part2) => part2.text).join("\n");
  }
  return item;
}
function storedRecordType(line) {
  const tokens2 = /"type"\s*:\s*"([^"\\]*)"|"(?:\\.|[^"\\])*"|[\{\[]/g;
  const opening = tokens2.exec(line);
  if (opening?.[0] !== "{") return void 0;
  for (let token = tokens2.exec(line); token; token = tokens2.exec(line)) {
    if (token[1] !== void 0) return token[1];
    if (token[0] === "{" || token[0] === "[") return void 0;
  }
  return void 0;
}
function runtimeStoredHistory(sessionId, records) {
  return projectStoredRecords(sessionId, textRecords(records), true);
}
function* textRecords(records) {
  for (const line of records.split("\n")) {
    if (!line.trim()) continue;
    const type = storedRecordType(line);
    if (type !== void 0 && type !== "event_msg" && type !== "session_meta" && type !== "response_item") continue;
    yield JSON.parse(line);
  }
}
function runtimeStoredRecords(sessionId, records) {
  return projectStoredRecords(sessionId, records.map((record7) => {
    if (!record7.oversized) return record7.value;
    const value = object2(record7.value), payload = object2(value.payload);
    return { ...value, payload: { ...payload, historyTruncated: true, item: { ...object2(payload.item), historyTruncated: true } } };
  }), records[0]?.offset === 0);
}
function unreadableNotice(sessionId, turn) {
  return {
    id: `unreadable:${turn}`,
    seq: 0,
    type: "system",
    content: `Some messages here were saved by Codex in a form Domios cannot show. They are still in the chat's file. To read them, run "codex resume ${sessionId}" in a terminal.`
  };
}
function projectStoredRecords(sessionId, records, fromStart) {
  const rows2 = /* @__PURE__ */ new Map();
  let review;
  let turn, started, unreadable = false, storeShellWarned = false, first = fromStart;
  const add = (projected) => {
    for (const row3 of projected) {
      row3.seq = rows2.get(row3.id)?.seq ?? rows2.size;
      rows2.set(row3.id, row3);
    }
  };
  for (const raw of records) {
    const record7 = object2(raw), payload = object2(record7.payload), legacy = isLegacyRecord(record7);
    if (record7.type === "session_meta" && (first || !legacy) && text2(payload.id) !== sessionId) throw new Error("Stored session identity differs");
    first = false;
    if (record7.type === "event_msg" && payload.type === "task_started") {
      turn = text2(payload.turn_id);
      started = turn ? { turn, rows: rows2.size } : void 0;
    } else if (record7.type === "event_msg" && payload.type === "task_complete") {
      if (started && started.turn === payload.turn_id && started.rows === rows2.size && !unreadable) {
        unreadable = true;
        add([unreadableNotice(sessionId, started.turn)]);
      }
      turn = started = void 0;
    } else if (record7.type === "event_msg" && payload.type === "turn_aborted") {
      if (payload.reason === "interrupted") {
        const abortedTurn = text2(payload.turn_id) ?? text2(payload.root_turn_id) ?? turn;
        if (abortedTurn) add([interruptedTurnRow(abortedTurn, rows2.size, text2(record7.timestamp))]);
      }
      turn = started = void 0;
    } else if (record7.type === "event_msg" && payload.type === "item_completed" && payload.thread_id === sessionId) {
      const itemTurn = text2(payload.turn_id);
      if (!itemTurn || !text2(object2(payload.item).id)) throw new Error("Stored runtime item identity missing");
      const item = recordedItem(payload.item), said = saidStart(item);
      const projected = projectHistoryItem(item, rows2.size, itemTurn, payload.started_at_ms ?? payload.completed_at_ms, sessionId);
      if (!storeShellWarned) {
        const storeWarning = windowsStoreShellWarningRow(item, sessionId, rows2.size + projected.length);
        if (storeWarning) {
          storeShellWarned = true;
          storeWarning.toolFlowId = itemTurn;
          const timestamp2 = payload.started_at_ms ?? payload.completed_at_ms;
          if (typeof timestamp2 === "number" && Number.isFinite(timestamp2)) storeWarning.timestamp = new Date(timestamp2).toISOString();
          projected.push(storeWarning);
        }
      }
      const found = review && said && `${review.id}:findings`;
      if (found && rows2.get(found)?.toolFlowId === itemTurn && !findingsRow(review, 0, said)) rows2.delete(found);
      review = item;
      add(projected);
    } else if (legacy) {
      const at = Date.parse(String(record7.timestamp)), output = legacyOutputRow(record7), item = legacyItem(record7);
      if (output) add(boundHistoryRows([output]).map((row3) => ({ ...row3, ...turn ? { toolFlowId: turn } : {} })));
      else if (item) add(projectHistoryItem(
        { ...item, ...payload.historyTruncated === true ? { historyTruncated: true } : {} },
        rows2.size,
        turn,
        at,
        sessionId
      ));
    }
  }
  return [...rows2.values()];
}

// plugins/provider-codex/src/runtimeGoal.ts
var statuses = /* @__PURE__ */ new Set(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]);
function goalIntent(raw, thread) {
  if (!raw || typeof raw !== "object") return null;
  const goal = raw;
  if (thread && goal.threadId !== thread) return null;
  if (typeof goal.objective !== "string" || !goal.objective.trim()) return null;
  return { goal: goal.objective, ...typeof goal.status === "string" && statuses.has(goal.status) ? { goalStatus: goal.status } : {} };
}
function goalPlan(threadId, value) {
  const action = value && typeof value === "object" && !Array.isArray(value) ? value.action : void 0;
  const status = action === "pause" ? "paused" : action === "resume" ? "active" : action === "complete" ? "complete" : void 0;
  if (action !== "read" && action !== "cancel" && !status) throw new Error("Unsupported goal action");
  const method = action === "read" ? "thread/goal/get" : action === "cancel" ? "thread/goal/clear" : "thread/goal/set";
  return { action: { kind: "request", call: { method, params: { threadId, ...action !== "read" ? { origin: "user" } : {}, ...status ? { status } : {} } } }, state: { goalAction: String(action) } };
}
function goalResponse(threadId, state, reply) {
  const refuse2 = (message) => ({ kind: "refused", reason: { code: "provider_refused", message }, beforeAcceptance: false });
  if (reply.kind === "error") return refuse2(reply.error.message);
  const value = reply.value;
  if (!value || typeof value !== "object") return refuse2("Goal response is invalid");
  if (state.goalAction === "cancel") return value.cleared === true ? { kind: "continue", plan: { ...goalPlan(threadId, { action: "read" }), state: { goalAction: "verifyCancel" } } } : refuse2("Goal removal was not confirmed");
  if (!("goal" in value)) return refuse2("Goal response is missing");
  if (state.goalAction === "verifyCancel" && value.goal !== null) return refuse2("Goal still exists after removal");
  const intent = goalIntent(value.goal, threadId);
  if (value.goal !== null && (!intent || !intent.goalStatus)) return refuse2("Goal identity or status is invalid");
  const expected = state.goalAction === "pause" ? "paused" : state.goalAction === "resume" ? "active" : state.goalAction === "complete" ? "complete" : void 0;
  if (expected && intent?.goalStatus !== expected) return refuse2("Goal status was not confirmed");
  return { kind: "complete", result: { kind: "goal", threadId, intent } };
}

// plugins/provider-codex/src/runtimeVersion.ts
function runtimeBinaryVersion(userAgent) {
  if (typeof userAgent !== "string") return void 0;
  return userAgent.match(/^[^\s/]+\/(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?=\s|$)/)?.[0].split("/")[1];
}
function initializedResult(state) {
  const binaryVersion = typeof state.binaryVersion === "string" ? state.binaryVersion : void 0;
  return { kind: "initialized", sessionCapabilities: { compact: true }, ...binaryVersion ? { binaryVersion } : {} };
}

// plugins/provider-shared/outputLimit.ts
function outputLimit(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record7 = value;
  const details = record7.incomplete_details;
  if (record7.stop_reason === "max_tokens") return true;
  if (record7.finish_reason === "length") return true;
  if (record7.status === "incomplete" && details?.reason === "max_output_tokens") return true;
  const message = record7.message;
  return typeof message === "string" && message.length <= 16384 && /incomplete response[^\n]*\bmax_output_tokens\b/i.test(message);
}

// plugins/provider-codex/src/runtimeTurnStatus.ts
function threadStatus(raw) {
  const status = object2(raw);
  const type = typeof raw === "string" ? raw : status.type;
  if (type === "idle") return { state: "idle" };
  if (type === "systemError") return { state: "needs_input", detail: "systemError" };
  if (type !== "active") return void 0;
  const flags = list(status.activeFlags);
  if (flags.includes("waitingOnApproval")) return { state: "needs_input", detail: "awaitingApproval" };
  if (flags.includes("waitingOnUserInput")) return { state: "needs_input", detail: "awaitingInput" };
  return { state: "working" };
}
function turnOutcome(turn) {
  if (outputLimit(turn)) return "failed";
  const status = object2(turn).status;
  return status === "interrupted" ? "interrupted" : status === "failed" ? "failed" : void 0;
}
function requestDetail(method) {
  return method.endsWith("/requestApproval") ? "awaitingApproval" : "awaitingInput";
}
function withDetail(status, compacting) {
  return status.state === "working" && compacting ? { state: "working", detail: "compacting" } : status;
}

// plugins/provider-codex/src/runtimeHistoryPager.ts
var PREFIX = "history:";
function failure(message) {
  throw { code: "provider_refused", message };
}
function encode(position) {
  return PREFIX + JSON.stringify(position);
}
function decode(op) {
  if (!op.cursor) return { pager: 1, thread: op.threadId, stage: "turns", cursor: null, historyItemLimit: 16 };
  if (!op.cursor.startsWith(PREFIX) || op.cursor.length > 128 * 1024) failure("Invalid history checkpoint");
  const position = JSON.parse(op.cursor.slice(PREFIX.length));
  if (position.pager !== 1 || position.thread !== op.threadId || !["turns", "items", "goal"].includes(position.stage) || position.cursor !== null && typeof position.cursor !== "string" || position.stage === "items" && !text2(object2(position.turn).id)) failure("History checkpoint differs from bound thread");
  position.historyItemLimit ?? (position.historyItemLimit = 16);
  if (!Number.isSafeInteger(position.historyItemLimit) || position.historyItemLimit < 1 || position.historyItemLimit > 16) failure("Invalid history item limit");
  return position;
}
function pagedHistoryPlan(op) {
  const state = decode(op);
  const params = { threadId: op.threadId, sortDirection: "desc", cursor: state.cursor };
  const call = state.stage === "items" ? { method: "thread/items/list", params: { ...params, turnId: state.turn.id, limit: state.historyItemLimit } } : state.stage === "goal" ? { method: "thread/goal/get", params: { threadId: op.threadId } } : { method: "thread/turns/list", params: { ...params, itemsView: "notLoaded", limit: 1 } };
  return { action: { kind: "request", call: { ...call, params: call.params } }, state };
}
function pagedGoalPlan(op) {
  return pagedHistoryPlan({ ...op, cursor: encode({ pager: 1, thread: op.threadId, stage: "goal", cursor: null }) });
}
function nextCursor(value, previous) {
  const next = text2(value.nextCursor) ?? null;
  if (next && (next.length > 4096 || next === previous)) failure("History RPC cursor did not advance");
  return next;
}
function finish(op, items, openItems, questions, next, ended) {
  return {
    kind: "complete",
    result: {
      kind: "historyPage",
      threadId: op.threadId,
      order: "desc",
      items,
      openItems,
      ...questions.length ? { questions } : {},
      ...next ? { nextCursor: encode({ ...next, ended: void 0 }) } : {}
    },
    ...ended ? { events: [{ kind: "turnState", threadId: op.threadId, turnId: ended.id, state: "idle", ...ended.detail ? { detail: ended.detail } : {} }] } : {}
  };
}
function endedTurn(state, turn, activeTurnId) {
  if (state.cursor !== null || !activeTurnId || turn.id !== activeTurnId || !["completed", "interrupted", "failed"].includes(String(turn.status))) return void 0;
  const detail = turnOutcome(turn);
  return { id: activeTurnId, ...detail ? { detail } : {} };
}
function pagedHistoryResponse(op, raw, reply, activeTurnId) {
  const state = raw;
  if (state.thread !== op.threadId) failure("History checkpoint differs from bound thread");
  if (state.confirm) {
    const thread = reply.kind === "success" ? object2(object2(reply.value).thread) : {};
    const idle = thread.id === op.threadId && threadStatus(thread.status)?.state === "idle";
    return { kind: "continue", plan: pagedHistoryPlan({ ...op, cursor: encode({ ...state, confirm: void 0, ended: idle ? state.ended : void 0 }) }) };
  }
  if (reply.kind === "error") {
    const smaller = object2(reply.error.data).historyPageLimit;
    if (state.stage === "items" && reply.error.code === -32097 && typeof smaller === "number" && Number.isSafeInteger(smaller) && smaller >= 1 && smaller < (state.historyItemLimit ?? 16)) {
      return { kind: "continue", plan: pagedHistoryPlan({ ...op, cursor: encode({ ...state, historyItemLimit: smaller }) }) };
    }
    if (state.stage === "goal") return finish(op, [], [], []);
    failure(`History ${state.stage} read failed (${reply.error.code}): ${reply.error.message}`);
  }
  const value = object2(reply.value);
  if (state.stage === "goal") {
    const goal = text2(object2(value.goal).objective);
    return finish(op, goal ? [{ id: "thread:goal", seq: 0, type: "custom", content: "", sessionIntent: goalIntent(value.goal) ?? { goal } }] : [], [], []);
  }
  if (!Array.isArray(value.data)) failure("History page has no data array");
  const next = nextCursor(value, state.cursor);
  if (state.stage === "turns") {
    if (value.data.length > 1) failure("History turn page exceeds requested limit");
    const turn = object2(value.data[0]);
    if (!value.data.length) return finish(op, [], [], [], next ? { ...state, cursor: next } : { ...state, stage: "goal", cursor: null });
    if (!text2(turn.id) || String(turn.id).length > 4096) failure("History turn identity missing or oversized");
    const position2 = {
      pager: 1,
      thread: op.threadId,
      stage: "items",
      cursor: null,
      nextTurn: next,
      ...state.storeShellWarned ? { storeShellWarned: true } : {},
      turn: { id: String(turn.id), status: turn.status === "inProgress" ? "inProgress" : turn.status === "interrupted" ? "interrupted" : "completed", startedAt: typeof turn.startedAt === "number" && Number.isFinite(turn.startedAt) ? turn.startedAt : null }
    };
    const ended = endedTurn(state, turn, activeTurnId);
    if (ended) return { kind: "continue", plan: {
      action: { kind: "request", call: { method: "thread/read", params: { threadId: op.threadId, includeTurns: false } } },
      state: { ...position2, ended, confirm: true }
    } };
    return { kind: "continue", plan: pagedHistoryPlan({ ...op, cursor: encode(position2) }) };
  }
  if (value.data.length > (state.historyItemLimit ?? 16)) failure("History item page exceeds requested limit");
  const items = [], openItems = [];
  let questions = [], bytes2 = 0;
  const offset = state.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > value.data.length) failure("History item offset is invalid");
  if (state.turn.status === "interrupted" && state.cursor === null && offset === 0) {
    const marker = interruptedTurnRow(state.turn.id, 0);
    items.push(marker);
    bytes2 += serializedBytes(marker);
  }
  for (let index = offset; index < value.data.length; index++) {
    const record7 = object2(value.data[index]), item = record7.item ?? record7;
    const rows2 = projectHistoryItem(item, 0, state.turn.id, record7.startedAtMs ?? record7.completedAtMs, op.threadId, state.next);
    const storeWarning = !state.storeShellWarned ? windowsStoreShellWarningRow(item, op.threadId, 0) : void 0;
    if (storeWarning) {
      storeWarning.toolFlowId = state.turn.id;
      const timestamp2 = record7.startedAtMs ?? record7.completedAtMs;
      if (typeof timestamp2 === "number" && Number.isFinite(timestamp2)) storeWarning.timestamp = new Date(timestamp2).toISOString();
      rows2.push(storeWarning);
    }
    const nextQuestions = reconcileHistoryQuestions(op.threadId, item, questions);
    const active = state.turn.status === "inProgress" && state.turn.startedAt != null && record7.completedAtMs == null && !["completed", "failed", "interrupted", "declined"].includes(String(object2(item).status));
    const opened = active ? rows2.map((item2) => ({ turnId: state.turn.id, item: item2 })) : [];
    const used = serializedBytes({ rows: rows2, opened, questions: nextQuestions });
    if (bytes2 + used > HISTORY_CHUNK_BYTES && index > offset) return finish(op, items, openItems, questions, { ...state, offset: index }, state.ended);
    bytes2 += used;
    if (storeWarning) state.storeShellWarned = true;
    state.next = saidStart(object2(item)) ?? "";
    items.unshift(...rows2);
    openItems.unshift(...opened);
    questions = nextQuestions;
  }
  const position = next ? { ...state, cursor: next, offset: 0 } : { pager: 1, thread: op.threadId, stage: state.nextTurn ? "turns" : "goal", cursor: state.nextTurn ?? null, ...state.storeShellWarned ? { storeShellWarned: true } : {} };
  return finish(op, items, openItems, questions, position, state.ended);
}

// plugins/provider-codex/src/runtimeLogin.ts
function loginPlan(raw) {
  const value = object2(raw);
  if (value.action === "cancel" && text2(value.loginId)) return {
    action: { kind: "request", call: { method: "account/login/cancel", params: { loginId: String(value.loginId) } } },
    state: { stage: "loginCancel", loginId: String(value.loginId) }
  };
  const types = { browser: "chatgpt", device: "chatgptDeviceCode", apiKey: "apiKey" };
  const method = String(value.method);
  if (!["browser", "device", "apiKey"].includes(method) || method === "apiKey" && !text2(value.apiKey)) throw { code: "invalid_schema", message: "Invalid login request" };
  return { action: { kind: "request", call: { method: "account/login/start", params: json({ type: types[method], ...method === "apiKey" ? { apiKey: value.apiKey } : {} }) } }, state: { stage: "loginStart", method } };
}
function loginResponse(state, value) {
  if (state.stage === "loginCancel") {
    if (value.status !== "canceled" && value.status !== "notFound") throw { code: "invalid_schema", message: "Invalid cancellation result" };
    return { kind: "complete", result: { kind: "done" }, events: [{ kind: "authLogin", login: { status: "canceled", loginId: String(state.loginId) } }] };
  }
  if (state.method === "apiKey" && value.type === "apiKey") return { kind: "complete", result: { kind: "done" }, events: [{ kind: "authLogin", login: { status: "completed", method: "apiKey" } }] };
  const loginId = text2(value.loginId);
  const url = text2(value.authUrl) ?? text2(value.verificationUrl);
  if (!loginId || !url || !["chatgpt", "chatgptDeviceCode"].includes(String(value.type))) throw { code: "invalid_schema", message: "Invalid login start result" };
  const method = state.method === "device" ? "device" : "browser";
  const userCode = text2(value.userCode);
  if (method === "device" && !userCode) throw { code: "invalid_schema", message: "Missing device code" };
  return { kind: "complete", result: { kind: "done" }, events: [{ kind: "authLogin", login: { status: "pending", method, loginId, url, ...userCode ? { userCode } : {} } }] };
}
function loginFailureReason(message, fallback) {
  const reason = typeof message === "string" ? message.replace(/\bhttps?:\/\/\S+/gi, "<link>").replace(/\s+/g, " ").trim() : "";
  if (!reason) return fallback;
  return `${fallback.replace(/\. Try again\.$/, "")}: ${reason.length > 240 ? `${headUnits(reason, 239)}\u2026` : reason}`;
}
function loginCompleted(value) {
  const loginId = text2(value.loginId);
  return { kind: "authLogin", login: { status: value.success === true ? "completed" : "failed", ...loginId ? { loginId } : {}, ...value.success === true ? {} : { error: loginFailureReason(value.error, "Sign-in did not complete. Try again.") } } };
}

// plugins/provider-codex/src/resetCredits.ts
function expiry(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 864e10 ? value * 1e3 : null;
}
function resetCredits(raw) {
  const summary = object2(raw);
  const count3 = summary.availableCount;
  if (typeof count3 !== "number" || !Number.isSafeInteger(count3) || count3 < 0) return void 0;
  const credits = Array.isArray(summary.credits) ? summary.credits.flatMap((rawCredit) => {
    const credit = object2(rawCredit);
    const id = text2(credit.id);
    if (!id) return [];
    const status = credit.status === "available" || credit.status === "redeeming" || credit.status === "redeemed" ? credit.status : "unknown";
    return [{
      id,
      status,
      expiresAt: expiry(credit.expiresAt),
      ...text2(credit.title) ? { title: text2(credit.title) } : {},
      ...text2(credit.description) ? { description: text2(credit.description) } : {}
    }];
  }) : null;
  const expiries = credits?.filter((credit) => credit.status === "available" && credit.expiresAt !== null).map((credit) => credit.expiresAt) ?? [];
  return { availableCount: count3, nextExpiry: expiries.length ? Math.min(...expiries) : null, credits };
}
function resetOutcome(raw) {
  const outcome2 = object2(raw).outcome;
  return outcome2 === "reset" || outcome2 === "nothingToReset" || outcome2 === "noCredit" || outcome2 === "alreadyRedeemed" ? outcome2 : void 0;
}

// plugins/provider-codex/src/runtimeUsage.ts
var MAX_SIDE_WINDOWS = 6;
function isSideLimit(raw) {
  const id = object2(raw).limitId;
  return !!id && id !== "codex";
}
function limitWindows(limits, name) {
  return ["primary", "secondary"].flatMap((slot) => {
    const value = object2(limits[slot]);
    if (typeof value.usedPercent !== "number" || !Number.isFinite(value.usedPercent)) return [];
    return [{
      window: name(slot),
      usedPercent: Math.max(0, Math.min(100, value.usedPercent)),
      ...typeof value.resetsAt === "number" && value.resetsAt >= 0 ? { resetsAt: value.resetsAt * 1e3 } : {},
      ...typeof value.windowDurationMins === "number" && value.windowDurationMins > 0 ? { windowMinutes: value.windowDurationMins } : {}
    }];
  });
}
function sideWindows(raw) {
  const limits = object2(raw);
  const name = text2(limits.limitName)?.trim().replace(/#/g, "").slice(0, 80);
  return isSideLimit(limits) && name ? limitWindows(limits, (slot) => slot === "primary" ? `model:${name}#primary` : `model:${name}`) : [];
}
function sideLimitEvents(raw, main) {
  const windows = sideWindows(raw);
  const accountCredits = parseAccountCredits(object2(main).credits) ?? parseAccountCredits(object2(raw).credits);
  return windows.length ? [{ kind: "rateLimits", rateLimits: windows, ...accountCredits ? { accountCredits } : {} }] : [];
}
function rateLimitEvents(raw, rawResets, byLimitId) {
  const limits = object2(raw);
  if (isSideLimit(limits)) return [];
  const sides = Object.entries(object2(byLimitId)).sort(([a], [b]) => a < b ? -1 : 1).flatMap(([limitId, side]) => sideWindows({ limitId, ...object2(side) })).slice(0, MAX_SIDE_WINDOWS);
  const windows = [...limitWindows(limits, (slot) => slot), ...sides];
  const resets = resetCredits(rawResets);
  const accountCredits = parseAccountCredits(limits.credits);
  return windows.length || resets || accountCredits ? [{ kind: "rateLimits", rateLimits: windows, ...resets ? { resets } : {}, ...accountCredits ? { accountCredits } : {} }] : [];
}
function parseAccountCredits(raw) {
  const value = object2(raw);
  if (typeof value.hasCredits !== "boolean" || typeof value.unlimited !== "boolean") return void 0;
  if (value.unlimited) return { kind: "unlimited" };
  return typeof value.balance === "string" && /^\d+(?:\.\d+)?$/.test(value.balance) ? { kind: "balance", balance: value.balance } : void 0;
}

// plugins/provider-codex/src/runtimeAuth.ts
function accountAuth(value) {
  const response = object2(value);
  if (response.account === null && response.requiresOpenaiAuth === true) return { kind: "auth", state: "signedOut" };
  const account = object2(response.account);
  if (text2(account.type)) return { kind: "auth", state: "signedIn", billingMode: account.type === "apiKey" ? "api" : account.type === "chatgpt" || account.type === "chatgptAuthTokens" ? "subscription" : "unknown" };
  return { kind: "auth", state: "unknown" };
}
function notificationAuth(value) {
  const params = object2(value);
  if (params.authMode === null) return { kind: "auth", state: "signedOut" };
  if (text2(params.authMode)) return { kind: "auth", state: "signedIn", billingMode: params.authMode === "apikey" || params.authMode === "apiKey" ? "api" : params.authMode === "chatgpt" || params.authMode === "chatgptAuthTokens" ? "subscription" : "unknown" };
  return { kind: "auth", state: "unknown" };
}

// plugins/provider-codex/src/modelRefusal.ts
function httpError(message) {
  const body = message?.startsWith("{") ? message : message?.match(/(?:^|unexpected status )400 Bad Request:\s*(\{.*\})(?:, url:|$)/s)?.[1];
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
function modelRefusal(value, requestedModel) {
  const failure2 = object2(value);
  const diagnostic = text2(failure2.additionalDetails) ?? text2(failure2.message);
  const data = object2(failure2.data);
  const body = [failure2, data, object2(httpError(diagnostic))].map((candidate) => object2(candidate.error)).find((candidate) => candidate.code === "model_not_found" && candidate.type === "invalid_request_error");
  const message = text2(body?.message) ?? diagnostic;
  const namedModel = message?.match(/^The '([^'\s]+)' model is not supported when using Codex with a ChatGPT account\.$/)?.[1];
  if (!body && !namedModel) return;
  const model = namedModel ?? text2(body?.model) ?? requestedModel;
  if (!model || !message) return;
  return { model, message };
}

// plugins/provider-codex/src/runtimeBackground.ts
var identifier = (value) => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
function invalid(message) {
  throw { code: "invalid_schema", message };
}
function backgroundOwns(ctx, thread) {
  const seen = /* @__PURE__ */ new Set();
  while (thread !== ctx.threadId) {
    if (seen.has(thread)) return false;
    seen.add(thread);
    const parent = ctx.threadParents.find((parent2) => parent2.threadId === thread);
    if (!parent) return false;
    thread = parent.parentThreadId;
  }
  return !!ctx.threadId;
}
function backgroundPlan(ctx, op) {
  if (!backgroundOwns(ctx, op.threadId)) throw { code: "binding_mismatch", message: "Background thread is not owned" };
  const params = { threadId: op.threadId };
  if (op.action.kind === "list") {
    params.cursor = op.action.cursor;
    params.limit = 256;
  }
  if (op.action.kind === "terminate") params.processId = op.action.processId;
  if (op.action.kind === "terminate" && !identifier(op.action.processId)) invalid("Invalid background process id");
  if (op.action.kind === "list" && op.action.cursor !== null && !identifier(op.action.cursor)) invalid("Invalid background cursor");
  return { action: { kind: "request", call: { method: `thread/backgroundTerminals/${op.action.kind}`, params, target: { threadId: op.threadId } } }, state: null };
}
function backgroundResponse(op, reply) {
  if (reply.kind === "error" && reply.error.code === -32600 && reply.error.data == null && reply.error.message === `thread not found: ${op.threadId}`) {
    if (op.action.kind === "list") return { kind: "complete", result: { kind: "backgroundProcesses", threadId: op.threadId, processes: [], nextCursor: null } };
    if (op.action.kind === "terminate") return { kind: "complete", result: { kind: "backgroundProcessTermination", threadId: op.threadId, processId: op.action.processId, acknowledged: false } };
    return { kind: "complete", result: { kind: "done" } };
  }
  if (reply.kind === "error") return { kind: "refused", reason: { code: "provider_refused", message: reply.error.message }, beforeAcceptance: false };
  const value = object2(reply.value);
  if (op.action.kind === "clean") return { kind: "complete", result: { kind: "done" } };
  if (op.action.kind === "terminate") {
    if (typeof value.terminated !== "boolean") invalid("Missing termination acknowledgement");
    return { kind: "complete", result: { kind: "backgroundProcessTermination", threadId: op.threadId, processId: op.action.processId, acknowledged: value.terminated } };
  }
  if (!Array.isArray(value.data) || value.data.length > 256) invalid("Invalid background process page");
  if (value.nextCursor !== null && !identifier(value.nextCursor)) invalid("Missing or invalid background cursor");
  if (value.nextCursor !== null && value.nextCursor === op.action.cursor) invalid("Repeated background cursor");
  const seen = /* @__PURE__ */ new Set();
  const processes = value.data.map((raw) => {
    const entry = object2(raw);
    const osPid = entry.osPid === void 0 ? null : entry.osPid;
    if (!identifier(entry.processId) || !identifier(entry.itemId) || !identifier(entry.cwd) || typeof entry.command !== "string" || entry.command.length > 65536 || entry.command.includes("\0") || osPid !== null && (!Number.isInteger(osPid) || Number(osPid) < 1 || Number(osPid) > 4294967295) || seen.has(entry.processId)) invalid("Invalid background process entry");
    seen.add(entry.processId);
    return { processId: entry.processId, itemId: entry.itemId, command: entry.command, cwd: entry.cwd, osPid };
  });
  return { kind: "complete", result: { kind: "backgroundProcesses", threadId: op.threadId, processes, nextCursor: value.nextCursor } };
}

// plugins/provider-codex/src/runtimeInterrupt.ts
function interruptTargets(ctx, root) {
  const turns = [...ctx.activeTurns];
  const depth = (thread) => {
    let current = thread;
    let count3 = 0;
    const seen = /* @__PURE__ */ new Set();
    while (current !== root) {
      if (seen.has(current)) return -1;
      seen.add(current);
      const parent = ctx.threadParents.find((parent2) => parent2.threadId === current)?.parentThreadId;
      if (!parent) return -1;
      current = parent;
      count3++;
    }
    return count3;
  };
  return turns.map((turn) => ({ turn, depth: depth(turn.threadId) })).filter((entry) => entry.depth >= 0).sort((a, b) => b.depth - a.depth || a.turn.threadId.localeCompare(b.turn.threadId)).map((entry) => entry.turn);
}

// plugins/provider-codex/src/runtimeBinding.ts
function descendantThread(ctx, threadId) {
  if (!ctx.threadId || threadId === ctx.threadId) return false;
  const seen = /* @__PURE__ */ new Set();
  let current = threadId;
  while (current !== ctx.threadId) {
    if (seen.has(current)) return false;
    seen.add(current);
    const parents = ctx.threadParents.filter((parent) => parent.threadId === current);
    if (parents.length !== 1) return false;
    current = parents[0].parentThreadId;
  }
  return true;
}
function historyThread(ctx, value, expected) {
  if (expected === ctx.threadId) return userThread(value, expected) !== void 0;
  if (!descendantThread(ctx, expected)) return false;
  const thread = object2(object2(value).thread);
  if (text2(thread.id) !== expected) return false;
  const parent = ctx.threadParents.find((entry) => entry.threadId === expected)?.parentThreadId;
  const declared = text2(thread.parentThreadId);
  const source = text2(object2(object2(object2(thread.source).subAgent).thread_spawn).parent_thread_id);
  return (declared !== void 0 || source !== void 0) && (declared === void 0 || declared === parent) && (source === void 0 || source === parent);
}

// packages/chat-core/src/shellLexer.ts
var UnsupportedShell = class extends Error {
};
var POSIX_ESCAPABLE = /* @__PURE__ */ new Set([..." 	\"'\\$`|&;<>(){}#*?[]~!"]);
var POSIX_DOUBLE_QUOTE_ESCAPABLE = /* @__PURE__ */ new Set(['"', "\\", "$", "`"]);
var COMPOUND_KEYWORDS = /* @__PURE__ */ new Set([
  "if",
  "elif",
  "else",
  "fi",
  "then",
  "for",
  "foreach",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "function",
  "select",
  "switch",
  "try",
  "catch",
  "finally",
  "{",
  "}"
]);
function unsupported() {
  throw new UnsupportedShell();
}
function draft() {
  return { argv: [], redirects: [], start: -1, end: -1, operator: null };
}
function isStrong(operator) {
  return operator === "pipe" || operator === "and" || operator === "or";
}
var Lexer = class {
  constructor(src, dialect, captureRaw, maxTokens) {
    this.src = src;
    this.dialect = dialect;
    this.captureRaw = captureRaw;
    this.maxTokens = maxTokens;
    this.i = 0;
    this.word = "";
    this.inWord = false;
    this.wordStart = -1;
    this.wordEnd = -1;
    this.tokens = 0;
    this.target = null;
    this.current = draft();
    this.segments = [];
    this.heredocs = [];
  }
  run() {
    while (this.i < this.src.length) this.step();
    this.close(null, false);
    if (this.heredocs.length > 0) unsupported();
    return this.segments;
  }
  get escape() {
    return this.dialect === "posix" ? "\\" : this.dialect === "powershell" ? "`" : "^";
  }
  touch(from, to) {
    if (this.current.start < 0) this.current.start = from;
    this.current.end = Math.max(this.current.end, to);
  }
  append(text8, from, to) {
    if (this.captureRaw) {
      if (!this.inWord) this.wordStart = from;
      this.wordEnd = to;
    }
    this.word += text8;
    this.inWord = true;
    this.touch(from, to);
  }
  endWord() {
    var _a, _b;
    if (!this.inWord) return;
    if (++this.tokens > this.maxTokens) unsupported();
    const value = this.word;
    const raw = this.captureRaw ? this.src.slice(this.wordStart, this.wordEnd) : "";
    this.word = "";
    this.inWord = false;
    const target = this.target;
    this.target = null;
    if (!target) {
      this.current.argv.push(value);
      if (this.captureRaw) ((_a = this.current).rawArgv ?? (_a.rawArgv = [])).push(raw);
    } else if (target.kind === "redirect") {
      this.current.redirects.push(target.op + value);
      if (this.captureRaw) ((_b = this.current).redirectTargets ?? (_b.redirectTargets = [])).push({ operator: target.op, raw });
    } else this.heredocs.push({ delimiter: value, stripTabs: target.stripTabs, segment: this.current });
  }
  close(operator, soft) {
    this.endWord();
    if (this.target) unsupported();
    const segment = this.current;
    const previous = this.segments[this.segments.length - 1];
    if (segment.argv.length === 0) {
      if (segment.redirects.length > 0) unsupported();
      if (operator === null) {
        if (isStrong(previous?.operator)) unsupported();
        if (previous) previous.operator = null;
        return;
      }
      if (operator === "then" && (soft || !isStrong(previous?.operator))) return;
      unsupported();
    }
    if (COMPOUND_KEYWORDS.has(segment.argv[0].toLowerCase())) unsupported();
    segment.operator = operator;
    this.segments.push(segment);
    this.current = draft();
  }
  step() {
    const { src, dialect } = this;
    const ch = src[this.i];
    const next = src[this.i + 1];
    if (ch === this.escape && (next === "\n" || next === "\r" && src[this.i + 2] === "\n")) {
      this.i += next === "\n" ? 2 : 3;
      return;
    }
    if (ch === " " || ch === "	" || ch === "\r" && next !== "\n") {
      this.endWord();
      this.i++;
      return;
    }
    if (ch === "\r" || ch === "\n") {
      const newline = ch === "\r" ? this.i + 1 : this.i;
      this.endWord();
      const resume = this.heredocs.length > 0 ? this.readHeredocs(newline + 1) : newline + 1;
      this.close("then", true);
      this.i = resume;
      return;
    }
    if (ch === "#" && !this.inWord && dialect !== "cmd") {
      while (this.i < src.length && src[this.i] !== "\n" && src[this.i] !== "\r") this.i++;
      return;
    }
    if (ch === ";" && dialect !== "cmd") {
      this.close("then", false);
      this.i++;
      return;
    }
    if (ch === "|") {
      this.close(next === "|" ? "or" : "pipe", false);
      this.i += next === "|" ? 2 : 1;
      return;
    }
    if (ch === "&") {
      if (next === "&") {
        this.close("and", false);
        this.i += 2;
      } else if (next === ">" && dialect !== "cmd") {
        this.endWord();
        this.redirect("");
      } else if (dialect === "cmd") {
        this.close("then", false);
        this.i++;
      } else if (!this.inWord && this.current.argv.length === 0 && !this.target) {
        this.i++;
      } else {
        unsupported();
      }
      return;
    }
    if (ch === ">" || ch === "<") {
      this.angle(ch, next);
      return;
    }
    if (ch === "'") {
      if (dialect === "cmd") this.literal(ch);
      else this.singleQuoted();
      return;
    }
    if (ch === '"') {
      this.doubleQuoted();
      return;
    }
    if (ch === "`" && dialect !== "cmd") {
      if (dialect === "powershell") this.escaped(1);
      else this.backtickSubstitution(this.i);
      return;
    }
    if ((ch === "$" || ch === "@") && dialect !== "cmd") {
      if (next === "(" || next === "{") {
        const end = this.balanced(this.i + 1);
        this.append(src.slice(this.i, end), this.i, end);
        this.i = end;
        return;
      }
      if (ch === "@" && (next === "'" || next === '"') && this.hereStringStart(this.i + 2) >= 0) {
        this.hereString(next);
        return;
      }
      if (ch === "$" && next === "'" && dialect === "posix") {
        this.i++;
        this.singleQuoted(true);
        return;
      }
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      if (dialect === "powershell" && (ch === "(" || ch === "{")) {
        const end = this.balanced(this.i);
        this.append(src.slice(this.i, end), this.i, end);
        this.i = end;
        return;
      }
      if (dialect !== "cmd" && (ch === "(" || ch === ")")) unsupported();
      if (dialect === "powershell") unsupported();
      this.literal(ch);
      return;
    }
    if (ch === "\\" && dialect === "posix" && next !== void 0) {
      if (POSIX_ESCAPABLE.has(next)) this.escaped(1);
      else this.literal(ch);
      return;
    }
    if (ch === "^" && dialect === "cmd" && next !== void 0) {
      this.escaped(1);
      return;
    }
    this.literal(ch);
  }
  literal(ch) {
    this.append(ch, this.i, this.i + 1);
    this.i++;
  }
  escaped(width) {
    const at = this.i;
    const value = this.src[at + width];
    if (value === void 0) unsupported();
    this.append(value, at, at + width + 1);
    this.i = at + width + 1;
  }
  angle(ch, next) {
    const { src, dialect } = this;
    if (ch === "<" && next === "<") {
      if (dialect !== "posix") unsupported();
      this.endWord();
      if (src[this.i + 2] === "<") {
        this.redirect("");
        return;
      }
      const stripTabs = src[this.i + 2] === "-";
      this.i += stripTabs ? 3 : 2;
      this.target = { kind: "heredoc", stripTabs };
      this.skipBlanks();
      return;
    }
    if (ch === "<" && (next === "(" || next === "#")) unsupported();
    if (ch === ">" && next === "(") unsupported();
    const prefix = this.inWord && /^(?:\d+|\*)$/.test(this.word) ? this.word : "";
    if (prefix) {
      this.word = "";
      this.inWord = false;
    } else {
      this.endWord();
    }
    this.redirect(prefix);
  }
  redirect(prefix) {
    if (this.target) unsupported();
    const { src } = this;
    const from = this.i;
    let op = prefix;
    while (src[this.i] === "&" || src[this.i] === ">" || src[this.i] === "<") {
      op += src[this.i];
      this.i++;
      if (op.length > prefix.length + 3) unsupported();
    }
    this.touch(from, this.i);
    const fd = /^(?:\d+|-)/.exec(src.slice(this.i));
    if (op.endsWith("&") && fd) {
      this.i += fd[0].length;
      this.current.redirects.push(op + fd[0]);
      this.touch(from, this.i);
      return;
    }
    this.target = { kind: "redirect", op };
    this.skipBlanks();
  }
  skipBlanks() {
    while (this.src[this.i] === " " || this.src[this.i] === "	") this.i++;
    const ch = this.src[this.i];
    if (ch === void 0 || ch === "\n" || ch === "\r" || ch === "|" || ch === ";" || ch === "&") unsupported();
  }
  singleQuoted(ansi = false) {
    const { src, dialect } = this;
    const open = this.i;
    let value = "";
    for (let i = open + 1; i < src.length; i++) {
      const ch = src[i];
      if (ansi && ch === "\\" && i + 1 < src.length) {
        value += src[++i];
      } else if (ch === "'") {
        if (dialect === "powershell" && src[i + 1] === "'") {
          value += "'";
          i++;
          continue;
        }
        this.captureLiteral(open, i + 1);
        this.append(value, open, i + 1);
        this.i = i + 1;
        return;
      } else {
        value += ch;
      }
    }
    unsupported();
  }
  doubleQuoted() {
    const { src, dialect } = this;
    const open = this.i;
    let value = "";
    for (let i = open + 1; i < src.length; i++) {
      const ch = src[i];
      const next = src[i + 1];
      if (ch === '"') {
        if (dialect === "powershell" && next === '"') {
          value += '"';
          i++;
          continue;
        }
        this.captureLiteral(open, i + 1);
        this.append(value, open, i + 1);
        this.i = i + 1;
        return;
      }
      if (dialect === "posix" && ch === "\\" && next !== void 0) {
        if (next === "\n") i++;
        else if (POSIX_DOUBLE_QUOTE_ESCAPABLE.has(next)) value += src[++i];
        else value += ch;
      } else if (dialect === "powershell" && ch === "`" && next !== void 0) {
        i++;
        value += next === "n" ? "\n" : next === "t" ? "	" : next === "r" ? "\r" : next === "0" ? "\0" : next;
      } else if (dialect !== "cmd" && ch === "$" && next === "(") {
        const end = this.balanced(i + 1);
        value += src.slice(i, end);
        i = end - 1;
      } else if (dialect === "posix" && ch === "`") {
        const end = this.backtickEnd(i);
        value += src.slice(i, end);
        i = end - 1;
      } else {
        value += ch;
      }
    }
    unsupported();
  }
  backtickEnd(open) {
    for (let i = open + 1; i < this.src.length; i++) {
      if (this.src[i] === "\\") i++;
      else if (this.src[i] === "`") return i + 1;
    }
    return unsupported();
  }
  captureLiteral(start, end) {
    var _a;
    if (!this.captureRaw) return;
    if (this.src[start] === '"' && this.src.slice(start + 1, end - 1).includes("$(")) return;
    ((_a = this.current).literalRanges ?? (_a.literalRanges = [])).push({ start, end });
  }
  backtickSubstitution(open) {
    const end = this.backtickEnd(open);
    this.append(this.src.slice(open, end), open, end);
    this.i = end;
  }
  /** Index after the pair closing the opener at `open`, skipping quoted text and nested pairs. */
  balanced(open) {
    const { src, dialect } = this;
    const closers = [];
    for (let i = open; i < src.length; i++) {
      const ch = src[i];
      if (ch === "(") closers.push(")");
      else if (ch === "{") closers.push("}");
      else if (ch === ")" || ch === "}") {
        if (closers.pop() !== ch) unsupported();
        if (closers.length === 0) return i + 1;
      } else if (ch === "'" || ch === '"') {
        const quote = ch;
        const start = i;
        for (i++; i < src.length; i++) {
          if (src[i] === quote) {
            if (dialect === "powershell" && src[i + 1] === quote) {
              i++;
              continue;
            }
            break;
          }
          if (quote === '"' && (dialect === "powershell" ? src[i] === "`" : src[i] === "\\" || src[i] === "`")) i++;
        }
        if (i >= src.length) unsupported();
        this.captureLiteral(start, i + 1);
      } else if (ch === this.escape && dialect !== "cmd") {
        i++;
      }
    }
    return unsupported();
  }
  /** Index where a here-string body starts, when the opener is followed only by a line break. */
  hereStringStart(at) {
    if (this.src[at] === "\n") return at + 1;
    if (this.src[at] === "\r" && this.src[at + 1] === "\n") return at + 2;
    return -1;
  }
  hereString(quote) {
    const { src } = this;
    const open = this.i;
    const bodyStart = this.hereStringStart(open + 2);
    const closer = new RegExp(`\\r?\\n${quote === "'" ? "'" : '"'}@`, "g");
    closer.lastIndex = bodyStart - 1;
    const match = closer.exec(src);
    if (!match) unsupported();
    const end = match.index + match[0].length;
    this.append(src.slice(bodyStart, match.index), open, end);
    this.i = end;
  }
  /** Consumes every pending heredoc body starting at `from`; returns the index after the last delimiter line. */
  readHeredocs(from) {
    const { src } = this;
    let position = from;
    for (const heredoc of this.heredocs.splice(0)) {
      const lines2 = [];
      for (; ; ) {
        if (position > src.length) unsupported();
        const newline = src.indexOf("\n", position);
        const lineEnd = newline < 0 ? src.length : newline;
        const line = src.slice(position, lineEnd).replace(/\r$/, "");
        position = lineEnd + 1;
        const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
        if (candidate === heredoc.delimiter) break;
        lines2.push(candidate);
        if (newline < 0) unsupported();
      }
      heredoc.segment.heredoc = lines2.join("\n");
    }
    return Math.min(position, src.length);
  }
};
function lexShell(src, dialect, captureRaw = false, maxTokens = Infinity) {
  if (typeof src !== "string") return null;
  try {
    return new Lexer(src, dialect, captureRaw, maxTokens).run();
  } catch {
    return null;
  }
}

// packages/chat-core/src/shellComposition.ts
var MAX_LAUNCHER_DEPTH = 3;
var POWERSHELL_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-executionpolicy",
  "-ex",
  "-ep",
  "-workingdirectory",
  "-wd",
  "-outputformat",
  "-of",
  "-inputformat",
  "-if",
  "-windowstyle",
  "-w",
  "-configurationname",
  "-settingsfile"
]);
var POSIX_SHELLS2 = /* @__PURE__ */ new Set(["bash", "sh", "zsh", "dash", "ksh"]);
function commandBasename(token) {
  const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return (slash >= 0 ? token.slice(slash + 1) : token).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
}
function commandArgvStart(argv) {
  let i = 0;
  while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) i++;
  if (argv[i] !== "env") return i;
  for (i++; i < argv.length; i++) {
    const token = argv[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    if ((token === "-u" || token === "--unset") && argv[i + 1] != null) {
      i++;
      continue;
    }
    if (!token.startsWith("-")) break;
  }
  return i;
}
function launcherCommand(argv) {
  let start = commandArgvStart(argv);
  if (argv[start] === "command") start++;
  const launcher = argv[start] == null ? "" : commandBasename(argv[start]);
  if (launcher === "pwsh" || launcher === "powershell") {
    for (let i = start + 1; i < argv.length; i++) {
      const flag = argv[i].toLowerCase();
      if (flag === "-command" || flag === "-c" || flag === "--command") {
        return i + 1 < argv.length ? { command: argv.slice(i + 1).join(" "), dialect: "powershell", launcher } : null;
      }
      if (!flag.startsWith("-") || flag === "-file" || flag === "-f" || flag.startsWith("-e") && !POWERSHELL_VALUE_FLAGS.has(flag)) return null;
      if (POWERSHELL_VALUE_FLAGS.has(flag)) i++;
    }
    return null;
  }
  if (POSIX_SHELLS2.has(launcher)) {
    for (let i = start + 1; i < argv.length; i++) {
      const flag = argv[i];
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag)) {
        return i + 1 < argv.length ? { command: argv[i + 1], dialect: "posix", launcher } : null;
      }
      if (!flag.startsWith("-") && !flag.startsWith("+")) return null;
      if (flag === "-o" || flag === "+o" || flag === "-O" || flag === "+O" || flag === "--rcfile" || flag === "--init-file") i++;
    }
    return null;
  }
  if (launcher === "cmd") {
    for (let i = start + 1; i < argv.length; i++) {
      const flag = argv[i].toLowerCase();
      if (flag === "/c" || flag === "/k") {
        const command = argv.slice(i + 1).join(" ");
        const unquoted = /^"[\s\S]*"$/.test(command) ? command.slice(1, -1) : command;
        return unquoted.trim() ? { command: unquoted, dialect: "cmd", launcher } : null;
      }
      if (!flag.startsWith("/")) return null;
    }
  }
  return null;
}
function singleArgv(command, dialect) {
  const segments = lexShell(command, dialect);
  return segments?.length === 1 && segments[0].redirects.length === 0 && !segments[0].heredoc ? segments[0].argv : null;
}
function unwrapShellLauncher(command, argv) {
  let unwrapped = { command, dialect: "posix" };
  let words = argv && argv.length > 0 ? argv : singleArgv(command, "posix");
  for (let depth = 0; depth < MAX_LAUNCHER_DEPTH && words; depth++) {
    const inner = launcherCommand(words);
    if (!inner) break;
    unwrapped = { ...inner, launcher: unwrapped.launcher ?? inner.launcher };
    words = singleArgv(inner.command, inner.dialect);
  }
  return unwrapped;
}

// plugins/provider-codex/src/runtimeApprovals.ts
var COMMAND_LIMIT = 8e3;
function lines(...parts) {
  return parts.filter(Boolean).join("\n");
}
function labelled(name, value) {
  const shown3 = readable(value);
  return shown3 ? `${name}: ${shown3}` : void 0;
}
function specialPlace(value) {
  const below = text2(value.subpath) ? ` (${value.subpath})` : "";
  switch (value.kind) {
    case "root":
      return "the whole computer";
    case "minimal":
      return "basic system files";
    case "project_roots":
      return `the project folder${below}`;
    case "tmpdir":
    case "slash_tmp":
      return "the temporary folder";
    default:
      return `${text2(value.path) ?? "a location Codex did not name"}${below}`;
  }
}
function place(raw) {
  const path = object2(raw);
  if (path.type === "glob_pattern") return `files matching ${oneLine(path.pattern)}`;
  return path.type === "special" ? specialPlace(object2(path.value)) : oneLine(path.path, 1024);
}
function accessLines(raw) {
  const profile = object2(raw);
  const files = object2(profile.fileSystem);
  const entries = list(files.entries).map(object2);
  const asked = entries.length ? entries.map((entry) => ({ access: entry.access, where: place(entry.path) })) : [
    ...list(files.read).map((path) => ({ access: "read", where: oneLine(path, 1024) })),
    ...list(files.write).map((path) => ({ access: "write", where: oneLine(path, 1024) }))
  ];
  const verbs = { read: "Read", write: "Read and change", deny: "No access to" };
  return [
    ...object2(profile.network).enabled === true ? ["Use the internet"] : [],
    ...asked.filter((entry) => entry.where).map((entry) => `${verbs[String(entry.access)] ?? "Use"} ${entry.where}`)
  ];
}
function quoted(value) {
  return value.length > 32 ? `${value.slice(0, 31)}\u2026` : value;
}
function rulePrefix(decision) {
  const prefix = list(object2(decision.acceptWithExecpolicyAmendment).execpolicy_amendment).map(String);
  if (!prefix.length || prefix.some((part2) => /[\r\n]/.test(part2))) return void 0;
  return activityCommand({ toolInput: { command: prefix } }) || prefix.join(" ");
}
function commandChoices(data, sessionScope) {
  const offered = list(data.availableDecisions);
  const decisions = offered.length ? [...offered] : ["accept", "acceptForSession", "decline", "cancel"];
  if (!decisions.includes("decline")) decisions.push("decline");
  const fixed = { accept: "Allow once", acceptForSession: "Allow for this session", decline: "Decline", cancel: "Decline and stop" };
  const notes = [];
  const options = decisions.flatMap((decision) => {
    if (typeof decision === "string") {
      if (decision === "acceptForSession") notes.push(`"Allow for this session" covers ${sessionScope}.`);
      return fixed[decision] ? [{ label: fixed[decision], value: decision }] : [];
    }
    const value = canonicalJson(decision);
    const prefix = rulePrefix(object2(decision));
    if (prefix) {
      const label2 = `Always allow ${quoted(prefix)}`;
      notes.push(`"${label2}" also covers later sessions and every command that starts with: ${prefix}`);
      return [{ label: label2, value }];
    }
    const rule = object2(object2(object2(decision).applyNetworkPolicyAmendment).network_policy_amendment);
    const host2 = oneLine(rule.host);
    if (!host2 || rule.action !== "allow" && rule.action !== "deny") return [];
    const label = `Always ${rule.action === "allow" ? "allow" : "block"} ${quoted(host2)}`;
    notes.push(`"${label}" also covers later sessions${label.endsWith("\u2026") ? `: ${host2}` : ""}.`);
    return [{ label, value }];
  });
  return { options, notes };
}
function commandApproval(data) {
  const network = object2(data.networkApprovalContext);
  const host2 = oneLine(network.host);
  const typed = data.kind === "writeStdin";
  const access = accessLines(data.additionalPermissions);
  const command = readable(unwrapShellLauncher(text2(data.command) ?? "").command, COMMAND_LIMIT);
  const { options, notes } = commandChoices(data, host2 ? `${host2}` : access.length ? "this command and the access listed here" : typed ? "this input" : "this exact command");
  return { options, question: lines(
    host2 ? `Allow internet access to ${host2}?` : typed ? "Send this input to a running command?" : "Run this command?",
    host2 && command ? `Command: ${command}` : command,
    labelled("Folder", data.cwd),
    labelled("Reason", data.reason),
    ...access.length ? ["It also gets this access:", ...access.map((line) => `\u2022 ${line}`)] : [],
    ...notes.map((note) => `Note: ${note}`)
  ) };
}
function fileApproval(data, edited) {
  const { options, notes } = commandChoices(data, "these files");
  const root = oneLine(data.grantRoot, 1024);
  const files = (edited?.toolSummary ?? "").split("\n").filter((path) => path && path !== "File change");
  const shown3 = list(edited?.fileDiffs).length > 0;
  return { options, question: lines(
    "Change these files?",
    ...shown3 ? [] : files.map((path) => `\u2022 ${path}`),
    labelled("Reason", data.reason),
    !shown3 && (files.length ? "Note: The change is too long to show here. Open it in the chat above." : "Note: Codex did not say which files it will change."),
    root && `Note: Codex can then change anything in ${root} for the rest of this session.`,
    ...notes.map((note) => `Note: ${note}`)
  ) };
}
function accessApproval(data) {
  const access = accessLines(data.permissions);
  return {
    question: lines(
      "Give Codex more access?",
      ...access.length ? access.map((line) => `\u2022 ${line}`) : ["Note: Codex did not say what access it needs."],
      labelled("Folder", data.cwd),
      labelled("Reason", data.reason)
    ),
    options: [{ label: "Allow for this turn", value: "turn" }, { label: "Allow for this session", value: "session" }, { label: "Decline", value: "deny" }]
  };
}
function approvalPrompt(method, params, edited) {
  const data = object2(params);
  switch (method) {
    case "item/commandExecution/requestApproval":
      return commandApproval(data);
    case "item/fileChange/requestApproval":
      return fileApproval(data, edited);
    case "item/permissions/requestApproval":
      return accessApproval(data);
    default:
      return void 0;
  }
}
function approvalAnswer(method, params, value) {
  if (method !== "item/permissions/requestApproval") return { decision: value.startsWith("{") ? JSON.parse(value) : value };
  const granted = value === "turn" || value === "session";
  return { permissions: granted ? object2(params).permissions ?? {} : {}, scope: value === "session" ? "session" : "turn" };
}
var CHILD_EDITS = 4;
var CHILD_EDIT_BYTES = 8 * 1024;
function rememberChildEdit(edits, id, row3) {
  const kept = JSON.stringify(row3.fileDiffs ?? []).length <= CHILD_EDIT_BYTES ? { fileDiffs: row3.fileDiffs, toolSummary: row3.toolSummary } : { toolSummary: oneLine(row3.toolSummary, CHILD_EDIT_BYTES) };
  return Object.fromEntries([...Object.entries(edits ?? {}).filter(([key]) => key !== id), [id, kept]].slice(-CHILD_EDITS));
}

// plugins/provider-shared/elicitationForm.ts
var MAX_FIELDS = 32;
var MAX_CHOICES = 64;
var FORMATS = ["email", "uri", "date", "date-time", "password"];
var record5 = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
function shown(value, limit) {
  if (typeof value !== "string") return void 0;
  const clean = value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
  return clean ? clean.length > limit ? `${clean.slice(0, limit - 1)}\u2026` : clean : void 0;
}
var count2 = (value) => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : void 0;
};
var finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
function choices(spec) {
  const titled = Array.isArray(spec.oneOf) ? spec.oneOf : Array.isArray(spec.anyOf) ? spec.anyOf : void 0;
  if (titled) {
    const options = titled.map(record5);
    if (!options.length || options.length > MAX_CHOICES || options.some((option) => typeof option.const !== "string")) return null;
    return { enum: options.map((option) => option.const), enumNames: options.map((option) => shown(option.title, 128) ?? option.const) };
  }
  if (spec.enum === void 0) return void 0;
  if (!Array.isArray(spec.enum) || !spec.enum.length || spec.enum.length > MAX_CHOICES || !spec.enum.every((entry) => typeof entry === "string")) return null;
  const values = spec.enum;
  const names = Array.isArray(spec.enumNames) && spec.enumNames.length === values.length ? spec.enumNames : void 0;
  return { enum: values, ...names ? { enumNames: names.map((name, index) => shown(name, 128) ?? values[index]) } : {} };
}
function defined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== void 0));
}
function field(name, spec, required) {
  const common = defined({ name, title: shown(spec.title, 128), description: shown(spec.description, 256), required: required || void 0 });
  switch (spec.type) {
    case "string": {
      const options = choices(spec);
      if (options === null) return void 0;
      const fallback = typeof spec.default === "string" && (!options?.enum || options.enum.includes(spec.default)) ? spec.default : void 0;
      return defined({
        ...common,
        type: "string",
        ...options,
        default: fallback,
        format: FORMATS.includes(String(spec.format)) ? String(spec.format) : void 0,
        minLength: count2(spec.minLength),
        maxLength: count2(spec.maxLength)
      });
    }
    case "number":
    case "integer":
      return defined({ ...common, type: spec.type, minimum: finite(spec.minimum), maximum: finite(spec.maximum), default: finite(spec.default) });
    case "boolean":
      return defined({ ...common, type: "boolean", default: typeof spec.default === "boolean" ? spec.default : void 0 });
    case "array": {
      const options = choices(record5(spec.items));
      if (!options) return void 0;
      const preset = Array.isArray(spec.default) ? spec.default.filter((entry) => options.enum.includes(entry)) : void 0;
      return defined({ ...common, type: "array", ...options, minItems: count2(spec.minItems), maxItems: count2(spec.maxItems), default: preset });
    }
    default:
      return void 0;
  }
}
function elicitationFields(schema) {
  const form = record5(schema);
  const properties = record5(form.properties);
  const names = Object.keys(properties);
  const required = Array.isArray(form.required) ? form.required.map(String) : [];
  if (names.length > MAX_FIELDS || names.some((name) => !name || name.length > 128) || required.some((name) => !names.includes(name))) return void 0;
  const fields = names.map((name) => field(name, record5(properties[name]), required.includes(name)));
  return fields.every((entry) => entry !== void 0) ? fields : void 0;
}
function problem(spec, value) {
  const label = spec.title ?? spec.name;
  const outside = (size2, low, high) => low !== void 0 && size2 < low || high !== void 0 && size2 > high;
  switch (spec.type) {
    case "string":
      if (typeof value !== "string" || spec.required && !value.trim()) return `${label} needs text.`;
      if (spec.enum && !spec.enum.includes(value)) return `${label} must be one of the listed choices.`;
      return outside(value.length, spec.minLength, spec.maxLength) ? `${label} has the wrong length.` : void 0;
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${label} needs a number.`;
      if (spec.type === "integer" && !Number.isSafeInteger(value)) return `${label} needs a whole number.`;
      return outside(value, spec.minimum, spec.maximum) ? `${label} is outside the allowed range.` : void 0;
    case "boolean":
      return typeof value === "boolean" ? void 0 : `${label} needs yes or no.`;
    case "array":
      if (!Array.isArray(value) || value.some((entry) => !spec.enum.includes(entry)) || new Set(value).size !== value.length) return `${label} must use the listed choices.`;
      return outside(value.length, spec.minItems, spec.maxItems) ? `${label} has the wrong number of choices.` : void 0;
  }
}
function elicitationContent(fields, raw) {
  const given = record5(raw);
  const content = {};
  for (const spec of fields) {
    const value = given[spec.name];
    if (value === void 0 || value === null) {
      if (spec.required) return { problem: `${spec.title ?? spec.name} is required.` };
      continue;
    }
    const found = problem(spec, value);
    if (found) return { problem: found };
    content[spec.name] = value;
  }
  return { content };
}
function safeLink(raw) {
  const url = typeof raw === "string" ? raw.trim() : "";
  if (!url || url.length > 4096 || /[\x00-\x20\x7f\\]/.test(url)) return void 0;
  const match = /^(https?):\/\/((\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?)(?:[/?#].*)?$/i.exec(url);
  if (!match || match[4] && (Number(match[4]) < 1 || Number(match[4]) > 65535)) return void 0;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(match[3].toLowerCase());
  return match[1].toLowerCase() === "https" || local ? { url, host: match[2] } : void 0;
}

// plugins/provider-codex/src/runtimeToolRequests.ts
var TOOL_REQUEST = "mcpServer/elicitation/request";
var REMEMBER = { acceptForSession: "session", acceptAlways: "always" };
var SHOWN_VALUES = 8;
function fail(message) {
  throw { code: "provider_refused", message };
}
function toolValues(meta) {
  const named = list(meta.tool_params_display).map(object2).filter((entry) => oneLine(entry.name));
  const values = named.length ? named.map((entry) => `${oneLine(entry.display_name) || oneLine(entry.name)}: ${plainValue(entry.value)}`) : Object.entries(object2(meta.tool_params)).map(([name, value]) => `${name}: ${plainValue(value)}`);
  return values.length > SHOWN_VALUES ? [...values.slice(0, SHOWN_VALUES), `Note: ${values.length - SHOWN_VALUES} more values are not shown.`] : values;
}
function approval(message, meta) {
  const remember = typeof meta.persist === "string" ? [meta.persist] : list(meta.persist);
  return { prompt: { question: [message, ...toolValues(meta)].join("\n"), options: [
    { label: "Allow once", value: "accept" },
    ...remember.includes("session") ? [{ label: "Allow for this session", value: "acceptForSession" }] : [],
    ...remember.includes("always") ? [{ label: "Always allow", value: "acceptAlways" }] : [],
    { label: "Decline", value: "decline" },
    { label: "Cancel", value: "cancel" }
  ] } };
}
function refusalOnly(message, why) {
  return { prompt: { question: `${message}
Note: ${why} Decline to let Codex go on without it.`, options: [{ label: "Decline", value: "decline" }, { label: "Cancel", value: "cancel" }] } };
}
function toolRequest(params) {
  const data = object2(params);
  const server3 = oneLine(data.serverName, 80);
  const said = readable(data.message) || readable(data.description) || readable(data.title);
  const message = server3 && !said.toLowerCase().includes(server3.toLowerCase()) ? `${server3}: ${said || "a tool needs your answer"}` : said || "A tool needs your answer";
  if (data.mode === "url") {
    const link = safeLink(data.url);
    if (!link) return refusalOnly(message, "This link is missing or not safe to open from here.");
    const elicitation2 = { mode: "url", message, ...link };
    return { prompt: { question: `${message}
${link.url}`, options: [{ label: "Open link", value: "accept" }, { label: "Decline", value: "decline" }, { label: "Cancel", value: "cancel" }] }, elicitation: elicitation2 };
  }
  const fields = ["form", "openai/form", "openaiForm"].includes(String(data.mode)) ? elicitationFields(data.requestedSchema) : void 0;
  if (!fields) return refusalOnly(message, data.mode === "openai/userVerification" ? "This identity check can only be done in the Codex app." : "Domios cannot show this form.");
  if (!fields.length) return approval(message, object2(data._meta));
  const elicitation = { mode: "form", message, fields, required: fields.filter((field2) => field2.required).map((field2) => field2.name) };
  return { prompt: { question: message, options: [] }, elicitation };
}
function toolRequestAnswer(params, answer) {
  if (answer.kind === "cancel") return { action: "cancel" };
  const { prompt } = toolRequest(params);
  if (answer.kind === "choice") {
    const value = answer.values[0];
    if (answer.values.length !== 1 || !prompt.options.some((option) => option.value === value)) fail("Choose one of the offered answers.");
    if (value === "decline" || value === "cancel") return { action: value };
    const persist = REMEMBER[value];
    return { action: "accept", content: object2(params).mode === "url" ? null : {}, ...persist ? { _meta: { persist } } : {} };
  }
  if (prompt.options.length) fail("Choose one of the offered answers.");
  let given;
  try {
    given = object2(JSON.parse(answer.text));
  } catch {
    return fail("The form could not be read. Fill it in again.");
  }
  if (given.action === "decline" || given.action === "cancel") return { action: given.action };
  if (given.action !== "accept") fail("The form could not be read. Fill it in again.");
  const checked = elicitationContent(elicitationFields(object2(params).requestedSchema) ?? [], given.content);
  return "problem" in checked ? fail(checked.problem) : { action: "accept", content: checked.content };
}

// plugins/provider-codex/src/runtimePrompts.ts
function fail2(message) {
  throw { code: "provider_refused", message };
}
function askedQuestions(params) {
  return list(object2(params).questions).map(object2).map((q, index) => {
    const question = text2(q.question) ?? text2(q.header) ?? "Choose an answer";
    const options = list(q.options).flatMap((o) => {
      const parsed = nativeOption(o);
      return parsed ? [{ ...parsed, description: text2(object2(o).description) ?? "" }] : [];
    });
    return {
      id: text2(q.id) ?? "",
      header: text2(q.header) ?? `Question ${index + 1}`,
      question,
      options,
      secret: q.isSecret === true,
      listOnly: q.isOther === false && options.length > 0
    };
  });
}
function runtimeElicitation(method, params) {
  if (method === TOOL_REQUEST) return toolRequest(params).elicitation;
  const questions = method === "item/tool/requestUserInput" ? askedQuestions(params) : [];
  if (!questions.length) return void 0;
  return json({
    mode: "questions",
    message: questions.map((q) => q.question).join("\n"),
    questions: questions.map((q) => ({
      id: q.id,
      header: q.header,
      question: q.question,
      multiSelect: false,
      ...q.secret ? { secret: true } : {},
      ...q.listOnly ? { allowCustom: false } : {},
      options: q.options.map((option) => ({ label: option.label, description: option.description }))
    }))
  });
}
function questionReply(params, answer) {
  if (answer.kind === "cancel") return json({ answers: {} });
  if (answer.kind !== "text") fail2("Questions need an answer");
  let parsed;
  try {
    parsed = object2(JSON.parse(answer.text));
  } catch {
    fail2("Question answer must be valid JSON");
  }
  if (parsed.action !== "answer") fail2("Questions cannot be cancelled without an answer");
  const given = object2(parsed.answers);
  const questions = askedQuestions(params);
  if (Object.keys(given).some((id) => !questions.some((q) => q.id === id))) fail2("Unknown question id");
  const answers = {};
  for (const q of questions) {
    if (!q.id) fail2("Missing question id");
    const value = text2(given[q.id]);
    if (!value?.trim()) fail2("Each question requires one answer");
    const chosen = q.options.find((option) => option.label === value);
    if (!chosen && q.listOnly) fail2("This question takes only its listed answers");
    answers[q.id] = { answers: [chosen?.value ?? value] };
  }
  return json({ answers });
}
function runtimePrompt(method, params, _id, edited) {
  if (method === "item/tool/requestUserInput") {
    const questions = askedQuestions(params);
    return questions.length ? { question: questions.map((q) => q.question).join("\n"), options: [] } : void 0;
  }
  return method === TOOL_REQUEST ? toolRequest(params).prompt : approvalPrompt(method, params, edited);
}
function runtimeAnswer(method, params, id, answer) {
  const values = answer.kind === "choice" ? answer.values : [];
  const prompt = runtimePrompt(method, params, id);
  if (!prompt) fail2("Unsupported server request");
  if (method === TOOL_REQUEST) return toolRequestAnswer(params, answer);
  if (method === "item/tool/requestUserInput") return questionReply(params, answer);
  if (values.some((value2) => !prompt.options.some((o) => o.value === value2))) fail2("Invalid native option value");
  if (answer.kind === "text" || answer.kind === "choice" && values.length !== 1) fail2("Approval requires one declared option");
  const value = answer.kind === "cancel" ? "cancel" : values[0];
  return approvalAnswer(method, params, value);
}

// plugins/provider-codex/src/runtimeAutoReviews.ts
var AUTO_REVIEW = "item/autoApprovalReview/completed";
var AUTO_WARNING = "guardianWarning";
var COMMAND_LIMIT2 = 2e3;
var APPROVAL_LIMIT = 32 * 1024;
function snake(value) {
  return value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}
function shown2(action) {
  const folder = oneLine(action.cwd, 1024) || void 0;
  switch (action.type) {
    case "command":
      return { subject: readable(unwrapShellLauncher(text2(action.command) ?? "").command, COMMAND_LIMIT2), folder };
    case "execve":
      return { subject: readable(activityCommand({ toolInput: { command: list(action.argv).map(String) } }) || action.program, COMMAND_LIMIT2), folder };
    case "writeStdin":
      return { subject: `Send input to a running command: ${oneLine(action.stdin)}`, folder };
    case "applyPatch":
      return { subject: `Change these files:
${list(action.files).slice(0, 20).map((file) => `\u2022 ${oneLine(file, 1024)}`).join("\n")}${list(action.files).length > 20 ? `
\u2022 and ${list(action.files).length - 20} more` : ""}` };
    case "networkAccess":
      return { subject: `Connect to ${oneLine(action.host) || oneLine(action.target)}` };
    case "mcpToolCall":
      return { subject: `Use ${oneLine(action.toolTitle) || oneLine(action.toolName)} from ${oneLine(action.connectorName) || oneLine(action.server)}` };
    case "requestPermissions":
      return { subject: ["Get more access:", ...accessLines(action.permissions).map((line) => `\u2022 ${line}`)].join("\n") };
    default:
      return { subject: "Codex did not say what it tried to do." };
  }
}
function coreAction(action) {
  const fields = {
    command: ["command", "cwd"],
    execve: ["program", "argv", "cwd"],
    applyPatch: ["cwd", "files"],
    networkAccess: ["target", "host", "port"],
    mcpToolCall: ["server", "toolName", "connectorId", "connectorName", "toolTitle"]
  };
  const type = text2(action.type);
  const names = type ? fields[type] : void 0;
  if (!type || !names) return void 0;
  return {
    type: snake(type),
    ...Object.fromEntries(names.map((name) => [snake(name), action[name] ?? null])),
    ...text2(action.source) ? { source: snake(text2(action.source)) } : {},
    ...text2(action.protocol) ? { protocol: snake(text2(action.protocol)) } : {}
  };
}
function approval2(params) {
  const review = object2(params.review);
  const action = coreAction(object2(params.action));
  const threadId = text2(params.threadId), id = text2(params.reviewId);
  if (!action || !threadId || !id) return void 0;
  const value = { threadId, event: {
    id,
    target_item_id: text2(params.targetItemId) ?? null,
    turn_id: text2(params.turnId) ?? "",
    started_at_ms: Number(params.startedAtMs) || 0,
    completed_at_ms: Number(params.completedAtMs) || 0,
    status: "denied",
    risk_level: text2(review.riskLevel) ?? null,
    user_authorization: text2(review.userAuthorization) ?? null,
    rationale: text2(review.rationale) ?? null,
    decision_source: "agent",
    action
  } };
  return JSON.stringify(value).length <= APPROVAL_LIMIT ? value : void 0;
}
function autoReviewRow(params, seq) {
  const review = object2(params.review);
  const id = text2(params.reviewId);
  if (!id || review.status !== "denied" && review.status !== "timedOut") return void 0;
  const denied = review.status === "denied";
  const { subject, folder } = shown2(object2(params.action));
  const title = denied ? "Auto mode blocked this" : "Auto mode could not check this in time, so it did not run";
  const reason = denied ? readable(review.rationale, COMMAND_LIMIT2) || "Codex gave no reason." : void 0;
  const approve = denied ? approval2(params) : void 0;
  return {
    id: `auto-review:${id}`,
    seq,
    type: "system",
    systemSubtype: "action_denied",
    content: [title, subject, folder && `Folder: ${folder}`, reason && `Reason: ${reason}`].filter(Boolean).join("\n"),
    toolInput: { title, subject, ...folder ? { folder } : {}, ...reason ? { reason } : {}, ...approve ? { approval: approve } : {} }
  };
}
function autoWarningRow(params, turnId, seq) {
  const message = readable(params.message, COMMAND_LIMIT2);
  if (!message || /^Automatic approval review (?:approved|denied|timed out)\b/i.test(message)) return void 0;
  return { id: `${turnId ?? "thread"}:error`, seq, type: "system", systemSubtype: "runtime_warning", content: message };
}
function approveDeniedParams(root, children, value) {
  const approve = object2(object2(value).approval);
  const threadId = text2(approve.threadId);
  const event = object2(approve.event);
  if (!threadId || threadId !== root && !children.some((child2) => child2.threadId === threadId)) return void 0;
  if (event.status !== "denied" || !text2(event.id) || !text2(object2(event.action).type)) return void 0;
  return { threadId, event };
}

// plugins/provider-codex/src/runtimeContext.ts
function invalid2(message) {
  throw { code: "invalid_schema", message };
}
function exactObject(raw, keys) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) invalid2("Invalid restoreContext object");
  const value = object2(raw);
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) invalid2("Invalid restoreContext fields");
  return value;
}
function restoreContextItems(raw) {
  const value = exactObject(raw, ["instructions", "additionalContext"]);
  if (value.instructions !== null && typeof value.instructions !== "string") invalid2("Invalid restoreContext instructions");
  if (!Array.isArray(value.additionalContext)) invalid2("Invalid restoreContext additionalContext");
  const entries = /* @__PURE__ */ new Map();
  for (const rawEntry of value.additionalContext) {
    const entry = exactObject(rawEntry, ["key", "kind", "value"]);
    if (typeof entry.key !== "string" || typeof entry.value !== "string" || entry.kind !== "application" && entry.kind !== "user") invalid2("Invalid restoreContext entry");
    const previous = entries.get(entry.key);
    if (previous && (previous.kind !== entry.kind || previous.value !== entry.value)) invalid2("Conflicting restoreContext key");
    entries.set(entry.key, entry);
  }
  const context = value;
  const item = (role, text8) => ({ type: "message", role, content: [{ type: "input_text", text: text8 }] });
  const items = context.instructions ? [item("developer", context.instructions)] : [];
  for (const entry of entries.values()) items.push(item(entry.kind === "application" ? "developer" : "user", entry.value));
  if (!items.length) invalid2("Empty restoreContext");
  return items;
}

// plugins/provider-codex/src/runtimeSettings.ts
var windowsSandboxFeatures = ["prefer_mxc", "experimental_windows_sandbox", "enable_experimental_windows_sandbox", "elevated_windows_sandbox"];
var neighborReplyMcp = "domios_neighbor_reply";
function codexNeighborReplyMcpConfig(ctx) {
  const server3 = ctx.hostMcp;
  if (server3?.name !== neighborReplyMcp) return {};
  return { [`mcp_servers.${neighborReplyMcp}`]: {
    command: server3.command,
    args: [...server3.args],
    env: { ...server3.env ?? {} },
    env_vars: ["CODETERM_API_TOKEN"],
    required: true,
    enabled_tools: ["reply"],
    tools: { reply: { approval_mode: "approve" } }
  } };
}
function codexNeighborReadInstructions(ctx, instructions) {
  if (ctx.hostMcp?.name !== neighborReplyMcp) return instructions;
  const readGuidance = `For an in-scope file, try a native file read or a read-only shell command before reporting it unavailable. Resolve relative file paths from the working directory ${JSON.stringify(ctx.cwd)}. The writable AgentPad is only for pad files.`;
  return instructions ? `${instructions}

${readGuidance}` : readGuidance;
}
function codexRestrictedCliConfig(ctx) {
  const policy = ctx.restrictedCli;
  if (!policy) return {};
  const hash = (value) => /^[0-9a-f]{64}$/.test(value);
  if (policy.tabId !== ctx.tabId || policy.bindingNonce !== ctx.bindingNonce || policy.epoch !== ctx.epoch || policy.cwd !== ctx.cwd || policy.metadataDirectory !== ".codex" || !["workspace-write", "read-only-with-writable-roots"].includes(ctx.settings.mode ?? "") || ctx.settings.networkAccess !== false || !/^[A-Za-z0-9/\\:._~-]+$/.test(policy.executable) || !/^(?:[A-Za-z]:[\\/]|\/)/.test(policy.executable) || policy.executable.includes("\0") || ![policy.executableSha256, policy.configSha256, policy.ruleSha256].every(hash))
    throw { code: "binding_mismatch", message: "Restricted CLI policy differs from the bound launch" };
  return { project_root_markers: [], projects: { [ctx.cwd]: { trust_level: "trusted" } } };
}
function codexValidateCliTrust(ctx, raw) {
  if (!ctx.restrictedCli) return;
  codexRestrictedCliConfig(ctx);
  const root = object2(raw);
  if (!root.config || typeof root.config !== "object" || Array.isArray(root.config))
    throw { code: "invalid_schema", message: "Restricted CLI project trust was not reported" };
  const config = object2(root.config);
  if (config.projects === void 0 || config.projects === null) return;
  if (typeof config.projects !== "object" || Array.isArray(config.projects))
    throw { code: "invalid_schema", message: "Invalid configured project trust" };
  const normalize = (path) => path.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
  const cwd = normalize(ctx.cwd);
  for (const [path, value] of Object.entries(object2(config.projects))) {
    if (cwd !== normalize(path) && !cwd.startsWith(normalize(path) + "/")) continue;
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw { code: "invalid_schema", message: "Invalid configured project trust" };
    const project = object2(value);
    const trust = project.trust_level ?? project.trustLevel;
    if (trust !== void 0 && trust !== null && trust !== "trusted")
      throw { code: "provider_refused", message: "Configured project trust refuses the restricted CLI exception" };
  }
}
function codexNeedsWindowsSandboxSelection(raw, needsSplitRoots = false) {
  const root = object2(raw);
  if (root.config === null || typeof root.config !== "object" || Array.isArray(root.config))
    throw { code: "invalid_schema", message: "Windows sandbox configuration was not reported" };
  const config = object2(root.config);
  const windows = object2(config.windows);
  if (config.windows != null && (typeof config.windows !== "object" || Array.isArray(config.windows)))
    throw { code: "invalid_schema", message: "Invalid Windows sandbox configuration" };
  if (windows.sandbox != null) {
    if (!["mxc", "elevated", "unelevated"].includes(String(windows.sandbox)))
      throw { code: "invalid_schema", message: "Unknown configured Windows sandbox" };
    if (windows.sandbox !== "unelevated" || !needsSplitRoots) return false;
  }
  if (windows.allow_mxc !== void 0 && !(needsSplitRoots && windows.allow_mxc === null)) {
    if (typeof windows.allow_mxc !== "boolean") throw { code: "invalid_schema", message: "Invalid Windows MXC policy" };
    if (!windows.allow_mxc) return false;
  }
  if (config.features != null && (typeof config.features !== "object" || Array.isArray(config.features)))
    throw { code: "invalid_schema", message: "Invalid Windows sandbox features" };
  const features = object2(config.features);
  for (const key of windowsSandboxFeatures) {
    if (features[key] !== void 0) {
      if (typeof features[key] !== "boolean") throw { code: "invalid_schema", message: "Invalid Windows sandbox feature selection" };
      return false;
    }
  }
  return true;
}
function codexNeedsSplitWindowsRoots(ctx) {
  return ctx.settings.mode === "read-only-with-writable-roots" && (ctx.restrictedCli?.splitWindowsRoots === true || ctx.hostMcp?.name === neighborReplyMcp && /^[A-Za-z]:[\\/]/.test(ctx.hostMcp.command));
}
function codexManagedMxcRefusal(error) {
  const prefix = "failed to load configuration: invalid value for `windows.sandbox`: `Some(Mxc)` is not in the allowed set windows.allow_mxc = false (set by ";
  if (error.code !== -32600 || !error.message.startsWith(prefix) || !error.message.endsWith(")")) return false;
  const source = error.message.slice(prefix.length, -1);
  if (!source.trim() || source.length > 4096 || /[\r\n\u2028\u2029]/.test(source)) return false;
  return /^(?:[^()]|\([^()]*\))+$/.test(source);
}
function codexWindowsSandboxOverride(raw) {
  const root = object2(raw);
  if (root.requirements === null) return "mxc";
  if (typeof root.requirements !== "object" || Array.isArray(root.requirements))
    throw { code: "invalid_schema", message: "Windows sandbox requirements were not reported" };
  const requirements = object2(root.requirements);
  const allowed = requirements.allowedWindowsSandboxImplementations;
  if (allowed !== null && (!Array.isArray(allowed) || allowed.some((mode) => !["mxc", "elevated", "unelevated"].includes(String(mode)))))
    throw { code: "invalid_schema", message: "Windows sandbox implementation requirements are unknown" };
  if (Array.isArray(allowed) && !allowed.includes("mxc")) return void 0;
  const modes = requirements.allowedSandboxModes;
  if (modes !== null && (!Array.isArray(modes) || modes.some((mode) => !["read-only", "workspace-write", "danger-full-access"].includes(String(mode)))))
    throw { code: "invalid_schema", message: "Sandbox mode requirements are unknown" };
  if (Array.isArray(modes) && !modes.includes("workspace-write")) return void 0;
  if (requirements.defaultPermissions != null || requirements.allowedPermissionProfiles != null) return void 0;
  if (requirements.featureRequirements != null && (typeof requirements.featureRequirements !== "object" || Array.isArray(requirements.featureRequirements)))
    throw { code: "invalid_schema", message: "Windows sandbox feature requirements are unknown" };
  const features = object2(requirements.featureRequirements);
  if (windowsSandboxFeatures.some((key) => features[key] !== void 0)) return void 0;
  return "mxc";
}
function codexServiceTier(settings) {
  return settings.serviceTier === void 0 ? {} : { serviceTier: settings.serviceTier.id };
}
function codexRuntimePolicy(settings) {
  const selected = settings.mode ?? "auto-accept-edits";
  const policies = {
    "approval-required": ["untrusted", "user", "readOnly"],
    "auto-accept-edits": ["on-request", "user", "workspaceWrite"],
    "auto": ["on-request", "auto_review", "workspaceWrite"],
    "full-access": ["never", "user", "dangerFullAccess"],
    "read-only": ["never", "user", "readOnly"],
    "read-only-with-writable-roots": ["never", "user", "workspaceWrite"],
    "workspace-write": ["never", "user", "workspaceWrite"]
  };
  const policy = policies[selected];
  if (!policy) throw { code: "unsupported", message: `Unsupported runtime mode: ${selected}` };
  const padOnly = selected === "read-only-with-writable-roots";
  if (padOnly && !settings.additionalDirectories?.length) throw { code: "invalid_schema", message: "Read-only writable roots are missing" };
  return { approvalPolicy: policy[0], approvalsReviewer: policy[1], ...padOnly ? { runtimeWorkspaceRoots: [...settings.additionalDirectories] } : {}, sandboxPolicy: {
    type: policy[2],
    ...(policy[2] === "workspaceWrite" || selected === "read-only") && settings.networkAccess !== void 0 ? { networkAccess: settings.networkAccess } : {},
    ...selected === "workspace-write" || padOnly ? { writableRoots: [...settings.additionalDirectories ?? []], excludeTmpdirEnvVar: true, excludeSlashTmp: true } : {},
    ...policy[2] === "workspaceWrite" && settings.additionalDirectories?.length ? { writableRoots: [...settings.additionalDirectories] } : {}
  } };
}
function codexThreadConfig(settings, hostOwned) {
  const workspaceWrite = codexRuntimePolicy(settings).sandboxPolicy.type === "workspaceWrite";
  return {
    check_for_update_on_startup: false,
    project_doc_max_bytes: 65536,
    ...["read-only", "workspace-write", "read-only-with-writable-roots"].includes(settings.mode ?? "") ? {
      "sandbox_workspace_write.writable_roots": [...settings.additionalDirectories ?? []],
      "sandbox_workspace_write.exclude_tmpdir_env_var": true,
      "sandbox_workspace_write.exclude_slash_tmp": true
    } : {},
    ...workspaceWrite && settings.networkAccess !== void 0 ? { "sandbox_workspace_write.network_access": settings.networkAccess } : {},
    ...settings.additionalDirectories?.length ? { "sandbox_workspace_write.writable_roots": [...settings.additionalDirectories] } : {},
    ...settings.effort ? { model_reasoning_effort: settings.effort } : {},
    ...hostOwned?.questions ? { "features.default_mode_request_user_input": false } : {}
  };
}
function codexReportedSettings(raw, requested) {
  const root = object2(raw);
  const settings = root.threadSettings ? object2(root.threadSettings) : root;
  const thread = object2(settings.thread);
  const tier = settings.serviceTier !== void 0 ? settings.serviceTier : thread.serviceTier;
  const serviceTier = tier === void 0 ? void 0 : tier === null || typeof tier === "string" ? { id: tier === "default" ? null : tier === "fast" ? "priority" : tier } : void 0;
  const model = text2(settings.model) ?? text2(thread.model);
  const effort = text2(settings.reasoningEffort) ?? text2(settings.effort) ?? text2(thread.reasoningEffort) ?? text2(thread.effort);
  const sandbox = object2(settings.sandboxPolicy ?? settings.sandbox ?? thread.sandboxPolicy ?? thread.sandbox).type;
  const approval3 = settings.approvalPolicy ?? thread.approvalPolicy;
  const reviewer = settings.approvalsReviewer ?? thread.approvalsReviewer;
  const mode = text2(settings.mode) ?? text2(thread.mode) ?? (approval3 === "untrusted" ? "approval-required" : approval3 === "never" && sandbox === "dangerFullAccess" ? "full-access" : approval3 === "never" && sandbox === "readOnly" ? "read-only" : approval3 === "never" && sandbox === "workspaceWrite" ? "workspace-write" : approval3 === "on-request" && reviewer === "auto_review" ? "auto" : approval3 === "on-request" && reviewer === "user" && sandbox === "workspaceWrite" ? "auto-accept-edits" : requested?.mode === "full-access" && approval3 !== void 0 && sandbox !== void 0 ? "approval-required" : void 0);
  const effectiveMode = requested?.mode === "read-only-with-writable-roots" && mode === "workspace-write" ? requested.mode : mode;
  return { ...serviceTier !== void 0 ? { serviceTier } : {}, ...model ? { model } : {}, ...effort ? { effort } : {}, ...effectiveMode ? { mode: effectiveMode } : {} };
}
function codexEffectiveSettings(requested, reply) {
  const { serviceTier: _requestedTier, ...other } = requested;
  return { ...other, ...codexReportedSettings(reply, requested) };
}
function codexAccessNotice(threadId, requested, loaded) {
  return requested.mode !== "full-access" || loaded.mode === "full-access" ? [] : [{
    kind: "notice",
    threadId,
    message: "Codex does not allow Full access on this computer, usually because an organisation manages it. This chat works with less access; the model menu shows which."
  }];
}
function codexWorkspaceWriteConfirmed(raw) {
  const root = object2(raw);
  const settings = root.threadSettings ? object2(root.threadSettings) : root;
  const thread = object2(settings.thread);
  const sandbox = object2(settings.sandboxPolicy ?? settings.sandbox ?? thread.sandboxPolicy ?? thread.sandbox);
  return codexReportedSettings(raw).mode === "workspace-write" && sandbox.type === "workspaceWrite" && (settings.approvalPolicy ?? thread.approvalPolicy) === "never" && sandbox.networkAccess === false;
}
function codexWritableRootsConfirmed(settings, reply) {
  if (settings.mode !== "read-only-with-writable-roots") return true;
  const root = object2(reply);
  const reported = root.threadSettings ? object2(root.threadSettings) : root;
  const roots = reported.runtimeWorkspaceRoots;
  const sandbox = object2(reported.sandboxPolicy ?? reported.sandbox);
  const expected = settings.additionalDirectories ?? [];
  const same = (value) => Array.isArray(value) && value.length === expected.length && value.every((path) => typeof path === "string" && expected.includes(path));
  return expected.length > 0 && reported.approvalPolicy === "never" && sandbox.type === "workspaceWrite" && sandbox.networkAccess === settings.networkAccess && sandbox.excludeTmpdirEnvVar === true && sandbox.excludeSlashTmp === true && same(roots) && same(sandbox.writableRoots);
}
function codexRestrictedCliInstructions(ctx, instructions) {
  if (!ctx.restrictedCli) return instructions;
  codexRestrictedCliConfig(ctx);
  const executable = ctx.restrictedCli.executable;
  return [instructions, `Trusted Domios CLI executable: ${executable}. Use this exact bare command token with normal Domios arguments in the native command tool. Do not add a PowerShell call operator, executable quotes, environment assignments or another interpreter. Single-quote opaque string arguments, especially IDs beginning with digits; keep the executable itself unquoted. Keep the inherited connection and credential; server authorization decides allowed operations. This exception applies only to the trusted CLI; other commands retain their sandbox.`].filter((value) => value !== void 0).join("\n\n");
}

// plugins/provider-codex/src/runtimeServiceTiers.ts
var codexServiceTiers = [
  { id: "priority", name: "Fast", description: "", unavailableReason: "Availability not confirmed" },
  { id: "ultrafast", name: "Ultrafast", description: "", unavailableReason: "Not available on your plan" }
];
function serviceTierSelection(value) {
  const selection = object2(value);
  return value !== null && (selection.id === null || typeof selection.id === "string" && selection.id.length > 0 && selection.id.length <= 128);
}
function modelServiceTiers(models, requirements) {
  const response = object2(requirements);
  const features = object2(object2(response.requirements).featureRequirements);
  const fast = features.fast_mode !== false;
  const ultra = features.ultrafast_mode !== false && (response.supportsIndependentSpeedModes === true || fast);
  const knownRequirements = requirements !== void 0;
  const result = /* @__PURE__ */ Object.create(null);
  for (const raw of list(models)) {
    const model = object2(raw);
    const id = text2(model.model) ?? text2(model.id);
    if (!id) continue;
    const advertised = list(model.serviceTiers).map(object2).flatMap((tier) => {
      const tierId = text2(tier.id), name = text2(tier.name), description = text2(tier.description);
      if (!tierId || !name || typeof tier.description !== "string") return [];
      const allowed = knownRequirements && (tierId === "flex" || (tierId === "ultrafast" ? ultra : fast));
      return [{ id: tierId, name, description: description ?? "", ...!allowed ? { unavailableReason: knownRequirements ? "Disabled by your administrator" : "Availability not confirmed" } : {} }];
    });
    const missing = codexServiceTiers.filter((tier) => !advertised.some((item) => item.id === tier.id)).map((tier) => ({
      ...tier,
      ...knownRequirements && !(tier.id === "ultrafast" ? ultra : fast) ? { unavailableReason: "Disabled by your administrator" } : {}
    }));
    result[id] = [...advertised, ...missing];
  }
  return result;
}
function tierAvailable(settings, tier) {
  return tier.id === null || !!settings.serviceTierAvailability?.[settings.model ?? ""]?.some((option) => option.id === tier.id && !option.unavailableReason);
}

// plugins/provider-codex/src/effortWords.ts
var EFFORTS = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra"
};
function effortWords(id) {
  if (Object.prototype.hasOwnProperty.call(EFFORTS, id)) return EFFORTS[id];
  const words = id.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

// plugins/provider-codex/src/models.ts
function* discoverCodexModels() {
  return yield* discoverCodexModelsFromCache();
}
function codexModelsCachePath() {
  const home = host.homeDir();
  const sep = host.platform() === "windows" ? "\\" : "/";
  return effectiveReadPath(host.envGet("CODEX_HOME"), home ? home + sep + ".codex" + sep + "models_cache.json" : null, "models_cache.json", sep);
}
function* discoverCodexModelsFromCache() {
  const path = codexModelsCachePath();
  if (!path || !(yield* host.io.fs.fileExists(path))) return null;
  const cache = yield* host.io.fs.readJson(path);
  const raw = cache && cache.models;
  if (!Array.isArray(raw)) return null;
  const kept = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const id = typeof item.slug === "string" ? item.slug.trim() : "";
    if (!id) continue;
    if (item.visibility === "hide") continue;
    if (isNonChatModel(id)) continue;
    kept.push(item);
  }
  kept.sort((a, b) => {
    const visibilityOrder = Number(a.visibility === "none") - Number(b.visibility === "none");
    return visibilityOrder || priorityOf(a) - priorityOf(b);
  });
  const models = [];
  for (let i = 0; i < kept.length; i++) {
    const item = kept[i];
    const id = item.slug.trim();
    models.push({
      id,
      displayName: typeof item.display_name === "string" && item.display_name.trim() ? item.display_name.trim() : displayNameFromId(id),
      description: typeof item.description === "string" && item.description.trim() ? item.description.trim() : void 0,
      reasoningEfforts: reasoningEffortsFrom(item.supported_reasoning_levels),
      defaultReasoningEffort: defaultEffortFrom(item)
    });
  }
  return models.length ? models : null;
}
function defaultEffortFrom(model) {
  const effort = typeof model.default_reasoning_level === "string" ? model.default_reasoning_level.trim() : "";
  return effort || void 0;
}
function reasoningEffortsFrom(levels) {
  if (!Array.isArray(levels)) return void 0;
  const efforts = [];
  const seen = /* @__PURE__ */ new Set();
  for (const level of levels) {
    const id = typeof level.effort === "string" ? level.effort.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    efforts.push({
      id,
      displayName: effortWords(id),
      description: typeof level.description === "string" && level.description.trim() ? level.description.trim() : void 0
    });
  }
  return efforts.length ? efforts : void 0;
}
function priorityOf(m) {
  return typeof m.priority === "number" ? m.priority : 1e9;
}
var NON_CHAT_TOKENS = ["embed", "embedding", "embeddings", "tts", "whisper", "moderation", "rerank", "dall", "dalle"];
function isNonChatModel(id) {
  const leaf = (id.split("/").pop() || id).toLowerCase();
  const toks = leaf.split(/[-_.]/);
  for (let i = 0; i < toks.length; i++) {
    if (NON_CHAT_TOKENS.indexOf(toks[i]) !== -1) return true;
  }
  return false;
}
function displayNameFromId(id) {
  const parts = id.split("/");
  const leaf = parts[parts.length - 1] || id;
  return leaf.split("-").filter(Boolean).map(capitalizeToken).join(" ");
}
function capitalizeToken(token) {
  return token ? token.charAt(0).toUpperCase() + token.substring(1) : token;
}

// plugins/provider-codex/src/liveModels.ts
function read(raw) {
  const model = object2(raw);
  const id = (text2(model.model) ?? text2(model.id))?.trim();
  if (!id || isNonChatModel(id)) return [];
  const efforts = list(model.supportedReasoningEfforts).map(object2).flatMap((option) => {
    const effort = text2(option.reasoningEffort);
    const description2 = text2(option.description);
    return effort ? [{ id: effort, displayName: effortWords(effort), ...description2 ? { description: description2 } : {} }] : [];
  });
  const description = text2(model.description)?.trim();
  const defaultEffort = text2(model.defaultReasoningEffort);
  return [{
    id,
    displayName: text2(model.displayName)?.trim() || id,
    ...description ? { description } : {},
    ...efforts.length ? { reasoningEfforts: efforts } : {},
    ...defaultEffort ? { defaultReasoningEffort: defaultEffort } : {},
    ...model.isDefault === true ? { badge: "Recommended" } : {},
    hidden: model.hidden === true
  }];
}
function liveModels(models) {
  const seen = /* @__PURE__ */ new Set();
  return list(models).flatMap(read).flatMap(({ hidden, ...model }) => {
    if (hidden || seen.has(model.id)) return [];
    seen.add(model.id);
    return [model];
  });
}
function retiredModel(models, chosen) {
  const found = chosen ? list(models).flatMap(read).filter((model2) => model2.id === chosen) : [];
  if (!found.length || found.some((model2) => !model2.hidden)) return void 0;
  const { hidden: _, ...model } = found[0];
  return model;
}

// plugins/provider-codex/src/runtimeErrors.ts
function statusCode(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}
function nestedStatus(info) {
  for (const value of Object.values(info)) {
    const code = statusCode(object2(value).httpStatusCode);
    if (code != null) return code;
  }
  return null;
}
function runtimeClass(code, status) {
  if (code === "token_expired" || code === "refresh_token_expired" || code === "auth_expired" || code === "auth_expiry") return "auth_expiry";
  if (status === 401 || status === 403 || code === "authError" || code === "unauthorized" || code === "authentication_error") return "authentication";
  if (code === "usageLimitExceeded" || code === "sessionBudgetExceeded" || code === "usage_limit") return "usage_limit";
  if (code === "rateLimitExceeded" || code === "rate_limit" || status === 429) return "rate_limit";
  if (code === "serverOverloaded" || code === "internalServerError" || code === "overloaded" || code === "server_overloaded" || status != null && status >= 500 && status <= 599) return "server_overloaded";
  if (code?.startsWith("http") || code?.startsWith("responseStream")) return "transport_error";
  return "provider_error";
}
function runtimeError(value, willRetry = false, limits) {
  const error = typeof value === "string" ? { message: value } : object2(value);
  const info = error.codexErrorInfo;
  const infoObject = object2(info);
  const keys = Object.keys(infoObject);
  const code = typeof info === "string" ? info : keys.length === 1 ? keys[0] : void 0;
  const diagnostic = text2(error.additionalDetails) ?? text2(error.message);
  const limited = outputLimit(error) || outputLimit({ message: diagnostic });
  const message = diagnostic ?? (limited ? "Output limit reached" : "Provider request failed");
  const status = statusCode(error.status) ?? statusCode(error.statusCode) ?? statusCode(error.httpStatusCode) ?? statusCode(infoObject.httpStatusCode) ?? nestedStatus(infoObject);
  const kind = runtimeClass(code, status);
  const retry = limited ? { retryableKind: "output_limit" } : retrySignal(code, status, limits);
  const accountQuota = !willRetry && !limited && (code === "usageLimitExceeded" && kind === "usage_limit" || code === "rateLimitExceeded" && retry.retryableKind === "rate_limited_until");
  return { message, metadata: { ...code ? { code } : {}, class: kind, retryable: willRetry, ...retry, ...accountQuota ? { accountLimit: { ...retry.retryAtMs == null ? {} : { resetsAtMs: retry.retryAtMs } } } : {} } };
}
function retrySignal(code, status, limits) {
  if (status === 401 || status === 403) return {};
  const rate2 = code === "rateLimitExceeded" || code === "usageLimitExceeded";
  const transport = code === "httpConnectionFailed" || code === "responseStreamConnectionFailed" || code === "responseStreamDisconnected" || code === "responseTooManyFailedAttempts";
  const transient = code === "serverOverloaded" || code === "flexUnavailable" || code === "internalServerError";
  if (rate2 || (transport || transient) && status === 429) {
    const snapshot = object2(limits);
    if (snapshot.limitId && snapshot.limitId !== "codex") return {};
    const blocked = [snapshot.primary, snapshot.secondary].map(object2).filter((window) => typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) && window.usedPercent >= 100);
    if (!blocked.length || blocked.some((window) => typeof window.resetsAt !== "number" || !Number.isSafeInteger(window.resetsAt) || window.resetsAt <= 0 || !Number.isSafeInteger(window.resetsAt * 1e3))) return {};
    return { retryableKind: "rate_limited_until", retryAtMs: Math.max(...blocked.map((window) => Number(window.resetsAt) * 1e3)) };
  }
  if (transient || transport && (status == null || status === 408 || status >= 500 && status <= 599)) return { retryableKind: "transient" };
  return {};
}

// plugins/provider-codex/src/runtimeAbandonedTurns.ts
function pendingCall(state) {
  return Object.values(state.items).find((row3) => row3.toolFlowId === state.activeTurnId && row3.toolStatus === "running");
}
function runningCallStatus(state) {
  const row3 = pendingCall(state);
  return row3 ? activityLabel(row3) : void 0;
}
function abandonOpenTurn(state, threadId, nextTurnId) {
  const previous = state.activeTurnId;
  if (!previous || previous === nextTurnId || state.completed.includes(previous)) return [];
  state.completed.push(previous);
  (state.abandoned ?? (state.abandoned = [])).push(previous);
  const events = [];
  for (const row4 of Object.values(state.items)) {
    if (row4.toolFlowId !== previous || row4.toolStatus !== "running") continue;
    const abandoned = { ...row4, toolStatus: "abandoned", toolInterrupted: true };
    state.items[row4.id] = abandoned;
    events.push({ kind: "chatItem", threadId, item: abandoned });
  }
  const row3 = { id: `${previous}:abandoned`, seq: ++state.seq, type: "system", content: "Turn interrupted by a new turn", systemSubtype: "turn_interrupted", toolInput: { reason: "a new turn started" }, toolFlowId: previous };
  state.items[row3.id] = row3;
  events.push({ kind: "chatItem", threadId, item: row3 }, { kind: "turnState", threadId, turnId: previous, state: "idle", ...{ detail: "interrupted" } });
  return events;
}
function stampToolLifecycle(row3, previous, method, params) {
  if (row3.type !== "tool_call") return row3;
  if (previous?.toolStatus === "abandoned") return previous;
  const raw = params.item;
  const suppliedStart = params.startedAtMs;
  const suppliedEnd = params.completedAtMs;
  const started = previous?.toolStartedAtMs ?? (typeof suppliedStart === "number" ? suppliedStart : void 0);
  if (started === void 0) delete row3.toolStartedAtMs;
  else row3.toolStartedAtMs = started;
  row3.toolStatus = previous?.toolStatus ?? "running";
  if (method === "item/completed") {
    row3.toolStatus = raw?.status === "interrupted" ? "interrupted" : row3.toolError ? "failed" : "completed";
    if (typeof suppliedEnd === "number") row3.toolCompletedAtMs = suppliedEnd;
    else delete row3.toolCompletedAtMs;
  }
  return row3;
}
function interruptPendingCalls(state, threadId, turnId) {
  return Object.values(state.items).flatMap((row3) => {
    if (row3.toolFlowId !== turnId || row3.toolStatus !== "running") return [];
    const interrupted = { ...row3, toolStatus: "interrupted", toolInterrupted: true };
    state.items[row3.id] = interrupted;
    return [{ kind: "chatItem", threadId, item: interrupted }];
  });
}

// plugins/provider-codex/src/runtimeAgents.ts
var TERMINAL_STATES = ["completed", "failed", "interrupted", "closed"];
function update(previous, activity) {
  const input = object2(previous.toolInput);
  const patch = Object.fromEntries(Object.entries(object2(activity.toolInput)).filter(([, value]) => value != null));
  delete patch.agent_call_id;
  if (!text2(patch.agent_state)) delete patch.agent_state;
  if (TERMINAL_STATES.includes(String(input.agent_state)) && !TERMINAL_STATES.includes(String(patch.agent_state))) delete patch.agent_state;
  return { ...previous, toolInput: { ...input, ...patch } };
}
var MAX_ACTIONS = 24;
var SUMMARY_CHARS = 160;
var DETAIL_CHARS = 400;
function clip3(value, limit) {
  const line = value.replace(/\s+/g, " ").trim();
  return clipCodePoints(line, limit);
}
function firstLines(value) {
  const lines2 = (value ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines2.length ? lines2[0] + (lines2.length > 1 ? ` +${lines2.length - 1}` : "") : "";
}
function recordAgentAction(state, items, thread, raw, method) {
  const owner = state.rows[thread];
  const previous = owner ? items[owner] : void 0;
  const item = object2(raw);
  const id = text2(item.id);
  if (!previous || !id) return void 0;
  const row3 = runtimeItem(item, 0);
  if (!row3 || row3.type !== "tool_call" || !row3.toolKind || row3.toolKind === "agent") return void 0;
  const summary = clip3(row3.toolTitle || firstLines(row3.toolSummary) || row3.toolName || "", SUMMARY_CHARS);
  if (!summary) return void 0;
  const detail = row3.toolDetail ? clip3(row3.toolDetail, DETAIL_CHARS) : "";
  const failed2 = row3.toolError === true || ["failed", "declined", "interrupted"].includes(String(item.status));
  const status = method === "item/started" ? "pending" : failed2 ? "error" : "success";
  const action = { id, kind: row3.toolKind, summary, ...detail && detail !== summary ? { detail } : {}, status };
  const input = object2(previous.toolInput);
  const actions = list(input.agent_actions).map(object2);
  const index = actions.findIndex((entry) => entry.id === id);
  if (index >= 0 && JSON.stringify(actions[index]) === JSON.stringify(action)) return void 0;
  const next = index >= 0 ? actions.map((entry, at) => at === index ? action : entry) : [...actions, action].slice(-MAX_ACTIONS);
  return { ...previous, toolInput: { ...input, agent_actions: next } };
}
function reduceRuntimeAgents(state, items, parents, parent, raw, seq) {
  const item = object2(raw);
  if (item.type !== "collabAgentToolCall" && item.type !== "subAgentActivity") return void 0;
  const spawn = item.type === "collabAgentToolCall" && item.tool === "spawnAgent";
  if (spawn && !list(item.receiverThreadIds).length) return [];
  const rows2 = runtimeItems(item, seq);
  return rows2.flatMap((row3) => {
    const agent = text2(object2(row3.toolInput).agent_id);
    if (!agent) return [row3];
    const existing = state.rows[agent];
    const previous = existing ? items[existing] : void 0;
    if (previous) return [update(previous, row3)];
    const started = item.type === "subAgentActivity" && item.kind === "started";
    if (!spawn && !started) return [row3];
    state.rows[agent] = row3.id;
    parents[agent] = parent;
    state.ordinal += 1;
    row3.toolInput = { ...object2(row3.toolInput), agent_parent_thread_id: parent, agent_ordinal: state.ordinal };
    return [row3];
  });
}

// plugins/provider-codex/src/runtimeStateBudget.ts
var STATE_TEXT_CAP = 16 * 1024;
var STATE_TOTAL_BUDGET = 192 * 1024;
var EVENT_TEXT_CAP = 256 * 1024;
var ID_LIST_CAP = 128;
var FINISHED_AGENT_CAP = 32;
var TRUNCATED = "[earlier output truncated]\n";
var HEAVY = ["content", "toolResult", "toolDetail"];
function capText(value, cap) {
  if (value.length <= cap) return value;
  const body = value.startsWith(TRUNCATED) ? value.slice(TRUNCATED.length) : value;
  return TRUNCATED + body.slice(body.length - (cap - TRUNCATED.length));
}
function capAgentPayload(input, cap) {
  const bounded2 = { ...input };
  const fields = ["agent_result", "agent_description"].filter((key) => typeof input[key] === "string" && input[key].length > 0).sort((a, b) => input[b].length - input[a].length);
  for (const key of fields) {
    if (utf8Bytes2(JSON.stringify(bounded2)) <= cap) break;
    const text8 = bounded2[key];
    const body = text8.startsWith(TRUNCATED) ? text8.slice(TRUNCATED.length) : text8;
    const room = cap - utf8Bytes2(JSON.stringify({ ...bounded2, [key]: "" })) - utf8Bytes2(JSON.stringify(TRUNCATED));
    const keep = Math.max(0, Math.floor(room / 6));
    let start = Math.max(0, body.length - keep);
    const unit = body.charCodeAt(start), previous = body.charCodeAt(start - 1);
    if (unit >= 56320 && unit <= 57343 && previous >= 55296 && previous <= 56319) start++;
    bounded2[key] = TRUNCATED + body.slice(start);
  }
  while (Array.isArray(bounded2.agent_actions) && bounded2.agent_actions.length > 0 && utf8Bytes2(JSON.stringify(bounded2)) > cap) {
    const rest = bounded2.agent_actions.slice(1);
    if (rest.length) bounded2.agent_actions = rest;
    else delete bounded2.agent_actions;
  }
  return bounded2;
}
function capRow(row3, cap) {
  let capped;
  for (const key of HEAVY) {
    const value = row3[key];
    if (typeof value !== "string" || value.length <= cap) continue;
    capped ?? (capped = { ...row3 });
    capped[key] = capText(value, cap);
  }
  if (row3.toolInput !== void 0) {
    const serialized = JSON.stringify(row3.toolInput);
    const agentInput = row3.toolKind === "agent" && row3.toolName === "agent_activity" && row3.toolInput !== null && typeof row3.toolInput === "object" && !Array.isArray(row3.toolInput);
    if ((agentInput ? utf8Bytes2(serialized) : serialized.length) > cap) {
      capped ?? (capped = { ...row3 });
      if (agentInput) capped.toolInput = capAgentPayload(row3.toolInput, cap);
      else delete capped.toolInput;
    }
  }
  return capped ?? row3;
}
var KEPT = /* @__PURE__ */ new Set(["id", "seq", "type", "toolInput", ...HEAVY]);
function capCopy(row3, cap) {
  const capped = capRow(row3, cap);
  const heavy = Object.keys(capped).filter((key) => !KEPT.has(key) && size(capped[key]) > cap);
  if (!heavy.length) return capped;
  const copy = { ...capped };
  for (const key of heavy) delete copy[key];
  return copy;
}
function markOpen(state, id) {
  if (!(state.open ?? (state.open = [])).includes(id)) state.open.push(id);
}
function markClosed(state, id) {
  if (state.open) state.open = state.open.filter((open) => open !== id);
  if (state.reasoning) delete state.reasoning[id];
}
function canExtend(state, id) {
  return !!state.open?.includes(id) && !!state.items[id];
}
function tail(values) {
  return values && values.length > ID_LIST_CAP ? values.slice(values.length - ID_LIST_CAP) : values;
}
function compactState(state) {
  boundAgents(state);
  const agents = new Set(Object.values(state.agents?.rows ?? {}));
  const done = new Set(state.completed);
  const open = new Set((state.open ?? []).filter((id) => {
    const row3 = state.items[id];
    return row3 && (!row3.toolStatus || row3.toolStatus === "running") && !(row3.toolFlowId && done.has(row3.toolFlowId));
  }));
  state.open = [...open];
  for (const [id, row3] of Object.entries(state.items)) {
    if (agents.has(id)) continue;
    if (row3.toolStatus === "running" || open.has(id)) state.items[id] = capCopy(row3, STATE_TEXT_CAP);
    else forget(state, id);
  }
  for (const parts of Object.values(state.reasoning ?? {})) {
    parts.summary = parts.summary.map((part2) => capText(part2, STATE_TEXT_CAP));
    parts.content = parts.content.map((part2) => capText(part2, STATE_TEXT_CAP));
  }
  state.completed = tail(state.completed);
  state.compacted = tail(state.compacted);
  state.evidenced = tail(state.evidenced);
  state.questions = tail(state.questions);
  state.abandoned = tail(state.abandoned);
  state.childCompleted = tail(state.childCompleted);
  const idle = Object.keys(state.parents ?? {}).filter((child2) => !state.childActive?.[child2]);
  for (const child2 of idle.slice(0, Math.max(0, idle.length - ID_LIST_CAP))) delete state.parents[child2];
  fitTotal(state, agents);
}
var MIN_RUNNING_CAP = 1024;
var size = (value) => utf8Bytes2(JSON.stringify(value) ?? "");
function forget(state, id) {
  delete state.items[id];
  if (state.open) state.open = state.open.filter((open) => open !== id);
  if (state.reasoning) delete state.reasoning[id];
}
function fitTotal(state, agents) {
  if (size(state) <= STATE_TOTAL_BUDGET) return;
  for (let cap = STATE_TEXT_CAP / 2; size(state) > STATE_TOTAL_BUDGET && cap >= MIN_RUNNING_CAP; cap = Math.floor(cap / 2)) {
    for (const [id, row3] of Object.entries(state.items)) state.items[id] = capCopy(row3, cap);
    for (const parts of Object.values(state.reasoning ?? {})) {
      parts.summary = parts.summary.map((part2) => capText(part2, cap));
      parts.content = parts.content.map((part2) => capText(part2, cap));
    }
  }
  let excess = size(state) - STATE_TOTAL_BUDGET;
  if (excess <= 0) return;
  excess += STATE_TOTAL_BUDGET / 4;
  const copies = Object.keys(state.items).filter((id) => !agents.has(id)).map((id) => ({ id, bytes: size({ [id]: state.items[id] }) + size(state.reasoning?.[id] ?? "") })).sort((a, b) => b.bytes - a.bytes);
  for (const { id, bytes: bytes2 } of copies) {
    if (excess <= 0) return;
    forget(state, id);
    excess -= bytes2;
  }
  for (const [agent, id] of Object.entries(state.agents?.rows ?? {})) {
    if (excess <= 0) return;
    excess -= size({ [id]: state.items[id], [agent]: id });
    forgetAgent(state, agent, id);
  }
}
function forgetAgent(state, agent, id) {
  delete state.items[id];
  delete state.agents.rows[agent];
}
function boundAgents(state) {
  const finished = Object.entries(state.agents?.rows ?? {}).filter(([, id]) => ["completed", "failed", "interrupted", "closed"].includes(String(state.items[id]?.toolInput?.agent_state)));
  for (const [agent, id] of finished.slice(0, Math.max(0, finished.length - FINISHED_AGENT_CAP))) forgetAgent(state, agent, id);
}

// plugins/provider-codex/src/runtimeBatchBudget.ts
var REDUCTION_BYTE_BUDGET = 4 * 1024 * 1024;
var TRUNCATED2 = "[earlier output truncated]\n";
var CONTINUATION = "[full output available in session history]\n";
var TEXT_FIELDS = ["content", "toolResult", "toolDetail", "toolSummary", "toolArgs", "toolTitle", "toolName", "toolDescription"];
var DATA_FIELDS = ["toolInput", "toolRichResult", "fileDiffs", "toolEdits"];
function coalesce(events) {
  const last = /* @__PURE__ */ new Map();
  events.forEach((event, index) => {
    if (event.kind === "chatItem") last.set(JSON.stringify([event.threadId, event.item.id]), index);
  });
  return events.filter((event, index) => event.kind !== "chatItem" || last.get(JSON.stringify([event.threadId, event.item.id])) === index);
}
function shrinkRow(row3, cap) {
  const result = { ...row3 };
  let shortened = false;
  for (const field2 of TEXT_FIELDS) {
    const value = result[field2];
    if (typeof value === "string" && value.length > cap) {
      result[field2] = capText(value, cap);
      shortened = true;
    }
  }
  let omitted = false;
  for (const field2 of DATA_FIELDS) {
    if (result[field2] !== void 0 && serializedBytes(result[field2]) > cap) {
      delete result[field2];
      omitted = true;
    }
  }
  if (omitted && !result.content.startsWith(TRUNCATED2)) result.content = TRUNCATED2 + result.content;
  if ((shortened || omitted) && !result.content.includes(CONTINUATION)) result.content = CONTINUATION + result.content;
  return result;
}
function budgetReduction(state, updates) {
  let events = coalesce(updates).map((event) => event.kind === "chatItem" ? { ...event, item: capRow(event.item, EVENT_TEXT_CAP) } : event);
  let serialized = JSON.stringify({ state, events });
  let bytes2 = utf8Bytes2(serialized);
  for (let cap = EVENT_TEXT_CAP / 2; bytes2 > REDUCTION_BYTE_BUDGET && cap >= 64; cap = Math.floor(cap / 2)) {
    events = events.map((event) => event.kind === "chatItem" ? { ...event, item: shrinkRow(event.item, cap) } : event);
    serialized = JSON.stringify({ state, events });
    bytes2 = utf8Bytes2(serialized);
  }
  if (bytes2 > REDUCTION_BYTE_BUDGET) throw new Error("runtime batch metadata exceeds output budget");
  const normalized = JSON.parse(serialized);
  return { state: normalized.state, events };
}

// plugins/provider-codex/src/runtimeReduce.ts
var FINDINGS_CAP = 64 * 1024;
function copyReducerState(state) {
  const items = /* @__PURE__ */ Object.create(null);
  for (const [id, row3] of Object.entries(state.items)) items[id] = { ...row3 };
  const copy = { ...state, items, completed: [...state.completed], compacted: [...state.compacted], evidenced: [...state.evidenced] };
  for (const key of ["questions", "abandoned", "childCompleted", "open"]) {
    const values = state[key];
    if (values) copy[key] = [...values];
  }
  if (state.parents) copy.parents = Object.assign(/* @__PURE__ */ Object.create(null), state.parents);
  if (state.childEdits) copy.childEdits = { ...state.childEdits };
  if (state.compactions) copy.compactions = { ...state.compactions };
  if (state.review) copy.review = { ...state.review };
  if (state.childActive) copy.childActive = { ...state.childActive };
  if (state.configWarnings) copy.configWarnings = { seen: [...state.configWarnings.seen ?? []], pending: (state.configWarnings.pending ?? []).map((entry) => ({ ...entry })) };
  if (state.mcpStartup) copy.mcpStartup = { starting: [...state.mcpStartup.starting ?? []], failed: (state.mcpStartup.failed ?? []).map((entry) => ({ ...entry })), told: state.mcpStartup.told === true };
  if (state.agents) copy.agents = { ...state.agents, rows: Object.assign(/* @__PURE__ */ Object.create(null), state.agents.rows) };
  if (state.reasoning) copy.reasoning = Object.fromEntries(Object.entries(state.reasoning).map(([id, parts]) => [id, { summary: [...parts.summary], content: [...parts.content] }]));
  return copy;
}
function initial(ctx, raw) {
  const state = object2(raw);
  if (state.epoch === ctx.epoch && state.bindingNonce === ctx.bindingNonce && state.threadId === ctx.threadId) {
    return copyReducerState(state);
  }
  const fresh = { epoch: ctx.epoch, bindingNonce: ctx.bindingNonce, threadId: ctx.threadId, seq: 0, items: /* @__PURE__ */ Object.create(null), completed: [], compacted: [], evidenced: [], activeTurnId: ctx.activeTurnId };
  const early = state.epoch === ctx.epoch && !state.threadId ? state.configWarnings : void 0;
  const earlyMcp = state.epoch === ctx.epoch && !state.threadId ? state.mcpStartup : void 0;
  return {
    ...fresh,
    ...early ? { configWarnings: { seen: [...early.seen ?? []], pending: (early.pending ?? []).map((entry) => ({ ...entry })) } } : {},
    ...earlyMcp ? { mcpStartup: { starting: [...earlyMcp.starting ?? []], failed: (earlyMcp.failed ?? []).map((entry) => ({ ...entry })), told: earlyMcp.told === true } } : {}
  };
}
function timing(params) {
  const turn = object2(params.turn);
  return {
    ...typeof turn.startedAt === "number" && turn.startedAt >= 0 ? { startedAt: turn.startedAt * 1e3 } : {},
    ...typeof turn.completedAt === "number" && turn.completedAt >= 0 ? { completedAt: turn.completedAt * 1e3 } : {}
  };
}
function usage(params) {
  const token = object2(params.tokenUsage);
  const total = object2(token.total);
  if (typeof total.inputTokens !== "number" || typeof total.outputTokens !== "number") return void 0;
  return {
    ...typeof total.costUsd === "number" && Number.isFinite(total.costUsd) && total.costUsd >= 0 ? { cost_micros: Math.round(total.costUsd * 1e6) } : {},
    input_tokens: total.inputTokens,
    output_tokens: total.outputTokens,
    ...typeof total.cacheWriteInputTokens === "number" ? { cache_write_tokens: total.cacheWriteInputTokens } : {},
    ...typeof total.cachedInputTokens === "number" ? { cache_read_tokens: total.cachedInputTokens } : {},
    ...typeof object2(token.last).totalTokens === "number" ? { used_tokens: Number(object2(token.last).totalTokens) } : {},
    ...typeof token.modelContextWindow === "number" ? { window_tokens: token.modelContextWindow } : {}
  };
}
function sendEvidence(ctx, item, turnId) {
  if (item.type !== "userMessage" || !turnId) return void 0;
  const sendId = text2(item.clientId);
  const claim = ctx.claimedSends.find((c) => c.sendId === sendId && c.threadId === ctx.threadId);
  if (!claim) return void 0;
  const parts = list(item.content).map(object2);
  const content = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  if (content !== claim.input.text) return void 0;
  const images = parts.filter((p) => p.type === "image" || p.type === "localImage");
  if (images.length !== claim.input.attachments.length) return void 0;
  if (!images.every((image, index) => {
    const expected = claim.input.attachments[index];
    if (expected.data) return image.type === "image" && image.url === `data:${expected.mimeType};base64,${expected.data}`;
    if (expected.url) return image.type === "image" && image.url === expected.url;
    return !!expected.path && image.type === "localImage" && image.path === expected.path;
  })) return void 0;
  return { kind: "sendEvidence", threadId: claim.threadId, sendId: claim.sendId, turnId, ...text2(item.id) ? { itemId: text2(item.id) } : {} };
}
function stamp(state, row3, params) {
  const previous = state.items[row3.id];
  row3.seq = previous?.seq ?? ++state.seq;
  const ms = params.startedAtMs ?? params.completedAtMs;
  if (previous?.timestamp) row3.timestamp = previous.timestamp;
  else if (typeof ms === "number" && Number.isFinite(ms)) row3.timestamp = new Date(ms).toISOString();
  const turnId = text2(params.turnId) ?? text2(object2(params.turn).id);
  if (turnId && !row3.toolFlowId) row3.toolFlowId = turnId;
  if (row3.toolKind === "agent" && row3.toolName === "agent_activity") {
    row3.toolInput = json({ ...object2(row3.toolInput), agent_binding_nonce: state.bindingNonce, agent_runtime_epoch: state.epoch });
  }
  state.items[row3.id] = row3;
  return row3;
}
var MAX_STREAMED_TOOL_OUTPUT = 64 * 1024;
var TERMINAL_ITEM_STATUSES = /* @__PURE__ */ new Set(["completed", "failed", "interrupted", "abandoned"]);
function isClosedToolItem(previous) {
  if (!previous || previous.type !== "tool_call") return false;
  return previous.toolCompletedAtMs !== void 0 || previous.toolStatus === "completed" || previous.toolStatus === "failed" || previous.toolStatus === "abandoned";
}
function appendBoundedOutput(previous, delta) {
  const combined = (previous ?? "") + delta;
  return combined.length > MAX_STREAMED_TOOL_OUTPUT ? combined.slice(-MAX_STREAMED_TOOL_OUTPUT) : combined;
}
function mapItem(state, method, params) {
  const raw = object2(params.item);
  const id = text2(raw.id) ?? text2(params.itemId);
  if (!id) return void 0;
  const previous = state.items[id];
  if (method === "item/started" || method === "item/completed") {
    if (method === "item/started" && previous?.type === "tool_call" && TERMINAL_ITEM_STATUSES.has(String(previous.toolStatus))) {
      return void 0;
    }
    if (method === "item/started") markOpen(state, id);
    else markClosed(state, id);
    const row4 = runtimeItem(raw, state.seq + 1, previous);
    return row4 ? stamp(state, stampToolLifecycle(row4, previous, method, params), params) : void 0;
  }
  const delta = text2(params.delta) ?? text2(params.message);
  if (!delta || !canExtend(state, id) || isClosedToolItem(previous)) return void 0;
  const row3 = { ...previous };
  switch (method) {
    case "item/agentMessage/delta":
    case "item/plan/delta":
      row3.type = "assistant";
      row3.content += delta;
      break;
    case "item/reasoning/textDelta":
    case "item/reasoning/summaryTextDelta":
      row3.type = "thinking";
      row3.collapsed = true;
      row3.content += delta;
      break;
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
      row3.type = "tool_call";
      row3.toolKind = previous?.toolKind ?? (method === "item/commandExecution/outputDelta" ? "command" : "edit");
      row3.toolId = id;
      row3.toolResult = appendBoundedOutput(row3.toolResult, delta);
      break;
    case "item/mcpToolCall/progress":
      row3.type = "tool_call";
      row3.toolKind = "generic";
      row3.toolId = id;
      row3.toolDetail = delta;
      break;
    default:
      return void 0;
  }
  return stamp(state, stampToolLifecycle(row3, previous, method, params), params);
}
function turnError(state, turnId, failure2, willRetry, model) {
  const row3 = { id: `${turnId}:error`, seq: state.seq + 1, type: "system" };
  const refusal = willRetry ? void 0 : modelRefusal(failure2, model);
  if (refusal) return { ...row3, content: refusal.message, systemSubtype: "model_unavailable", toolInput: { model: refusal.model } };
  const error = runtimeError(failure2, willRetry, state.rateLimitSnapshot);
  return { ...row3, content: error.message, systemSubtype: willRetry ? "provider_retry" : "api_error", toolInput: error.metadata };
}
function runtimeReduce(ctx, raw, frames) {
  var _a;
  const state = initial(ctx, raw);
  const events = [];
  for (const frame of frames) {
    const params = object2(frame.params);
    if (frame.kind === "notification" && frame.method === "account/login/completed") {
      delete state.rateLimitSnapshot;
      events.push(loginCompleted(params));
      continue;
    }
    if (frame.kind === "notification" && frame.method === "account/updated") {
      delete state.rateLimitSnapshot;
      if (ctx.threadId) events.push({ kind: "controlsConfirmed", threadId: ctx.threadId, settings: { serviceTierAvailability: {} } });
      events.push(notificationAuth(params));
      continue;
    }
    if (frame.kind === "notification" && frame.method === "thread/reverted") {
      if (ctx.threadId && params.threadId === ctx.threadId) events.push({ kind: "threadReverted", threadId: ctx.threadId });
      continue;
    }
    state.parents ?? (state.parents = Object.fromEntries(ctx.threadParents.map((parent) => [parent.threadId, parent.parentThreadId])));
    if (frame.kind === "notification" && frame.method === "thread/started") {
      const thread = object2(params.thread);
      const id = text2(thread.id);
      const parent = text2(object2(object2(object2(thread.source).subAgent).thread_spawn).parent_thread_id);
      if (id && parent && (parent === ctx.threadId || Object.prototype.hasOwnProperty.call(state.parents, parent))) state.parents[id] = parent;
      continue;
    }
    if (frame.kind === "notification" && frame.method === AUTO_REVIEW && ctx.threadId && (params.threadId === ctx.threadId || typeof params.threadId === "string" && Object.prototype.hasOwnProperty.call(state.parents, params.threadId))) {
      const row3 = autoReviewRow(params, state.seq + 1);
      if (row3) events.push({ kind: "chatItem", threadId: ctx.threadId, item: stamp(state, row3, params.threadId === ctx.threadId ? params : { completedAtMs: params.completedAtMs, turnId: state.activeTurnId }) });
      continue;
    }
    if (frame.kind === "notification" && params.threadId !== ctx.threadId && typeof params.threadId === "string" && Object.prototype.hasOwnProperty.call(state.parents, params.threadId) && frame.method !== "serverRequest/resolved") {
      if ((frame.method === "item/started" || frame.method === "item/completed") && ctx.threadId) {
        const edit2 = object2(params.item), editId = text2(edit2.id);
        if (edit2.type === "fileChange" && editId) {
          const edited = frame.method === "item/started" ? runtimeItem(edit2, 0) : void 0;
          if (edited) state.childEdits = rememberChildEdit(state.childEdits, editId, edited);
          else if (state.childEdits) delete state.childEdits[editId];
        }
        state.agents ?? (state.agents = { rows: /* @__PURE__ */ Object.create(null), ordinal: 0 });
        const agents = reduceRuntimeAgents(state.agents, state.items, state.parents, params.threadId, params.item, state.seq + 1);
        if (agents) for (const activity of agents) events.push({ kind: "chatItem", threadId: ctx.threadId, item: stamp(state, activity, params) });
        else {
          const owner = recordAgentAction(state.agents, state.items, params.threadId, params.item, frame.method);
          if (owner) events.push({ kind: "chatItem", threadId: ctx.threadId, item: stamp(state, owner, params) });
        }
      }
      const threadId2 = params.threadId;
      const turnId2 = text2(object2(params.turn).id) ?? text2(params.turnId);
      if (!turnId2) continue;
      state.childActive ?? (state.childActive = {});
      state.childCompleted ?? (state.childCompleted = []);
      if (frame.method === "turn/started" && !state.childCompleted.includes(`${threadId2}:${turnId2}`)) {
        state.childActive[threadId2] = turnId2;
        events.push({ kind: "turnState", threadId: threadId2, turnId: turnId2, parentThreadId: state.parents[threadId2], state: "working", ...timing(params) });
      } else if (frame.method === "turn/completed" && !state.childCompleted.includes(`${threadId2}:${turnId2}`)) {
        state.childCompleted.push(`${threadId2}:${turnId2}`);
        if (state.childActive[threadId2] && state.childActive[threadId2] !== turnId2) continue;
        delete state.childActive[threadId2];
        const outcome2 = turnOutcome(params.turn);
        events.push({ kind: "turnState", threadId: threadId2, turnId: turnId2, parentThreadId: state.parents[threadId2], state: "idle", ...outcome2 ? { detail: outcome2 } : {}, ...timing(params) });
      }
      continue;
    }
    if (frame.kind === "notification" && frame.method === "skills/changed") {
      if (ctx.threadId) events.push({ kind: "commandsChanged", threadId: ctx.threadId });
      continue;
    }
    if (frame.kind === "notification" && frame.method === MCP_SIGN_IN_COMPLETED) {
      const row3 = ctx.threadId && (params.threadId ?? ctx.threadId) === ctx.threadId ? mcpSignInRow(params, state.seq + 1) : void 0;
      if (row3) events.push({ kind: "chatItem", threadId: ctx.threadId, item: stamp(state, row3, {}) });
      continue;
    }
    if (frame.kind === "notification" && frame.method === MCP_STARTUP_STATUS) {
      const own = !params.threadId || !ctx.threadId || params.threadId === ctx.threadId;
      if (own) {
        const mcp = state.mcpStartup ?? (state.mcpStartup = { starting: [], failed: [], told: false });
        if (hasRestoredHistory(ctx)) {
          mcp.told = true;
          mcp.starting = [];
          mcp.failed = [];
        } else if (!mcp.told) {
          const update2 = parseMcpStartupUpdate(params);
          if (update2?.status === "starting") {
            if (!mcp.starting.includes(update2.name) && !mcp.failed.some((item) => item.name === update2.name) && mcp.starting.length < 64) {
              mcp.starting.push(update2.name);
            }
          } else if (update2?.status === "settled") {
            mcp.starting = mcp.starting.filter((name) => name !== update2.name);
          } else if (update2?.status === "failed") {
            mcp.starting = mcp.starting.filter((name) => name !== update2.name);
            if (!mcp.failed.some((item) => item.name === update2.name) && mcp.failed.length < 64) {
              mcp.failed.push(update2.failure);
            }
          }
        }
      }
      continue;
    }
    if (frame.kind === "notification" && SETUP_WARNINGS.includes(frame.method)) {
      if (hasRestoredHistory(ctx)) {
        if (state.configWarnings) state.configWarnings.pending = [];
        continue;
      }
      const own = !params.threadId || !ctx.threadId || params.threadId === ctx.threadId;
      const entry = own ? setupWarning(frame.method, params) : void 0;
      const held = state.configWarnings ?? (state.configWarnings = { seen: [], pending: [] });
      if (entry) {
        const hash = setupWarningHash(entry.key);
        if (!held.seen.includes(hash) && held.seen.length < 64) {
          held.seen.push(hash);
          if (held.pending.length < 16) held.pending.push({ hash, words: entry.words });
        }
      }
      if (ctx.threadId && state.activeTurnId) events.push(...heldWarnings(state, ctx, ctx.threadId));
      continue;
    }
    if (frame.kind === "notification" && frame.method === "account/rateLimits/updated") {
      const limits = object2(params.rateLimits);
      if (isSideLimit(limits)) {
        events.push(...sideLimitEvents(limits, state.rateLimitSnapshot));
        continue;
      }
      state.rateLimitSnapshot = { ...state.rateLimitSnapshot, ...limits };
      events.push(...rateLimitEvents(state.rateLimitSnapshot, params.rateLimitResetCredits));
      continue;
    }
    const descendant = typeof params.threadId === "string" && ctx.threadParents.some((parent) => parent.threadId === params.threadId);
    if (ctx.threadId && (params.threadId === ctx.threadId || descendant) && frame.kind === "request") {
      if (!serverRequestMethods.includes(frame.method)) continue;
      const itemId = frame.method === "item/fileChange/requestApproval" ? text2(params.itemId) : void 0;
      const edited = itemId ? state.items[itemId] ?? state.childEdits?.[itemId] : void 0;
      const prompt = runtimePrompt(frame.method, params, frame.requestId, edited);
      const turnId2 = descendant ? ctx.activeTurnId : text2(params.turnId);
      const detail = requestDetail(frame.method);
      const elicitation = runtimeElicitation(frame.method, params);
      if (prompt) {
        events.push({
          kind: "prompt",
          threadId: ctx.threadId,
          requestId: frame.requestId,
          prompt,
          ...elicitation ? { elicitation } : {},
          ...list(edited?.fileDiffs).length ? { fileDiffs: list(json(edited.fileDiffs)) } : {},
          ...detail === "awaitingApproval" ? { permission: { action: "other", options: [] } } : {}
        }, { kind: "turnState", threadId: ctx.threadId, state: "needs_input", detail, ...turnId2 ? { turnId: turnId2 } : {} });
      }
      continue;
    }
    if (ctx.threadId && descendant && frame.kind === "notification" && frame.method === "serverRequest/resolved") {
      if (typeof params.requestId === "string" || typeof params.requestId === "number") events.push({ kind: "promptResolved", threadId: ctx.threadId, requestId: params.requestId });
      continue;
    }
    if (!ctx.threadId || params.threadId !== ctx.threadId) continue;
    const threadId = ctx.threadId;
    const turnId = text2(params.turnId) ?? text2(object2(params.turn).id);
    if (turnId && state.abandoned?.includes(turnId)) continue;
    switch (frame.method) {
      case "turn/started": {
        if (!turnId || state.completed.includes(turnId)) break;
        const rootTurnId = subTurnRoot(state, ctx, params, turnId);
        if (rootTurnId) {
          if (!state.completed.includes(rootTurnId) && (rootTurnId === state.activeTurnId || rootTurnId === ctx.activeTurnId)) {
            state.reviewInnerTurnId = turnId;
            events.push({ kind: "controlTurn", threadId, turnId: rootTurnId, controlTurnId: turnId });
          }
          break;
        }
        events.push(...abandonOpenTurn(state, threadId, turnId));
        if (state.reviewModeTurnId && state.reviewModeTurnId !== turnId) delete state.reviewModeTurnId;
        delete state.reviewInnerTurnId;
        state.activeTurnId = turnId;
        delete state.compacting;
        const settings = codexReportedSettings({ ...params, ...object2(params.turn) }, ctx.settings);
        if (Object.keys(settings).length) events.push({ kind: "controlsConfirmed", threadId, settings });
        events.push({ kind: "turnState", threadId, turnId, state: "working", ...timing(params) });
        events.push(...heldWarnings(state, ctx, threadId));
        if (state.completed.length > 0 || (state.abandoned?.length ?? 0) > 0) events.push(...flushMcpStartup(state, ctx, threadId, true));
        break;
      }
      case "turn/completed": {
        if (!turnId || state.completed.includes(turnId)) break;
        const rootTurnId = subTurnRoot(state, ctx, params, turnId);
        if (rootTurnId) {
          if (state.reviewInnerTurnId === turnId) {
            delete state.reviewInnerTurnId;
            if (!state.completed.includes(rootTurnId) && (rootTurnId === state.activeTurnId || rootTurnId === ctx.activeTurnId)) {
              events.push({ kind: "controlTurn", threadId, turnId: rootTurnId });
            }
          }
          break;
        }
        state.completed.push(turnId);
        if (state.activeTurnId && state.activeTurnId !== turnId) break;
        events.push(...interruptPendingCalls(state, threadId, turnId));
        const found = state.review?.turnId === turnId ? missingFindings(state) : void 0;
        if (found) events.push({ kind: "chatItem", threadId, item: stamp(state, found, { ...params, turnId }) });
        delete state.review;
        delete state.reviewModeTurnId;
        delete state.reviewInnerTurnId;
        delete state.activeTurnId;
        delete state.compacting;
        const failure2 = outputLimit(params.turn) ? object2(params.turn) : object2(object2(params.turn).error);
        if (Object.keys(failure2).length) {
          events.push({ kind: "chatItem", threadId, item: stamp(state, turnError(state, turnId, failure2, false, ctx.settings.model), params) });
        }
        const outcome2 = turnOutcome(params.turn);
        events.push(...flushMcpStartup(state, ctx, threadId, true));
        events.push({ kind: "turnState", threadId, turnId, state: "idle", ...outcome2 ? { detail: outcome2 } : {}, ...timing(params) });
        break;
      }
      case "thread/status/changed": {
        const status = threadStatus(params.status);
        if (!status) break;
        if (status.state === "working" && !state.activeTurnId) break;
        if (status.state === "idle" && state.activeTurnId && !pendingStatus(state, threadId)) break;
        if (status.state === "idle") delete state.compacting;
        events.push(status.state !== "needs_input" && pendingStatus(state, threadId) || { kind: "turnState", threadId, ...withDetail(status, !!state.compacting), ...state.activeTurnId && status.state !== "idle" ? { turnId: state.activeTurnId } : {} });
        break;
      }
      case "item/fileChange/patchUpdated": {
        const id = text2(params.itemId);
        if (!id || !Array.isArray(params.changes) || !canExtend(state, id)) break;
        const previous = state.items[id];
        const row3 = runtimeItem({ id, type: "fileChange", changes: params.changes, status: "inProgress" }, state.seq + 1, previous);
        if (!row3) break;
        markOpen(state, id);
        if (previous?.toolResult !== void 0) row3.toolResult = previous.toolResult;
        events.push({ kind: "chatItem", threadId, item: stamp(state, row3, params) });
        break;
      }
      case "thread/tokenUsage/updated": {
        const mapped = usage(params);
        if (mapped) events.push({ kind: "usage", threadId, usage: mapped });
        break;
      }
      case "thread/settings/updated": {
        const settings = codexReportedSettings(params, ctx.settings);
        if (Object.keys(settings).length) events.push({ kind: "controlsConfirmed", threadId, settings });
        break;
      }
      case "serverRequest/resolved":
        if (typeof params.requestId === "string" || typeof params.requestId === "number") events.push({ kind: "promptResolved", threadId, requestId: params.requestId });
        break;
      case "model/rerouted": {
        const model = text2(params.toModel);
        if (model) {
          events.push({ kind: "controlsConfirmed", threadId, settings: { model } });
          events.push({ kind: "chatItem", threadId, item: stamp(state, { id: `${turnId ?? "thread"}:model-rerouted`, seq: state.seq + 1, type: "system", content: rerouteWords(params), systemSubtype: "runtime_warning" }, params) });
        }
        break;
      }
      case "thread/goal/cleared":
        events.push({ kind: "chatItem", threadId, item: stamp(state, { id: "thread:goal", seq: state.seq + 1, type: "custom", content: "", sessionIntent: {} }, params) });
        break;
      case "turn/diff/updated": {
        const diff = text2(params.diff);
        if (diff && turnId) events.push({ kind: "chatItem", threadId, item: stamp(state, { id: `${turnId}:diff`, seq: state.seq + 1, type: "tool_call", content: "", toolKind: "edit", toolName: "turn_diff", toolResult: diff, collapsed: true }, params) });
        break;
      }
      case "thread/goal/updated": {
        const goal = text2(object2(params.goal).objective);
        if (goal) events.push({ kind: "chatItem", threadId, item: stamp(state, { id: "thread:goal", seq: state.seq + 1, type: "custom", content: "", sessionIntent: goalIntent(params.goal) ?? { goal } }, params) });
        break;
      }
      case "turn/plan/updated": {
        const row3 = runtimeItem({ id: `${turnId}:plan`, type: "planUpdate", plan: params.plan, explanation: params.explanation }, state.seq + 1);
        if (row3) events.push({ kind: "chatItem", threadId, item: stamp(state, row3, params) });
        break;
      }
      case "thread/compacted": {
        if (newCompaction(state, turnId, -1))
          events.push({ kind: "contextCompacted", threadId, itemId: `${turnId ?? "thread"}:compacted:${++state.compactions.older}` });
        break;
      }
      case "hook/completed": {
        const row3 = hookWarningRow(params, state.seq + 1);
        if (row3) events.push({ kind: "chatItem", threadId, item: stamp(state, row3, params) });
        break;
      }
      case SIGN_IN_STARTED:
      case SIGN_IN_COMPLETED: {
        events.push({ kind: "chatItem", threadId, item: stamp(state, signInRow(frame.method, params, turnId, state.seq + 1), params) });
        break;
      }
      case AUTO_WARNING: {
        const warned = turnId ?? state.activeTurnId;
        const row3 = autoWarningRow(params, warned, state.seq + 1);
        if (row3) events.push({ kind: "chatItem", threadId, item: stamp(state, row3, { ...params, turnId: warned }) });
        break;
      }
      case "error": {
        const errorTurn = turnId ?? state.activeTurnId;
        if (errorTurn) {
          events.push({ kind: "chatItem", threadId, item: stamp(state, turnError(state, errorTurn, params.error, params.willRetry === true, ctx.settings.model), params) });
        } else if (params.willRetry !== true) {
          events.push({ kind: "chatItem", threadId, item: stamp(state, turnError(state, `thread-error-${state.seq + 1}`, params.error, false, ctx.settings.model), params) });
        }
        break;
      }
      default: {
        let row3;
        const rawItem = object2(params.item);
        if (frame.method === "item/started" || frame.method === "item/completed") {
          state.agents ?? (state.agents = { rows: /* @__PURE__ */ Object.create(null), ordinal: 0 });
          const agents = reduceRuntimeAgents(state.agents, state.items, state.parents, threadId, rawItem, state.seq + 1);
          if (agents) {
            const owners = new Set(Object.values(state.agents.rows));
            for (const activity of agents) {
              events.push({ kind: "chatItem", threadId, item: stamp(state, activity, params) });
              if (frame.method === "item/completed") markClosed(state, activity.id);
              else if (!owners.has(activity.id)) markOpen(state, activity.id);
            }
            continue;
          }
        }
        if (frame.method === "item/completed" && rawItem.type === "agentMessage" && rawItem.delivery === "async" && list(rawItem.questions).length) {
          const itemId = text2(rawItem.id);
          state.questions ?? (state.questions = []);
          if (itemId && !state.questions.includes(itemId)) {
            state.questions.push(itemId);
            const said = text2(rawItem.text)?.trim() ? mapItem(state, frame.method, { ...params, item: { ...rawItem, questions: [] } }) : void 0;
            if (said) events.push({ kind: "chatItem", threadId, item: said });
            markClosed(state, itemId);
            events.push({ kind: "question", threadId, itemId, questions: runtimeQuestions(rawItem.questions), response: "message" });
          }
          continue;
        }
        if (rawItem.type === "enteredReviewMode" && turnId && !state.completed.includes(turnId)) {
          state.reviewModeTurnId = turnId;
          if (!state.activeTurnId) {
            state.activeTurnId = turnId;
            events.push({ kind: "turnState", threadId, turnId, state: "working" });
          }
        }
        if (rawItem.type === "exitedReviewMode" && turnId && state.reviewModeTurnId === turnId) {
          delete state.reviewModeTurnId;
          if (state.reviewInnerTurnId) {
            delete state.reviewInnerTurnId;
            events.push({ kind: "controlTurn", threadId, turnId });
          }
        }
        if (turnId && state.reviewModeTurnId === turnId && (frame.method === "item/started" || frame.method === "item/completed") && (rawItem.type === "userMessage" && !text2(rawItem.clientId) || frame.method === "item/started" && rawItem.type === "agentMessage" && !text2(rawItem.text))) {
          continue;
        }
        if (frame.method === "item/completed" && turnId) {
          const found = findingsRow(rawItem, 0);
          if (found) state.review = { turnId, id: String(rawItem.id), findings: found.content.slice(0, FINDINGS_CAP) };
          else if (state.review?.turnId === turnId && !missingFindings(state, saidStart(rawItem))) delete state.review;
        }
        const compactionId = rawItem.type === "contextCompaction" ? text2(rawItem.id) : void 0;
        if (compactionId && frame.method === "item/started" && state.activeTurnId && (!turnId || turnId === state.activeTurnId)) {
          if (state.compacting === compactionId || state.compacted.includes(compactionId)) continue;
          state.compacting = compactionId;
          events.push({ kind: "turnState", threadId, state: "working", detail: "compacting", ...turnId ? { turnId } : {} });
          continue;
        }
        if (compactionId && frame.method === "item/completed" && state.compacting === compactionId) {
          delete state.compacting;
          if (turnId && state.activeTurnId === turnId) events.push({ kind: "turnState", threadId, turnId, state: "working" });
        }
        const reasoningId = text2(rawItem.id) ?? text2(params.itemId);
        if (reasoningId && (rawItem.type === "reasoning" || frame.method.startsWith("item/reasoning/"))) {
          if (frame.method.startsWith("item/reasoning/") && !canExtend(state, reasoningId)) continue;
          state.reasoning ?? (state.reasoning = {});
          const parts = state.reasoning[reasoningId] ?? { summary: [], content: [] };
          state.reasoning[reasoningId] = parts;
          if (rawItem.type === "reasoning") {
            if (list(rawItem.summary).length) parts.summary = list(rawItem.summary).map(String);
            if (list(rawItem.content).length) parts.content = list(rawItem.content).map(String);
          } else if (frame.method === "item/reasoning/summaryPartAdded") {
            const index = Number(params.summaryIndex);
            if (Number.isSafeInteger(index) && index >= 0 && index < 1024) (_a = parts.summary)[index] ?? (_a[index] = "");
            continue;
          } else {
            const stream = frame.method === "item/reasoning/summaryTextDelta" ? "summary" : "content";
            const index = Number(params.summaryIndex ?? params.contentIndex ?? 0);
            if (Number.isSafeInteger(index) && index >= 0 && index < 1024) parts[stream][index] = (parts[stream][index] ?? "") + String(params.delta ?? "");
          }
          row3 = stamp(state, { id: reasoningId, seq: state.seq + 1, type: "thinking", content: parts.summary.filter(Boolean).join("\n") || parts.content.join("\n"), collapsed: true }, params);
          if (frame.method === "item/completed") markClosed(state, reasoningId);
          else markOpen(state, reasoningId);
        } else row3 = mapItem(state, frame.method, params);
        if (row3) {
          events.push({ kind: "chatItem", threadId, item: row3 });
          if (row3.type === "tool_call" && state.activeTurnId && (!turnId || turnId === state.activeTurnId)) events.push({ kind: "turnState", threadId, ...state.activeTurnId ? { turnId: state.activeTurnId } : {}, state: "working", ...{ statusLine: runningCallStatus(state) ?? "" } });
        }
        if (frame.method === "item/completed" && !state.windowsStoreShellWarned) {
          const storeWarning = windowsStoreShellWarningRow(rawItem, threadId, state.seq + 1, row3?.toolResult);
          if (storeWarning) {
            state.windowsStoreShellWarned = true;
            events.push({ kind: "chatItem", threadId, item: stamp(state, storeWarning, params) });
          }
        }
        if (frame.method === "item/started" || frame.method === "item/completed") {
          const evidence = sendEvidence(ctx, object2(params.item), turnId);
          if (evidence?.kind === "sendEvidence" && !state.evidenced.includes(evidence.sendId)) {
            state.evidenced.push(evidence.sendId);
            events.push(evidence);
          }
          const item = object2(params.item);
          const id = text2(item.id);
          if (frame.method === "item/completed" && item.type === "contextCompaction" && id && !state.compacted.includes(id)) {
            state.compacted.push(id);
            if (newCompaction(state, turnId, 1)) events.push({ kind: "contextCompacted", threadId, itemId: id });
          }
        }
      }
    }
  }
  if (ctx.threadId && state.activeTurnId) events.push(...flushMcpStartup(state, ctx, ctx.threadId, false));
  compactState(state);
  return budgetReduction(state, events);
}
function hasRestoredHistory(ctx) {
  return (ctx.restoredRowOrdinal ?? 0) > 0;
}
function flushMcpStartup(state, ctx, threadId, force) {
  const mcp = state.mcpStartup;
  if (!mcp || mcp.told || !mcp.failed.length) return [];
  if (hasRestoredHistory(ctx)) {
    mcp.told = true;
    mcp.starting = [];
    mcp.failed = [];
    return [];
  }
  if (!force && mcp.starting.length > 0) return [];
  mcp.told = true;
  mcp.starting = [];
  const row3 = mcpStartupWarningRow(threadId, mcp.failed.splice(0), state.seq + 1);
  return row3 ? [{ kind: "chatItem", threadId, item: stamp(state, row3, {}) }] : [];
}
function heldWarnings(state, ctx, threadId) {
  const held = state.configWarnings, events = [];
  if (!held || !held.pending.length) return events;
  if (hasRestoredHistory(ctx)) {
    held.pending = [];
    return events;
  }
  for (const entry of held.pending.splice(0))
    events.push({ kind: "chatItem", threadId, item: stamp(state, setupWarningRow(threadId, entry.hash, entry.words, state.seq + 1), {}) });
  return events;
}
function newCompaction(state, turnId, form) {
  const seen = state.compactions ?? (state.compactions = { unpaired: 0, older: 0 });
  if (turnId && seen.turnId && seen.turnId !== turnId) seen.unpaired = 0;
  if (turnId) seen.turnId = turnId;
  const twin = seen.unpaired * form < 0;
  seen.unpaired += form;
  return !twin;
}
function missingFindings(state, next) {
  return state.review && findingsRow({ type: "exitedReviewMode", id: state.review.id, review: state.review.findings }, state.seq + 1, next);
}
function subTurnRoot(state, ctx, params, turnId) {
  const rootTurnId = text2(object2(params.turn).rootTurnId);
  if (!rootTurnId || rootTurnId === turnId) return void 0;
  return rootTurnId === state.activeTurnId || rootTurnId === ctx.activeTurnId || state.completed.includes(rootTurnId) ? rootTurnId : void 0;
}
function pendingStatus(state, threadId) {
  const statusLine = runningCallStatus(state);
  return statusLine && state.activeTurnId ? { kind: "turnState", threadId, turnId: state.activeTurnId, state: "working", ...{ statusLine } } : void 0;
}

// plugins/provider-codex/src/runtime.ts
function fail3(code, message) {
  throw { code, message };
}
function modelsResult(read2) {
  const models = liveModels(read2);
  return models.length ? { kind: "models", models } : { kind: "done" };
}
function request(method, params, state = { stage: method }) {
  return { action: { kind: "request", call: { method, params: json(params) } }, state: json(state) };
}
function controlTurnIdFor(ctx, threadId, turnId) {
  return ctx.activeTurns.find((turn) => turn.threadId === threadId && turn.turnId === turnId)?.controlTurnId ?? turnId;
}
function interruptRequest(target, remaining) {
  return {
    action: { kind: "request", call: {
      method: "turn/interrupt",
      params: json({ threadId: target.threadId, turnId: target.controlTurnId ?? target.turnId }),
      target: { threadId: target.threadId, turnId: target.turnId }
    } },
    state: json({ stage: "interrupt", remaining })
  };
}
function settingsParams(ctx, settings, instructions, windowsSandbox) {
  instructions = codexNeighborReadInstructions(ctx, codexRestrictedCliInstructions(ctx, instructions));
  const policies = codexRuntimePolicy(settings);
  const sandbox = object2(policies.sandboxPolicy).type;
  return {
    cwd: ctx.cwd,
    model: settings.model,
    ...codexServiceTier(settings),
    threadSource: "user",
    config: { ...codexThreadConfig(settings, ctx.hostOwned), ...codexRestrictedCliConfig(ctx), ...codexNeighborReplyMcpConfig(ctx), ...windowsSandbox ? { "windows.sandbox": windowsSandbox } : {} },
    ...policies.runtimeWorkspaceRoots ? { runtimeWorkspaceRoots: policies.runtimeWorkspaceRoots } : {},
    approvalPolicy: policies.approvalPolicy,
    approvalsReviewer: policies.approvalsReviewer,
    sandbox: { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" }[String(sandbox)],
    ...instructions !== void 0 ? { developerInstructions: instructions } : {}
  };
}
function threadPlan(ctx, op, windowsSandbox, unarchived = false) {
  const params = settingsParams(ctx, op.settings, op.instructions, windowsSandbox);
  const backend = windowsSandbox ? { windowsSandbox } : {};
  return op.kind === "openThread" ? request("thread/start", params, { stage: "thread/start", ...backend }) : request("thread/resume", { ...params, threadId: op.threadId, excludeTurns: true }, { stage: "thread/resume", ...backend, ...unarchived ? { unarchived } : {} });
}
function turnParams(ctx, op) {
  const input = [{ type: "text", text: op.input.text }];
  for (const attachment of op.input.attachments) {
    if (attachment.data) input.push({ type: "image", url: `data:${attachment.mimeType};base64,${attachment.data}` });
    else if (attachment.url) input.push({ type: "image", url: attachment.url });
    else if (attachment.path) input.push({ type: "localImage", path: attachment.path });
    else fail3("invalid_schema", "Attachment has no image source");
  }
  input.push(...skillInputs(ctx, op.input.text));
  return {
    threadId: op.threadId,
    clientUserMessageId: op.sendId,
    input,
    cwd: ctx.cwd,
    ...codexRuntimePolicy(op.settings),
    ...codexServiceTier(op.settings),
    model: op.settings.model,
    effort: op.settings.effort
  };
}
function threadHistoryPlan(ctx, thread, value) {
  const action = text2(object2(value).action);
  const turnId = text2(object2(value).turnId);
  if (action !== "fork" && action !== "revert" || !turnId || turnId.length > 4096) fail3("invalid_schema", "Invalid thread history action");
  if (ctx.activeTurnId) fail3("provider_refused", "Thread history cannot change during an active turn");
  return request(
    "thread/turns/list",
    { threadId: thread, itemsView: "notLoaded", sortDirection: "asc", limit: 8 },
    { stage: "threadHistoryTurns", action, turnId, cursor: null, targetFound: false, ...action === "fork" ? { sourceThreadId: thread } : {} }
  );
}
function forkThreadPlan(ctx, op) {
  if (ctx.threadId || ctx.activeTurnId || ctx.activeTurns.length) fail3("binding_mismatch", "Fork requires an unbound child runtime");
  return threadHistoryPlan(ctx, op.sourceThreadId, { action: "fork", turnId: op.turnId });
}
function threadHistoryTurns(ctx, op, state, value) {
  const controlThread = op.kind === "control" ? op.threadId : void 0;
  const thread = text2(state.sourceThreadId) ?? controlThread ?? ctx.threadId;
  const action = text2(state.action);
  const turnId = text2(state.turnId);
  if (!thread || !action || !turnId || !Array.isArray(value.data) || value.data.length > 8) return refused("Invalid thread history page");
  let targetFound = state.targetFound === true;
  for (const raw of value.data) {
    const turn = object2(raw);
    const id = text2(turn.id);
    if (!id || id.length > 4096) return refused("Thread history turn identity missing");
    if (targetFound) {
      if (action === "revert") return continuation(request("thread/revert", { threadId: thread, beforeTurnId: id }, { stage: "thread/revert", turnId }));
      return refused("Fork boundary resolution failed");
    }
    if (id !== turnId) continue;
    if (turn.status === "inProgress") return refused("Active turns cannot be forked or reverted");
    if (action === "fork") return continuation(request(
      "thread/fork",
      {
        threadId: thread,
        lastTurnId: turnId,
        ...ctx.hostOwned?.questions ? { config: codexThreadConfig(ctx.settings, ctx.hostOwned) } : {}
      },
      { stage: "thread/fork", turnId, sourceThreadId: thread }
    ));
    targetFound = true;
  }
  const next = text2(value.nextCursor);
  if (next && (next.length > 4096 || next === state.cursor)) return refused("Thread history cursor did not advance");
  if (next) return continuation(request(
    "thread/turns/list",
    { threadId: thread, itemsView: "notLoaded", sortDirection: "asc", limit: 8, cursor: next },
    { ...state, cursor: next, targetFound }
  ));
  return targetFound ? refused("There is no later turn to revert") : refused("Selected turn is not in the bound thread");
}
function validateBinding(ctx, op) {
  if (op.kind === "backgroundProcesses") {
    if (!backgroundOwns(ctx, op.threadId)) fail3("binding_mismatch", "Background thread is not owned");
    return;
  }
  if (op.kind === "readHistory" && !ctx.threadId) fail3("binding_mismatch", "History requires a bound root thread");
  if ("threadId" in op && op.threadId && ctx.threadId && op.threadId !== ctx.threadId && !(op.kind === "readHistory" && descendantThread(ctx, op.threadId))) fail3("binding_mismatch", "Thread differs from the bound thread");
  if ("activeTurnId" in op && op.activeTurnId && op.activeTurnId !== ctx.activeTurnId) fail3("binding_mismatch", "Active turn differs from the bound turn");
}
function historyTarget(ctx, op, plan) {
  if (op.kind !== "readHistory" || op.threadId === ctx.threadId || plan.action.kind !== "request") return plan;
  return { ...plan, action: { ...plan.action, call: { ...plan.action.call, target: { threadId: op.threadId } } } };
}
function runtimePlan(ctx, op) {
  return historyTarget(ctx, op, planOperation(ctx, op));
}
function planOperation(ctx, op) {
  validateBinding(ctx, op);
  switch (op.kind) {
    case "backgroundProcesses":
      return backgroundPlan(ctx, op);
    case "initialize":
      return request("initialize", { clientInfo: { name: "domios", version: ctx.hostVersion }, capabilities: { experimentalApi: true, optOutNotificationMethods: [] } });
    case "openThread":
    case "resumeThread":
      return ["workspace-write", "read-only-with-writable-roots"].includes(op.settings.mode ?? "") ? request("config/read", { includeLayers: false, cwd: ctx.cwd }, { stage: "windowsSandboxConfig" }) : threadPlan(ctx, op);
    case "forkThread":
      return forkThreadPlan(ctx, op);
    case "readHistory":
      if (op.order === "desc") return pagedHistoryPlan(op);
      return request(
        "thread/turns/list",
        { threadId: op.threadId, itemsView: "notLoaded", sortDirection: op.order ?? "asc", limit: 8, cursor: op.cursor },
        { stage: "turns", turns: [], cursor: null, seq: 0 }
      );
    case "submitTurn": {
      const params = turnParams(ctx, op);
      if (!op.activeTurnId) return request("turn/start", params);
      const expectedTurnId = controlTurnIdFor(ctx, op.threadId, op.activeTurnId);
      return request("turn/steer", { threadId: op.threadId, clientUserMessageId: op.sendId, input: params.input, expectedTurnId }, { stage: "turn/steer", expectedTurnId });
    }
    case "interrupt": {
      const turns = interruptTargets(ctx, op.threadId);
      if (!turns.length) fail3("provider_refused", "No active turn to interrupt");
      return interruptRequest(turns[0], turns.slice(1));
    }
    case "answerQuestion":
      return { action: { kind: "questionAnswer", input: questionAnswerInput(op.itemId, op.answers) }, state: null };
    case "answer": {
      const pending = ctx.pendingRequest;
      if (!pending || pending.requestId !== op.requestId) fail3("binding_mismatch", "Answer has no exact pending request");
      return { action: { kind: "reply", requestId: op.requestId, result: { kind: "success", value: runtimeAnswer(pending.method, pending.params, op.requestId, op.answer) } }, state: null };
    }
    case "control": {
      if (op.action === "readResetCredits") return request("account/rateLimits/read", { excludeResetCreditDetails: object2(op.value).details !== true });
      if (op.action === "redeemResetCredit") {
        const key = text2(object2(op.value).idempotencyKey);
        if (!key || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) fail3("invalid_schema", "A confirmation UUID is required");
        const creditId = object2(op.value).creditId;
        if (creditId != null && (typeof creditId !== "string" || !creditId.trim())) fail3("invalid_schema", "Reset credit identifier is invalid");
        return request("account/rateLimitResetCredit/consume", { idempotencyKey: key, ...creditId ? { creditId } : {} });
      }
      if (op.action === "login") return loginPlan(op.value);
      if (op.action === "auth") return request("account/read", { refreshToken: false }, { stage: "auth" });
      const thread = op.threadId ?? ctx.threadId;
      if (!thread) fail3("binding_mismatch", "Control requires the bound thread");
      if (op.action === "goal") return goalPlan(thread, op.value);
      if (op.action === "threadHistory") return threadHistoryPlan(ctx, thread, op.value);
      if (op.action === "compact") return request("thread/compact/start", { threadId: thread });
      if (op.action === "review") {
        if (ctx.activeTurnId) fail3("provider_refused", "Codex is still working. Wait until it finishes or stop it, then send /review again.");
        const target = reviewTarget(text2(object2(op.value).argument) ?? "");
        return typeof target === "string" ? fail3("provider_refused", target) : request("review/start", { threadId: thread, target, delivery: "inline" });
      }
      if (op.action === "approveDenied") {
        const params = approveDeniedParams(thread, ctx.threadParents, op.value);
        return params ? request("thread/approveGuardianDeniedAction", params) : fail3("invalid_schema", "This blocked action is no longer available to approve");
      }
      if (op.action === "serviceTiers") return request("model/list", { includeHidden: true, limit: 100 }, { stage: "serviceTiers", models: [], cursors: [] });
      if (op.action === "commands") return request("skills/list", { cwds: [ctx.cwd] }, { stage: "commands" });
      if (op.action === "mcp") {
        const call = mcpCall(thread, op.value);
        return call ? request(call.method, call.params, call.stage) : fail3("unsupported", "Codex does not offer this MCP control");
      }
      if (op.action === "restoreContext") return request("thread/inject_items", { threadId: thread, items: restoreContextItems(op.value) });
      if (!["model", "effort", "mode", "settings"].includes(op.action)) fail3("unsupported", `Unsupported control: ${op.action}`);
      const settings = op.action === "settings" ? { ...ctx.settings, ...object2(op.value) } : { ...ctx.settings, [op.action]: op.value };
      for (const key of ["model", "effort", "mode"]) if (settings[key] !== void 0 && typeof settings[key] !== "string") fail3("invalid_schema", `Invalid ${key}`);
      if (settings.serviceTier !== void 0 && !serviceTierSelection(settings.serviceTier)) fail3("invalid_schema", "Invalid service tier");
      const parsed = settings;
      if (parsed.serviceTier && !tierAvailable({ ...parsed, serviceTierAvailability: ctx.settings.serviceTierAvailability }, parsed.serviceTier)) fail3("provider_refused", "Service tier is not available for this account and model");
      if (ctx.settings.mode === "read-only-with-writable-roots") {
        if (parsed.mode !== ctx.settings.mode || JSON.stringify(parsed.additionalDirectories) !== JSON.stringify(ctx.settings.additionalDirectories) || parsed.networkAccess !== ctx.settings.networkAccess) fail3("provider_refused", "Read-only writable roots require a new launch to change");
        return request("thread/settings/update", { threadId: thread, ...codexServiceTier(parsed), model: parsed.model, effort: parsed.effort }, { stage: "thread/settings/update", settings: parsed });
      }
      if (parsed.mode === "read-only-with-writable-roots") fail3("provider_refused", "Read-only writable roots require a new launch");
      return request("thread/settings/update", { threadId: thread, ...codexRuntimePolicy(parsed), ...codexServiceTier(parsed), model: parsed.model, effort: parsed.effort }, { stage: "thread/settings/update", settings: parsed });
    }
  }
}
function refused(message, beforeAcceptance = false) {
  return { kind: "refused", reason: { code: "provider_refused", message }, beforeAcceptance };
}
function continuation(plan, beforeAcceptance) {
  return { kind: "continue", plan, ...beforeAcceptance ? { beforeAcceptance } : {} };
}
function runtimeResponse(ctx, op, raw, reply) {
  const step = respondOperation(ctx, op, raw, reply);
  return step.kind === "continue" ? { ...step, plan: historyTarget(ctx, op, step.plan) } : step;
}
function respondOperation(ctx, op, raw, reply) {
  validateBinding(ctx, op);
  if (op.kind === "backgroundProcesses") return backgroundResponse(op, reply);
  const state = object2(raw);
  if (op.kind === "control" && op.action === "goal") return goalResponse(op.threadId ?? ctx.threadId, state, reply);
  if ((op.kind === "forkThread" || op.kind === "control" && op.action === "threadHistory") && state.stage === "threadHistoryTurns") {
    if (reply.kind === "error") return refused(reply.error.message);
    return threadHistoryTurns(ctx, op, state, object2(reply.value));
  }
  if (op.kind === "readHistory" && reply.kind === "error" && state.stage === "turns" && !op.cursor && reply.error.code === -32600 && reply.error.message === `thread ${op.threadId} is not materialized yet; thread/turns/list is unavailable before first user message`)
    return continuation(request("thread/read", { threadId: op.threadId, includeTurns: false }, { stage: "unmaterialized" }));
  if (op.kind === "readHistory" && state.stage === "unmaterialized" && reply.kind === "success") {
    const thread = object2(object2(reply.value).thread);
    if (!historyThread(ctx, reply.value, op.threadId) || !Array.isArray(thread.turns) || thread.turns.length)
      return refused("Empty thread identity unverified");
    return { kind: "complete", result: { kind: "historyPage", threadId: op.threadId, items: [], openItems: [], ...op.order ? { order: op.order } : {} } };
  }
  if (op.kind === "readHistory" && state.pager === 1) {
    if (reply.kind === "error" && reply.error.code === -32601 && !state.confirm) {
      if (state.stage === "items") return continuation(pagedGoalPlan(op));
      if (state.stage === "turns") return historyComplete(op, { items: [], openItems: [] });
    }
    return pagedHistoryResponse(op, state, reply, ctx.activeTurnId);
  }
  if (reply.kind === "error") {
    const model = op.kind === "openThread" && state.stage === "thread/start" || op.kind === "resumeThread" && state.stage === "thread/resume" || op.kind === "submitTurn" && state.stage === "turn/start" ? op.settings.model : void 0;
    const refusal = model && modelRefusal(reply.error, model);
    if (refusal && refusal.model === model)
      return { kind: "refused", reason: { code: "model_unavailable", message: refusal.message }, beforeAcceptance: true };
    if ((op.kind === "openThread" && state.stage === "thread/start" || op.kind === "resumeThread" && state.stage === "thread/resume") && state.windowsSandbox === "mxc" && codexNeedsSplitWindowsRoots(ctx) && codexManagedMxcRefusal(reply.error))
      return continuation(threadPlan(ctx, op, void 0, state.unarchived === true));
    if (op.kind === "resumeThread" && state.stage === "thread/resume" && missingRollout(reply.error, op.threadId))
      return { kind: "refused", reason: { code: "thread_not_found", message: "The provider's saved conversation rollout is unavailable." }, beforeAcceptance: true };
    if (op.kind === "control" && op.action === "serviceTiers") return { kind: "complete", result: state.stage === "tierRequirements" ? modelsResult(state.models) : { kind: "done" }, events: [{ kind: "controlsConfirmed", threadId: op.threadId ?? ctx.threadId, settings: { serviceTierAvailability: {} } }] };
    const smaller = object2(reply.error.data).historyPageLimit;
    if (op.kind === "readHistory" && state.stage === "items" && reply.error.code === -32097 && typeof smaller === "number" && Number.isSafeInteger(smaller) && smaller >= 1 && smaller < Number(state.historyItemLimit ?? 100))
      return historyItems(op, { ...state, historyItemLimit: smaller }, text2(state.cursor));
    if (op.kind === "control" && op.action === "redeemResetCredit" && state.stage === "refreshResetCredits") return { kind: "complete", result: { kind: "resetCreditConsumed", outcome: "reset" } };
    if (op.kind === "initialize" && state.stage === "initializeLimits") return { kind: "complete", result: initializedResult(state), events: [state.auth] };
    if (op.kind === "control" && op.action === "login") return refused(loginFailureReason(reply.error.message, "Sign-in failed. Try again."));
    if (op.kind === "readHistory" && state.stage === "goal") return historyComplete(op, state);
    if (op.kind === "readHistory" && ["turns", "items"].includes(String(state.stage)) && reply.error.code === -32601)
      return historyComplete(op, { items: [], openItems: [] });
    const steerExpectedTurn = text2(state.expectedTurnId) ?? (op.kind === "submitTurn" ? op.activeTurnId : void 0);
    if (op.kind === "submitTurn" && state.stage === "turn/steer" && steerExpectedTurn && steerRefused(reply.error, steerExpectedTurn))
      return continuation(request("turn/start", turnParams(ctx, op)), true);
    if (op.kind === "resumeThread" && state.stage === "thread/resume" && !state.unarchived && archivedResume(reply.error.message))
      return continuation(request("thread/unarchive", { threadId: op.threadId }, { stage: "unarchive", ...state.windowsSandbox === "mxc" ? { windowsSandbox: "mxc" } : {} }));
    if (op.kind === "submitTurn" && isReviewTurn(reply.error))
      return refused("Codex is reviewing code and cannot take a message until the review ends. Send it again then, or stop the review.", true);
    return refused(reply.error.message, op.kind === "submitTurn" && state.stage === "turn/steer" && !!steerExpectedTurn && steerRefused(reply.error, steerExpectedTurn));
  }
  const value = object2(reply.value);
  if (op.kind === "openThread" || op.kind === "resumeThread") {
    if (state.stage === "windowsSandboxConfig") {
      codexValidateCliTrust(ctx, value);
      const needsSplitRoots = codexNeedsSplitWindowsRoots(ctx);
      const maySelectBackend = !ctx.restrictedCli || needsSplitRoots;
      return continuation(maySelectBackend && codexNeedsWindowsSandboxSelection(value, needsSplitRoots) ? request("configRequirements/read", null, { stage: "windowsSandboxRequirements" }) : threadPlan(ctx, op));
    }
    if (state.stage === "windowsSandboxRequirements") return continuation(threadPlan(ctx, op, codexWindowsSandboxOverride(value)));
  }
  switch (op.kind) {
    case "initialize":
      if (state.stage === "initialize") return continuation({ action: { kind: "notification", notification: { method: "initialized", params: {} } }, state: json({ stage: "initializedNotification", binaryVersion: runtimeBinaryVersion(value.userAgent) }) });
      if (state.stage === "initializedNotification") return continuation(request("account/read", { refreshToken: false }, { ...state, stage: "initializeAccount" }));
      if (state.stage === "initializeAccount") {
        const auth = accountAuth(value);
        if (auth.billingMode === "subscription") return continuation(request("account/rateLimits/read", { excludeResetCreditDetails: true }, { ...state, stage: "initializeLimits", auth }));
        return { kind: "complete", result: initializedResult(state), events: [auth] };
      }
      return { kind: "complete", result: initializedResult(state), events: [state.auth, ...rateLimitEvents(value.rateLimits, value.rateLimitResetCredits, value.rateLimitsByLimitId)] };
    case "openThread": {
      const threadId = userThread(value);
      if (!threadId) return refused("New thread identity unverified");
      if (op.settings.mode === "workspace-write" && !codexWorkspaceWriteConfirmed(value)) return refused("Provider did not confirm the requested workspace-write sandbox");
      if (!codexWritableRootsConfirmed(op.settings, value)) return refused("Provider did not confirm the exact read-only writable roots");
      const settings = codexEffectiveSettings(op.settings, value);
      const events = codexAccessNotice(threadId, op.settings, settings);
      return { kind: "complete", result: { kind: "threadLoaded", threadId, settings }, ...events.length ? { events } : {} };
    }
    case "resumeThread": {
      if (state.stage === "unarchive") return continuation(threadPlan(ctx, op, state.windowsSandbox === "mxc" ? "mxc" : void 0, true));
      if (!userThread(value, op.threadId)) return refused("Resumed thread identity unverified");
      if (state.stage !== "verify" && op.settings.mode === "workspace-write" && !codexWorkspaceWriteConfirmed(value)) return refused("Provider did not confirm the requested workspace-write sandbox");
      if (state.stage !== "verify" && !codexWritableRootsConfirmed(op.settings, value)) return refused("Provider did not confirm the exact read-only writable roots");
      if (state.stage !== "verify") return continuation(request("thread/read", { threadId: op.threadId, includeTurns: false }, { stage: "verify", settings: codexEffectiveSettings(op.settings, value) }));
      const idle = threadStatus(object2(value.thread).status)?.state === "idle";
      const settings = state.settings;
      const events = [
        ...codexAccessNotice(op.threadId, op.settings, settings),
        ...idle ? [{ kind: "turnState", threadId: op.threadId, state: "idle", ...ctx.activeTurnId ? { turnId: ctx.activeTurnId } : {} }] : []
      ];
      return { kind: "complete", result: { kind: "threadLoaded", threadId: op.threadId, settings }, ...events.length ? { events } : {} };
    }
    case "readHistory":
      return historyResponse(op, state, value);
    case "submitTurn": {
      const turnId = text2(object2(value.turn).id) ?? text2(value.turnId);
      return { kind: "complete", result: { kind: "turnAccepted", threadId: op.threadId, sendId: op.sendId, ...turnId ? { turnId } : {} } };
    }
    case "interrupt": {
      const turns = list(state.remaining).map(object2);
      if (turns.length) {
        const nextTurn = {
          threadId: String(turns[0].threadId),
          turnId: String(turns[0].turnId),
          ...text2(turns[0].controlTurnId) ? { controlTurnId: text2(turns[0].controlTurnId) } : {}
        };
        return continuation(interruptRequest(nextTurn, turns.slice(1)));
      }
      return { kind: "complete", result: { kind: "done" } };
    }
    case "forkThread": {
      if (state.stage !== "thread/fork") return refused("Fork did not reach its provider boundary");
      const threadId = userThread(reply.value);
      if (!threadId || threadId === op.sourceThreadId || state.sourceThreadId !== op.sourceThreadId || state.turnId !== op.turnId) return refused("Forked thread identity unverified");
      return { kind: "complete", result: { kind: "threadForked", sourceThreadId: op.sourceThreadId, threadId, turnId: op.turnId } };
    }
    case "control": {
      if (op.action === "serviceTiers") {
        if (state.stage === "serviceTiers") {
          const models = [...list(state.models), ...list(value.data)];
          const cursors = list(state.cursors);
          const cursor = text2(value.nextCursor);
          if (models.length > 1e3 || cursor && (cursors.includes(cursor) || cursors.length >= 10)) return refused("Invalid model catalogue pagination");
          if (cursor) return continuation(request("model/list", { includeHidden: true, limit: 100, cursor }, { stage: "serviceTiers", models, cursors: [...cursors, cursor] }));
          return continuation(request("configRequirements/read", {}, { stage: "tierRequirements", models }));
        }
        const modelInfo = retiredModel(state.models, ctx.settings.model);
        const settings = { serviceTierAvailability: modelServiceTiers(state.models, value), ...modelInfo ? { modelInfo } : {} };
        return { kind: "complete", result: modelsResult(state.models), events: [{ kind: "controlsConfirmed", threadId: op.threadId ?? ctx.threadId, settings }] };
      }
      if (op.action === "review") {
        const threadId = op.threadId ?? ctx.threadId, turnId = text2(object2(value.turn).id);
        return { kind: "complete", result: { kind: "done" }, ...turnId ? { events: [{ kind: "turnState", threadId, turnId, state: "working" }] } : {} };
      }
      if (op.action === "mcp") {
        const thread = op.threadId ?? ctx.threadId;
        if (state.stage === "mcpReload") return { kind: "complete", result: { kind: "done" } };
        const next = mcpNextCall(thread, state, value);
        return next ? continuation(request(next.method, next.params, next.stage)) : { kind: "complete", result: mcpResult(ctx, thread, state, value) };
      }
      if (op.action === "commands")
        return { kind: "complete", result: { kind: "done" }, events: [{ kind: "controlsConfirmed", threadId: op.threadId ?? ctx.threadId, settings: { commands: [REVIEW_COMMAND, ...skillCommands(value)] } }] };
      if (op.action === "readResetCredits") {
        if (!resetCredits(value.rateLimitResetCredits)) return refused("Reset credit allowance was not reported");
        return { kind: "complete", result: { kind: "done" }, events: rateLimitEvents(value.rateLimits, value.rateLimitResetCredits, value.rateLimitsByLimitId) };
      }
      if (op.action === "redeemResetCredit") {
        if (state.stage === "refreshResetCredits") return { kind: "complete", result: { kind: "resetCreditConsumed", outcome: "reset" }, events: rateLimitEvents(value.rateLimits, value.rateLimitResetCredits, value.rateLimitsByLimitId) };
        const outcome2 = resetOutcome(value);
        if (!outcome2) return refused("Unknown reset credit outcome");
        if (outcome2 === "reset") return continuation(request("account/rateLimits/read", { excludeResetCreditDetails: false }, { stage: "refreshResetCredits" }));
        return { kind: "complete", result: { kind: "resetCreditConsumed", outcome: outcome2 } };
      }
      if (op.action === "login") return loginResponse(state, value);
      if (op.action === "threadHistory" && state.stage === "thread/revert") return { kind: "complete", result: { kind: "done" } };
      if (state.stage === "auth") return { kind: "complete", result: { kind: "done" }, events: [accountAuth(value)] };
      const awaitingTier = state.stage === "thread/settings/update" && object2(state.settings).serviceTier !== void 0;
      return { kind: "complete", result: { kind: "done" }, ...state.stage === "thread/settings/update" && !awaitingTier ? { events: [{ kind: "controlsConfirmed", threadId: op.threadId ?? ctx.threadId, settings: codexEffectiveSettings(state.settings, value) }] } : {} };
    }
    case "answer":
    case "answerQuestion":
      return { kind: "complete", result: { kind: "done" } };
  }
}
function historyResponse(op, state, value) {
  if (state.stage === "goal") {
    const objective = text2(object2(sanitizeHistory(object2(value.goal))).objective);
    if (objective) state.items = [...list(state.items), { id: "thread:goal", seq: Number(state.seq) + 1, type: "custom", content: "", sessionIntent: goalIntent(value.goal) ?? { goal: objective } }];
    return historyComplete(op, state);
  }
  if (!Array.isArray(value.data)) return refused("Missing history page data");
  if (state.stage === "turns") {
    const source = list(value.data).map(object2);
    if (source.length > 8 || source.some((turn2) => typeof turn2.id !== "string" || !turn2.id || turn2.id.length > 4096)) return refused("Invalid history turn page");
    const turns2 = (op.order === "desc" ? [...source].reverse() : source).map((turn2) => ({
      id: turn2.id,
      status: turn2.status === "inProgress" ? "inProgress" : turn2.status === "interrupted" ? "interrupted" : "completed",
      startedAt: typeof turn2.startedAt === "number" && Number.isFinite(turn2.startedAt) ? turn2.startedAt : null
    }));
    const next2 = text2(value.nextCursor);
    if (next2 && (next2.length > 4096 || next2 === op.cursor)) return refused("Repeated history cursor");
    const collected2 = { ...state, turns: turns2, nextCursor: next2, index: 0, stage: "items" };
    if (!turns2.length) return historyGoal(op, collected2);
    return historyItems(op, collected2);
  }
  if (state.stage !== "items") return refused("Invalid history state");
  const turns = list(state.turns).map(object2);
  const turn = turns[Number(state.index)];
  if (!turn || !text2(turn.id)) return refused("Missing history turn id");
  const mapped = collectHistoryItems(op, { ...state, items: [], openItems: [], questions: [] }, turn, value.data);
  if (mapped.offset != null) return streamHistory(op, historyItems(op, mapped, text2(state.cursor)), mapped);
  const next = text2(value.nextCursor);
  if (next && (next.length > 4096 || next === state.cursor)) return refused("Repeated history cursor");
  const collected = { ...mapped };
  if (next) return streamHistory(op, historyItems(op, { ...collected, cursor: next }, next), collected);
  if (turn.status === "interrupted") {
    const seq = Number(collected.seq) + 1;
    collected.seq = seq;
    collected.items = [...list(collected.items), interruptedTurnRow(String(turn.id), seq)];
  }
  const index = Number(state.index) + 1;
  if (index < turns.length) return streamHistory(op, historyItems(op, { ...collected, index, cursor: null }), collected);
  return historyGoal(op, collected);
}
function collectHistoryItems(op, state, turn, entries) {
  const items = list(state.items);
  const openItems = list(state.openItems);
  let seq = Number(state.seq);
  let questions = list(state.questions);
  let storeShellWarned = state.storeShellWarned === true;
  let bytes2 = serializedBytes({ items, openItems, questions });
  for (let index = Number(state.offset ?? 0); index < entries.length; index++) {
    const record7 = object2(entries[index]);
    const rawItem = historyItem(record7.item ?? record7);
    const nextQuestions = reconcileHistoryQuestions(op.threadId, rawItem, questions);
    const timestamp2 = record7.startedAtMs ?? record7.completedAtMs;
    const following = object2(entries[index + 1]);
    const rows2 = projectHistoryItem(rawItem, seq + 1, String(turn.id), timestamp2, op.threadId, saidStart(object2(following.item ?? following)));
    const storeWarning = !storeShellWarned ? windowsStoreShellWarningRow(rawItem, op.threadId, seq + 1 + rows2.length) : void 0;
    if (storeWarning) {
      storeWarning.toolFlowId = String(turn.id);
      if (typeof timestamp2 === "number" && Number.isFinite(timestamp2)) storeWarning.timestamp = new Date(timestamp2).toISOString();
      rows2.push(storeWarning);
    }
    const active = turn.status === "inProgress" && turn.startedAt != null && record7.completedAtMs == null && !["completed", "failed", "interrupted", "declined"].includes(String(object2(rawItem).status));
    const opened = active ? rows2.map((item) => ({ turnId: String(turn.id), item })) : [];
    const rowBytes = serializedBytes(rows2) + serializedBytes(opened) + serializedBytes(nextQuestions);
    if (bytes2 + rowBytes > HISTORY_CHUNK_BYTES && items.length) return { ...state, items, openItems, seq, questions, storeShellWarned, offset: index };
    bytes2 += rowBytes;
    if (storeWarning) storeShellWarned = true;
    questions = nextQuestions;
    seq += rows2.length;
    items.push(...rows2);
    openItems.push(...opened);
  }
  return { ...state, items, openItems, seq, questions, storeShellWarned, offset: null };
}
function historyItems(op, state, cursor) {
  const turn = object2(list(state.turns)[Number(state.index)]);
  if (!text2(turn.id)) return refused("Missing history turn id");
  return continuation(request("thread/items/list", { threadId: op.threadId, turnId: turn.id, sortDirection: "asc", limit: Number(state.historyItemLimit ?? 100), cursor }, { ...state, historyItemLimit: Number(state.historyItemLimit ?? 100), cursor: cursor ?? null }));
}
function historyGoal(op, state) {
  if (text2(state.nextCursor)) return historyComplete(op, state);
  return streamHistory(op, continuation(request("thread/goal/get", { threadId: op.threadId }, { ...state, stage: "goal" })), state);
}
function historyComplete(op, state) {
  return { kind: "complete", result: {
    kind: "historyPage",
    threadId: op.threadId,
    items: list(state.items),
    openItems: list(state.openItems),
    ...text2(state.nextCursor) ? { nextCursor: String(state.nextCursor) } : {},
    ...list(state.questions).length ? { questions: list(state.questions) } : {},
    ...op.order ? { order: op.order } : {}
  } };
}
function streamHistory(op, step, state) {
  if (step.kind !== "continue") return step;
  const { items, openItems, questions, ...cursor } = object2(step.plan.state);
  const complete = historyComplete(op, { ...state, nextCursor: void 0 });
  if (complete.kind !== "complete" || complete.result.kind !== "historyPage") return step;
  return { ...step, plan: { ...step.plan, state: json(cursor) }, history: complete.result };
}

// plugins/provider-shared/accessError.ts
function object3(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
var authExpiry = ["token_expired", "refresh_token_expired", "auth_expired", "auth_expiry"];
var authentication = [
  "401",
  "403",
  "authentication_error",
  "auth",
  "unauthorized",
  "permission_error",
  "permission_denied",
  "forbidden",
  "subscription_disabled",
  "organization_disabled",
  "oauth_refresh_failed",
  "token_revoked",
  "refresh_token_reused",
  "refresh_token_invalidated",
  "logged_out",
  "signed_out",
  "unauthenticated",
  "authError"
];
var usage2 = ["usageLimitExceeded", "usage_limit", "sessionBudgetExceeded"];
var rate = ["429", "rate_limit", "rate_limit_error", "rateLimitExceeded"];
var server2 = ["overloaded", "overloaded_error", "serverOverloaded", "server_overloaded", "internalServerError", "internal_server_error"];
function statusCode2(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}
function classifyAccessError(error, record7) {
  const detail = object3(error);
  const info = detail?.codexErrorInfo;
  const infoObject = object3(info);
  const fields = [
    typeof error === "string" ? error : null,
    detail?.type,
    detail?.code,
    detail?.status,
    detail?.statusCode,
    detail?.status_code,
    detail?.httpStatusCode,
    typeof info === "string" ? info : null,
    ...Object.keys(infoObject ?? {}),
    ...Object.values(infoObject ?? {}).map((value) => object3(value)?.httpStatusCode),
    record7.status,
    record7.statusCode,
    record7.status_code,
    record7.apiErrorStatus,
    record7.apiErrorCode
  ];
  const named = (codes) => fields.some((value) => typeof value === "string" && codes.includes(value));
  const prefixed = (prefix) => fields.some((value) => typeof value === "string" && value.startsWith(prefix));
  const status = (match) => fields.some((value) => {
    const code = statusCode2(value);
    return code != null && match(code);
  });
  if (named(["billing_error"])) return "billing";
  if (named(authExpiry)) return "auth_expiry";
  if (named(["authError"]) || prefixed("oauth_") || prefixed("authentication_") || status((code) => code === 401 || code === 403) || named(authentication)) return "authentication";
  if (named(usage2)) return "usage_limit";
  if (status((code) => code === 429) || named(rate)) return "rate_limit";
  if (status((code) => code >= 500 && code <= 599) || named(server2)) return "server_overloaded";
  return "other";
}
function readRetry(value) {
  if (!value) return null;
  for (const key of ["retryAfter", "retry_after", "retryAfterSeconds", "retry_after_secs", "retryAfterSecs"]) {
    const field2 = value[key];
    if (typeof field2 === "number" && Number.isInteger(field2) && field2 >= 0) return field2;
    if (typeof field2 === "string" && /^\d+$/.test(field2)) return Number(field2);
  }
  return null;
}
function retryAfterSecs(error, record7) {
  return readRetry(object3(error)) ?? readRetry(record7);
}
function observationTurnId(record7) {
  for (const key of ["uuid", "turn_id", "turnId", "requestId"]) {
    const value = record7[key];
    if (typeof value === "string" && value) return value;
  }
  const payload = object3(record7.payload);
  if (!payload) return null;
  for (const key of ["turn_id", "turnId", "uuid", "requestId"]) {
    const value = payload[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}
function observationRetrying(error, record7) {
  return record7.willRetry === true || object3(error)?.willRetry === true;
}
function observationExtras(error, record7) {
  const extras = {};
  const retry = retryAfterSecs(error, record7);
  if (retry != null) extras.retry_after_secs = retry;
  const turn = observationTurnId(record7);
  if (turn) extras.turn_id = turn;
  if (observationRetrying(error, record7)) extras.retrying = true;
  return extras;
}

// plugins/provider-codex/src/signals.ts
function parseSessionObservations(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record7 = value;
  if (record7.type !== "event_msg" || !record7.payload || typeof record7.payload !== "object" || Array.isArray(record7.payload)) return null;
  const payload = record7.payload;
  if (payload.type === "error" || payload.type === "task_complete" && outputLimit(payload)) {
    const error = payload.error ?? payload;
    return {
      api_error: classifyAccessError(error, payload),
      permission_mode: null,
      clears_api_error: false,
      ...observationExtras(error, record7),
      retry_error: runtimeError(error, payload.willRetry === true).metadata
    };
  }
  if (payload.type === "task_complete") return { api_error: null, permission_mode: null, clears_api_error: true, retry_succeeded: true };
  return null;
}

// plugins/provider-shared/updatePrompt.ts
function updatePromptSafeChoice(prompt) {
  if (prompt.options.length < 2 || !prompt.options.some(([label2]) => /\bupdate\b/i.test(label2))) {
    return null;
  }
  const safe = prompt.options.filter(([label2]) => /\b(skip|later|postpone)\b/i.test(label2));
  const bare = safe.filter(([label2]) => /^\s*(skip|later|postpone)\s*$/i.test(label2));
  const chosen = safe.length === 1 ? safe : bare;
  if (chosen.length !== 1) return null;
  const [label, value] = chosen[0];
  if (!value || /\bupdate\b/i.test(label)) return null;
  if (prompt.options.filter(([, candidate]) => candidate === value).length !== 1) return null;
  return value;
}

// plugins/provider-codex/src/trust-carryover.ts
function normalizedPath(value) {
  const isWindowsPath = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.startsWith("//");
  return isWindowsPath ? value.replace(/\//g, "\\").toLowerCase() : value;
}
function isCodeTermProvisionedWorkspacePath(value) {
  const parts = normalizedPath(value).split(/[\\/]+/).filter(Boolean);
  return parts.some(
    (part2, index) => /^\.codeterm(?:-dev(?:-[a-z0-9-]+)?)?$/.test(part2) && parts[index + 1] === "provisioned-workspaces"
  );
}
function parseString(value) {
  const quote = value[0];
  if (quote !== "'" && quote !== '"') return null;
  for (let i = 1; i < value.length; i++) {
    if (quote === '"' && value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] !== quote) continue;
    const raw = value.slice(0, i + 1);
    try {
      return { value: quote === '"' ? JSON.parse(raw) : raw.slice(1, -1), next: i + 1 };
    } catch {
      return null;
    }
  }
  return null;
}
function parseDottedKey(value) {
  const parts = [];
  let index = 0;
  while (index < value.length) {
    while (/\s/.test(value[index] || "")) index++;
    if (index >= value.length) break;
    let part2;
    if (value[index] === "'" || value[index] === '"') {
      const parsed = parseString(value.slice(index));
      if (!parsed) return null;
      part2 = parsed.value;
      index += parsed.next;
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(value.slice(index));
      if (!match) return null;
      part2 = match[0];
      index += part2.length;
    }
    parts.push(part2);
    while (/\s/.test(value[index] || "")) index++;
    if (index === value.length) return parts;
    if (value[index] !== ".") return null;
    index++;
  }
  return parts.length ? parts : null;
}
function withoutComment(value) {
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote === '"' && char === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "#") return value.slice(0, i);
  }
  return value;
}
function headerParts(line) {
  const value = withoutComment(line).trim();
  if (!value.startsWith("[") || !value.endsWith("]") || value.startsWith("[[")) return null;
  return parseDottedKey(value.slice(1, -1));
}
function assignmentParts(line) {
  const value = withoutComment(line);
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote === '"' && char === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "=") {
      const key = parseDottedKey(value.slice(0, i));
      return key ? { key, value: value.slice(i + 1).trim() } : null;
    }
  }
  return null;
}
function parseTrustValue(value) {
  const parsed = parseString(value.trim());
  if (!parsed || parsed.next !== value.trim().length) return null;
  return parsed.value === "trusted" ? parsed.value : null;
}
function projectTablePath(parts) {
  return parts?.length === 2 && parts[0] === "projects" ? parts[1] : null;
}
function collectProfileEntries(profile) {
  const lines2 = profile.split(/\r?\n/);
  const entries = /* @__PURE__ */ new Map();
  const seenProjectPaths = /* @__PURE__ */ new Set();
  let activePath = null;
  let activeHeader = "";
  let trust = null;
  let trustSeen = false;
  const flush = () => {
    if (activePath === null || !trust) return true;
    const key = normalizedPath(activePath);
    if (entries.has(key)) return false;
    if (!isCodeTermProvisionedWorkspacePath(activePath)) {
      entries.set(key, { path: activePath, header: activeHeader, assignment: trust.line });
    }
    return true;
  };
  for (const line of lines2) {
    const parts = headerParts(line);
    if (parts) {
      if (!flush()) return null;
      activePath = projectTablePath(parts);
      activeHeader = activePath === null ? "" : withoutComment(line).trim();
      if (activePath !== null) {
        const key = normalizedPath(activePath);
        if (seenProjectPaths.has(key)) return null;
        seenProjectPaths.add(key);
      }
      trust = null;
      trustSeen = false;
      continue;
    }
    const malformedHeader = withoutComment(line).trim();
    if (malformedHeader.startsWith("[")) {
      if (/^\[\[\s*projects(?:\s*\.|\s*\])/.test(malformedHeader) || /^\[\s*projects(?:\s*\.|\s*\])/.test(malformedHeader)) return null;
      if (!flush()) return null;
      activePath = null;
      activeHeader = "";
      trust = null;
      trustSeen = false;
      continue;
    }
    if (activePath === null) continue;
    const assignment = assignmentParts(line);
    if (!assignment || assignment.key.length !== 1 || assignment.key[0] !== "trust_level") continue;
    if (trustSeen) return null;
    trustSeen = true;
    const parsed = parseTrustValue(assignment.value);
    if (parsed) trust = { line: line.replace(/\r$/, "") };
  }
  return flush() ? [...entries.values()] : null;
}
function projectTrustForPath(config, path) {
  const target = normalizedPath(path);
  let activePath = null;
  let trust = null;
  let trustSeen = false;
  let result = "missing";
  let found = false;
  const flush = () => {
    if (activePath === null || normalizedPath(activePath) !== target) return true;
    if (found) return false;
    found = true;
    result = trust ?? "missing";
    return true;
  };
  for (const line of config.split(/\r?\n/)) {
    const parts = headerParts(line);
    if (parts) {
      if (!flush()) return "unknown";
      activePath = projectTablePath(parts);
      trust = null;
      trustSeen = false;
      continue;
    }
    const header = withoutComment(line).trim();
    if (header.startsWith("[")) {
      if (/^\[\[\s*projects(?:\s*\.|\s*\])/.test(header) || /^\[\s*projects(?:\s*\.|\s*\])/.test(header)) return "unknown";
      if (!flush()) return "unknown";
      activePath = null;
      trust = null;
      trustSeen = false;
      continue;
    }
    if (activePath === null) continue;
    const assignment = assignmentParts(line);
    if (!assignment || assignment.key.length !== 1 || assignment.key[0] !== "trust_level") continue;
    if (trustSeen) return "unknown";
    trustSeen = true;
    const parsed = parseString(assignment.value.trim());
    if (!parsed || parsed.next !== assignment.value.trim().length) return "unknown";
    if (parsed.value !== "trusted" && parsed.value !== "untrusted") return "unknown";
    trust = parsed.value;
  }
  return flush() ? result : "unknown";
}
function hasTrustedProjectEntries(profile) {
  const entries = collectProfileEntries(profile);
  return entries !== null && entries.length > 0;
}
function inlineTableKeys(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const body = trimmed.slice(1, -1);
  const keys = [];
  let start = 0;
  let quote = "";
  let depth = 0;
  const add = (segment) => {
    if (!segment.trim()) return true;
    const assignment = assignmentParts(segment);
    if (!assignment || !assignment.key.length) return false;
    keys.push(assignment.key[0]);
    return true;
  };
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (quote === '"' && char === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    else if (char === "," && depth === 0) {
      if (!add(body.slice(start, i))) return null;
      start = i + 1;
    }
  }
  if (!add(body.slice(start))) return null;
  return keys;
}
function collectExistingPaths(config) {
  const lines2 = config.split(/\r?\n/);
  const paths = /* @__PURE__ */ new Set();
  const directTables = /* @__PURE__ */ new Set();
  const nestedTables = /* @__PURE__ */ new Set();
  const projectHeaders = /* @__PURE__ */ new Set();
  const parentKeys = /* @__PURE__ */ new Set();
  let currentTable = [];
  let rootInline = null;
  let projectsTableSeen = false;
  let invalid3 = false;
  for (const line of lines2) {
    const parts = headerParts(line);
    if (parts) {
      currentTable = parts;
      if (parts[0] === "projects") {
        if (rootInline) invalid3 = true;
        if (parts.length === 1) {
          if (projectsTableSeen) invalid3 = true;
          projectsTableSeen = true;
        } else {
          const key = normalizedPath(parts[1]);
          const headerKey = JSON.stringify([key, ...parts.slice(2)]);
          if (projectHeaders.has(headerKey)) invalid3 = true;
          projectHeaders.add(headerKey);
          paths.add(key);
          if (parts.length === 2) {
            if (directTables.has(key) || parentKeys.has(key)) invalid3 = true;
            directTables.add(key);
          } else {
            nestedTables.add(key);
          }
        }
      }
      continue;
    }
    const relevantHeader = withoutComment(line).trim();
    if (relevantHeader.startsWith("[")) {
      if (/^\[\[\s*projects(?:\s*\.|\s*\])/.test(relevantHeader) || /^\[\s*projects(?:\s*\.|\s*\])/.test(relevantHeader)) invalid3 = true;
      currentTable = [];
      continue;
    }
    const assignment = assignmentParts(line);
    if (!assignment) {
      if (currentTable.length === 1 && currentTable[0] === "projects" && relevantHeader.length > 0 && !relevantHeader.startsWith("#")) invalid3 = true;
      if (currentTable.length === 0 && /^projects\s*=/.test(relevantHeader)) invalid3 = true;
      continue;
    }
    if (currentTable.length === 0 && assignment.key[0] === "projects") {
      if (assignment.key.length === 1) {
        const keys = inlineTableKeys(assignment.value);
        if (!keys || rootInline) {
          invalid3 = true;
          continue;
        }
        rootInline = /* @__PURE__ */ new Set();
        for (const key of keys) {
          const normalized = normalizedPath(key);
          if (rootInline.has(normalized)) invalid3 = true;
          rootInline.add(normalized);
          paths.add(normalized);
        }
      } else {
        const key = normalizedPath(assignment.key[1]);
        if (parentKeys.has(key) || directTables.has(key)) invalid3 = true;
        parentKeys.add(key);
        paths.add(key);
      }
      continue;
    }
    if (currentTable.length === 1 && currentTable[0] === "projects") {
      const key = normalizedPath(assignment.key[0]);
      if (parentKeys.has(key) || directTables.has(key)) invalid3 = true;
      parentKeys.add(key);
      paths.add(key);
    }
  }
  for (const key of parentKeys) {
    if (nestedTables.has(key)) invalid3 = true;
  }
  if (rootInline && (projectsTableSeen || directTables.size > 0 || nestedTables.size > 0 || parentKeys.size > 0)) invalid3 = true;
  return { paths, rootInline, invalid: invalid3 };
}
function mergeTrustedProjectEntries(profile, config) {
  const entries = collectProfileEntries(profile);
  if (!entries) return null;
  if (entries.length === 0) return config;
  const existing = collectExistingPaths(config);
  if (existing.invalid) return null;
  const missing = entries.filter((entry) => {
    const key = normalizedPath(entry.path);
    return !existing.paths.has(key) && !existing.rootInline?.has(key);
  });
  if (existing.rootInline && missing.length) return null;
  if (missing.length === 0) return config;
  const newlineSource = config || profile;
  const newline = newlineSource.includes("\r\n") ? "\r\n" : "\n";
  const separator = !config ? "" : config.endsWith(newline + newline) ? "" : config.endsWith(newline) ? newline : newline + newline;
  const appended = missing.flatMap((entry) => [entry.header, entry.assignment]).join(newline) + newline;
  return config + separator + appended;
}
function* carryCodexProjectTrust(host2, profilePath2, configPath) {
  const lockId = yield* host2.io.fs.lockFile(configPath + ".project-trust.lock");
  if (lockId === null) {
    host2.log?.("warn", "Codex project trust carry-over skipped because the shared config lock is busy");
    return false;
  }
  try {
    if ((yield* host2.io.fs.isSymlink(configPath)) !== false) {
      host2.log?.("warn", "Codex project trust carry-over skipped because the shared config path could not be safely replaced");
      return false;
    }
    const profile = yield* host2.io.fs.readFile(profilePath2);
    if (profile === null) return false;
    const configExists = yield* host2.io.fs.fileExists(configPath);
    const config = configExists ? yield* host2.io.fs.readFile(configPath) : "";
    if (config === null) return false;
    const merged = mergeTrustedProjectEntries(profile, config);
    if (merged === null) {
      host2.log?.("warn", "Codex project trust carry-over skipped because the TOML structure is ambiguous");
      return false;
    }
    if (merged === config) return true;
    const currentExists = yield* host2.io.fs.fileExists(configPath);
    const current = currentExists ? yield* host2.io.fs.readFile(configPath) : "";
    if (current === null || currentExists !== configExists || current !== config) {
      host2.log?.("warn", "Codex project trust carry-over skipped after a concurrent config change");
      return false;
    }
    if ((yield* host2.io.fs.isSymlink(configPath)) !== false) {
      host2.log?.("warn", "Codex project trust carry-over skipped because the shared config path could not be safely replaced");
      return false;
    }
    if (!(yield* host2.io.fs.writeFileAtomic(configPath, merged))) {
      host2.log?.("warn", "Codex project trust carry-over could not atomically update the shared config");
      return false;
    }
    return true;
  } finally {
    yield* host2.io.fs.unlockFile(lockId);
  }
}

// plugins/provider-codex/src/profile-sweep.ts
var CODEX_PROFILE_NAME_RE = /^codeterm-([A-Za-z0-9_-]+?)(?:-(?:preserved(?:-\d+-\d+)?|retry-\d+-\d+))?\.config\.toml$/;
var INSTANCE_MARKER_RE = /^# codeterm-instance: ([A-Za-z0-9_-]+)$/;
var LEGACY_PROFILE_NAME_RE = /^codeterm-([a-f0-9]{8})(?:-(?:preserved(?:-\d+-\d+)?|retry-\d+-\d+))?\.config\.toml$/;
function classifyCodexProfile(name, contents, liveTabIds, instanceId, goneInstanceIds) {
  const tabId = codexProfileTabId(name);
  if (tabId === null) return null;
  const owner = codexProfileInstanceId(contents);
  if (owner === instanceId) return liveTabIds.has(tabId) ? null : "dead";
  if (owner !== null) return goneInstanceIds.has(owner) ? "dead" : null;
  if (contents.includes("# codeterm-instance:")) return null;
  const legacyTabId = LEGACY_PROFILE_NAME_RE.exec(name)?.[1];
  return legacyTabId && !liveTabIds.has(legacyTabId) ? "legacy" : null;
}
function codexConfigPath(host2, home) {
  const separator = host2.platform() === "windows" ? "\\" : "/";
  return `${home}${separator}.codex${separator}config.toml`;
}
function* isCodexDirectoryTrusted(host2, path) {
  return (yield* codexDirectoryTrustState(host2, path)) === "trusted";
}
function* codexDirectoryTrustState(host2, cwd, _skipPermissions = false) {
  const home = host2.homeDir();
  if (!home || !isAbsolutePath(host2, cwd)) return "unknown";
  const configPath = codexConfigPath(host2, home);
  const configSymlink = yield* host2.io.fs.isSymlink(configPath);
  if (configSymlink !== false) return "unknown";
  const configExists = yield* host2.io.fs.fileExists(configPath);
  const config = configExists ? yield* host2.io.fs.readFile(configPath) : "";
  if (config === null) return "unknown";
  const markers = projectRootMarkers(config);
  if (!markers) return "unknown";
  const roots = yield* codexTrustRoots(host2, cwd, markers);
  if (!roots) return "unknown";
  for (const root of roots) {
    const trust = projectTrustForPath(config, root);
    if (trust === "trusted") return "trusted";
    if (trust === "untrusted") return "untrusted";
    if (trust === "unknown") return "unknown";
  }
  return "untrusted";
}
function isAbsolutePath(host2, path) {
  return host2.platform() === "windows" ? /^[A-Za-z]:[\\/]/.test(path) || /^\\\\/.test(path) : path.startsWith("/");
}
function projectRootMarkers(config) {
  const lines2 = config.split(/\r?\n/);
  const assignments = lines2.filter((line) => /^\s*project_root_markers\s*=/.test(line));
  if (assignments.length === 0) return [".git"];
  if (assignments.length !== 1) return null;
  const value = assignments[0].slice(assignments[0].indexOf("=") + 1).trim();
  if (!value.startsWith("[") || !value.endsWith("]")) return null;
  const body = value.slice(1, -1).trim();
  if (!body) return [];
  const markers = [];
  let rest = body;
  while (rest) {
    const match = /^("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:,\s*|$)/.exec(rest);
    if (!match) return null;
    const parsed = match[1][0] === '"' ? (() => {
      try {
        return JSON.parse(match[1]);
      } catch {
        return null;
      }
    })() : match[1].slice(1, -1);
    if (parsed === null || parsed.length === 0) return null;
    markers.push(parsed);
    rest = rest.slice(match[0].length);
  }
  return markers;
}
function* codexTrustRoots(host2, cwd, markers) {
  const windows = host2.platform() === "windows";
  const normalizedCwd = normalizeAbsolutePath(cwd, windows);
  if (!normalizedCwd) return null;
  const projectRoot = markers.length === 0 ? normalizedCwd : yield* findRoot(host2, normalizedCwd, markers, windows);
  const gitRoot = yield* findRoot(host2, normalizedCwd, [".git"], windows);
  if (projectRoot === null || gitRoot === null) return null;
  const mainRepoRoot = gitRoot === void 0 ? void 0 : yield* worktreeMainRoot(host2, gitRoot, windows);
  return uniquePaths(
    [normalizedCwd, projectRoot, gitRoot, mainRepoRoot].filter((path) => path !== void 0),
    windows
  );
}
function* worktreeMainRoot(host2, gitRoot, windows) {
  const separator = windows ? "\\" : "/";
  const pointer = yield* host2.io.fs.readFile(`${gitRoot.replace(/[\\/]$/, "")}${separator}.git`);
  const gitdir = pointer?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
  if (!gitdir) return void 0;
  const absolute = isAbsolutePath(host2, gitdir) ? gitdir : `${gitRoot}${separator}${gitdir}`;
  const normalized = normalizeAbsolutePath(absolute, windows);
  const main = normalized?.match(/^(.*?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/i)?.[1];
  return main || void 0;
}
function* findRoot(host2, cwd, markers, windows) {
  const separator = windows ? "\\" : "/";
  let current = cwd;
  const root = windows ? current.slice(0, 3) : "/";
  while (current) {
    if ((yield* host2.io.fs.isSymlink(current)) !== false) return null;
    for (const markerName of markers) {
      const marker = `${current.replace(/[\\/]$/, "")}${separator}${markerName}`;
      const markerSymlink = yield* host2.io.fs.isSymlink(marker);
      if (markerSymlink === null || markerSymlink === true) return null;
      if (yield* host2.io.fs.fileExists(marker)) return current;
    }
    if (current === root) break;
    const parent = parentPath(current, windows);
    if (!parent || parent === current) break;
    current = parent;
  }
  return markers.length === 0 ? cwd : void 0;
}
function normalizeAbsolutePath(path, windows) {
  const value = windows ? path.replace(/\//g, "\\") : path;
  const prefix = windows ? /^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)/.exec(value)?.[0] : "/";
  if (!prefix) return null;
  const tail2 = value.slice(prefix.length);
  const parts = [];
  for (const part2 of tail2.split(/[\\/]+/)) {
    if (!part2 || part2 === ".") continue;
    if (part2 === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part2);
    }
  }
  const joined = `${prefix}${parts.join(windows ? "\\" : "/")}`;
  return joined;
}
function parentPath(path, windows) {
  const separator = windows ? "\\" : "/";
  const normalized = path.replace(/[\\/]$/, "");
  const index = normalized.lastIndexOf(separator);
  if (index < 0) return null;
  if (windows && index === 2) return normalized.slice(0, 3);
  if (!windows && index === 0) return "/";
  return normalized.slice(0, index);
}
function uniquePaths(paths, windows) {
  const seen = /* @__PURE__ */ new Set();
  return paths.filter((path) => {
    const key = windows ? path.toLowerCase() : path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function codexProfileTabId(fileName) {
  return CODEX_PROFILE_NAME_RE.exec(fileName)?.[1] ?? null;
}
function codexProfileInstanceId(contents) {
  const firstLine = contents.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0];
  return INSTANCE_MARKER_RE.exec(firstLine)?.[1] ?? null;
}
function profilePath(host2, name) {
  const home = host2.homeDir();
  const separator = host2.platform() === "windows" ? "\\" : "/";
  return home ? `${home}${separator}.codex${separator}${name}` : null;
}
function* profiles(host2) {
  const home = host2.homeDir();
  if (!home) return null;
  const separator = host2.platform() === "windows" ? "\\" : "/";
  const dir = `${home}${separator}.codex`;
  try {
    const entries = yield* host2.io.fs.readDir(dir);
    if (!Array.isArray(entries)) return null;
    return entries.filter((entry) => entry?.isFile).map((entry) => entry.name);
  } catch {
    return null;
  }
}
function* readProfile(host2, path) {
  try {
    if ((yield* host2.io.fs.isSymlink(path)) !== false) return null;
    return yield* host2.io.fs.readFile(path);
  } catch {
    return null;
  }
}
function* removeProfile(host2, path) {
  try {
    if ((yield* host2.io.fs.isSymlink(path)) !== false) return false;
    return yield* host2.io.fs.removeFile(path);
  } catch {
    return false;
  }
}
function* removeProfileAfterTrustCarry(host2, path, expected) {
  const home = host2.homeDir();
  if (!home) return false;
  const original = yield* readProfile(host2, path);
  if (original === null || original !== expected) return false;
  const configPath = codexConfigPath(host2, home);
  if (!(yield* carryCodexProjectTrust(host2, path, configPath))) return false;
  return (yield* readProfile(host2, path)) === original && (yield* removeProfile(host2, path));
}
function* carryCodexProjectTrustForTab(host2, tabId, instanceId) {
  const listing = yield* profiles(host2);
  const home = host2.homeDir();
  if (!listing || !home) return false;
  const configPath = codexConfigPath(host2, home);
  const suffix = tabId.replace(/[^A-Za-z0-9_-]/g, "-");
  const owned = yield* ioFilter(listing.filter((name) => codexProfileTabId(name) === suffix).map((name) => profilePath(host2, name)).filter((path) => path !== null), function* (path) {
    return codexProfileInstanceId((yield* readProfile(host2, path)) || "") === instanceId;
  });
  if (owned.length === 0) return false;
  let foundTrustedEntry = false;
  for (const path of owned) {
    const profile = yield* readProfile(host2, path);
    if (profile === null) return false;
    if (!hasTrustedProjectEntries(profile)) continue;
    foundTrustedEntry = true;
    if (!(yield* carryCodexProjectTrust(host2, path, configPath))) return false;
  }
  return foundTrustedEntry;
}
function* inspectCodexProfiles(host2, liveTabIds, instanceId, goneInstanceIds = []) {
  const listing = yield* profiles(host2);
  if (!listing) return { dead: [], legacy: [] };
  const live = new Set(liveTabIds);
  const gone = new Set(goneInstanceIds);
  const dead = [];
  const legacy = [];
  for (const name of listing) {
    const tabId = codexProfileTabId(name);
    if (tabId === null) continue;
    const path = profilePath(host2, name);
    if (!path) continue;
    const contents = yield* readProfile(host2, path);
    if (contents === null) continue;
    const classification = classifyCodexProfile(name, contents, live, instanceId, gone);
    if (classification === "dead") dead.push(name);
    else if (classification === "legacy") legacy.push(name);
  }
  return { dead, legacy };
}
function* sweepCodexProfiles(host2, liveTabIds, instanceId) {
  return yield* manageCodexProfiles(host2, liveTabIds, instanceId, true, false);
}
var MAX_SWEEP_REMOVALS = 200;
function* manageCodexProfiles(host2, liveTabIds, instanceId, confirm, includeLegacy, goneInstanceIds = []) {
  const candidates = yield* inspectCodexProfiles(host2, liveTabIds, instanceId, goneInstanceIds);
  const removed = [];
  if (!confirm) return { ...candidates, removed };
  const targets = [...candidates.dead, ...includeLegacy ? candidates.legacy : []];
  const live = new Set(liveTabIds);
  const gone = new Set(goneInstanceIds);
  for (const name of targets) {
    if (removed.length >= MAX_SWEEP_REMOVALS) break;
    const path = profilePath(host2, name);
    if (!path) continue;
    const contents = yield* readProfile(host2, path);
    if (contents === null) continue;
    const classification = classifyCodexProfile(name, contents, live, instanceId, gone);
    if ((classification === "dead" || includeLegacy && classification === "legacy") && (yield* removeProfileAfterTrustCarry(host2, path, contents))) removed.push(name);
  }
  return { ...candidates, removed };
}
function* releaseCodexProfile(host2, tabId, instanceId) {
  const suffix = tabId.replace(/[^A-Za-z0-9_-]/g, "-");
  const listing = yield* profiles(host2);
  if (!listing) return false;
  const ownedPaths = yield* ioFilter(listing.filter((name) => codexProfileTabId(name) === suffix).map((name) => profilePath(host2, name)).filter((path) => path !== null), function* (path) {
    return codexProfileInstanceId((yield* readProfile(host2, path)) || "") === instanceId;
  });
  if (ownedPaths.length === 0) return false;
  let released = true;
  for (const path of ownedPaths) {
    const contents = yield* readProfile(host2, path);
    if (contents === null || codexProfileInstanceId(contents) !== instanceId || !(yield* removeProfileAfterTrustCarry(host2, path, contents))) released = false;
  }
  return released;
}

// plugins/provider-codex/src/prompt.ts
var DOWN = "G1tC";
var UP = "G1tB";
var ENTER = "DQ==";
var MENU_OPTION_RE = /^[ \t]*([>❯▶➤›])?[ \t]*(\d+)[.)][ \t]+(.+?)[ \t]*$/;
function parseCodexPrompt(screen) {
  const choice = parseActiveTerminalChoice(screen);
  return choice ? {
    question: choice.question,
    options: choice.options.map((option) => [option.label, option.value])
  } : null;
}
function parseCodexFolderTrustPrompt(screen) {
  const trust = classifyCodexFolderTrustPrompt(screen);
  return trust?.kind === "active" ? trust.prompt : null;
}
function classifyCodexFolderTrustPrompt(screen) {
  const options = activeMenuOptions(screen);
  if (options.length !== 2) return null;
  if (!hasDirectoryContextLine(screen, options[0].line)) return null;
  const affirmativeIndex = options.findIndex((option) => /^(?:yes|trust|allow)\b/i.test(option.label));
  const negativeIndex = options.findIndex((option) => /^(?:no|quit|cancel|decline|deny)\b/i.test(option.label));
  if (affirmativeIndex < 0 || negativeIndex < 0) return null;
  const preamble = cleanPromptText(menuPreamble(screen, options[0].line));
  if (!hasDirectoryTrustContent(preamble)) return null;
  const questionEnd = preamble.indexOf("?");
  const explanation = questionEnd < 0 ? "" : preamble.slice(questionEnd + 1).trim();
  if (explanation.split(/\s+/).filter(Boolean).length < 8) return null;
  if (!hasConfirmFooter(screen, options[options.length - 1].line)) return null;
  const choice = parseActiveTerminalChoice(screen);
  if (!choice || choice.options.length !== 2 || choice.options.filter((option) => option.highlighted).length !== 1) {
    return { kind: "not_on_screen" };
  }
  return {
    kind: "active",
    affirmativeIndex,
    affirmativeSelected: choice.options[affirmativeIndex].highlighted,
    prompt: {
      question: preamble.slice(0, questionEnd + 1).trim(),
      options: choice.options.map((option) => [option.label, option.value]),
      multiSelect: false,
      submitAvailable: false
    }
  };
}
function hasConfirmFooter(screen, lastOptionLine) {
  const lines2 = normalizeLines(screen);
  let footerLine = -1;
  for (let i = lastOptionLine + 1; i < Math.min(lines2.length, lastOptionLine + 5); i++) {
    if (/\benter\b.{0,24}\b(?:confirm|continue|select)\b/i.test(lines2[i])) {
      footerLine = i;
      break;
    }
  }
  return footerLine >= 0 && lastMeaningfulLineIndex(lines2) === footerLine;
}
function hasDirectoryContextLine(screen, firstOptionLine) {
  const lines2 = normalizeLines(screen);
  const start = Math.max(0, firstOptionLine - 12);
  const context = lines2.slice(start, firstOptionLine).map((line) => line.trim()).filter(Boolean).join(" ");
  const questionEnds = [];
  const questionPattern = /\?/g;
  let questionMatch;
  while ((questionMatch = questionPattern.exec(context)) !== null) questionEnds.push(questionMatch.index);
  for (let i = questionEnds.length - 1; i >= 0; i--) {
    const questionEnd = questionEnds[i];
    const prefix = context.slice(0, questionEnd + 1);
    if (!/\b(folder|directory|workspace)\b/i.test(prefix)) continue;
    if (!/\b(trust|load(?:ed|ing)?)\b/i.test(prefix)) continue;
    if (prefix.split(/\s+/).some((token) => isAbsolutePathToken(token))) return true;
  }
  return false;
}
function hasDirectoryTrustContent(preamble) {
  const content = preamble.toLowerCase();
  if (/\b(?:bypass|disable|override|without restrictions)\b/.test(content)) return false;
  const questionEnd = content.indexOf("?");
  if (questionEnd < 0) return false;
  const question = content.slice(0, questionEnd);
  const explanation = content.slice(questionEnd + 1);
  return /\b(?:folder|directory|workspace)\b/.test(question) && /\b(?:trust(?:ed|ing)?|load(?:ed|ing)?)\b/.test(question) && /\b(?:guidance|rules|config(?:uration)?|settings|policy|policies|instructions|hooks)\b/.test(explanation);
}
function isAbsolutePathToken(token) {
  const path = token.replace(/[),;]+$/, "");
  return /^(?:[a-z]:[\\/]|\\\\|\/\/|\/)/i.test(path);
}
function responseKeysForIndex(optionIndex, screen) {
  const options = activeMenuOptions(screen);
  let highlightIdx = 0;
  for (let i = 0; i < options.length; i++) {
    if (options[i].highlighted) {
      highlightIdx = i;
      break;
    }
  }
  const target = optionIndex > 0 ? optionIndex : 0;
  const delta = target - highlightIdx;
  const steps = [];
  if (delta > 0) for (let i = 0; i < delta; i++) steps.push(DOWN);
  else if (delta < 0) for (let i = 0; i < -delta; i++) steps.push(UP);
  steps.push(ENTER);
  return steps;
}
function parseMenuOptions(screen) {
  const lines2 = normalizeLines(screen);
  const options = [];
  for (let i = 0; i < lines2.length; i++) {
    const m = MENU_OPTION_RE.exec(lines2[i]);
    if (!m) continue;
    const indent = leadingIndent(lines2[i]);
    const wrapped = [];
    for (let j = i + 1; j < lines2.length; j++) {
      if (!lines2[j].trim() || MENU_OPTION_RE.test(lines2[j]) || isPromptFooter(lines2[j])) break;
      if (leadingIndent(lines2[j]) <= indent) break;
      wrapped.push(lines2[j]);
    }
    options.push({
      highlighted: !!m[1],
      label: wrapped.reduce(joinWrappedLabel, m[3].trim()),
      value: m[2],
      line: i
    });
  }
  return options;
}
function joinWrappedLabel(label, row3) {
  const continuation2 = row3.trim();
  const pathBoundary = /[\\/]$/.test(label);
  return `${label}${pathBoundary ? "" : " "}${continuation2}`;
}
function parseActiveTerminalChoice(screen) {
  const lines2 = normalizeLines(screen);
  const options = activeMenuOptions(screen);
  if (options.length < 2 || options.filter((option) => option.highlighted).length !== 1) return null;
  const lastOptionLine = options[options.length - 1].line;
  let footerLine = -1;
  for (let i = lastOptionLine + 1; i < Math.min(lines2.length, lastOptionLine + 5); i++) {
    if (isActiveChoiceFooter(lines2[i])) {
      footerLine = i;
      break;
    }
  }
  if (footerLine === -1 || lastMeaningfulLineIndex(lines2) > footerLine) return null;
  return { question: questionForMenu(lines2, options[0].line), options };
}
function menuPreamble(screen, firstOptionLine) {
  const lines2 = normalizeLines(screen);
  let i = firstOptionLine - 1;
  while (i >= 0 && !lines2[i].trim()) i--;
  const parts = [];
  while (i >= 0 && lines2[i].trim()) {
    parts.unshift(lines2[i].trim());
    i--;
  }
  return parts.join(" ");
}
function activeMenuOptions(screen) {
  const lines2 = normalizeLines(screen);
  const all = parseMenuOptions(screen);
  if (all.length < 2) return [];
  const cluster = [];
  let prev = all[all.length - 1].line;
  for (let i = all.length - 1; i >= 0; i--) {
    const between = lines2.slice(all[i].line + 1, prev);
    const wrapsPreviousOption = between.every(
      (line) => line.trim().length > 0 && leadingIndent(line) > leadingIndent(lines2[all[i].line])
    );
    if (wrapsPreviousOption || cluster.length === 0) {
      cluster.unshift(all[i]);
      prev = all[i].line;
    } else {
      break;
    }
  }
  return cluster.length >= 2 ? cluster : [];
}
function isPromptFooter(line) {
  return isActiveChoiceFooter(line);
}
function leadingIndent(line) {
  return /^\s*/.exec(line)?.[0].length ?? 0;
}
function isActiveChoiceFooter(line) {
  if (isActiveChoiceEnterFooter(line)) return true;
  const bindings = line.trim().split(/\s+[·•]\s+/);
  if (bindings.length < 2) return false;
  const keys = bindings.map((binding) => /^(enter|esc|[a-z])\s+\S.*$/i.exec(binding)?.[1]?.toLowerCase());
  return keys.every((key) => key !== void 0) && keys.includes("enter") && keys.includes("esc");
}
function isActiveChoiceEnterFooter(line) {
  return /^(?:\S+[ \t]+)?enter[ \t]+\S.*$/i.test(line.trim());
}
function questionForMenu(lines2, firstLine) {
  for (let i = firstLine - 1; i >= 0 && firstLine - i <= 16; i--) {
    const t = lines2[i].trim();
    if (t.length > 3 && t.charAt(t.length - 1) === "?") return t;
  }
  for (let i = firstLine - 1; i >= 0 && firstLine - i <= 3; i--) {
    const t = lines2[i].trim();
    if (t.length > 3) return t;
  }
  return "Permission required";
}
function normalizeLines(text8) {
  return String(text8 || "").replace(/\r*\n|\r/g, "\n").split("\n");
}
function lastMeaningfulLineIndex(lines2) {
  for (let i = lines2.length - 1; i >= 0; i--) {
    const line = lines2[i].trim();
    if (!line || /^[-─━═]{8,}$/.test(line.replace(/\s/g, ""))) continue;
    return i;
  }
  return -1;
}
function cleanPromptText(value) {
  return String(value || "").replace(/^[•⏺]\s*/, "").replace(/─+/g, " ").replace(/\s+/g, " ").trim();
}

// plugins/provider-codex/src/usage.ts
var CODEX_USAGE_KIND = "codeterm_usage_v1";
var CODEX_AUTH_CREDENTIAL2 = "codexAuth";
function* codexAccountIdentity() {
  const subject = stringAt(safeJson(yield* ioJson({ op: "credentialPublic", id: CODEX_AUTH_CREDENTIAL2 }, true)), "accountId");
  if (!subject || subject.trim() !== subject || [...subject].length > 320 || /[\u0000-\u001f\u007f-\u009f]/u.test(subject)) return null;
  return { subject, label: subject };
}
function* fetchCodexUsage(host2) {
  const accountId = stringAt(safeJson(yield* ioJson({ op: "credentialPublic", id: CODEX_AUTH_CREDENTIAL2 }, true)), "accountId");
  if (!accountId) return null;
  const response = safeJson(yield* ioEncoded(host2.io.fetch({
    url: "https://chatgpt.com/backend-api/wham/usage",
    method: "GET",
    timeoutMs: 6e3,
    headers: {
      "ChatGPT-Account-Id": accountId,
      "User-Agent": "codeterm-usage/1.7.8"
    },
    credential: {
      id: CODEX_AUTH_CREDENTIAL2,
      headers: { Authorization: "Bearer {accessToken}" }
    }
  })));
  if (numberAt(response, "status") !== 200) return null;
  const body = safeJson(stringAt(response, "body"));
  const rateLimit = objectAt(body, "rate_limit");
  if (!rateLimit) return null;
  const windows = [rateLimit.primary_window, rateLimit.secondary_window].filter(Boolean);
  const session = windows.find((window) => windowDuration(window) !== null && windowDuration(window) < 86400) ?? null;
  const weekly = windows.find((window) => windowDuration(window) !== null && windowDuration(window) >= 86400) ?? null;
  if (!session && !weekly) return null;
  return JSON.stringify({
    kind: CODEX_USAGE_KIND,
    account_id: accountId,
    session_pct: numberAt(session, "used_percent"),
    session_resets_at_ms: secondsToMs(numberAt(session, "reset_at")),
    weekly_pct: numberAt(weekly, "used_percent"),
    weekly_resets_at_ms: secondsToMs(numberAt(weekly, "reset_at"))
  });
}
function parseCodexUsage(rawText, nowMs) {
  const raw = String(rawText || "");
  if (!raw.trim()) return null;
  const fetched = safeJson(raw);
  if (stringAt(fetched, "kind") === CODEX_USAGE_KIND) {
    return {
      provider: "codex",
      account_id: stringAt(fetched, "account_id"),
      captured_at_ms: nowMs,
      session_pct: numberAt(fetched, "session_pct"),
      session_resets_at_ms: numberAt(fetched, "session_resets_at_ms"),
      weekly_pct: numberAt(fetched, "weekly_pct"),
      weekly_resets_at_ms: numberAt(fetched, "weekly_resets_at_ms"),
      raw_text: raw
    };
  }
  const text8 = raw.split("\r").join("").split("\u2588").join(" ").split("\u2591").join(" ");
  const lines2 = text8.split("\n");
  const limits = parseCodexLimits(lines2, nowMs);
  const session = limits.find((line) => line.family === "general") ?? limits.find((line) => line.family === "legacy-session");
  const weekly = limits.find((line) => line.family === "weekly");
  if (session === void 0 && weekly === void 0) return null;
  return {
    provider: "codex",
    account_id: null,
    captured_at_ms: nowMs,
    session_pct: session ? session.pct : null,
    session_resets_at_ms: session ? session.resetsMs : null,
    weekly_pct: weekly ? weekly.pct : null,
    weekly_resets_at_ms: weekly ? weekly.resetsMs : null,
    raw_text: raw
  };
}
function safeJson(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
function objectAt(value, key) {
  if (!value || typeof value !== "object") return null;
  const nested = value[key];
  return nested && typeof nested === "object" ? nested : null;
}
function stringAt(value, key) {
  if (!value || typeof value !== "object") return null;
  const nested = value[key];
  return typeof nested === "string" && nested ? nested : null;
}
function numberAt(value, key) {
  if (!value || typeof value !== "object") return null;
  const nested = value[key];
  return typeof nested === "number" && Number.isFinite(nested) ? nested : null;
}
function secondsToMs(value) {
  return value === null ? null : value * 1e3;
}
function windowDuration(window) {
  return numberAt(window, "limit_window_seconds");
}
var CODEX_BORDER_RE = /^[\s─-╿]+|[\s─-╿]+$/g;
function stripCodexBorder(raw) {
  return String(raw || "").replace(CODEX_BORDER_RE, "");
}
var CODEX_HEADER_RE = /\blimit\s*:?\s*$/i;
function isCodexSectionHeader(line) {
  if (!line || line.indexOf("%") !== -1) return false;
  return CODEX_HEADER_RE.test(line);
}
function parseCodexLimits(lines2, nowMs) {
  const out = [];
  let sectionHeader = null;
  for (let i = 0; i < lines2.length; i++) {
    const line = stripCodexBorder(lines2[i]);
    if (!line) continue;
    if (isCodexSectionHeader(line)) {
      sectionHeader = line;
      continue;
    }
    let context = line;
    for (let j = i - 1; j >= 0; j--) {
      const prev = stripCodexBorder(lines2[j]);
      if (prev) {
        context = `${prev} ${line}`;
        break;
      }
    }
    const gauge = parseCodexGaugeLine(line, context, nowMs);
    if (gauge.pct === null && gauge.resetsMs === null) continue;
    const family = codexLimitFamily(context, sectionHeader);
    if (family !== "model") {
      out.push({ family, pct: gauge.pct, resetsMs: gauge.resetsMs });
    }
  }
  return out;
}
function parseCodexGaugeLine(line, context, nowMs) {
  const re = /(\d+(?:\.\d+)?)\s*%\s*(left|remaining|used)\s*\(\s*resets?\s+(?:at\s+)?([^)]+?)\)/i;
  const caps = re.exec(line);
  if (!caps) {
    return { pct: null, resetsMs: null };
  }
  const value = parseFloat(caps[1]);
  const pct = codexPctToUsed(value, (caps[2] || "").toLowerCase());
  const resetsRaw = (caps[3] || "").trim();
  const isWeekly = /\bweekly\b/i.test(context);
  const resetsMs = isWeekly ? codexParseWeeklyResets(resetsRaw, nowMs) : codexParseSessionResets(resetsRaw, nowMs);
  return { pct, resetsMs };
}
function codexPctToUsed(value, mode) {
  if (isNaN(value)) return null;
  const rawMode = mode === "used" ? "used" : "left";
  const pct = rawMode === "used" ? value : 100 - value;
  return Math.min(100, Math.max(0, pct));
}
var CODEX_MODEL_NAME_RE = /\b(?:gpt|opus|haiku|sonnet|claude|codex|o\d|gemini)\b.*\d+\.\d+/i;
function codexLimitFamily(text8, sectionHeader) {
  const lower = String(text8 || "").toLowerCase();
  const hasGeneral = /\bgeneral\b/.test(lower);
  const hasWeekly = /\bweekly\b/.test(lower);
  const hasSession = /\b5(?:\s*|-\s*)(?:h|hour|hours)\b/.test(lower);
  const hasModel = CODEX_MODEL_NAME_RE.test(lower) || sectionHeader !== null && CODEX_MODEL_NAME_RE.test(sectionHeader);
  if (hasModel) return "model";
  if (hasGeneral) return hasWeekly ? "weekly" : "general";
  if (hasWeekly) return "weekly";
  if (hasSession) return "legacy-session";
  return "general";
}
function codexParseSessionResets(raw, nowMs) {
  const m = /(\d{1,2}):(\d{2})/.exec(String(raw || "").trim());
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const now = new Date(nowMs);
  let cand = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (cand.getTime() <= nowMs) cand = new Date(cand.getTime() + 24 * 3600 * 1e3);
  return cand.getTime();
}
var CODEX_MONTHS = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
};
function codexParseWeeklyResets(raw, nowMs) {
  const s = String(raw || "").trim().replace(/^at\s+/i, "");
  let hh;
  let mm;
  let day;
  let month;
  let year = null;
  let m = /(\d{1,2}):(\d{2})\s+on\s+(\d{1,2})\s+([A-Za-z]+)(?:,?\s+(\d{4}))?/i.exec(s);
  if (m) {
    hh = parseInt(m[1], 10);
    mm = parseInt(m[2], 10);
    day = parseInt(m[3], 10);
    month = CODEX_MONTHS[m[4].toLowerCase()];
    year = m[5] ? parseInt(m[5], 10) : null;
  } else {
    m = /(\d{1,2}):(\d{2})\s+on\s+([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?/i.exec(s);
    if (!m) return null;
    hh = parseInt(m[1], 10);
    mm = parseInt(m[2], 10);
    month = CODEX_MONTHS[m[3].toLowerCase()];
    day = parseInt(m[4], 10);
    year = m[5] ? parseInt(m[5], 10) : null;
  }
  if (month === void 0) return null;
  const now = new Date(nowMs);
  let cand = new Date(year ?? now.getFullYear(), month, day, hh, mm, 0, 0);
  if (year === null && cand.getTime() <= nowMs) {
    cand = new Date(now.getFullYear() + 1, month, day, hh, mm, 0, 0);
  }
  return cand.getTime();
}

// plugins/provider-shared/updateCheck.ts
function record6(raw) {
  if (raw !== null && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
function versionParts(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) return null;
  const parts = version.split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}
function compare(left, right) {
  const a = versionParts(left), b = versionParts(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}
function matchesRange(version, range) {
  return range.split(",").every((clause) => {
    const match = clause.trim().match(/^(>=|<=|>|<|=)?\s*(\d+\.\d+\.\d+)$/);
    if (!match) return false;
    const order = compare(version, match[2]);
    if (order === null) return false;
    switch (match[1] ?? "=") {
      case ">=":
        return order >= 0;
      case "<=":
        return order <= 0;
      case ">":
        return order > 0;
      case "<":
        return order < 0;
      default:
        return order === 0;
    }
  });
}
function newestSupportedVersion(versions, compatibility) {
  return versions.reduce((best, version) => {
    if (!versionParts(version) || !compatibility.supported.some((range) => matchesRange(version, range)) || compatibility.breaking?.some((rule) => matchesRange(version, rule.range))) return best;
    return best === null || compare(version, best) === 1 ? version : best;
  }, null);
}
function installedVersion(result) {
  const installed = record6(result);
  if (installed?.code !== 0 || typeof installed.stdout !== "string") return null;
  const version = installed.stdout.match(/(?:^|\s)(\d+\.\d+\.\d+)(?=\s|$)/)?.[1];
  return version && versionParts(version) ? version : null;
}
function availableUpdate(currentVersion, result, compatibility) {
  const response = record6(result);
  if (response?.status !== 200) return null;
  const metadata = record6(response.body);
  let latestVersion = typeof metadata?.version === "string" ? metadata.version : null;
  if (!compatibility && (!latestVersion || !versionParts(latestVersion))) return null;
  if (compatibility) {
    if (!metadata?.versions || typeof metadata.versions !== "object") return null;
    latestVersion = newestSupportedVersion(Object.keys(metadata.versions), compatibility);
  }
  return latestVersion && compare(latestVersion, currentVersion) === 1 ? { currentVersion, latestVersion } : { currentVersion, latestVersion: currentVersion };
}
function* checkProviderUpdate(host2, binary, metadataUrl, compatibility, parseInstalled = installedVersion) {
  let installed;
  try {
    installed = yield* host2.io.exec({ bin: binary, args: ["--version"], timeoutMs: 5e3 });
  } catch {
    return null;
  }
  const currentVersion = parseInstalled(installed);
  if (!currentVersion) return null;
  let metadata;
  try {
    metadata = yield* host2.io.fetch({
      url: metadataUrl,
      method: "GET",
      timeoutMs: 6e3,
      headers: { Accept: compatibility ? "application/vnd.npm.install-v1+json" : "application/json" }
    });
  } catch {
    return null;
  }
  return availableUpdate(currentVersion, metadata, compatibility);
}

// plugins/provider-codex/src/update.ts
var codexSelfUpdateCapability = {
  npmPackage: "@openai/codex",
  standaloneDirectory: "packages/standalone",
  standaloneArgs: ["update"],
  macosAppBundle: {
    bundleIdentifier: "com.openai.codex",
    teamIdentifier: "2DC432GLL2",
    executablePaths: [
      "Contents/Resources/codex",
      "Contents/Resources/codex-cli/bin/codex",
      "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
    ],
    updateGuidance: "This CLI comes with Codex Desktop. Open the desktop app and use its built-in update option."
  }
};
function* checkCodexUpdate(host2) {
  return yield* checkProviderUpdate(host2, "codex", `https://registry.npmjs.org/${encodeURIComponent(codexSelfUpdateCapability.npmPackage)}/latest`, void 0, installedVersion);
}

// plugins/provider-codex/src/patchEdits.ts
function patchEdits(patch) {
  if (typeof patch !== "string" || patch.indexOf("*** Begin Patch") < 0) return [];
  try {
    const edits = [];
    let path = null;
    let oldLines = [];
    let newLines = [];
    const flush = () => {
      if (path && (oldLines.length > 0 || newLines.length > 0)) edits.push({ path, old: oldLines.join("\n"), new: newLines.join("\n") });
      oldLines = [];
      newLines = [];
    };
    for (const line of patch.replace(/\r\n/g, "\n").split("\n")) {
      const header = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line);
      if (header) {
        flush();
        path = header[1].trim();
      } else if (line === "@@" || line.indexOf("@@ ") === 0) {
        flush();
      } else if (path && line.indexOf("-") === 0) {
        oldLines.push(line.substring(1));
      } else if (path && line.indexOf("+") === 0) {
        newLines.push(line.substring(1));
      }
    }
    flush();
    return edits;
  } catch (_) {
    return [];
  }
}

// plugins/provider-codex/src/fileChangePairing.ts
function editFingerprint(edits) {
  if (!edits.length) return "";
  const files = /* @__PURE__ */ new Map();
  for (const edit2 of edits) {
    if (!edit2.path || typeof edit2.old !== "string" || typeof edit2.new !== "string") return "";
    const lines2 = files.get(edit2.path) ?? { old: [], new: [] };
    if (edit2.old) lines2.old.push(edit2.old);
    if (edit2.new) lines2.new.push(edit2.new);
    files.set(edit2.path, lines2);
  }
  return JSON.stringify([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, lines2]) => [path, lines2.old.join("\n"), lines2.new.join("\n")]));
}
function pairFileChange(activity, turnId, pending) {
  if (!activity || typeof turnId !== "string" || !turnId) return activity;
  const call = activity.blocks.find((block) => block.kind === "tool_use")?.data;
  if (call?.name !== "file_change" || !Array.isArray(call.file_diffs) || !call.file_diffs.length) return activity;
  const edits = call.tool_edits;
  const fingerprint = editFingerprint(edits);
  const paths = call.input?.paths;
  if (!fingerprint || !paths || paths.length !== new Set(edits.map((edit2) => edit2.path)).size) return activity;
  const matches = [...pending].filter(([, entry]) => entry.turnId === turnId && entry.fingerprint === fingerprint);
  if (matches.length !== 1) return activity;
  const [id] = matches[0];
  pending.delete(id);
  const result = activity.blocks.find((block) => block.kind === "tool_result")?.data;
  return { ...activity, blocks: [{ kind: "tool_result", data: {
    ...result,
    tool_use_id: id,
    file_diffs: call.file_diffs
  } }] };
}

// plugins/provider-codex/src/userContent.ts
var OPEN_TAG = /^<image\s+name=(\[Image #\d+\])(?:\s+path="([^"]*)")?\s*>$/;
var INLINE_IMAGE = /<image\s+name=(\[Image #\d+\])(?:\s+path="([^"]*)")?\s*>[\s\S]*?<\/image>/g;
var CLOSE_TAG = /^<\/image>$/;
var PLACEHOLDER = /\[Image #\d+\]/g;
var EXT_MEDIA = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml"
};
function mediaTypeFromPath(path) {
  const ext = path?.split(".").pop()?.toLowerCase() ?? "";
  return EXT_MEDIA[ext] ?? "image/png";
}
function imageFromTag(name, rawPath) {
  const path = rawPath?.trim() || null;
  return { name, path, mediaType: mediaTypeFromPath(path), data: null };
}
function withDataUrl(image, url) {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url ?? "");
  if (!match) return image;
  return { ...image, mediaType: match[1], data: match[2] };
}
function extractInlineImages(text8, images) {
  return text8.replace(INLINE_IMAGE, (_whole, name, path) => {
    images.push(imageFromTag(name, path));
    return "";
  });
}
function stripPlaceholders(text8, images) {
  if (images.length === 0) return text8;
  const names = new Set(images.map((image) => image.name).filter(Boolean));
  return text8.replace(PLACEHOLDER, (token) => names.has(token) ? "" : token).split("\n").map((line) => line.replace(/[ \t]{2,}/g, " ").trim()).join("\n").trim();
}
function parseCodexUserContent(content) {
  const images = [];
  if (typeof content === "string") {
    return { text: stripPlaceholders(extractInlineImages(content, images), images), images };
  }
  let text8 = "";
  let open = null;
  for (const item of content ?? []) {
    if (!item) continue;
    if (item.type === "input_image") {
      if (open) {
        open = withDataUrl(open, item.image_url);
      } else {
        images.push(withDataUrl({ name: null, path: null, mediaType: "image/png", data: null }, item.image_url));
      }
      continue;
    }
    if (typeof item.text !== "string") continue;
    const trimmed = item.text.trim();
    const tag = OPEN_TAG.exec(trimmed);
    if (tag) {
      if (open) images.push(open);
      open = imageFromTag(tag[1], tag[2]);
      continue;
    }
    if (CLOSE_TAG.test(trimmed) && open) {
      images.push(open);
      open = null;
      continue;
    }
    text8 += extractInlineImages(item.text, images);
  }
  if (open) images.push(open);
  return { text: stripPlaceholders(text8, images), images };
}
function codexImageBlock(image) {
  const source = { media_type: image.mediaType };
  if (image.path) source.path = image.path;
  if (image.data) source.data = image.data;
  return { kind: "image", data: { source } };
}

// plugins/provider-codex/src/tabState.ts
var CLASSIFY_THRESHOLD = 0.8;
var RESUME_BUFFER_MS = 60 * 1e3;
function classifyCodexTabState(snapshot, nowMs) {
  const screen = String(snapshot && snapshot.screenText || "").replace(/\r*\n|\r/g, "\n");
  if (!screen.trim()) return null;
  if (looksBusy(screen)) return { state: "working", confidence: 0 };
  const activeChoice = parseActiveTerminalChoice(screen);
  const authConfidence = activeChoice ? scoreAuthPrompt(activeChoice.options.map((option) => option.label).join("\n")) : 0;
  if (authConfidence >= CLASSIFY_THRESHOLD) {
    return {
      state: "waiting_on_auth",
      confidence: authConfidence,
      action: { surface: { kind: "auth_prompt", payload: { reason: "login_detected" } } }
    };
  }
  const update2 = scoreUpdatePrompt(screen);
  if (update2.confidence >= CLASSIFY_THRESHOLD) {
    return {
      state: "update_prompt",
      confidence: update2.confidence
    };
  }
  const rateLimit = scoreRateLimit(screen, nowMs);
  if (rateLimit.confidence >= CLASSIFY_THRESHOLD) {
    const action = {};
    const data = {};
    if (rateLimit.resetAtMs !== null) {
      data.resetAt = new Date(rateLimit.resetAtMs).toISOString();
      action.delayedResume = {
        at: new Date(rateLimit.resetAtMs + RESUME_BUFFER_MS).toISOString(),
        text: "continue your work",
        thenKeys: ["enter"]
      };
    } else {
      action.surface = { kind: "rate_limit", payload: { reason: "reset_time_unparsed" } };
    }
    return {
      state: "rate_limited",
      confidence: rateLimit.confidence,
      data: rateLimit.resetAtMs !== null ? data : void 0,
      action
    };
  }
  if (activeChoice) {
    return {
      state: "clarifying_question",
      confidence: 1,
      data: { questions: [activeChoice.question] },
      action: {
        surface: {
          kind: "clarifying_question",
          payload: { questions: [activeChoice.question] }
        }
      }
    };
  }
  const partial = rateLimit.confidence > update2.confidence ? rateLimit.confidence : update2.confidence;
  if (partial > 0) return { state: "unknown", confidence: partial };
  return { state: "working", confidence: 0 };
}
function scoreUpdatePrompt(screen) {
  const options = parseActiveTerminalChoice(screen)?.options ?? [];
  let hasUpdateOption = false;
  let hasSkipOption = false;
  for (let i = 0; i < options.length; i++) {
    if (/\bupdate\b/i.test(options[i].label)) hasUpdateOption = true;
    if (/\bskip\b/i.test(options[i].label)) hasSkipOption = true;
  }
  const actionableMenu = hasUpdateOption && hasSkipOption;
  let confidence = 0;
  if (actionableMenu) confidence += 0.45;
  if (/\b(update|version)\s+available\b/i.test(screen)) confidence += 0.2;
  if (/\d+\.\d+(?:\.\d+)?\s*(?:->|→|=>)\s*\d+\.\d+(?:\.\d+)?/.test(screen)) {
    confidence += 0.15;
  }
  if (/press\s+enter\s+to\s+continue/i.test(screen)) confidence += 0.1;
  if (/release\s+notes/i.test(screen)) confidence += 0.1;
  if (confidence > 1) confidence = 1;
  return { confidence };
}
function looksBusy(screen) {
  return /\bctrl\+c to (?:cancel|stop|interrupt|quit)\b/i.test(screen) || /\bWorking[….]/.test(screen) || /\((?:esc|ctrl\+c) to interrupt\)/i.test(screen);
}
function scoreRateLimit(screen, nowMs) {
  let confidence = 0;
  if (/\bhit your usage limit\b/i.test(screen) || /\breached your usage limit\b/i.test(screen)) {
    confidence += 0.5;
  }
  if (/\btry again at\b/i.test(screen)) confidence += 0.3;
  if (/chatgpt\.com\/codex\/settings/i.test(screen)) confidence += 0.1;
  if (/\btry again at\b[^\n]{0,48}?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(screen)) {
    confidence += 0.1;
  }
  if (confidence > 1) confidence = 1;
  return { confidence, resetAtMs: parseTryAgainClock(screen, nowMs) };
}
function parseTryAgainClock(screen, nowMs) {
  const match = /\btry again at\b[^\n]{0,48}?(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i.exec(screen);
  return match ? parseTodayClock(match[1], nowMs) : null;
}
function parseTodayClock(value, nowMs) {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(value.trim());
  if (!match) return null;
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2] || "0", 10);
  if (hour === 0 || hour > 12 || minute > 59) return null;
  const hour24 = hour % 12 + (match[3].toLowerCase() === "pm" ? 12 : 0);
  const now = new Date(nowMs);
  let candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour24, minute, 0, 0);
  if (candidate.getTime() <= nowMs) {
    candidate = new Date(candidate.getTime() + 24 * 3600 * 1e3);
  }
  return candidate.getTime();
}
function scoreAuthPrompt(screen) {
  let score = 0;
  if (/\bsign[ -]?in\b/i.test(screen)) score += 0.5;
  if (/\blog[ -]?in\b/i.test(screen)) score += 0.5;
  if (/\bauthenticat(?:e|ion|ing)\b/i.test(screen)) score += 0.5;
  if (/\bo\s?auth\b/i.test(screen)) score += 0.6;
  if (/\bapi key\b/i.test(screen)) score += 0.6;
  if (/paste\b[^\n]*\b(token|key|code|credential)/i.test(screen)) score += 0.6;
  if (/\bauthorization code\b/i.test(screen)) score += 0.6;
  if (/enter your\b[^\n]*\b(api key|token|credential)/i.test(screen)) score += 0.6;
  return score > 1 ? 1 : score;
}

// plugins/provider-codex/src/hooks.ts
var CODETERM_CODEX_HOOK_MARKER = "codeterm-codex-session-binding-v1";
var LEGACY_CODEX_HOOK_COMMANDS = /* @__PURE__ */ new Set([
  `curl -s -X POST http://localhost:\${CODETERM_API_PORT:-7686}/api/tabs/$CODETERM_TAB_ID/hook/session_start -H 'Content-Type: application/json' -H 'X-CodeTerm-Agent-Provider: codex' -H "X-CodeTerm-Binding-Nonce: \${CODETERM_SESSION_BINDING_NONCE}" -H "Authorization: Bearer \${CODETERM_API_TOKEN}" --data-binary @- > /dev/null 2>&1 || true`,
  "curl -s -X POST http://localhost:${CODETERM_API_PORT:-7685}/api/panes/$CODETERM_PANE_ID/hook/session_start -H 'Content-Type: application/json' -H 'X-CodeTerm-Agent-Provider: codex' --data-binary @- > /dev/null 2>&1 || true"
]);
for (const event of ["session_start", "stop"]) {
  LEGACY_CODEX_HOOK_COMMANDS.add(
    'if [ -n "${CODETERM_API_URL:-}" ] && [ -n "${CODETERM_API_TOKEN:-}" ] && [ -n "${CODETERM_TAB_ID:-}" ]; then curl -s -X POST "$CODETERM_API_URL/api/tabs/$CODETERM_TAB_ID/hook/' + event + `" -H 'Content-Type: application/json' -H 'X-CodeTerm-Agent-Provider: codex' -H "X-CodeTerm-Binding-Nonce: \${CODETERM_SESSION_BINDING_NONCE}" -H "Authorization: Bearer \${CODETERM_API_TOKEN}" --data-binary @- > /dev/null 2>&1 || true; fi`
  );
}
var CODEX_HOOK_TIMEOUT_SECS = 60;
var CODEX_HOOK_REQUEST_TIMEOUT_SECS = 30;
function codexWindowsHookScript() {
  return [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    "rem " + CODETERM_CODEX_HOOK_MARKER,
    "if not defined CODETERM_TAB_ID exit /b 0",
    "if not defined CODETERM_API_URL exit /b 0",
    "if not defined CODETERM_API_TOKEN exit /b 0",
    "if not defined CODETERM_SESSION_BINDING_NONCE exit /b 0",
    'set "hookEvent=%~1"',
    'set "hookMarker=%~2 %~3"',
    'if /I not "%hookMarker%"=="X-CodeTerm-Hook: ' + CODETERM_CODEX_HOOK_MARKER + '" exit /b 0',
    'if /I "%hookEvent%"=="session_start" goto post_event',
    'if /I "%hookEvent%"=="stop" goto post_event',
    "exit /b 0",
    ":post_event",
    'set "apiBase=%CODETERM_API_URL%"',
    'if "%apiBase:~-1%"=="/" set "apiBase=%apiBase:~0,-1%"',
    'set "responseFile=%TEMP%\\codeterm-hook-%CODETERM_TAB_ID%-%hookEvent%-%RANDOM%.tmp"',
    "curl.exe --silent --show-error --max-time " + CODEX_HOOK_REQUEST_TIMEOUT_SECS + ' --request POST "%apiBase%/api/tabs/%CODETERM_TAB_ID%/hook/%hookEvent%" --header "Content-Type: application/json" --header "X-CodeTerm-Agent-Provider: codex" --header "%hookMarker%" --header "X-CodeTerm-Binding-Nonce: %CODETERM_SESSION_BINDING_NONCE%" --header "Authorization: Bearer %CODETERM_API_TOKEN%" --output "%responseFile%" --data-binary @-',
    'if exist "%responseFile%" del /F /Q "%responseFile%"',
    "exit /b 0",
    ""
  ].join("\r\n");
}
function isCodetermCodexHook(entry) {
  const hooks = entry && entry.hooks;
  if (!Array.isArray(hooks)) return false;
  for (let i = 0; i < hooks.length; i++) {
    if (isOwnedCodexHook(hooks[i])) return true;
  }
  return false;
}
function removeOwnedCodexHooks(entries) {
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const hooks = entry && entry.hooks;
    if (!Array.isArray(hooks)) {
      out.push(entry);
      continue;
    }
    const kept = hooks.filter((hook) => !isOwnedCodexHook(hook));
    if (kept.length === hooks.length) out.push(entry);
    else if (kept.length > 0) out.push({ ...entry, hooks: kept });
  }
  return out;
}
function isOwnedCodexHook(hook) {
  if (!hook) return false;
  const command = String(hook.command || "");
  const fullCommand = command + "\n" + String(hook.commandWindows || "");
  if (fullCommand.indexOf("X-CodeTerm-Hook: " + CODETERM_CODEX_HOOK_MARKER) !== -1 || fullCommand.indexOf("X-CodeTerm-Hook:" + CODETERM_CODEX_HOOK_MARKER) !== -1) return true;
  if (hook._source === CODETERM_CODEX_HOOK_MARKER) return true;
  return LEGACY_CODEX_HOOK_COMMANDS.has(command);
}
var CODEX_HOOK_SCRIPT_CONTRACT = [
  "rem " + CODETERM_CODEX_HOOK_MARKER,
  "hookEvent",
  "CODETERM_TAB_ID",
  "CODETERM_API_URL",
  "CODETERM_API_TOKEN",
  "CODETERM_SESSION_BINDING_NONCE",
  "X-CodeTerm-Hook: " + CODETERM_CODEX_HOOK_MARKER,
  "/api/tabs/",
  "curl.exe",
  "--max-time " + CODEX_HOOK_REQUEST_TIMEOUT_SECS,
  "responseFile",
  "--output"
];
function hasAdequateCodexHookTimeout(entry) {
  const hooks = entry && entry.hooks;
  if (!Array.isArray(hooks) || hooks.length === 0) return false;
  return hooks.every((hook) => {
    const timeout = hook && hook.timeout;
    return typeof timeout === "number" && Number.isFinite(timeout) && timeout >= CODEX_HOOK_TIMEOUT_SECS;
  });
}
function codexHookContentHash(text8) {
  let hash = 2166136261;
  for (let i = 0; i < text8.length; i++) {
    hash ^= text8.charCodeAt(i);
    hash = hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24)) >>> 0;
  }
  return ("0000000" + hash.toString(16)).slice(-8);
}
function isOwnedCodexHookScriptContent(text8) {
  return text8.indexOf(CODETERM_CODEX_HOOK_MARKER) !== -1;
}
function isCurrentCodexHookScriptContent(text8) {
  if (!isOwnedCodexHookScriptContent(text8)) return false;
  if (text8.indexOf("codeterm-profile-cleanup-v1") !== -1) return false;
  if (text8.indexOf("codeterm-%CODETERM_TAB_ID%.config.toml") !== -1) return false;
  if (/:\d{2,5}/.test(text8)) return false;
  if (text8.indexOf("CODETERM_API_PORT") !== -1 || /127\.0\.0\.1|localhost/i.test(text8)) return false;
  for (let i = 0; i < CODEX_HOOK_SCRIPT_CONTRACT.length; i++) {
    if (text8.indexOf(CODEX_HOOK_SCRIPT_CONTRACT[i]) === -1) return false;
  }
  return true;
}
function* isOwnedCodexWindowsHookScript(path) {
  const text8 = yield* host.io.fs.readFile(path);
  return typeof text8 === "string" && isOwnedCodexHookScriptContent(text8);
}

// plugins/provider-codex/src/appServer.ts
var APP_SERVER_EXIT_DEADLINE_MS = 2e4;
var JSON_RPC_METHOD_NOT_FOUND = -32601;
function stderrIndicatesMissingAppServer(stderr) {
  return /unrecognized subcommand|unknown subcommand|invalid subcommand|unexpected argument/i.test(stderr);
}
function isMethodNotFound(error) {
  return error.code === JSON_RPC_METHOD_NOT_FOUND || /method not found/i.test(String(error.message || ""));
}
function parseAppServerSession(raw) {
  let result;
  try {
    result = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { kind: "failed", reason: "host.exec returned invalid JSON" };
  }
  if (!result || typeof result !== "object") {
    return { kind: "failed", reason: "host.exec returned invalid JSON" };
  }
  const stderr = String(result.stderr || "");
  if (typeof result.error === "string" && result.error) {
    if (result.error.indexOf("spawn ") === 0) {
      return { kind: "unavailable", reason: "codex binary unavailable: " + result.error };
    }
    return { kind: "failed", reason: result.error };
  }
  const responses = {};
  const outLines = String(result.stdout || "").split("\n");
  for (let i = 0; i < outLines.length; i++) {
    const line = outLines[i].trim();
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof message.id === "number") responses[message.id] = { result: message.result, error: message.error };
  }
  const init = responses[1];
  if (!init) {
    if (stderrIndicatesMissingAppServer(stderr)) {
      return { kind: "unavailable", reason: "codex CLI does not support app-server: " + headUnits(stderr, 400) };
    }
    return { kind: "failed", reason: "codex app-server exited before responding" + (stderr ? ": " + headUnits(stderr, 400) : "") };
  }
  if (init.error) {
    if (isMethodNotFound(init.error)) return { kind: "unavailable", reason: "codex app-server does not support initialize" };
    return { kind: "failed", reason: "initialize failed: " + String(init.error.message || "unknown error") };
  }
  if (typeof result.code === "number" && result.code !== 0) {
    return { kind: "failed", reason: "codex app-server exited with code " + result.code };
  }
  return { kind: "ok", responses };
}
function* runAppServerSession(requests, then) {
  const initialize = JSON.stringify({
    method: "initialize",
    id: 1,
    params: {
      clientInfo: { name: "codeterm", title: "CodeTerm", version: "0.0.0" },
      capabilities: { experimentalApi: true }
    }
  });
  const requestLines = [JSON.stringify({ method: "initialized" })];
  const responseIds = [];
  for (let i = 0; i < requests.length; i++) {
    const req = { method: requests[i].method, id: requests[i].id };
    if (requests[i].params !== void 0) req.params = requests[i].params;
    requestLines.push(JSON.stringify(req));
    const requestId = requests[i].id;
    if (typeof requestId === "number") responseIds.push(requestId);
  }
  const opts = {
    bin: "codex",
    args: ["app-server", "-c", "features.plugins=false"],
    conversation: [
      { stdin: initialize + "\n", awaitResponseIds: [1] },
      { stdin: requestLines.join("\n") + "\n", awaitResponseIds: responseIds }
    ],
    timeoutMs: APP_SERVER_EXIT_DEADLINE_MS
  };
  let outcome2;
  try {
    outcome2 = parseAppServerSession(yield* host.io.exec(opts));
  } catch (error) {
    outcome2 = { kind: "failed", reason: "host.exec threw: " + String(error) };
  }
  return yield* ioResolve(then(outcome2));
}
function requestOutcome(session, id, method) {
  if (session.kind !== "ok") return session;
  const response = session.responses[id];
  if (!response) return { kind: "failed", reason: "codex app-server returned no response for " + method };
  if (response.error) {
    if (isMethodNotFound(response.error)) {
      return { kind: "unavailable", reason: "codex app-server does not support " + method };
    }
    return { kind: "failed", reason: method + " failed: " + String(response.error.message || "unknown error") };
  }
  return { kind: "ok", result: response.result };
}
function collectHookListings(result) {
  const data = result && typeof result === "object" && Array.isArray(result.data) ? result.data : [];
  const listings = [];
  const seen = {};
  for (let i = 0; i < data.length; i++) {
    const hooks = data[i] && Array.isArray(data[i].hooks) ? data[i].hooks : [];
    for (let j = 0; j < hooks.length; j++) {
      const hook = hooks[j];
      if (!hook || typeof hook.key !== "string" || typeof hook.currentHash !== "string" || typeof hook.trustStatus !== "string") {
        continue;
      }
      if (seen[hook.key]) continue;
      seen[hook.key] = true;
      listings.push({
        key: hook.key,
        command: typeof hook.command === "string" ? hook.command : null,
        currentHash: hook.currentHash,
        trustStatus: hook.trustStatus
      });
    }
  }
  return listings;
}
function slashNormalize(value) {
  return value.split("\\").join("/");
}
function keyMatchesManagedLabel(key, hooksPath, label) {
  return slashNormalize(key).indexOf(slashNormalize(hooksPath) + ":" + label + ":") === 0;
}
function isCodetermManagedHookCommand(command) {
  const c = String(command || "");
  return c.indexOf("/hook/session_start") !== -1 || c.indexOf("/hook/stop") !== -1 || c.indexOf("codeterm-session-start.ps1") !== -1 || c.indexOf("codeterm-session-hook.cmd") !== -1 && c.indexOf("X-CodeTerm-Hook: " + CODETERM_CODEX_HOOK_MARKER) !== -1;
}
function managedListings(listings, hooksPath, labels) {
  const out = [];
  for (let i = 0; i < listings.length; i++) {
    const listing = listings[i];
    if (!isCodetermManagedHookCommand(listing.command)) continue;
    for (let j = 0; j < labels.length; j++) {
      if (keyMatchesManagedLabel(listing.key, hooksPath, labels[j])) {
        out.push(listing);
        break;
      }
    }
  }
  return out;
}
function trustTableKey(line) {
  const value = line.trim();
  const prefix = "[hooks.state.";
  if (!value.startsWith(prefix) || !value.endsWith("]")) return null;
  const raw = value.slice(prefix.length, -1);
  if (raw.length >= 2 && raw[0] === "'" && raw[raw.length - 1] === "'") {
    return raw.slice(1, -1);
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }
  return null;
}
function recordedTrustedHash(config, key) {
  const lines2 = config.split("\n");
  const normalizedKey = slashNormalize(key);
  for (let i = 0; i < lines2.length; i++) {
    const tableKey = trustTableKey(lines2[i]);
    const normalizedTableKey = tableKey === null ? null : slashNormalize(tableKey);
    const sameKey = host.platform() === "windows" ? normalizedTableKey?.toLowerCase() === normalizedKey.toLowerCase() : normalizedTableKey === normalizedKey;
    if (!sameKey) continue;
    for (let j = i + 1; j < lines2.length; j++) {
      const trimmed = lines2[j].trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) break;
      const match = /^trusted_hash\s*=\s*(['"])([^'"\r\n]+)\1\s*(?:#.*)?\r?$/.exec(lines2[j]);
      if (match) return match[2];
    }
    return null;
  }
  return null;
}
function* inspectCodexHookTrust(opts, then = (inspection) => inspection) {
  return yield* runAppServerSession([
    { method: "hooks/list", id: 2, params: { cwds: [opts.listCwd] } }
  ], function* (session) {
    const result = requestOutcome(session, 2, "hooks/list");
    if (result.kind !== "ok") return yield* ioResolve(then({ verdict: "unknown", reason: result.reason }));
    const managed = managedListings(collectHookListings(result.result), opts.hooksPath, opts.managedLabels);
    if (managed.length !== opts.managedLabels.length) {
      return yield* ioResolve(then({
        verdict: "unknown",
        reason: "Codex returned " + managed.length + " managed hooks, expected " + opts.managedLabels.length
      }));
    }
    for (let i = 0; i < managed.length; i++) {
      const listing = managed[i];
      const recorded = recordedTrustedHash(opts.config, listing.key);
      if (recorded === null) {
        return yield* ioResolve(then({ verdict: "unknown", reason: "No recorded trusted_hash exists for " + listing.key }));
      }
      if (recorded !== listing.currentHash) {
        return yield* ioResolve(then({ verdict: "stale", reason: "Recorded trusted_hash does not match Codex currentHash for " + listing.key }));
      }
      if (listing.trustStatus !== "trusted") {
        return yield* ioResolve(then({ verdict: "unknown", reason: "Codex reports trustStatus=" + listing.trustStatus + " for " + listing.key }));
      }
    }
    return yield* ioResolve(then({ verdict: "trusted" }));
  });
}
function outcome(partial) {
  return {
    granted: false,
    wrote: false,
    degraded: false,
    verify_failed: false,
    ...partial
  };
}
function* grantCodexHookTrust(opts, then = (result) => result) {
  if (!opts.configPath) {
    return yield* ioResolve(then(outcome({ degraded: true, reason: "could not resolve Codex config path" })));
  }
  return yield* grantCodexHookTrustFromCodex(opts, then);
}
function* grantCodexHookTrustFromCodex(opts, then) {
  if (!opts.managedLabels.length) {
    return yield* ioResolve(then(outcome({ degraded: true, reason: "no managed hook keys declared" })));
  }
  if (!opts.configPath) {
    return yield* ioResolve(then(outcome({ degraded: true, reason: "could not resolve Codex config path" })));
  }
  return yield* runAppServerSession([
    { method: "hooks/list", id: 2, params: { cwds: [opts.listCwd] } }
  ], function* (listSession) {
    const listResult = requestOutcome(listSession, 2, "hooks/list");
    if (listResult.kind === "unavailable") return yield* ioResolve(then(outcome({ degraded: true, reason: listResult.reason })));
    if (listResult.kind === "failed") return yield* ioResolve(then(outcome({ reason: listResult.reason })));
    const managed = managedListings(collectHookListings(listResult.result), opts.hooksPath, opts.managedLabels);
    if (managed.length !== opts.managedLabels.length) {
      return yield* ioResolve(then(outcome({
        verify_failed: true,
        reason: "hooks/list reported " + managed.length + " managed entries, expected " + opts.managedLabels.length
      })));
    }
    const needingTrust = [];
    for (let i = 0; i < managed.length; i++) {
      if (managed[i].trustStatus !== "trusted") needingTrust.push(managed[i]);
    }
    if (!needingTrust.length) {
      return yield* ioResolve(then(outcome({
        granted: true,
        entries: managed.map((listing) => ({ key: listing.key, hash: listing.currentHash }))
      })));
    }
    if (!opts.configPath) return yield* ioResolve(then(outcome({ reason: "Codex config path is unknown; trust was not granted" })));
    const value = {};
    for (let i = 0; i < needingTrust.length; i++) {
      const currentHash = needingTrust[i].currentHash;
      if (!currentHash) return yield* ioResolve(then(outcome({ reason: "Codex reported no current hash for a hook that needs trust" })));
      value[needingTrust[i].key] = { trusted_hash: currentHash };
    }
    return yield* runAppServerSession([
      {
        method: "config/batchWrite",
        id: 2,
        params: { edits: [{ keyPath: "hooks.state", value, mergeStrategy: "upsert" }], reloadUserConfig: true }
      },
      { method: "hooks/list", id: 3, params: { cwds: [opts.listCwd] } }
    ], function* (writeSession) {
      const writeResult = requestOutcome(writeSession, 2, "config/batchWrite");
      if (writeResult.kind !== "ok") return yield* ioResolve(then(outcome({ reason: writeResult.reason })));
      const writeStatus = writeResult.result && typeof writeResult.result === "object" ? writeResult.result.status : void 0;
      if (writeStatus !== "ok") {
        return yield* ioResolve(then(outcome({ reason: "config/batchWrite did not confirm status=ok" })));
      }
      const verifyResult = requestOutcome(writeSession, 3, "hooks/list");
      if (verifyResult.kind !== "ok") {
        return yield* ioResolve(then(outcome({ wrote: true, verify_failed: true, reason: verifyResult.reason })));
      }
      const verified = managedListings(collectHookListings(verifyResult.result), opts.hooksPath, opts.managedLabels);
      if (verified.length !== opts.managedLabels.length) {
        return yield* ioResolve(then(outcome({ wrote: true, verify_failed: true, reason: "post-grant verify reported " + verified.length + " managed entries" })));
      }
      const expectedHashes = {};
      for (let i = 0; i < managed.length; i++) expectedHashes[managed[i].key] = managed[i].currentHash;
      for (let i = 0; i < verified.length; i++) {
        const listing = verified[i];
        if (listing.trustStatus !== "trusted") {
          return yield* ioResolve(then(outcome({ wrote: true, verify_failed: true, reason: "post-grant verify left " + listing.key + " " + listing.trustStatus })));
        }
        if (expectedHashes[listing.key] !== listing.currentHash) {
          return yield* ioResolve(then(outcome({ wrote: true, verify_failed: true, reason: "post-grant verify reported a different hash for " + listing.key })));
        }
      }
      return yield* ioResolve(then(outcome({
        granted: true,
        wrote: true,
        entries: verified.map((listing) => ({ key: listing.key, hash: listing.currentHash }))
      })));
    });
  });
}

// plugins/provider-codex/src/integration.ts
var CODEX_INTEGRATION_STATE_ABSENT = "absent";
var CODEX_INTEGRATION_STATE_STALE_VERSION = "stale_version";
var CODEX_INTEGRATION_STATE_UNTRUSTED_HASH = "untrusted_hash";
var CODEX_INTEGRATION_STATE_INSTALLED = "installed";
var codexHookTrustCache = /* @__PURE__ */ new Map();
function* checkIntegration() {
  const path = codexHooksPath();
  if (!path || !(yield* host.io.fs.fileExists(path))) {
    return yield* emptyIntegrationStatus(path, false);
  }
  const json2 = yield* host.io.fs.readJson(path);
  if (!json2) {
    return yield* emptyIntegrationStatus(path, true);
  }
  const arr = json2.hooks && json2.hooks.SessionStart;
  const stopArr = json2.hooks && json2.hooks.Stop;
  const installed = Array.isArray(arr) && arr.some(isCodetermCodexHook);
  const stopInstalled = Array.isArray(stopArr) && stopArr.some(isCodetermCodexHook) && (host.platform() !== "windows" || stopArr.some(hasCodetermCodexWindowsCommand));
  const winScript = codexWindowsHookScriptPath();
  const winScriptText = winScript && (yield* host.io.fs.fileExists(winScript)) ? String((yield* host.io.fs.readFile(winScript)) || "") : "";
  const windowsReady = host.platform() !== "windows" || !!winScript && Array.isArray(arr) && arr.some(hasCodetermCodexWindowsCommand);
  const contractOk = host.platform() === "windows" ? isCurrentCodexHookScriptContent(winScriptText) : Array.isArray(arr) && arr.some((entry) => {
    const hk = entry && entry.hooks;
    return Array.isArray(hk) && hk.some((h) => {
      const command = String(h?.command || "");
      return command.indexOf("CODETERM_SESSION_BINDING_NONCE") !== -1 && command.indexOf("CODETERM_TAB_ID") !== -1 && command.indexOf("CODETERM_API_URL") !== -1 && command.indexOf("CODETERM_API_TOKEN") !== -1 && command.indexOf("X-CodeTerm-Hook: " + CODETERM_CODEX_HOOK_MARKER) !== -1 && !hasLiteralPort(command) && command.indexOf("/api/tabs/") !== -1;
    });
  });
  const current = installed && windowsReady && contractOk && hookTimeoutsAdequate(arr, stopArr);
  const trustState = yield* codexHookTrustState(path);
  const trustReason = trustState === "unknown" ? yield* codexHookTrustReason(path) : void 0;
  const trustOk = trustState === "trusted";
  const trustVerificationSource = yield* codexHookTrustVerificationSource(path, trustState);
  const trustVerifiedCurrent = trustState === "trusted" && trustVerificationSource === "hash_verified";
  const proposedChanges = ["SessionStart hook", "Stop hook"];
  if (!trustVerifiedCurrent) proposedChanges.push("hook trust");
  const integrationState = !installed ? CODEX_INTEGRATION_STATE_ABSENT : trustState === "disabled" || trustState === "stale" ? CODEX_INTEGRATION_STATE_UNTRUSTED_HASH : !current || !stopInstalled ? CODEX_INTEGRATION_STATE_STALE_VERSION : trustState === "unknown" || trustState === "enabled" ? "unknown" : !trustOk ? CODEX_INTEGRATION_STATE_UNTRUSTED_HASH : CODEX_INTEGRATION_STATE_INSTALLED;
  return {
    hooks_file_exists: true,
    hook_content_hash: ownedContentHash(arr, stopArr, winScriptText),
    hooks_installed: current && stopInstalled,
    session_start_hook: current,
    stop_hook: stopInstalled,
    hook_trust_state: trustState,
    hook_trust_reason: trustReason,
    hook_trust_enabled: trustState === "enabled" ? true : trustState === "disabled" ? false : null,
    hook_trust_verification_source: trustVerificationSource,
    hook_trust_verified_current: trustVerifiedCurrent,
    integration_state: integrationState,
    repair_requires_consent: integrationState !== CODEX_INTEGRATION_STATE_INSTALLED,
    hooks_owned: installed,
    hook_contract_current: current && stopInstalled,
    target: path,
    backup_exists: yield* host.io.fs.fileExists(path + ".codeterm-backup"),
    proposed_changes: proposedChanges
  };
}
function ownedContentHash(sessionStart, stop, scriptText) {
  const parts = [];
  for (const entries of [sessionStart, stop]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isCodetermCodexHook(entry)) continue;
      const hooks = entry && entry.hooks || [];
      for (const hook of hooks) {
        parts.push(String(hook?.command || ""));
        parts.push(String(hook?.commandWindows || ""));
      }
    }
  }
  parts.push(scriptText);
  return codexHookContentHash(parts.join(String.fromCharCode(0)));
}
function* emptyIntegrationStatus(path, fileExists) {
  return {
    hooks_file_exists: fileExists,
    hook_content_hash: codexHookContentHash(""),
    hooks_installed: false,
    session_start_hook: false,
    stop_hook: false,
    hook_trust_state: "missing",
    hook_trust_enabled: null,
    hook_trust_verification_source: "missing",
    hook_trust_verified_current: false,
    integration_state: CODEX_INTEGRATION_STATE_ABSENT,
    repair_requires_consent: true,
    hooks_owned: false,
    hook_contract_current: false,
    target: path || "~/.codex/hooks.json",
    backup_exists: !!path && (yield* host.io.fs.fileExists(path + ".codeterm-backup")),
    proposed_changes: ["SessionStart hook", "Stop hook", "hook trust"]
  };
}
function* installIntegrationLocked(apiPort, options) {
  void apiPort;
  if (!options || options.consent !== true) {
    return { ok: false, error: "provider integration installation requires explicit local-user consent" };
  }
  const path = codexHooksPath();
  if (!path) return { ok: false, error: "could not resolve ~/.codex/hooks.json" };
  const hooksExisted = yield* host.io.fs.fileExists(path);
  const originalHooksValue = hooksExisted ? yield* host.io.fs.readFile(path) : null;
  if (hooksExisted && typeof originalHooksValue !== "string") {
    return { ok: false, error: "could not read existing hooks JSON at " + path };
  }
  const originalHooks = typeof originalHooksValue === "string" ? originalHooksValue : "";
  let parsedHooks = {};
  if (hooksExisted) {
    try {
      parsedHooks = JSON.parse(originalHooks);
    } catch (_) {
      return { ok: false, error: "existing hooks JSON is malformed at " + path };
    }
  }
  if (!parsedHooks || typeof parsedHooks !== "object" || Array.isArray(parsedHooks)) {
    return { ok: false, error: "existing hooks JSON must contain an object at " + path };
  }
  const originalHooksJson = JSON.stringify(parsedHooks);
  const json2 = parsedHooks;
  if (json2.hooks !== void 0 && (typeof json2.hooks !== "object" || Array.isArray(json2.hooks))) {
    return { ok: false, error: "hooks is not an object" };
  }
  if (json2.hooks?.SessionStart !== void 0 && !Array.isArray(json2.hooks.SessionStart)) {
    return { ok: false, error: "hooks.SessionStart is not an array" };
  }
  if (json2.hooks?.Stop !== void 0 && !Array.isArray(json2.hooks.Stop)) {
    return { ok: false, error: "hooks.Stop is not an array" };
  }
  const configPath = codexConfigPath2();
  const configExisted = !!configPath && (yield* host.io.fs.fileExists(configPath));
  const originalConfigValue = configPath && configExisted ? yield* host.io.fs.readFile(configPath) : null;
  if (configExisted && typeof originalConfigValue !== "string") {
    return { ok: false, error: "could not read existing Codex config at " + configPath };
  }
  const originalConfig = typeof originalConfigValue === "string" ? originalConfigValue : "";
  const scriptPath = host.platform() === "windows" ? codexWindowsHookScriptPath() : null;
  const scriptExisted = !!scriptPath && (yield* host.io.fs.fileExists(scriptPath));
  const originalScriptValue = scriptExisted && scriptPath ? yield* host.io.fs.readFile(scriptPath) : null;
  if (scriptExisted && typeof originalScriptValue !== "string") {
    return { ok: false, error: "could not read existing hook script at " + scriptPath };
  }
  const originalScript = typeof originalScriptValue === "string" ? originalScriptValue : "";
  if (scriptPath && scriptExisted && !(yield* isOwnedCodexWindowsHookScript(scriptPath))) {
    return { ok: false, error: "refusing to replace unowned hook script at " + scriptPath };
  }
  const ownershipPath = codexHookTrustOwnershipPath();
  const ownershipSnapshot = ownershipPath ? yield* captureIntegrationFile(ownershipPath) : null;
  if (ownershipPath && !ownershipSnapshot) {
    return { ok: false, error: "could not read existing Codex trust ownership record" };
  }
  const artifactPaths = [
    path + ".codeterm-backup",
    path + ".codeterm-backup-state",
    ...configPath && configExisted ? [configPath + ".codeterm-backup"] : [],
    ...scriptPath ? [scriptPath + ".codeterm-backup", scriptPath + ".codeterm-backup-state"] : []
  ];
  const artifactSnapshots = yield* ioMap(artifactPaths, captureIntegrationFile);
  if (artifactSnapshots.some((snapshot) => snapshot === null)) {
    return { ok: false, error: "could not snapshot existing CodeTerm integration artifacts" };
  }
  const rollbackSnapshots = [
    { path, existed: hooksExisted, bytes: originalHooks },
    ...configPath ? [{ path: configPath, existed: configExisted, bytes: originalConfig }] : [],
    ...scriptPath ? [{ path: scriptPath, existed: scriptExisted, bytes: originalScript }] : [],
    ...ownershipSnapshot ? [ownershipSnapshot] : [],
    ...artifactSnapshots
  ];
  const fail4 = function* (error) {
    const restored = yield* restoreIntegrationFiles(rollbackSnapshots);
    invalidateCodexHookTrust(path);
    return { ok: false, error: restored ? error : error + "; exact rollback failed" };
  };
  if (!(yield* writeFileIfChanged(path + ".codeterm-backup", originalHooks)) || !(yield* writeFileIfChanged(path + ".codeterm-backup-state", hooksExisted ? "present" : "absent"))) {
    return yield* fail4("could not write recoverable backup for " + path);
  }
  if (configPath && configExisted && !(yield* writeFileIfChanged(configPath + ".codeterm-backup", originalConfig))) {
    return yield* fail4("could not write recoverable backup for " + configPath);
  }
  if (scriptPath && (!(yield* writeFileIfChanged(scriptPath + ".codeterm-backup", originalScript)) || !(yield* writeFileIfChanged(scriptPath + ".codeterm-backup-state", scriptExisted ? "present" : "absent")))) {
    return yield* fail4("could not write recoverable backup for " + scriptPath);
  }
  if (!json2.hooks) json2.hooks = {};
  for (const event of ["SessionStart", "Stop"]) {
    const existing = json2.hooks[event];
    if (existing !== void 0 && !Array.isArray(existing)) {
      return { ok: false, error: "hooks." + event + " is not an array" };
    }
    json2.hooks[event] = removeOwnedCodexHooks(existing || []);
  }
  const authH = '-H "Authorization: Bearer ${CODETERM_API_TOKEN}"';
  const nonceH = '-H "X-CodeTerm-Binding-Nonce: ${CODETERM_SESSION_BINDING_NONCE}"';
  const markerH = '-H "X-CodeTerm-Hook: ' + CODETERM_CODEX_HOOK_MARKER + '"';
  const guard = 'if [ -n "${CODETERM_API_URL:-}" ] && [ -n "${CODETERM_API_TOKEN:-}" ] && [ -n "${CODETERM_TAB_ID:-}" ] && [ -n "${CODETERM_SESSION_BINDING_NONCE:-}" ]; then ';
  const hookCmd = (route) => guard + 'curl -s -X POST "$CODETERM_API_URL/api/tabs/$CODETERM_TAB_ID/hook/' + route + `" -H 'Content-Type: application/json' -H 'X-CodeTerm-Agent-Provider: codex' ` + markerH + " " + nonceH + " " + authH + " --data-binary @- > /dev/null 2>&1 || true; fi";
  const winCmd = (route) => scriptPath ? [
    "cmd.exe /d /s /c call",
    '"' + scriptPath + '"',
    route,
    "X-CodeTerm-Hook:",
    CODETERM_CODEX_HOOK_MARKER
  ].join(" ") : hookCmd(route);
  const scriptContents = codexWindowsHookScript();
  const scriptChanged = !!scriptPath && (!scriptExisted || originalScript !== scriptContents);
  if (scriptChanged && scriptPath && !(yield* host.io.fs.writeFile(scriptPath, scriptContents))) {
    return yield* fail4("writeFile failed for " + scriptPath);
  }
  json2.hooks.SessionStart.push({
    matcher: "startup|resume|clear|compact",
    hooks: [{
      type: "command",
      command: hookCmd("session_start"),
      commandWindows: winCmd("session_start"),
      timeout: CODEX_HOOK_TIMEOUT_SECS,
      _source: CODETERM_CODEX_HOOK_MARKER
    }]
  });
  json2.hooks.Stop.push({
    hooks: [{
      type: "command",
      command: hookCmd("stop"),
      commandWindows: winCmd("stop"),
      timeout: CODEX_HOOK_TIMEOUT_SECS,
      _source: CODETERM_CODEX_HOOK_MARKER
    }]
  });
  const hooksChanged = !hooksExisted || JSON.stringify(json2) !== originalHooksJson;
  const ok = hooksChanged ? yield* host.io.fs.writeJson(path, json2) : true;
  if (ok) {
    const trust = yield* enableExistingCodexHookTrust(path);
    if (trust.write_failed) return yield* fail4("could not enable existing Codex hook trust");
    if (trust.changed) {
      if (!ownershipPath || !(yield* writeFileIfChanged(ownershipPath, path))) {
        return yield* fail4("could not record owned Codex hook trust expansion");
      }
    }
    if (scriptChanged || hooksChanged || trust.changed) invalidateCodexHookTrust(path);
    host.log("info", "[codex-plugin] SessionStart + Stop hooks installed at " + path);
    return { ok: true, hook_trust_state: trust.state };
  }
  return yield* fail4("writeJson failed for " + path);
}
function* grantIntegrationTrustLocked(managedKeys, then = (result) => result) {
  const hooksPath = codexHooksPath();
  if (!hooksPath) {
    return yield* ioResolve(then({ granted: false, wrote: false, degraded: true, verify_failed: false, reason: "could not resolve ~/.codex/hooks.json" }));
  }
  invalidateCodexHookTrust(hooksPath);
  return yield* grantCodexHookTrust({
    hooksPath,
    configPath: codexConfigPath2(),
    managedLabels: Array.isArray(managedKeys) ? managedKeys.map(String) : [],
    listCwd: host.homeDir() || "."
  }, function* (result) {
    if (result.granted) yield* cacheCodexHookTrust(hooksPath, "trusted");
    else yield* cacheCodexHookTrust(hooksPath, "unknown", result.reason);
    return yield* ioResolve(then(result));
  });
}
function* uninstallIntegrationLocked() {
  const path = codexHooksPath();
  if (!path) return { ok: true };
  let hooksOk = true;
  if (yield* host.io.fs.fileExists(path)) {
    const json2 = yield* host.io.fs.readJson(path);
    if (!json2 || !json2.hooks || typeof json2.hooks !== "object") {
      return { ok: false, error: "could not safely read hooks JSON at " + path };
    }
    const before = JSON.stringify(json2);
    if (Array.isArray(json2.hooks.SessionStart)) {
      json2.hooks.SessionStart = removeOwnedCodexHooks(json2.hooks.SessionStart);
    }
    if (Array.isArray(json2.hooks.Stop)) {
      json2.hooks.Stop = removeOwnedCodexHooks(json2.hooks.Stop);
    }
    hooksOk = before === JSON.stringify(json2) || (yield* host.io.fs.writeJson(path, json2));
  }
  const ownershipPath = codexHookTrustOwnershipPath();
  if (ownershipPath && (yield* host.io.fs.fileExists(ownershipPath))) {
    const ownedTarget = yield* host.io.fs.readFile(ownershipPath);
    if (ownedTarget === path && (yield* disableOwnedCodexHookTrust(path))) {
      yield* host.io.fs.removeFile(ownershipPath);
    }
  }
  const scriptPath = codexWindowsHookScriptPath();
  if (scriptPath && (yield* host.io.fs.fileExists(scriptPath)) && (yield* isOwnedCodexWindowsHookScript(scriptPath))) {
    yield* host.io.fs.removeFile(scriptPath);
  }
  invalidateCodexHookTrust(path);
  return hooksOk ? { ok: true } : { ok: false, error: "writeJson failed for " + path };
}
function* restoreIntegrationLocked() {
  const path = codexHooksPath();
  if (!path) return { ok: false, error: "could not resolve ~/.codex/hooks.json" };
  const backup = path + ".codeterm-backup";
  if (!(yield* host.io.fs.fileExists(backup))) return { ok: false, error: "no recoverable backup at " + backup };
  const hooks = yield* host.io.fs.readFile(backup);
  if (typeof hooks !== "string") return { ok: false, error: "restore failed for " + path };
  const hooksState = yield* host.io.fs.readFile(path + ".codeterm-backup-state");
  if (hooksState === "absent" || typeof hooksState !== "string" && hooks === "") {
    if ((yield* host.io.fs.fileExists(path)) && !(yield* host.io.fs.removeFile(path))) return { ok: false, error: "restore failed for " + path };
  } else if (!(yield* writeFileIfChanged(path, hooks))) {
    return { ok: false, error: "restore failed for " + path };
  }
  const config = codexConfigPath2();
  if (config && (yield* host.io.fs.fileExists(config + ".codeterm-backup"))) {
    const original = yield* host.io.fs.readFile(config + ".codeterm-backup");
    if (typeof original !== "string" || !(yield* writeFileIfChanged(config, original))) return { ok: false, error: "restore failed for " + config };
    const ownershipPath = codexHookTrustOwnershipPath();
    if (ownershipPath && (yield* host.io.fs.fileExists(ownershipPath))) yield* host.io.fs.removeFile(ownershipPath);
  }
  const script = host.platform() === "windows" ? codexWindowsHookScriptPath() : null;
  if (script && (yield* host.io.fs.fileExists(script + ".codeterm-backup"))) {
    const original = yield* host.io.fs.readFile(script + ".codeterm-backup");
    if (typeof original !== "string") return { ok: false, error: "restore failed for " + script };
    const scriptState = yield* host.io.fs.readFile(script + ".codeterm-backup-state");
    if (scriptState === "absent" || typeof scriptState !== "string" && original === "") {
      if ((yield* host.io.fs.fileExists(script)) && !(yield* host.io.fs.removeFile(script))) return { ok: false, error: "restore failed for " + script };
    } else if (!(yield* writeFileIfChanged(script, original))) {
      return { ok: false, error: "restore failed for " + script };
    }
  }
  invalidateCodexHookTrust(path);
  return { ok: true };
}
function* ensureIntegrationOnStartup(apiPort, install, then = (result) => result) {
  void apiPort;
  void install;
  const path = codexHooksPath();
  if (!path || !(yield* host.io.fs.fileExists(path))) return yield* ioResolve(then({ ok: true, changed: false }));
  const json2 = yield* host.io.fs.readJson(path);
  if (!json2 || !json2.hooks) return yield* ioResolve(then({ ok: true, changed: false }));
  const owned = (json2.hooks.SessionStart || []).filter(isCodetermCodexHook);
  if (owned.length === 0) return yield* ioResolve(then({ ok: true, changed: false }));
  return yield* refreshCodexHookTrustState(path, function* (trustState) {
    if (trustState === "disabled") {
      return yield* ioResolve(then({ ok: true, changed: false, reason: "Codex hook trust is disabled" }));
    }
    if (trustState === "unknown") {
      return yield* ioResolve(then({
        ok: false,
        changed: false,
        actionable: true,
        error: "Codex could not confirm hook trust: " + (yield* codexHookTrustReason(path))
      }));
    }
    const scriptPath = codexWindowsHookScriptPath();
    const scriptStale = host.platform() === "windows" && !!scriptPath && (!(yield* host.io.fs.fileExists(scriptPath)) || !isCurrentCodexHookScriptContent(String((yield* host.io.fs.readFile(scriptPath)) || "")));
    const commandStale = owned.some((entry) => {
      const hooks = entry && entry.hooks || [];
      return hooks.some(
        (hook) => {
          const command = String(hook && hook.command || "");
          return command.indexOf("$CODETERM_API_URL") === -1 || command.indexOf("${CODETERM_API_TOKEN}") === -1 || command.indexOf("$CODETERM_TAB_ID") === -1 || command.indexOf("${CODETERM_SESSION_BINDING_NONCE}") === -1 || command.indexOf("X-CodeTerm-Hook: " + CODETERM_CODEX_HOOK_MARKER) === -1 || hasLiteralPort(command) || host.platform() === "windows" && !hasCodetermCodexWindowsCommand(entry);
        }
      );
    });
    const stopEntries = json2.hooks?.Stop || [];
    const ownedStopEntries = stopEntries.filter(isCodetermCodexHook);
    const stopOwned = ownedStopEntries.length > 0;
    const stopCommandStale = host.platform() === "windows" && ownedStopEntries.some((entry) => !hasCodetermCodexWindowsCommand(entry));
    const timeoutStale = owned.some((entry) => !hasAdequateCodexHookTimeout(entry));
    const trustStale = trustState === "stale";
    if (!scriptStale && !commandStale && !timeoutStale && !stopCommandStale && stopOwned && !trustStale) {
      return yield* ioResolve(then({ ok: true, changed: false }));
    }
    return yield* ioResolve(then({
      ok: false,
      changed: false,
      actionable: true,
      error: "Codex hook repair requires recorded integration consent; open provider integration settings and approve Repair"
    }));
  });
}
function codexHooksPath() {
  const home = host.homeDir();
  if (!home) return null;
  const sep = host.platform() === "windows" ? "\\" : "/";
  return home + sep + ".codex" + sep + "hooks.json";
}
function hasLiteralPort(value) {
  return /:\d{2,5}/.test(value);
}
function hookTimeoutsAdequate(sessionStart, stop) {
  const owned = [...sessionStart || [], ...stop || []].filter(isCodetermCodexHook);
  return owned.length > 0 && owned.every(hasAdequateCodexHookTimeout);
}
function codexConfigPath2() {
  const home = host.homeDir();
  if (!home) return null;
  const sep = host.platform() === "windows" ? "\\" : "/";
  return home + sep + ".codex" + sep + "config.toml";
}
function codexWindowsHookScriptPath() {
  const home = host.homeDir();
  if (!home) return null;
  const sep = host.platform() === "windows" ? "\\" : "/";
  return home + sep + ".codex" + sep + "codeterm-session-hook.cmd";
}
function codexHookTrustOwnershipPath() {
  const config = codexConfigPath2();
  return config ? config + ".codeterm-hook-trust-owned" : null;
}
function* captureIntegrationFile(path) {
  const existed = yield* host.io.fs.fileExists(path);
  const bytes2 = existed ? yield* host.io.fs.readFile(path) : "";
  return typeof bytes2 === "string" ? { path, existed, bytes: bytes2 } : null;
}
function* writeFileIfChanged(path, contents) {
  return (yield* host.io.fs.readFile(path)) === contents || (yield* host.io.fs.writeFile(path, contents));
}
function* restoreIntegrationFiles(snapshots) {
  let restored = true;
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const snapshot = snapshots[i];
    const ok = snapshot.existed ? yield* writeFileIfChanged(snapshot.path, snapshot.bytes) : !(yield* host.io.fs.fileExists(snapshot.path)) || (yield* host.io.fs.removeFile(snapshot.path));
    restored = ok && restored;
  }
  return restored;
}
function* codexHookTrustContext(hooksPath) {
  const cfg = codexConfigPath2();
  if (!cfg || !(yield* host.io.fs.fileExists(cfg))) return null;
  const text8 = String((yield* host.io.fs.readFile(cfg)) || "");
  const block = findCodexHookTrustBlock(text8, hooksPath);
  if (block == null) return null;
  const hooks = (yield* host.io.fs.readJson(hooksPath))?.hooks;
  const labels = [];
  if ((hooks?.SessionStart || []).some(isCodetermCodexHook)) labels.push("session_start");
  if ((hooks?.Stop || []).some(isCodetermCodexHook)) labels.push("stop");
  const script = codexWindowsHookScriptPath();
  const scriptText = script && (yield* host.io.fs.fileExists(script)) ? String((yield* host.io.fs.readFile(script)) || "") : "";
  const trustFingerprint = codexHookContentHash(hookTrustConfigSections(text8));
  const hookFingerprint = codexHookContentHash([
    ownedContentHash(hooks?.SessionStart, hooks?.Stop, scriptText),
    labels.join(",")
  ].join(String.fromCharCode(0)));
  const fingerprint = codexHookContentHash([trustFingerprint, hookFingerprint].join(String.fromCharCode(0)));
  return { config: text8, block, labels, fingerprint, hookFingerprint, trustFingerprint };
}
function hookTrustConfigSections(config) {
  const sections = [];
  let active = false;
  let lines2 = [];
  for (const line of config.split(/\r?\n/)) {
    const value = line.trim();
    const header = value.startsWith("[") && value.endsWith("]");
    if (header) {
      if (active) sections.push(lines2.join("\n"));
      active = /^\[hooks\.state(?:\.|\])/.test(value);
      lines2 = active ? [line] : [];
    } else if (active) {
      lines2.push(line);
    }
  }
  if (active) sections.push(lines2.join("\n"));
  return sections.join(String.fromCharCode(0));
}
function* cacheCodexHookTrust(hooksPath, verdict, reason) {
  const context = yield* codexHookTrustContext(hooksPath);
  if (context) codexHookTrustCache.set(hooksPath, {
    fingerprint: context.fingerprint,
    hookFingerprint: context.hookFingerprint,
    trustFingerprint: context.trustFingerprint,
    verdict,
    reason
  });
}
function* codexHookTrustState(hooksPath) {
  const context = yield* codexHookTrustContext(hooksPath);
  if (!context) return "missing";
  const { block, fingerprint } = context;
  const m = block.match(/(?:^|\n)\s*enabled\s*=\s*(true|false)\s*(?:\n|$)/);
  if (m && m[1] === "false") return "disabled";
  if (/(?:^|\n)\s*trusted_hash\s*=/.test(block)) {
    if (!context.labels.includes("session_start")) return "unknown";
    const cached = codexHookTrustCache.get(hooksPath);
    return cached?.fingerprint === fingerprint ? cached.verdict : "unknown";
  }
  if (m) return "unknown";
  return "missing";
}
function* codexHookTrustReason(hooksPath) {
  const context = yield* codexHookTrustContext(hooksPath);
  if (!context) return "Codex hook trust configuration is unavailable";
  const cached = codexHookTrustCache.get(hooksPath);
  if (cached?.fingerprint === context.fingerprint && cached.reason) return cached.reason;
  return "Codex has not confirmed the current hook hash";
}
function* codexHookTrustVerificationSource(hooksPath, state) {
  if (state === "disabled") return "disabled";
  if (state === "missing") return "missing";
  const context = yield* codexHookTrustContext(hooksPath);
  if (!context || !context.labels.includes("session_start")) return "unverified";
  const cached = codexHookTrustCache.get(hooksPath);
  if (cached?.fingerprint !== context.fingerprint) return "unverified";
  return cached.verdict === "trusted" ? "hash_verified" : "cached";
}
function invalidateCodexHookTrust(hooksPath) {
  codexHookTrustCache.delete(hooksPath);
}
function* refreshCodexHookTrustState(hooksPath, then = (verdict) => verdict) {
  const context = yield* codexHookTrustContext(hooksPath);
  if (!context) return yield* ioResolve(then("missing"));
  if (/(?:^|\n)\s*enabled\s*=\s*false\s*(?:\n|$)/.test(context.block)) return yield* ioResolve(then("disabled"));
  if (!/(?:^|\n)\s*trusted_hash\s*=/.test(context.block)) return yield* ioResolve(then(yield* codexHookTrustState(hooksPath)));
  const cached = codexHookTrustCache.get(hooksPath);
  if (cached?.fingerprint === context.fingerprint) return yield* ioResolve(then(cached.verdict));
  if (!context.labels.includes("session_start")) return yield* ioResolve(then("unknown"));
  return yield* inspectCodexHookTrust({
    hooksPath,
    config: context.config,
    managedLabels: context.labels,
    listCwd: host.homeDir() || "."
  }, function* (inspected) {
    const current = yield* codexHookTrustContext(hooksPath);
    if (current?.fingerprint !== context.fingerprint) return yield* ioResolve(then("unknown"));
    codexHookTrustCache.set(hooksPath, {
      fingerprint: context.fingerprint,
      hookFingerprint: context.hookFingerprint,
      trustFingerprint: context.trustFingerprint,
      verdict: inspected.verdict,
      reason: inspected.reason
    });
    return yield* ioResolve(then(inspected.verdict));
  });
}
function* enableExistingCodexHookTrust(hooksPath) {
  const cfg = codexConfigPath2();
  if (!cfg || !(yield* host.io.fs.fileExists(cfg))) return { state: "missing", changed: false, write_failed: false };
  const text8 = String((yield* host.io.fs.readFile(cfg)) || "");
  if (!text8) return { state: "missing", changed: false, write_failed: false };
  const span = findCodexHookTrustBlockSpan(text8, hooksPath);
  if (!span) return { state: "missing", changed: false, write_failed: false };
  const block = text8.substring(span.start, span.end);
  if (!/(?:^|\n)\s*enabled\s*=\s*false\s*(?:\n|$)/.test(block)) {
    const current = yield* codexHookTrustState(hooksPath);
    const state = current === "enabled" || current === "trusted" ? current : "unknown";
    return { state, changed: false, write_failed: false };
  }
  const nextBlock = block.replace(/(^|\n)(\s*enabled\s*=\s*)false(\s*(?:\n|$))/, "$1$2true$3");
  const next = text8.substring(0, span.start) + nextBlock + text8.substring(span.end);
  return (yield* host.io.fs.writeFile(cfg, next)) ? { state: "enabled", changed: true, write_failed: false } : { state: "unknown", changed: false, write_failed: true };
}
function* disableOwnedCodexHookTrust(hooksPath) {
  const cfg = codexConfigPath2();
  if (!cfg || !(yield* host.io.fs.fileExists(cfg))) return true;
  const text8 = yield* host.io.fs.readFile(cfg);
  if (typeof text8 !== "string") return false;
  const span = findCodexHookTrustBlockSpan(text8, hooksPath);
  if (!span) return true;
  const block = text8.substring(span.start, span.end);
  const nextBlock = block.replace(/(^|\n)(\s*enabled\s*=\s*)true(\s*(?:\n|$))/, "$1$2false$3");
  if (nextBlock === block) return true;
  const next = text8.substring(0, span.start) + nextBlock + text8.substring(span.end);
  return yield* host.io.fs.writeFile(cfg, next);
}
function findCodexHookTrustBlock(text8, hooksPath) {
  const span = findCodexHookTrustBlockSpan(text8, hooksPath);
  return span ? text8.substring(span.start, span.end) : null;
}
function findCodexHookTrustBlockSpan(text8, hooksPath) {
  const lines2 = text8.split("\n");
  const marker = normalizeCodexHookKey(hooksPath + ":session_start:");
  let offset = 0;
  for (let i = 0; i < lines2.length; i++) {
    const line = lines2[i];
    const trimmed = line.trim();
    const rawKey = hookTrustKeyFromHeader(trimmed);
    if (rawKey !== null && normalizeCodexHookKey(rawKey).startsWith(marker)) {
      const start = offset;
      let end = text8.length;
      let scanOffset = offset + line.length + 1;
      for (let j = i + 1; j < lines2.length; j++) {
        const t = lines2[j].trim();
        if (t.charAt(0) === "[" && t.charAt(t.length - 1) === "]") {
          end = scanOffset;
          break;
        }
        scanOffset += lines2[j].length + 1;
      }
      return { start, end };
    }
    offset += line.length + 1;
  }
  return null;
}
function hookTrustKeyFromHeader(header) {
  const prefix = "[hooks.state.";
  if (!header.startsWith(prefix) || !header.endsWith("]")) return null;
  const raw = header.slice(prefix.length, -1).trim();
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1).replace(/\\\\/g, "\\").replace(/\\\"/g, '"');
    }
  }
  return null;
}
function normalizeCodexHookKey(value) {
  const normalized = value.replace(/\\/g, "/");
  return host.platform() === "windows" ? normalized.toLowerCase() : normalized;
}
function hasCodetermCodexWindowsCommand(entry) {
  const hooks = entry && entry.hooks;
  if (!Array.isArray(hooks)) return false;
  for (let i = 0; i < hooks.length; i++) {
    const hook = hooks[i];
    if (!hook) continue;
    const command = String(hook.commandWindows || "");
    const fullCommand = String(hook.command || "") + "\n" + command;
    const owned = fullCommand.indexOf("X-CodeTerm-Hook: " + CODETERM_CODEX_HOOK_MARKER) !== -1 || fullCommand.indexOf("X-CodeTerm-Hook:" + CODETERM_CODEX_HOOK_MARKER) !== -1 || hook._source === CODETERM_CODEX_HOOK_MARKER;
    if (owned && command.startsWith('cmd.exe /d /s /c call "') && command.indexOf("codeterm-session-hook.cmd") !== -1) {
      return true;
    }
  }
  return false;
}
function integrationLockPaths() {
  return [codexHooksPath() && codexHooksPath() + ".codeterm-integration.lock", codexConfigPath2() && codexConfigPath2() + ".project-trust.lock"].filter((path) => !!path);
}
function* installIntegration(apiPort, options) {
  if (options?.consent !== true) return yield* installIntegrationLocked(apiPort, options);
  return yield* ioFileTransaction(host.io.fs, integrationLockPaths(), function* () {
    return yield* installIntegrationLocked(apiPort, options);
  });
}
function* grantIntegrationTrust(managedKeys, then = (value) => value) {
  return yield* ioFileTransaction(host.io.fs, integrationLockPaths(), function* () {
    return yield* grantIntegrationTrustLocked(managedKeys, then);
  });
}
function* uninstallIntegration() {
  return yield* ioFileTransaction(host.io.fs, integrationLockPaths(), uninstallIntegrationLocked);
}
function* restoreIntegration() {
  return yield* ioFileTransaction(host.io.fs, integrationLockPaths(), restoreIntegrationLocked);
}

// plugins/provider-codex/src/plugin.ts
function profileSweepHost() {
  return {
    platform: () => host.platform(),
    homeDir: () => host.homeDir(),
    log: (level, message) => host.log(level, message),
    io: host.io
  };
}
var TITLE_RE = /codex/i;
var OUTPUT_FINGERPRINTS = [
  "OpenAI Codex",
  "permissions: YOLO mode",
  "permissions: read-only",
  "Would you like to run the following command",
  "Would you like to make the following edits",
  "approve network access",
  "Would you like to grant these permissions",
  "codex>"
];
var TUI_FRAGMENTS = ["openai codex", "ctrl+c to cancel"];
var ASSIGNED_TASK_START_PROMPT = "Execute the assigned task. Follow the provided developer instructions.";
var IDLE_WAKEUP_START_PROMPT = "You are a newly started agent. Wait for instructions from the user or your orchestration parent.";
function starterPrompt(params) {
  if (params.starterPromptText) return params.starterPromptText;
  if (params.starterPrompt === "no_starter") return void 0;
  if (params.starterPrompt === "idle_wakeup") return IDLE_WAKEUP_START_PROMPT;
  if (params.starterPrompt === "team_bootstrap") throw new Error("team_bootstrap requires host starterPromptText");
  return ASSIGNED_TASK_START_PROMPT;
}
function requireDirectResume(command) {
  const message = "CodeTerm cannot resume Codex: this shell's codex must support --no-daemon (Codex 0.156.0+). Update the resolved CLI with codex update, then retry.";
  if (host.platform() === "windows") {
    return `& { $ctCodexResumeSupported = $false; try { codex resume --no-daemon --help *> $null; $ctCodexResumeSupported = $LASTEXITCODE -eq 0 } catch {}; if ($ctCodexResumeSupported) { ${command} } else { throw '${message.replace(/'/g, "''")}' } }`;
  }
  return `if codex resume --no-daemon --help >/dev/null 2>&1; then ${command}; else printf '%s\\n' '${message.replace(/'/g, "'\\''")}' >&2; false; fi`;
}
function windowsProfileCommand(parts, taskPath, instanceId) {
  const quotedInstanceId = host.shell.quoteFor(instanceId, host.platform());
  const taskSetup = taskPath ? `$ctTaskInstructions = [System.IO.File]::ReadAllText(${host.shell.quoteFor(taskPath, host.platform())}, [System.Text.Encoding]::UTF8); $ctTaskInstructions = $ctTaskInstructions.Replace("\`r\`n", "\`n").Replace("\`r", "\`n"); $ctTaskJson = ($ctTaskInstructions | ConvertTo-Json -Compress); ` : "$ctTaskJson = $null; ";
  const profileValue = taskPath ? `('# codeterm-instance: ' + $ctInstanceId + "\`n" + 'developer_instructions = ' + $ctTaskJson)` : "('# codeterm-instance: ' + $ctInstanceId)";
  const prefix = "$PSNativeCommandArgumentPassing = 'Standard'; $ctTabId = $env:CODETERM_TAB_ID; if (-not $ctTabId) { throw 'CODETERM_TAB_ID is required for a per-tab Codex profile' }; " + taskSetup + `$ctProfileSuffix = $ctTabId -replace '[^A-Za-z0-9_-]', '-'; $ctProfileName = 'codeterm-' + $ctProfileSuffix; $ctProfilePath = Join-Path $env:USERPROFILE ('.codex\\' + $ctProfileName + '.config.toml'); $ctInstanceId = ${quotedInstanceId}; if (Test-Path -LiteralPath $ctProfilePath) { $ctPriorReleased = $false; try { if ($env:CODETERM_API_URL -and $env:CODETERM_API_TOKEN) { $ctPriorReleaseUri = $env:CODETERM_API_URL.TrimEnd('/') + '/api/tabs/' + [uri]::EscapeDataString($ctTabId) + '/launch-artifacts/release'; $ctPriorRelease = Invoke-RestMethod -Method Post -Uri $ctPriorReleaseUri -Headers @{ Authorization = ('Bearer ' + $env:CODETERM_API_TOKEN) } -ContentType 'application/json' -Body '{}' -ErrorAction Stop; $ctPriorReleased = [bool]$ctPriorRelease.released } } catch { Write-Warning 'Codex project trust carry-over was not confirmed'; }; if (-not $ctPriorReleased) { $ctOwnsPriorProfile = $false; try { $ctOwnsPriorProfile = ([System.IO.File]::ReadAllLines($ctProfilePath) | Select-Object -First 1) -eq ('# codeterm-instance: ' + $ctInstanceId) } catch {}; if ($ctOwnsPriorProfile) { $ctPreservedProfilePath = Join-Path $env:USERPROFILE ('.codex\\' + $ctProfileName + '-preserved.config.toml'); $ctExistingPreserved = Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.codex') -Filter ($ctProfileName + '-preserved*.config.toml') -File -ErrorAction SilentlyContinue | Select-Object -First 1; if (-not $ctExistingPreserved -and -not (Test-Path -LiteralPath $ctPreservedProfilePath)) { try { [System.IO.File]::Move($ctProfilePath, $ctPreservedProfilePath); Write-Warning 'Unreleased Codex profile was preserved'; } catch {} } }; if ((Test-Path -LiteralPath $ctProfilePath) -or -not $ctOwnsPriorProfile) { $ctProfileName = $ctProfileName + '-retry-' + $PID + '-' + [DateTime]::UtcNow.Ticks; $ctProfilePath = Join-Path $env:USERPROFILE ('.codex\\' + $ctProfileName + '.config.toml'); Write-Warning 'Unreleased Codex profile was retained; using a separate profile for this launch'; } } }; [System.IO.File]::WriteAllText($ctProfilePath, ${profileValue}, [System.Text.UTF8Encoding]::new($false)); $ctProfileReleased = $false; try { try { `;
  const suffix = " } finally { if (Test-Path -LiteralPath $ctProfilePath) { $ctProfileReleased = $false; try { if ($env:CODETERM_API_URL -and $env:CODETERM_API_TOKEN) { $ctReleaseUri = $env:CODETERM_API_URL.TrimEnd('/') + '/api/tabs/' + [uri]::EscapeDataString($ctTabId) + '/launch-artifacts/release'; $ctRelease = Invoke-RestMethod -Method Post -Uri $ctReleaseUri -Headers @{ Authorization = ('Bearer ' + $env:CODETERM_API_TOKEN) } -ContentType 'application/json' -Body '{}' -ErrorAction Stop; $ctProfileReleased = [bool]$ctRelease.released } } catch { Write-Warning 'Codex profile retained because project trust could not be persisted'; }; } } } finally { if ($ctProfileReleased -and (Test-Path -LiteralPath $ctProfilePath)) { Remove-Item -LiteralPath $ctProfilePath -Force -ErrorAction SilentlyContinue } }";
  return prefix + parts.join(" ") + suffix;
}
function quoteCodexArg(value, platform) {
  const argument = platform === "windows" ? value.replace(/"/g, '\\"') : value;
  return host.shell.quoteFor(argument, platform);
}
function hasPromptAndStatusFooter(screen) {
  if (screen.indexOf("\u203A") === -1) return false;
  return screen.split(/\r?\n/).some((line) => {
    const separator = line.indexOf(" \xB7 ");
    if (separator === -1) return false;
    return /(?:[a-z]:\\|\/)/i.test(line.slice(separator + 3));
  });
}
var plugin = {
  usageAccounting: () => "transcript",
  parseUsageRecord,
  ...runPromptSteps(() => host.agentRun, { sandbox: "read-only" }),
  ...cloudExports(() => host),
  mcpConfig: (request2) => runMcpConfig(host, codexMcpDialect, request2),
  runAgentTask,
  abortAgentTask,
  sessionResume: () => ({ exact: true }),
  runtimeStoredHistory,
  runtimeStoredRecords,
  *runtimeStoredHistoryAvailable(cwd, sessionId) {
    const path = yield* sessionFilePath(cwd, sessionId);
    return storedHistoryAvailable(sessionId, path ? yield* host.io.fs.readFileHead(path, 262144) : null);
  },
  runtimePlan,
  runtimeResponse,
  runtimeReduce,
  starterPromptText(prompt) {
    return prompt === "team_bootstrap" ? void 0 : starterPrompt({ starterPrompt: prompt });
  },
  detectFromTitle(title) {
    return TITLE_RE.test(String(title || ""));
  },
  detectFromOutput(text8) {
    const t = String(text8 || "");
    for (let i = 0; i < OUTPUT_FINGERPRINTS.length; i++) {
      if (t.indexOf(OUTPUT_FINGERPRINTS[i]) !== -1) return true;
    }
    return false;
  },
  screenHasTui(screen) {
    const text8 = String(screen || "");
    const lower = text8.toLowerCase();
    for (let i = 0; i < TUI_FRAGMENTS.length; i++) {
      if (lower.indexOf(TUI_FRAGMENTS[i]) !== -1) return true;
    }
    return hasPromptAndStatusFooter(text8);
  },
  isOutputNoise(text8) {
    const trimmed = String(text8 || "").trim();
    if (!trimmed) return true;
    for (let i = 0; i < trimmed.length; i++) {
      const c = trimmed[i];
      if (c !== "\u2500" && c !== "\u2501" && c !== "\u2550" && c !== " " && c !== "	" && c !== "\n" && c !== "\r") {
        return false;
      }
    }
    return true;
  },
  hasEventMarkers(chunk) {
    const c = String(chunk || "");
    return c.indexOf("Would you like") !== -1 || c.indexOf("approve") !== -1 || c.indexOf("run the following") !== -1 || c.indexOf("make the following") !== -1 || c.indexOf("grant these permissions") !== -1 || // screen off the auto-approve path; the universal numbered parser then extracts.
    c.indexOf("to confirm") !== -1 || c.indexOf("esc to go back") !== -1 || c.indexOf("Select Model") !== -1 || c.indexOf("Select Reasoning") !== -1 || c.indexOf("\u203A") !== -1 || c.indexOf("\u276F") !== -1;
  },
  detectEvents(text8) {
    const t = String(text8 || "");
    const events = [];
    if (t.indexOf("Would you like to run the following command") !== -1 || t.indexOf("Would you like to make the following edits") !== -1 || t.indexOf("Do you want to approve network access") !== -1 || t.indexOf("Would you like to grant these permissions") !== -1) {
      events.push("permission_request");
    }
    return events;
  },
  updatePromptSafeChoice,
  pureScreenParsers: () => true,
  parsePrompt(text8) {
    return parseCodexPrompt(String(text8 || ""));
  },
  parseDirectoryTrustPrompt(text8) {
    return parseCodexFolderTrustPrompt(String(text8 || ""));
  },
  buildPromptResponse(optionIndex, screen) {
    return responseKeysForIndex(optionIndex, String(screen || ""));
  },
  directoryTrustPromptResponse(screen) {
    const view = String(screen || "");
    const prompt = classifyCodexFolderTrustPrompt(view);
    if (!prompt || prompt.kind !== "active") return null;
    if (prompt.affirmativeIndex !== 0) return [];
    if (!prompt.affirmativeSelected && responseKeysForIndex(prompt.affirmativeIndex, view)[0] === "DQ==") {
      return [];
    }
    return responseKeysForIndex(prompt.affirmativeIndex, view).slice(0, 1);
  },
  // Codex CLI has no model-list subcommand; its local cache is the only sync account-scoped source. Missing => seed.
  *discoverModels() {
    return yield* discoverCodexModels();
  },
  *checkForUpdate() {
    return yield* checkCodexUpdate(host);
  },
  providerSelfUpdateCapability() {
    return codexSelfUpdateCapability;
  },
  *releaseTabLaunchArtifacts(tabId, instanceId) {
    return yield* releaseCodexProfile(profileSweepHost(), tabId, instanceId);
  },
  *folderTrustAnswered(tabId, instanceId) {
    return yield* carryCodexProjectTrustForTab(profileSweepHost(), tabId, instanceId);
  },
  *isDirectoryTrusted(path) {
    return yield* isCodexDirectoryTrusted(profileSweepHost(), path);
  },
  *directoryTrustState(path, skipPermissions) {
    return yield* codexDirectoryTrustState(profileSweepHost(), path, skipPermissions);
  },
  *sweepLaunchArtifacts(request2) {
    return yield* manageCodexProfiles(profileSweepHost(), request2.liveTabIds, request2.instanceId, request2.confirm, request2.includeLegacy, request2.goneInstanceIds);
  },
  *buildLaunchSpec(input) {
    return yield* buildCodexLaunchSpec(input, starterPrompt);
  },
  *buildLaunchCommand(params) {
    const spec = yield* buildCodexLaunchSpec(params || {}, starterPrompt);
    if (spec) return codexCommandFromSpec(spec);
    const p = params || {};
    const parts = ["codex", ...CODEX_LAUNCH_CONFIG];
    if (p.skipPermissions) {
      parts.push("--dangerously-bypass-approvals-and-sandbox");
      parts.push("--dangerously-bypass-hook-trust");
    }
    if (p.args && p.args.length > 0) {
      for (let i = 0; i < p.args.length; i++) parts.push(quoteCodexArg(String(p.args[i]), host.platform()));
    }
    if (p.task?.trim()) {
      const instanceId = typeof p.instanceId === "string" && /^[A-Za-z0-9_-]+$/.test(p.instanceId) ? p.instanceId : null;
      if (host.platform() === "windows" && !instanceId) {
        return "Write-Error 'CodeTerm refused the Codex launch: instance identity is missing, so a per-tab profile cannot be safely owned'; exit 1";
      }
      const instructions = withLaunchMarker(p.task, typeof p.launchMarker === "string" ? p.launchMarker : void 0);
      const taskPath = yield* host.io.fs.writeTempFile(instructions, ".ct-task.md");
      if (!taskPath) throw new Error("failed to write Codex task instructions");
      const quotedPath = host.shell.quoteFor(taskPath, host.platform());
      if (host.platform() === "windows") {
        parts.push("--profile");
        parts.push("$ctProfileName");
      } else {
        parts.push("-c");
        parts.push(`"developer_instructions=$(cat ${quotedPath})"`);
      }
      const prompt = starterPrompt(p);
      if (prompt) {
        parts.push("--");
        parts.push(host.shell.quoteFor(prompt, host.platform()));
      }
      if (host.platform() === "windows") {
        return windowsProfileCommand(parts, taskPath, instanceId);
      }
    }
    parts.push(...hostOwnedCodexLaunchArgs(p.hostOwned));
    return parts.join(" ");
  },
  *buildResumeCommand(sessionId, skipPermissions) {
    const spec = yield* buildCodexLaunchSpec({ resume: { sessionId, skipPermissions } }, starterPrompt);
    if (spec) return codexCommandFromSpec(spec);
    const parts = ["codex", ...CODEX_LAUNCH_CONFIG, "resume"];
    if (skipPermissions) {
      parts.push("--dangerously-bypass-approvals-and-sandbox");
      parts.push("--dangerously-bypass-hook-trust");
    }
    const uuid = extractSessionUuid(sessionId) || sessionId;
    parts.push(host.shell.quoteFor(uuid, host.platform()), "--no-daemon");
    return requireDirectResume(parts.join(" "));
  },
  *buildResumeCommandWithContext(params) {
    const spec = yield* buildCodexLaunchSpec({ resume: params }, starterPrompt);
    if (spec) return codexCommandFromSpec(spec);
    const p = params || {};
    const platform = host.platform();
    const parts = ["codex", ...CODEX_LAUNCH_CONFIG, "resume"];
    if (p.skipPermissions) {
      parts.push("--dangerously-bypass-approvals-and-sandbox");
      parts.push("--dangerously-bypass-hook-trust");
    }
    const uuid = extractSessionUuid(String(p.sessionId || "")) || String(p.sessionId || "");
    parts.push(host.shell.quoteFor(uuid, platform), "--no-daemon");
    if (Array.isArray(p.args)) {
      for (const arg of p.args) parts.push(quoteCodexArg(String(arg), platform));
    }
    parts.push(...hostOwnedCodexLaunchArgs(p.hostOwned));
    if (platform === "windows") {
      const instanceId = typeof p.instanceId === "string" && /^[A-Za-z0-9_-]+$/.test(p.instanceId) ? p.instanceId : null;
      if (!instanceId) {
        return "Write-Error 'CodeTerm refused the Codex resume: instance identity is missing, so a per-tab profile cannot be safely owned'; exit 1";
      }
      parts.push("--profile", "$ctProfileName");
      return requireDirectResume(windowsProfileCommand(parts, null, instanceId));
    }
    return requireDirectResume(parts.join(" "));
  },
  *sessionFilePath(_cwd, sessionId) {
    return yield* sessionFilePath(_cwd, sessionId);
  },
  *sessionExists(cwd, sessionId) {
    return yield* sessionExists(cwd, sessionId);
  },
  *detectLaunchSession(evidence) {
    return yield* detectCodexLaunchSession(evidence);
  },
  // Codex 0.153 has no per-session JSONL transcript; keep the path capability honest.
  *sessionJsonlPath(cwd, sessionId) {
    return yield* sessionFilePath(cwd, sessionId);
  },
  // Duplicated by design across provider bundles (QuickJS, no imports) — parity guarded by provider-helper-parity.test.ts.
  parseSessionObservations,
  parseSessionDelta,
  parseSessionRecords(records, meta) {
    return { ...parseSessionDelta(records, meta.sourceKey ? { session_key: meta.sourceKey, from_offset: meta.fromOffset } : void 0), new_offset: meta.newOffset };
  },
  *detectSessionId(cwd, exclude, maxAgeMs) {
    return yield* detectSessionId(cwd, exclude, maxAgeMs);
  },
  *checkIntegration() {
    return yield* checkIntegration();
  },
  *installIntegration(apiPort, options) {
    return yield* installIntegration(apiPort, options);
  },
  // Codex is the only hash authority; the grant lane never computes a trust hash CodeTerm-side.
  *grantIntegrationTrust(managedKeys) {
    return yield* grantIntegrationTrust(managedKeys);
  },
  *uninstallIntegration() {
    return yield* uninstallIntegration();
  },
  *restoreIntegration() {
    return yield* restoreIntegration();
  },
  *ensureIntegrationOnStartup(apiPort) {
    return yield* ensureIntegrationOnStartup(apiPort, function* (port, options) {
      return yield* installIntegration(port, options);
    });
  },
  // Parse the `/status` TUI screen into a UsageSnapshot; gauges report "% left", snapshot stores "% used".
  parseUsage(rawText, nowMs) {
    return parseCodexUsage(rawText, nowMs);
  },
  *fetchUsage() {
    return yield* fetchCodexUsage(host);
  },
  *accountIdentity() {
    return yield* codexAccountIdentity();
  },
  detectActiveSession(_cwd, _currentSid) {
    return null;
  },
  *enumerateSessions() {
    return yield* enumerateSessions();
  },
  *findSession(sessionId) {
    return yield* findSession(sessionId);
  },
  // Read the exact model identity from this session's latest turn context.
  *detectSessionModel(cwd, sessionId) {
    return yield* detectSessionModel(cwd, sessionId);
  },
  *detectSessionReasoningEffort(cwd, sessionId) {
    return yield* detectSessionReasoningEffort(cwd, sessionId);
  },
  // Mirror native parse_session_messages for response_item message blocks.
  parseSessionMessages,
  parseSessionMessageRecords(records) {
    return parseSessionMessages(records);
  },
  classifyTabState(snapshot) {
    return classifyCodexTabState(snapshot, host.unixNowMs());
  },
  classifiedPromptAutoResponse(state, screen) {
    if (state !== "update_prompt") return null;
    const options = parseMenuOptions(screen);
    if (!options.some((option) => /\bupdate\b/i.test(option.label))) return null;
    return options.filter((option) => option.label === "Skip").length === 1 ? "skip" : null;
  }
};
var commandPairingSessions = /* @__PURE__ */ new Map();
var MAX_PAIRING_SESSIONS = 32;
var MAX_PENDING_CALLS_PER_SESSION = 64;
function commandPairingState(context) {
  const sessionKey = typeof context?.session_key === "string" ? context.session_key : "";
  const offset = context?.from_offset;
  if (!sessionKey || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    return { pending: /* @__PURE__ */ new Map(), fileChanges: /* @__PURE__ */ new Map() };
  }
  let state = commandPairingSessions.get(sessionKey);
  if (state && state.lastOffset !== void 0 && offset <= state.lastOffset) {
    commandPairingSessions.delete(sessionKey);
    state = void 0;
  }
  if (!state) state = { pending: /* @__PURE__ */ new Map(), fileChanges: /* @__PURE__ */ new Map(), sessionKey };
  state.lastOffset = offset;
  commandPairingSessions.delete(sessionKey);
  commandPairingSessions.set(sessionKey, state);
  while (commandPairingSessions.size > MAX_PAIRING_SESSIONS) {
    const oldest = commandPairingSessions.keys().next().value;
    if (typeof oldest !== "string") break;
    commandPairingSessions.delete(oldest);
  }
  return state;
}
function trimPendingCalls(state) {
  while (state.fileChanges.size > MAX_PENDING_CALLS_PER_SESSION) {
    const oldest = state.fileChanges.keys().next().value;
    if (typeof oldest !== "string") break;
    state.fileChanges.delete(oldest);
  }
  while (state.pending.size > MAX_PENDING_CALLS_PER_SESSION) {
    const oldest = state.pending.keys().next().value;
    if (typeof oldest !== "string") break;
    state.pending.delete(oldest);
  }
}
function clearTurnPairings(state, turnId) {
  for (const [callId, call] of state.fileChanges) {
    if (call.turnId === turnId) state.fileChanges.delete(callId);
  }
  for (const [callId, call] of state.pending) {
    if (call.turnId === turnId) state.pending.delete(callId);
  }
}
function commandPairingResult(call) {
  if (call.commandResults.length === 0) return {};
  const results = [...call.commandResults].sort((left, right) => Number(left.command_index) - Number(right.command_index));
  const failed2 = results.find((result) => result.tool_status === "error");
  const complete = results.length === call.commandCount;
  const durations = results.map((result) => result.tool_duration_ms);
  const completeDurations = complete && durations.every((duration) => typeof duration === "number");
  const failureCode = failed2 && typeof failed2.tool_exit_code === "number" && failed2.tool_exit_code !== 0 ? failed2.tool_exit_code : void 0;
  return {
    tool_wrapper_detail: results.map((result) => result.wrapper_detail).join("\n\n"),
    tool_command_results: results,
    ...failed2 ? { tool_status: "error", is_error: true } : complete ? { tool_status: "success", is_error: false } : {},
    ...failureCode !== void 0 ? { tool_exit_code: failureCode } : complete ? { tool_exit_code: 0 } : {},
    ...completeDurations ? { tool_duration_ms: durations.reduce((sum, duration) => sum + Number(duration), 0) } : {}
  };
}
function callTurnId(payload) {
  if (typeof payload.turn_id === "string") return payload.turn_id;
  const metadata = payload.internal_chat_message_metadata_passthrough;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return void 0;
  const turnId = metadata.turn_id;
  return typeof turnId === "string" && turnId ? turnId : void 0;
}
function pairCommandExecution(item, turnId, state) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const execution = item;
  if (execution.type !== "CommandExecution") return false;
  const wrapper = unwrapCommandExecution(execution.command);
  const currentTurn = typeof turnId === "string" ? turnId : "";
  if (!wrapper || !currentTurn) return false;
  const candidates = Array.from(state.pending.values()).filter((call2) => call2.turnId === currentTurn && call2.commands.some((command, index) => command === wrapper.command && !call2.completedCommands.has(index)));
  if (candidates.length !== 1) return false;
  const call = candidates[0];
  const commandIndex = call.commands.findIndex((command, index) => command === wrapper.command && !call.completedCommands.has(index));
  const activity = completedActivity(item, null, null, turnId);
  const toolData = activity?.blocks.find((block) => block.kind === "tool_use")?.data;
  if (!toolData) return false;
  call.completedCommands.add(commandIndex);
  call.commandResults.push({
    command_index: commandIndex,
    command: wrapper.command,
    wrapper_detail: wrapper.detail,
    ...toolData.tool_status !== void 0 ? { tool_status: toolData.tool_status } : {},
    ...toolData.tool_exit_code !== void 0 ? { tool_exit_code: toolData.tool_exit_code } : {},
    ...toolData.tool_duration_ms !== void 0 ? { tool_duration_ms: toolData.tool_duration_ms } : {}
  });
  return true;
}
function nestedApplyPatch(raw) {
  const call = /\btools\.apply_patch\(\s*([A-Za-z_$][\w$]*|"(?:\\.|[^"\\])*")\s*\)/.exec(raw);
  if (!call) return null;
  let literal = call[1];
  if (literal.charAt(0) !== '"') {
    const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const declaration = new RegExp(`\\b(?:const|let)\\s+${escaped}\\s*=\\s*("(?:\\\\.|[^"\\\\])*")\\s*;`).exec(raw);
    if (!declaration) return null;
    literal = declaration[1];
  }
  try {
    const patch = JSON.parse(literal);
    return typeof patch === "string" && patch.includes("*** Begin Patch") && patch.includes("*** End Patch") ? patch : null;
  } catch (_) {
    return null;
  }
}
function canonicalToolFields(name, input) {
  const fields = baseToolFields(name, input);
  return { ...fields, tool_title: actionTitle(fields) };
}
function baseToolFields(name, input) {
  const raw = typeof input.raw === "string" ? input.raw : "";
  const command = typeof input.command === "string" ? input.command : typeof input.cmd === "string" ? input.cmd : "";
  const script = name === "exec" && raw ? summarizeExecScript(raw) : null;
  const shell = raw ? unwrapShellCommand(raw) : null;
  const patch = typeof input.patch === "string" ? input.patch : name === "apply_patch" && typeof input.input === "string" ? input.input : "";
  const edits = patch ? patchEdits(patch) : [];
  if (script) return { tool_kind: script.kind, tool_summary: script.summary, tool_detail: script.detail };
  if (shell) return { tool_kind: "command", tool_summary: shell.command, tool_detail: shell.command };
  if (command.trim()) return { tool_kind: "command", tool_summary: command.trim(), tool_detail: command.trim() };
  if (edits.length > 0) return { tool_kind: "edit", tool_summary: edits[0].path, tool_detail: patch, tool_edits: edits };
  if (patch.indexOf("*** Begin Patch") >= 0) return { tool_kind: "edit", tool_summary: "Apply patch", tool_detail: patch, tool_edits: [] };
  return { tool_kind: "generic", tool_summary: name || "Tool call", tool_detail: name || "Tool call" };
}
function isValidCodexSessionDelta(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (v.type === "event_msg") {
    if (!v.payload || typeof v.payload !== "object" || Array.isArray(v.payload)) return false;
    return v.payload.type === "patch_apply_end" || v.payload.type === "item_completed" || v.payload.type === "web_search_end" || v.payload.type === "image_generation_end" || v.payload.type === "task_started" || v.payload.type === "task_complete" || v.payload.type === "turn_aborted" || v.payload.type === "context_compacted" || v.payload.type === "thread_goal_updated" && sessionIntentFromPayload(v.payload) !== null || v.payload.type === "sub_agent_activity";
  }
  if (v.type !== "response_item") return false;
  if (!v.payload || typeof v.payload !== "object" || Array.isArray(v.payload)) return false;
  const kind = v.payload.type;
  if (kind !== "message" && kind !== "reasoning" && kind !== "agent_message" && kind !== "function_call" && kind !== "function_call_output" && kind !== "custom_tool_call" && kind !== "custom_tool_call_output" && kind !== "context_compacted" && kind !== "thread_goal_updated") {
    return false;
  }
  return true;
}
function cleanIntentValue(value) {
  if (typeof value !== "string") return void 0;
  const cleaned = value.trim();
  return cleaned && !/[\u0000-\u001f\u007f]/.test(cleaned) ? cleaned : void 0;
}
function sessionIntentFromPayload(payload) {
  const title = cleanIntentValue(payload.title) || cleanIntentValue(payload.thread_name);
  const goal = cleanIntentValue(payload.goal) || cleanIntentValue(payload.thread_goal);
  if (!title && !goal) return null;
  return {
    ...title ? { title } : {},
    ...goal ? { goal } : {}
  };
}
function validateEntry(v) {
  return isValidCodexSessionDelta(v);
}
function hasUsefulFunctionCall(name, input, args) {
  if (name) return true;
  if (typeof args === "string" && args.trim() && args.trim() !== "{}") return true;
  return Object.keys(input || {}).length > 0;
}
function classifyCodexSystemText(text8) {
  const trimmed = String(text8 || "").trim();
  if (!trimmed) return null;
  if (trimmed.indexOf("<turn_aborted>") === 0 && trimmed.indexOf("</turn_aborted>") !== -1) {
    return "turn_aborted";
  }
  if (/^# AGENTS\.md instructions for /m.test(trimmed) && trimmed.indexOf("<INSTRUCTIONS>") !== -1) {
    return "agent_instructions";
  }
  if (/^<environment_context(?:\s[^>]*)?>[\s\S]*<\/environment_context>$/.test(trimmed)) {
    return "environment_context";
  }
  return null;
}
function isValidCodexSessionMessage(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (v.type !== "response_item") return false;
  if (!v.payload || typeof v.payload !== "object" || Array.isArray(v.payload)) return false;
  if (v.payload.type !== "message") return false;
  if (v.payload.role !== "user" && v.payload.role !== "assistant") return false;
  if (!Array.isArray(v.payload.content)) return false;
  return true;
}
function parseSessionDelta(chunk, context) {
  const out = [];
  const commandPairing = commandPairingState(context);
  const activityIds = /* @__PURE__ */ new Set();
  const pushOnce = (row3) => {
    if (!row3 || row3.uuid && activityIds.has(row3.uuid)) return;
    if (row3.uuid) activityIds.add(row3.uuid);
    out.push(row3);
  };
  let stamped = 0;
  const stampRows = (row3) => {
    for (; stamped < out.length; stamped++) out[stamped].recordIndex = row3;
  };
  let hadInvalid = false;
  let previousRow = -1;
  for (const { row: row3, value: v } of sessionRecords(chunk)) {
    stampRows(previousRow);
    previousRow = row3;
    if (!validateEntry(v)) {
      if (!hadInvalid) {
        if (typeof console !== "undefined") console.warn("[codex-plugin] parseSessionDelta: skipped invalid JSONL entry");
        hadInvalid = true;
      }
      continue;
    }
    let ts = null;
    const tsIso = typeof v.timestamp === "string" ? v.timestamp : null;
    if (typeof v.timestamp === "string") {
      const d = Date.parse(v.timestamp);
      if (!isNaN(d)) ts = Math.floor(d / 1e3);
    }
    const normalizedEventType = v.payload?.type;
    if (normalizedEventType === "context_compacted") {
      out.push({
        role: "system",
        blocks: [{ kind: "text", data: { text: "context compacted" } }],
        ts,
        timestamp: tsIso,
        timelineMarker: { kind: "context_compaction" }
      });
      continue;
    }
    if (normalizedEventType === "thread_goal_updated") {
      const sessionIntent = sessionIntentFromPayload(v.payload);
      if (!sessionIntent) continue;
      out.push({
        role: "custom",
        blocks: [],
        ts,
        timestamp: tsIso,
        sessionIntent
      });
      continue;
    }
    if (v.type === "event_msg" && (v.payload?.type === "task_started" || v.payload?.type === "task_complete" || v.payload?.type === "turn_aborted")) {
      const turnId = typeof v.payload.turn_id === "string" ? v.payload.turn_id : "";
      if (!turnId) continue;
      clearTurnPairings(commandPairing, turnId);
      out.push({
        role: "assistant",
        blocks: [{ kind: "tool_flow", data: { state: v.payload.type === "task_started" ? "start" : "end", flow_id: turnId } }],
        ts,
        timestamp: tsIso
      });
      continue;
    }
    if (v.type === "event_msg" && v.payload?.type === "item_completed") {
      if (pairCommandExecution(v.payload.item, v.payload.turn_id, commandPairing)) continue;
      pushOnce(pairFileChange(completedActivity(v.payload.item, ts, tsIso, v.payload.turn_id), v.payload.turn_id, commandPairing.fileChanges));
      continue;
    }
    if (v.type === "event_msg" && v.payload?.type === "sub_agent_activity") {
      pushOnce(subAgentRow(v.payload, v.payload.event_id, void 0, ts, tsIso));
      continue;
    }
    if (v.type === "event_msg" && (v.payload?.type === "web_search_end" || v.payload?.type === "image_generation_end")) {
      const result = v.payload.type === "web_search_end" ? webSearchEndResult(v.payload, ts, tsIso) : imageGenerationEndResult(v.payload, ts, tsIso);
      if (result && !activityIds.has(result.uuid)) {
        activityIds.add(result.uuid);
        out.push(result);
      }
      continue;
    }
    if (v.type === "event_msg" && v.payload && v.payload.type === "patch_apply_end") {
      const p2 = v.payload;
      const content = typeof p2.stdout === "string" ? p2.stdout : "";
      const callId = typeof p2.call_id === "string" ? p2.call_id : "";
      const diffs = codexFileDiffs(p2.changes);
      out.push({
        role: "assistant",
        blocks: [{ kind: "tool_result", data: { content, tool_use_id: callId, ...diffs.length > 0 ? { file_diffs: diffs } : {} } }],
        ts,
        timestamp: tsIso
      });
      continue;
    }
    if (!v || v.type !== "response_item" || !v.payload) continue;
    const p = v.payload;
    if (p.type === "message") {
      const role = p.role === "assistant" ? "assistant" : p.role === "user" ? "user" : null;
      if (!role) continue;
      let text8 = "";
      let images = [];
      if (role === "user") {
        ({ text: text8, images } = parseCodexUserContent(p.content));
      } else if (Array.isArray(p.content)) {
        for (let j = 0; j < p.content.length; j++) {
          const c = p.content[j];
          if (c && typeof c.text === "string") text8 += c.text;
        }
      } else if (typeof p.content === "string") {
        text8 = p.content;
      }
      if (images.length > 0) {
        const textBlocks = text8 ? [{ kind: "text", data: { text: text8 } }] : [];
        out.push({ role, blocks: [...textBlocks, ...images.map(codexImageBlock)], ts, timestamp: tsIso });
        continue;
      }
      if (!text8) continue;
      const systemSubtype = classifyCodexSystemText(text8);
      if (systemSubtype) {
        out.push({
          role: "system",
          blocks: [{ kind: "text", data: { text: text8, subtype: systemSubtype } }],
          sourceType: v.type,
          sourceSubtype: systemSubtype,
          ts,
          timestamp: tsIso
        });
        continue;
      }
      out.push({ role, blocks: [{ kind: "text", data: { text: text8 } }], ts, timestamp: tsIso });
    } else if (p.type === "function_call") {
      let input = {};
      try {
        input = JSON.parse(p.arguments || "{}");
      } catch (_) {
        input = { raw: p.arguments };
      }
      if (input && input.cmd && !input.command) input.command = input.cmd;
      const name = typeof p.name === "string" ? p.name.trim() : "";
      if (isInternalOrchestrationCall(name) || !hasUsefulFunctionCall(name, input, p.arguments)) continue;
      const callId = typeof p.call_id === "string" ? p.call_id : "";
      const canonical = canonicalToolFields(name, input);
      out.push({
        role: "assistant",
        blocks: [{ kind: "tool_use", data: { name: name || "tool", id: callId, input, ...canonical } }],
        ts,
        timestamp: tsIso
      });
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const callId = typeof p.call_id === "string" ? p.call_id : "";
      const pending = p.type === "custom_tool_call_output" ? commandPairing.pending.get(callId) : void 0;
      commandPairing.fileChanges.delete(callId);
      if (pending) commandPairing.pending.delete(callId);
      out.push({
        role: "assistant",
        blocks: [{ kind: "tool_result", data: {
          content: codexToolOutputText(p.output),
          tool_use_id: callId,
          ...pending ? commandPairingResult(pending) : {}
        } }],
        ts,
        timestamp: tsIso
      });
    } else if (p.type === "reasoning") {
      pushOnce(reasoningResponseRow(p, ts, tsIso));
    } else if (p.type === "agent_message") {
      pushOnce(agentMessageRow(p, ts, tsIso));
    } else if (p.type === "custom_tool_call") {
      let name = typeof p.name === "string" ? p.name.trim() : "";
      if (!name) continue;
      if (isInternalOrchestrationCall(name)) continue;
      let input = {};
      if (name === "apply_patch" && typeof p.input === "string") {
        input = { patch: p.input };
      } else if (typeof p.input === "string") {
        try {
          input = JSON.parse(p.input);
        } catch (_) {
          input = { raw: p.input };
        }
      } else if (p.input && typeof p.input === "object" && !Array.isArray(p.input)) {
        input = p.input;
      }
      const nestedPatch = name === "exec" && typeof input.raw === "string" ? nestedApplyPatch(input.raw) : null;
      if (nestedPatch) {
        name = "apply_patch";
        input = { patch: nestedPatch };
      }
      const callId = typeof p.call_id === "string" ? p.call_id : "";
      const canonical = canonicalToolFields(name, input);
      const message = {
        role: "assistant",
        blocks: [{ kind: "tool_use", data: { name, id: callId, input, ...canonical } }],
        ts,
        timestamp: tsIso
      };
      const commands = name === "exec" && callId && typeof input.raw === "string" ? execScriptCommands(input.raw) : [];
      out.push(message);
      const patchTurn = callTurnId(p);
      const fingerprint = typeof input.patch === "string" ? editFingerprint(patchEdits(input.patch)) : "";
      if (callId && patchTurn && fingerprint) {
        commandPairing.fileChanges.set(callId, { turnId: patchTurn, fingerprint });
        trimPendingCalls(commandPairing);
      }
      if (commands.length > 0) {
        const turnId = callTurnId(p);
        if (!turnId) continue;
        commandPairing.pending.delete(callId);
        commandPairing.pending.set(callId, {
          commandCount: commands.length,
          commands,
          completedCommands: /* @__PURE__ */ new Set(),
          commandResults: [],
          turnId
        });
        trimPendingCalls(commandPairing);
      }
    }
  }
  if (commandPairing.sessionKey && commandPairing.pending.size === 0 && commandPairing.fileChanges.size === 0) {
    commandPairingSessions.delete(commandPairing.sessionKey);
  }
  stampRows(previousRow);
  return { messages: out };
}
function parseSessionMessages(text8) {
  const out = [];
  let hadInvalid = false;
  for (const { value: v } of sessionRecords(text8)) {
    if (!isValidCodexSessionMessage(v)) {
      if (!hadInvalid) {
        if (typeof console !== "undefined") console.warn("[codex-plugin] parseSessionMessages: skipped invalid JSONL entry");
        hadInvalid = true;
      }
      continue;
    }
    if (!v || v.type !== "response_item") continue;
    const payload = v.payload;
    if (!payload || payload.type !== "message") continue;
    const role = payload.role;
    if (role !== "user" && role !== "assistant") continue;
    const content = payload.content;
    if (!Array.isArray(content)) continue;
    const chunks = [];
    for (let j = 0; j < content.length; j++) {
      const b = content[j];
      if (!b) continue;
      if ((b.type === "input_text" || b.type === "output_text" || b.type === "text") && typeof b.text === "string") {
        chunks.push(b.text);
      }
    }
    const text22 = chunks.join(" ");
    if (!text22.trim()) continue;
    let ts = null;
    if (typeof v.timestamp === "string") {
      const d = Date.parse(v.timestamp);
      if (!isNaN(d)) ts = Math.floor(d / 1e3);
    }
    const systemSubtype = classifyCodexSystemText(text22);
    if (systemSubtype) {
      out.push({ role: "system", text: text22, ts, isMeta: true, sourceSubtype: systemSubtype });
    } else {
      out.push({ role, text: text22, ts, isMeta: false });
    }
  }
  return out;
}
var plugin_default = defineProviderIo(plugin, () => host.io);

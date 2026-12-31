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

// plugins/provider-claude/src/plugin.ts
var plugin_exports = {};
__export(plugin_exports, {
  default: () => plugin_default
});
module.exports = __toCommonJS(plugin_exports);

// plugins/provider-claude/src/firstRun.ts
var OAUTH_HEADER = "Browser didn't open? Use the URL below to sign in (c to copy)";
var OAUTH_ENTRY = "Paste code here if prompted";
var OAUTH_FOOTER = "Esc to go back";
var AUTH_QUESTIONS = ["Select login method:", OAUTH_HEADER];
function isClaudeAuthQuestion(question) {
  return AUTH_QUESTIONS.includes(question);
}
function isClaudeLoginScreen(screen) {
  return screen.split("\n").some((line) => line.trim() === "Select login method:");
}
function claudeOAuthScreen(screen) {
  const lines = screen.replace(/\r/g, "").split("\n").map((line) => line.trim());
  const header = lines.indexOf(OAUTH_HEADER);
  if (header < 0) return null;
  const entry = lines.findIndex((line, index) => index > header && line.startsWith(OAUTH_ENTRY));
  if (entry < 0) return null;
  const footer = lines.findIndex((line, index) => index > entry && line === OAUTH_FOOTER);
  if (footer < 0 || lines.slice(footer + 1).some((row) => /^[❯>›]/.test(row))) return null;
  const link = lines.slice(header + 1, entry).join("");
  if (!link.startsWith("https://") || !link.includes("/oauth/authorize?") || /\s/.test(link)) return null;
  return { prompt: { question: OAUTH_HEADER, options: [["Back", "1"]] }, link };
}
function claudeTextPromptResponse(text2, screen) {
  if (!claudeOAuthScreen(screen)) return null;
  const code = String(text2).trim();
  if (!code || /[\u0000-\u001f\u007f-\u009f]/.test(code)) return null;
  return [utf8Base64(code), "DQ=="];
}
function utf8Base64(text2) {
  const bytes2 = [];
  for (const char of text2) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 128) bytes2.push(code);
    else if (code < 2048) bytes2.push(192 | code >> 6, 128 | code & 63);
    else if (code < 65536) bytes2.push(224 | code >> 12, 128 | code >> 6 & 63, 128 | code & 63);
    else bytes2.push(240 | code >> 18, 128 | code >> 12 & 63, 128 | code >> 6 & 63, 128 | code & 63);
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes2.length; i += 3) {
    const n = bytes2[i] << 16 | (bytes2[i + 1] ?? 0) << 8 | (bytes2[i + 2] ?? 0);
    out += alphabet[n >> 18 & 63] + alphabet[n >> 12 & 63] + (i + 1 < bytes2.length ? alphabet[n >> 6 & 63] : "=") + (i + 2 < bytes2.length ? alphabet[n & 63] : "=");
  }
  return out;
}
function claudeFirstRunPrompt(screen) {
  const oauth = claudeOAuthScreen(screen);
  if (oauth) return { prompt: oauth.prompt, focused: 0 };
  const lines = screen.replace(/\r/g, "").split("\n").map((line) => line.trim());
  const theme = lines.findIndex((line) => line === "Choose the text style that looks best with your terminal");
  const login = lines.findIndex((line) => line === "Select login method:");
  const bypass = lines.findIndex((line) => line === "WARNING: Claude Code running in Bypass Permissions mode");
  if (lines.includes("Security notes:") && lines.filter(Boolean).slice(-1)[0] === "Press Enter to continue") {
    return { prompt: { question: "Security notes:", options: [["Continue", "1"]] }, focused: 0 };
  }
  let question;
  let rows;
  let afterRows;
  if (theme >= 0 && lines[theme + 1] === "To change this later, run /theme") {
    question = lines[theme];
    let start = theme + 2;
    while (start < lines.length && !lines[start]) start++;
    let end = start;
    while (end < lines.length && lines[end] && !/^[╌─━═-]+$/.test(lines[end])) end++;
    rows = lines.slice(start, end);
    afterRows = lines.slice(end);
  } else if (login >= 0) {
    return loginPrompt(screen, login);
  } else if (bypass >= 0) {
    question = lines[bypass];
    const footer = lines.findIndex((line, index) => index > bypass && line === "Enter to confirm \xB7 Esc to cancel");
    if (footer < 2) return null;
    rows = lines.slice(bypass + 1, footer).filter(Boolean).slice(-2);
    afterRows = lines.slice(footer + 1);
  } else return null;
  if (afterRows.some((row) => /^[❯>›]/.test(row))) return null;
  const focused = rows.findIndex((row) => /^[❯>]/.test(row));
  if (focused < 0 || rows.filter((row) => /^[❯>]/.test(row)).length !== 1) return null;
  const labels = rows.map((row) => row.replace(/^[❯>]\s*/, "").replace(/^[✔✓]\s*/, "").replace(/^\d+\.\s+/, "").trim());
  if (theme >= 0 && (labels.length < 2 || labels.length > 16 || labels[0] !== "Auto (match terminal)" || labels.some((label) => !label))) return null;
  if (bypass >= 0 && (labels.length !== 2 || labels[0] !== "No, exit" || labels[1] !== "Yes, I accept")) return null;
  return { prompt: { question, options: labels.map((label, index) => [label, String(index + 1)]) }, focused };
}
function loginPrompt(screen, heading) {
  const lines = screen.replace(/\r/g, "").split("\n");
  const options = [];
  let focused = -1;
  let labelColumn = 0;
  let end = heading + 1;
  for (; end < lines.length && end <= heading + 32; end++) {
    const raw = lines[end];
    const row = raw.trim();
    if (!row) continue;
    const match = /^(?:([❯>›])\s*)?(\d+)\.\s+(.+)$/.exec(row);
    if (match) {
      if (Number(match[2]) !== options.length + 1 || options.length === 3) return null;
      if (match[1]) {
        if (focused >= 0) return null;
        focused = options.length;
      }
      labelColumn = raw.length - raw.trimStart().length + match[0].length - match[3].length;
      options.push([match[3], match[2]]);
    } else if (options.length && raw.length - raw.trimStart().length >= labelColumn && !/^[❯>›]/.test(row)) {
      options[options.length - 1][0] += ` ${row}`;
    } else break;
  }
  if (lines.slice(end).some((row) => /^[❯>›]/.test(row.trim()))) return null;
  const prefixes = ["Claude account with subscription", "Anthropic Console account", "3rd-party platform"];
  if (focused < 0 || options.length !== 3 || options.some(([label], index) => !label.startsWith(prefixes[index]))) return null;
  return { prompt: { question: "Select login method:", options }, focused };
}
function firstRunResponse(index, screen) {
  if (claudeOAuthScreen(screen)) return index === 0 ? ["Gw=="] : null;
  const parsed = claudeFirstRunPrompt(screen);
  if (!parsed || index < 0 || index >= parsed.prompt.options.length) return null;
  const delta = index - parsed.focused;
  return [...Array(Math.abs(delta)).fill(delta >= 0 ? "G1tC" : "G1tB"), "DQ=="];
}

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

// plugins/provider-claude/src/usageRecord.ts
function parseUsageRecord(raw, now) {
  const value = object(raw), at = timestamp(value, now);
  if (value.compactMetadata !== null && typeof value.compactMetadata === "object" && !Array.isArray(value.compactMetadata)) return { kind: "compaction", timestamp: at };
  const message = object(value.message), usage2 = object(message.usage), input = count(usage2.input_tokens);
  if (input === void 0) return null;
  const uncached = input + (count(usage2.cache_creation_input_tokens) ?? 0);
  return {
    kind: "response",
    timestamp: at,
    response_id: typeof message.id === "string" ? `${message.id}:${typeof value.requestId === "string" ? value.requestId : ""}` : null,
    tokens: { input: uncached + (count(usage2.cache_read_input_tokens) ?? 0), uncached_input: uncached, output: count(usage2.output_tokens) ?? 0 }
  };
}

// packages/plugin-sdk/src/promptAnswers.ts
var DELIBERATE_ANSWER_SUFFIX = ":deliberate";

// packages/plugin-sdk/src/ioPrograms.ts
function* ioValue(request) {
  return yield request;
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
function* ioJson(request, nullable = false) {
  const value = yield* ioValue(request);
  return nullable && value == null ? null : JSON.stringify(value);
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

// plugins/provider-claude/src/hookOwnership.ts
var CODETERM_HOOK_MARKER = "codeterm-hook-v3";
var CODETERM_HOOK_TIMEOUT_SECONDS = 5;
var CODETERM_HOOK_MARKER_HEADER = "X-CodeTerm-Hook: codeterm-hook-v3";
var CODETERM_HOOK_MARKER_ARG = '-H "' + CODETERM_HOOK_MARKER_HEADER + '"';
var INTEGRATION_HOOK_KEYS = ["PermissionRequest", "Notification", "Stop", "PreCompact", "SessionStart"];
var CODETERM_CURRENT_ROUTES = [
  "/api/tabs/$CODETERM_TAB_ID/hook/permission",
  "/api/tabs/$CODETERM_TAB_ID/hook/stop",
  "/api/tabs/$CODETERM_TAB_ID/hook/session_start",
  "$CODETERM_API_URL/api/mem/flush"
];
var LEGACY_V2_SESSION_START = "curl -s -X POST http://localhost:${CODETERM_API_PORT:-7685}/api/panes/$CODETERM_PANE_ID/hook/session_start -H 'Content-Type: application/json' -H \"X-CodeTerm-Binding-Nonce: ${CODETERM_SESSION_BINDING_NONCE}\" -d '{}' > /dev/null 2>&1 || true";
var LEGACY_V2_STOP = "curl -s -X POST http://localhost:${CODETERM_API_PORT:-7685}/api/panes/$CODETERM_PANE_ID/hook/stop -H 'Content-Type: application/json' -d '{}' > /dev/null 2>&1 || true";
var LEGACY_V2_COMMANDS = /* @__PURE__ */ new Set([LEGACY_V2_SESSION_START, LEGACY_V2_STOP]);
function commandCarriesMarker(command) {
  return command.indexOf(CODETERM_HOOK_MARKER_HEADER) !== -1;
}
function entryCarriesMarker(entry) {
  const hooks = entry && entry.hooks;
  return Array.isArray(hooks) && hooks.some((hook) => {
    return typeof hook.command === "string" && commandCarriesMarker(hook.command);
  });
}
function entryIsLegacyPaneCodetermHook(entry) {
  const hooks = entry && entry.hooks;
  return Array.isArray(hooks) && hooks.some((hook) => {
    return typeof hook.command === "string" && LEGACY_V2_COMMANDS.has(hook.command);
  });
}
function isCurrentHookCommand(command, platform) {
  const executable = platform === "windows" ? "curl.exe " : "curl ";
  return command.indexOf(executable) === 0 && command.indexOf(" --request POST ") !== -1 && command.indexOf(" --data-binary ") !== -1 && command.indexOf("if [") === -1 && command.indexOf("|| true") === -1;
}
function commandIsCurrentUnmarked(command) {
  if (command.indexOf("$CODETERM_API_URL") === -1) return false;
  if (command.indexOf("$CODETERM_TAB_ID") === -1) return false;
  if (command.indexOf("$CODETERM_API_TOKEN") === -1) return false;
  return CODETERM_CURRENT_ROUTES.some((route) => command.indexOf(route) !== -1);
}
function isCodetermHook(entry) {
  const hooks = entry && entry.hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some((hook) => {
    if (!hook) return false;
    if (typeof hook._source === "string" && (hook._source.indexOf("codeterm-hook") === 0 || hook._source === "codeterm")) {
      return true;
    }
    const command = hook.command;
    return typeof command === "string" && (commandCarriesMarker(command) || commandIsCurrentUnmarked(command) || LEGACY_V2_COMMANDS.has(command));
  });
}
function entriesCarryMarker(entries) {
  return entries.every((entry) => {
    if (!isCodetermHook(entry)) return true;
    const hooks = entry && entry.hooks || [];
    return hooks.some((hook) => {
      return typeof hook.command === "string" && commandCarriesMarker(hook.command);
    });
  });
}
function entriesHaveBoundedTimeout(entries) {
  return entries.every((entry) => (entry.hooks || []).every((hook) => {
    return !isCodetermHook({ hooks: [hook] }) || hook.timeout === CODETERM_HOOK_TIMEOUT_SECONDS;
  }));
}

// plugins/provider-claude/src/integrationSettings.ts
var MAX_ATTEMPTS = 3;
var CHANGED = "changed";
function* replaceSettings(path, original, settings) {
  const exists = yield* ioValue({ op: "fileExists", path });
  if (exists !== (original !== null)) return CHANGED;
  if (exists && (yield* host.io.fs.readFile(path)) !== original) return CHANGED;
  return yield* host.io.fs.writeFileAtomic(path, JSON.stringify(settings, null, 2));
}
function* keepFirstBackup(path, original) {
  const backup = path + ".codeterm-backup";
  if (yield* ioValue({ op: "fileExists", path: backup })) return "kept";
  return (yield* host.io.fs.writeFile(backup, original ?? "")) && (yield* host.io.fs.writeFile(backup + "-state", original === null ? "absent" : "present")) && "fresh";
}
function* dropBackup(path) {
  const backup = path + ".codeterm-backup";
  return (yield* host.io.fs.removeFile(backup)) && (yield* host.io.fs.removeFile(backup + "-state"));
}
function* untilUnchanged(path, work) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const result = yield* work();
    if (result !== CHANGED) return result;
  }
  return { ok: false, error: path + " kept changing while Domios was updating it" };
}
function* readIntegrationSettings(path) {
  const original = yield* host.io.fs.readFile(path);
  if (typeof original !== "string") return { ok: false, error: "could not safely read settings JSON at " + path };
  let parsed;
  try {
    parsed = JSON.parse(original);
  } catch (_) {
    return { ok: false, error: "existing settings JSON is malformed at " + path };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "existing settings JSON must contain an object at " + path };
  }
  const settings = parsed;
  if (settings.hooks !== void 0) {
    if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
      return { ok: false, error: "hooks is not an object" };
    }
    for (const key of INTEGRATION_HOOK_KEYS) {
      if (settings.hooks[key] !== void 0 && !Array.isArray(settings.hooks[key])) {
        return { ok: false, error: "hooks." + key + " is not an array" };
      }
    }
  }
  return { ok: true, original, settings };
}

// plugins/provider-shared/runPromptStep.ts
function bytes(text2) {
  let count5 = 0;
  for (const point of text2) {
    const code = point.codePointAt(0);
    count5 += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  }
  return count5;
}
function bounded(text2) {
  if (bytes(JSON.stringify(text2)) <= 60 * 1024) return text2;
  let points = Array.from(text2);
  while (bytes(JSON.stringify(points.join("") + "\n[truncated]")) > 60 * 1024) points = points.slice(0, Math.floor(points.length * 0.9));
  return points.join("") + "\n[truncated]";
}
function runPromptSteps(getHost, options = {}) {
  function update(job, reply) {
    if (reply.state === "running") return { job, state: "running", outcome: null, outputs: {} };
    if (reply.state === "unknown" || reply.state === "canceled") return { job, state: reply.state, outcome: null, outputs: {} };
    const done = reply.state === "done" && typeof reply.text === "string" && reply.text.trim().length > 0;
    return { job, state: "succeeded", outcome: done ? "done" : "failed", outputs: { text: [{ kind: "text", text: bounded(done ? reply.text : "The agent run failed.") }] } };
  }
  return {
    blueprintSubmit(request) {
      const params = request.params;
      const failed = () => update(request.context.operation, { state: "failed" });
      if (typeof params.prompt !== "string" || !params.prompt.trim() || params.prompt.length > 32768 || typeof params.cwd !== "string" || params.cwd.length > 1024 || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(params.cwd) || params.model !== void 0 && (typeof params.model !== "string" || !params.model.trim() || params.model.length > 128)) return failed();
      const timeout = params.timeout_ms ?? 6e5;
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 36e5) return failed();
      const context = request.inputs.context?.[0];
      let prompt = params.prompt;
      if (context) {
        if (context.kind !== "text") return failed();
        const fence = "`".repeat(Math.max(3, ...Array.from(context.text.matchAll(/`+/g), (match) => match[0].length + 1)));
        prompt += `

Context:
${fence}text
${context.text}
${fence}`;
      }
      if (bytes(prompt) > 48 * 1024) return failed();
      return getHost().start({ prompt, cwd: params.cwd, model: params.model, timeoutMs: timeout, ...options }, (reply) => {
        if (reply.error === "launch_unconfirmed" || reply.error === "transport_unconfirmed") return update(request.context.operation, { state: "unknown" });
        return typeof reply.run === "string" ? { job: reply.run, state: "running", outcome: null, outputs: {} } : failed();
      });
    },
    blueprintReconcile(request) {
      const job = request.job ?? request.context.operation;
      return getHost().await(job, (reply) => update(job, reply));
    },
    blueprintCancel(request) {
      const job = request.job ?? request.context.operation;
      return getHost().cancel(job, (reply) => update(job, reply));
    }
  };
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
function hideDefaults(text2) {
  return text2.replace(DEFAULT, (all, head, name, fallback) => isSecretName(name) || KNOWN_KEY.test(fallback) ? `${head}${MASK}}` : all);
}
function maskUrl(url) {
  const cut = url.search(/[?#]/);
  const head = cut < 0 ? url : url.slice(0, cut);
  const tail = cut < 0 ? "" : url.slice(cut);
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/is.exec(head);
  let bare = head;
  if (parts) {
    const [, scheme, rest] = parts;
    const at = PLAIN_HOST2.test(rest) ? -1 : rest.lastIndexOf("@");
    bare = scheme + (at < 0 ? rest : hide(rest.slice(0, at)) + rest.slice(at));
  }
  bare = bare.replace(/(?<=\/)(?=[^/]*\d)(?=[^/]*[A-Za-z])[A-Za-z0-9_-]{24,}(?=\/|$)/g, MASK);
  return hideDefaults(bare + tail.replace(/=([^&#]+)/g, (_, value) => `=${hide(value)}`));
}
function hideNamed(text2) {
  const names = new RegExp(NAMED.source, "g");
  let out = "";
  let from = 0;
  for (let match = names.exec(text2); match; match = names.exec(text2)) {
    if (!isSecretName(match[1]) || text2.slice(match.index - 2, match.index) === "${") continue;
    const start = names.lastIndex;
    const value = VALUE2.exec(text2.slice(start))?.[0];
    if (!value || value.includes(MASK) || /^(bearer|basic)$/i.test(value)) continue;
    const shown3 = hide(value);
    if (shown3 === value) continue;
    out += text2.slice(from, start) + shown3;
    from = start + value.length;
    names.lastIndex = from;
  }
  return out + text2.slice(from);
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
function restoreValues(draft, previous, what, valid) {
  const out = {};
  const has = (record5, key) => Object.prototype.hasOwnProperty.call(record5, key);
  for (const { name, value } of draft ?? []) {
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
function safeOutput(text2, hidden) {
  let out = text2;
  for (const value of [...hidden].sort((a, b) => b.length - a.length)) {
    if (value.length >= 4) out = out.split(value).join(MASK);
  }
  return out.split("\n").map((line) => withoutSecrets(line.trimEnd())).filter(Boolean).slice(-20).join("\n").slice(-4e3);
}

// plugins/provider-shared/jsonSpans.ts
function skipSpace(text2, at) {
  let i = at;
  while (/\s/.test(text2[i] ?? "")) i += 1;
  return i;
}
function stringEnd(text2, at) {
  for (let i = at + 1; i < text2.length; i += 1) {
    if (text2[i] === "\\") i += 1;
    else if (text2[i] === '"') return i + 1;
  }
  return text2.length;
}
function valueEnd(text2, at) {
  if (text2[at] === '"') return stringEnd(text2, at);
  if (text2[at] === "{" || text2[at] === "[") {
    let depth = 0;
    for (let i2 = at; i2 < text2.length; i2 += 1) {
      const c = text2[i2];
      if (c === '"') i2 = stringEnd(text2, i2) - 1;
      else if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") {
        depth -= 1;
        if (!depth) return i2 + 1;
      }
    }
    return text2.length;
  }
  let i = at;
  while (i < text2.length && !/[\s,}\]]/.test(text2[i])) i += 1;
  return i;
}
function objectAt(text2, open) {
  const members = [];
  let at = skipSpace(text2, open + 1);
  while (text2[at] === '"') {
    const keyEnd = stringEnd(text2, at);
    const valueStart = skipSpace(text2, skipSpace(text2, keyEnd) + 1);
    const end = valueEnd(text2, valueStart);
    members.push({ key: JSON.parse(text2.slice(at, keyEnd)), keyStart: at, valueStart, valueEnd: end });
    at = skipSpace(text2, end);
    if (text2[at] === ",") at = skipSpace(text2, at + 1);
  }
  return { open, close: at, members };
}
function memberOf(object6, key) {
  for (let i = object6.members.length - 1; i >= 0; i -= 1) if (object6.members[i].key === key) return i;
  return -1;
}
function editJsonMember(text2, path, name, value) {
  const eol = text2.includes("\r\n") ? "\r\n" : "\n";
  const unit = /\n([ \t]+)\S/.exec(text2)?.[1] ?? "  ";
  let object6 = objectAt(text2, skipSpace(text2, 0));
  let depth = 0;
  for (; depth < path.length; depth += 1) {
    const at = memberOf(object6, path[depth]);
    if (at < 0) break;
    const { valueStart } = object6.members[at];
    if (text2[valueStart] !== "{") refuse(`The settings file holds something else under "${path[depth]}". Edit it by hand.`);
    object6 = objectAt(text2, valueStart);
  }
  const missing = path.slice(depth);
  const key = missing.length ? missing[0] : name;
  const compact = object6.members.length > 0 && !text2.slice(object6.open, object6.close).includes("\n");
  const indentOf = (at) => /^[ \t]*/.exec(text2.slice(text2.lastIndexOf("\n", at - 1) + 1))[0];
  const write = (item2, indent2) => compact ? JSON.stringify(item2) : JSON.stringify(item2, null, unit).replace(/\n/g, eol + indent2);
  const found = memberOf(object6, key);
  if (value === null) {
    if (missing.length || found < 0) return text2;
    const member = object6.members[found];
    const next = object6.members[found + 1];
    const previous = object6.members[found - 1];
    const [from, to] = next ? [member.keyStart, next.keyStart] : previous ? [previous.valueEnd, member.valueEnd] : [object6.open + 1, object6.close];
    const out = text2.slice(0, from) + text2.slice(to);
    return object6.members.filter((item2) => item2.key === key).length > 1 ? editJsonMember(out, path, name, null) : out;
  }
  const item = missing.length ? missing.slice(1).reduceRight((inner, part) => ({ [part]: inner }), { [name]: value }) : value;
  if (found >= 0) {
    const member = object6.members[found];
    return text2.slice(0, member.valueStart) + write(item, indentOf(member.keyStart)) + text2.slice(member.valueEnd);
  }
  const last = object6.members[object6.members.length - 1];
  const outer = indentOf(object6.open);
  const indent = last ? indentOf(last.keyStart) : outer + unit;
  const added = `${JSON.stringify(key)}:${compact ? "" : " "}${write(item, indent)}`;
  if (last) return `${text2.slice(0, last.valueEnd)},${compact ? "" : eol + indent}${added}${text2.slice(last.valueEnd)}`;
  return `${text2.slice(0, object6.open + 1)}${eol}${indent}${added}${eol}${outer}${text2.slice(object6.close)}`;
}

// plugins/provider-shared/tomlDocument.ts
function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameValue(a[key], b[key]));
}
function tableAt(data, path) {
  let value = data;
  for (const part of path) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return void 0;
    value = Object.prototype.hasOwnProperty.call(value, part) ? value[part] : void 0;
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
function revisionOf(text2) {
  let hash = 2166136261;
  for (let i = 0; i < text2.length; i += 1) hash = Math.imul(hash ^ text2.charCodeAt(i), 16777619);
  return `${text2.length}:${(hash >>> 0).toString(16)}`;
}
var entryRevision = (raw) => revisionOf(JSON.stringify(raw));
function serversRevision(dialect, source, text2, place) {
  return revisionOf(JSON.stringify([place.cwd, source.scope, source.path, dialect.open(source, text2, place).servers]));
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
function planChange(dialect, source, text2, change, place) {
  const document = dialect.open(source, text2, place);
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
  const size = io.fs.fileSize ? yield* io.fs.fileSize(path) : null;
  if (size !== null && size > MAX_FILE) refuse(`${path} is too large to edit here.`);
  const text2 = yield* io.fs.readFile(path);
  if (text2 === null) refuse(`${path} cannot be read.`);
  return text2;
}
function* writablePath(io, source) {
  if (!(yield* io.fs.isSymlink(source.path))) return source.path;
  if (source.scope !== "user") refuse("This project file is a link. Edit it by hand.");
  const real = yield* io.fs.canonicalPath(source.path);
  return real ?? refuse("This settings file is a link to a file that cannot be found.");
}
function* listServers(io, dialect, place) {
  const files = [];
  const servers = [];
  const status = dialect.toggleStatus;
  const statusPath = status?.path(place);
  let toggleNote = status?.hint;
  let statusText;
  let isEnabled;
  if (status && statusPath) {
    try {
      statusText = yield* readText(io, statusPath);
      isEnabled = status.read(statusText, place);
    } catch (error) {
      toggleNote = `Saved toggle status is unavailable. ${messageOf(error)} ${status.hint}`;
    }
  }
  const sources = yield* dialect.sources(place);
  for (const source of sources) {
    const file = { ...source, exists: false };
    files.push(file);
    try {
      const text2 = source.path === statusPath && statusText !== void 0 ? statusText : yield* readText(io, source.path);
      file.exists = text2 !== null;
      const document = dialect.open(source, text2, place);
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
function* sourceFor(dialect, place, scope) {
  const source = (yield* dialect.sources(place)).find((item) => item.scope === scope);
  return source ?? refuse("This harness has no settings file for that scope.");
}
function checkWriteSize(text2) {
  let bytes2 = 0;
  for (const character of text2) {
    const code = character.codePointAt(0);
    bytes2 += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (bytes2 > MAX_FILE) refuse("This edit would make the settings file larger than 1 MiB. Nothing changed.");
  }
}
function* edit(io, dialect, place, request) {
  const change = request.change ?? refuse("There is no change to make.");
  if (change.kind === "enable" && !dialect.toggle && dialect.toggleStatus) refuse(dialect.toggleStatus.hint);
  const source = yield* sourceFor(dialect, place, change.scope);
  if (request.op === "plan") {
    const text2 = yield* readText(io, source.path);
    const plan = planChange(dialect, source, text2, change, place);
    checkWriteSize(plan.text);
    const revision = serversRevision(dialect, source, text2, place);
    return { ok: true, op: "plan", path: source.path, before: plan.before, after: plan.after, revision, ...plan.note ? { note: plan.note } : {} };
  }
  const path = yield* writablePath(io, source);
  const lock = joinPath(place.home, ".domios", "mcp-config.lock");
  return yield* ioFileTransaction(io.fs, [lock], function* () {
    const text2 = yield* readText(io, path);
    if (serversRevision(dialect, source, text2, place) !== request.revision) {
      refuse("The file's MCP servers changed since you saw this. Review the change again.");
    }
    const plan = planChange(dialect, source, text2, change, place);
    if (plan.text === text2) return { ok: true, op: "apply", path: source.path };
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
  const quoted = (part) => /[\s"]/.test(part) ? JSON.stringify(part) : part;
  if (fields.url) {
    return [maskUrl(fields.url), ...Object.entries(fields.headers).map(([name, value]) => hideArg(`${name}: ${value}`))].join("\n");
  }
  const assigned = Object.entries(fields.env).map(([name, value]) => `${name}=${value}`);
  return [...assigned, fields.command ?? "", ...fields.args].map(quoted).join(" ");
}
var SHELL_VARIABLE = /\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/g;
function variablesOf(fields) {
  const run = [fields.command ?? "", ...fields.args, ...Object.values(fields.env)];
  const harness = [.../* @__PURE__ */ new Set([...referencedNames([...run, fields.url ?? "", ...Object.values(fields.headers)]), ...fields.envFrom])];
  const shell = run.flatMap((value) => [...value.matchAll(SHELL_VARIABLE)].map((match) => match[1] ?? match[2]));
  return { harness, all: [.../* @__PURE__ */ new Set([...harness, ...shell])] };
}
function* runOnce(io, dialect, place, request) {
  const source = yield* sourceFor(dialect, place, request.scope);
  const text2 = yield* readText(io, source.path);
  const servers = dialect.open(source, text2, place).servers;
  const name = request.name ?? "";
  const raw = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : refuse(`${name} is no longer in this file.`);
  if (entryRevision(raw) !== request.revision) refuse("This server's settings changed since you saw them. Refresh the list.");
  const fields = dialect.read(raw);
  const base = !fields.cwd ? place.cwd : /^([a-z]:)?[\\/]/i.test(fields.cwd) ? fields.cwd : joinPath(place.cwd, fields.cwd);
  if (source.scope === "project" && !request.confirmed) {
    return { ok: true, op: "confirm", command: asWritten(fields), folder: base, variables: variablesOf(fields).all };
  }
  const expand = (value) => dialect.expand?.(value, place) ?? value;
  const env = Object.fromEntries(Object.entries(fields.env).map(([key, value]) => [key, expand(value)]));
  const headers = Object.fromEntries(Object.entries(fields.headers).map(([key, value]) => [key, expand(value)]));
  const args = fields.args.map(expand);
  const { harness, all } = variablesOf(fields);
  const hidden = [
    ...Object.values(env),
    ...Object.values(headers),
    // A shell's own $HOME stays readable in the output; its $API_TOKEN does not.
    ...all.filter((name2) => harness.includes(name2) || isSecretName(name2)).map((name2) => place.env(name2) ?? ""),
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
  const failure = ran.error ?? "";
  const summary = answered ? "It started and answered." : ran.code === void 0 ? "The program could not be started. Check that it is installed and the command is right." : /timed out/.test(failure) ? `No answer in ${CHECK_TIMEOUT_MS / 1e3} seconds.` : `It stopped with exit code ${ran.code} before answering.`;
  const said = [notProtocol, ran.stderr ?? "", ran.code === void 0 ? failure : ""].filter(Boolean).join("\n");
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
function* runMcpConfig(host2, dialect, request) {
  try {
    const home = host2.homeDir() ?? refuse("The home folder is unavailable.");
    if (!request.cwd) refuse("This tab has no working folder.");
    const cwd = dialect.resolveCwd ? yield* dialect.resolveCwd(host2.io, request.cwd) : request.cwd;
    const place = {
      cwd,
      home,
      configHome: request.configHome,
      windows: host2.platform() === "windows",
      env: (name) => host2.envGet(name)
    };
    if (request.op === "list") return yield* listServers(host2.io, dialect, place);
    if (request.op === "check") return yield* runOnce(host2.io, dialect, place, request);
    if (request.op === "plan" || request.op === "apply") return yield* edit(host2.io, dialect, place, request);
    return refuse("Unknown request.");
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}
function jsonDocument(text2, key, options = {}) {
  const base = text2?.trim() ? text2 : "{}\n";
  const strict = parseObject(base);
  const root = strict ?? (options.comments ? parseObject(plainJson(base)) : void 0) ?? refuse("The settings file is not plain JSON (comments or a syntax error). Edit it by hand.");
  const table = tableAt(root, key);
  const servers = isRecord(table) ? table : {};
  return {
    servers,
    ...strict ? {} : { readOnly: "This file has comments, so its servers are listed but not edited here. Edit it by hand." },
    show: (name, raw) => JSON.stringify({ [name]: raw }, null, 2),
    replace(name, raw) {
      const out = editJsonMember(base, key, name, raw);
      const path = [...key, name];
      const next = parseObject(out);
      if (!next || !sameValue(without(next, path), without(root, path)) || !sameValue(tableAt(next, path), raw ?? void 0)) {
        refuse("This file cannot be rewritten safely. Edit it by hand.");
      }
      return out;
    }
  };
}
function plainJson(text2) {
  const string = /"(?:\\.|[^"\\])*"/.source;
  return text2.replace(new RegExp(`(${string})|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, "g"), (_, kept) => kept ?? " ").replace(new RegExp(`(${string})|,(?=\\s*[}\\]])`, "g"), (_, kept) => kept ?? "");
}
function parseObject(text2) {
  try {
    const parsed = JSON.parse(text2.replace(/^\uFEFF/, ""));
    return isRecord(parsed) ? parsed : void 0;
  } catch {
    return void 0;
  }
}

// plugins/provider-claude/src/preTrust.ts
function claudeProjectKey(canonical, windows) {
  if (!windows) return canonical;
  return canonical.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//, "//").replace(/^\/\/\?\//, "").replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}
function* claudeTrustRecord(host2, cwd, grant) {
  const root = host2.envGet("CLAUDE_CONFIG_DIR") || host2.homeDir();
  const canonical = yield* ioValue({ op: "canonicalPath", path: cwd });
  if (!root) return { status: "skipped", reason: "configuration root unavailable" };
  if (!canonical) return { status: "skipped", reason: "launch cwd cannot be resolved" };
  const windows = host2.platform() === "windows";
  const absoluteRoot = windows ? /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(root) : root.startsWith("/");
  if (!absoluteRoot) return { status: "skipped", reason: "configuration root unavailable" };
  const key = claudeProjectKey(canonical, windows);
  const path = root.replace(/[\\/]$/, "") + "/.claude.json";
  try {
    return JSON.parse(yield* ioJson({ op: "jsonBooleanRecord", path, keys: ["projects", key, "hasTrustDialogAccepted"], grant }));
  } catch {
    return { status: "failed", reason: "record capability failed" };
  }
}

// plugins/provider-claude/src/mcpConfig.ts
var slashes = (path) => path.replace(/\\/g, "/").replace(/\/+$/, "");
function claudeConfigFile(place) {
  const own = place.configHome && slashes(place.configHome) !== slashes(joinPath(place.home, ".claude")) ? place.configHome : null;
  return joinPath(own ?? (place.env("CLAUDE_CONFIG_DIR") || place.home), ".claude.json");
}
function projectKey(root, place) {
  const wanted = claudeProjectKey(place.cwd, place.windows);
  const same = (key) => place.windows ? slashes(key).toLowerCase() === slashes(wanted).toLowerCase() : slashes(key) === slashes(wanted);
  const projects = root?.projects;
  return (isRecord(projects) ? Object.keys(projects).find(same) : void 0) ?? wanted;
}
var claudeMcpDialect = {
  toggle: false,
  toggleStatus: {
    path: claudeConfigFile,
    hint: "Enable or disable servers in a live Claude SDK session or from Claude\u2019s /mcp menu.",
    read(text2, place) {
      const base = text2?.trim() ? text2 : "{}\n";
      const root = parseObject(base) ?? refuse("The settings file is not plain JSON. Edit it by hand.");
      const key = projectKey(root, place);
      const project = isRecord(root.projects) && Object.prototype.hasOwnProperty.call(root.projects, key) ? root.projects[key] : void 0;
      const stored = isRecord(project) ? project.disabledMcpServers : void 0;
      if (stored !== void 0 && !Array.isArray(stored)) refuse("The settings file has an invalid disabled server list. Edit it by hand.");
      const disabled = stored ?? [];
      return (name) => !disabled.includes(name);
    }
  },
  envHint: "Write ${NAME} to use an environment variable.",
  *resolveCwd(io, cwd) {
    return (yield* io.fs.canonicalPath(cwd)) ?? refuse("This tab's working folder could not be resolved.");
  },
  // eslint-disable-next-line require-yield
  *sources(place) {
    const config = claudeConfigFile(place);
    return [
      { scope: "user", path: config },
      { scope: "local", path: config },
      { scope: "project", path: joinPath(place.cwd, ".mcp.json") }
    ];
  },
  open(source, text2, place) {
    const key = source.scope === "local" ? ["projects", projectKey(parseObject(text2 ?? ""), place), "mcpServers"] : ["mcpServers"];
    const document = jsonDocument(text2, key);
    if (source.scope !== "project") {
      document.readOnly = "Claude manages this account file. Use Claude Code to change user or local server definitions.";
    }
    return document;
  },
  read(raw) {
    const url = typeof raw.url === "string" ? raw.url : void 0;
    return {
      command: typeof raw.command === "string" ? raw.command : void 0,
      args: stringsOf(raw.args),
      url,
      env: stringMap(raw.env),
      headers: stringMap(raw.headers),
      envFrom: [],
      enabled: true
    };
  },
  write(fields, previous) {
    const raw = { ...previous };
    if (fields.url) {
      delete raw.command;
      delete raw.args;
      delete raw.env;
      raw.type = previous?.type === "sse" ? "sse" : "http";
      raw.url = fields.url;
      if (Object.keys(fields.headers).length) raw.headers = fields.headers;
      else delete raw.headers;
    } else {
      delete raw.url;
      delete raw.headers;
      raw.type = "stdio";
      raw.command = fields.command;
      raw.args = fields.args;
      if (Object.keys(fields.env).length) raw.env = fields.env;
      else delete raw.env;
    }
    return raw;
  },
  expand(value, place) {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => place.env(name) ?? fallback ?? "");
  }
};

// plugins/provider-shared/sessionRecords.ts
function* sessionRecords(input, accepts) {
  if (typeof input !== "string") {
    for (const record5 of input) yield { row: record5.row, value: record5.value };
    return;
  }
  const lines = String(input || "").split("\n");
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row];
    if (!line || accepts && !accepts(line)) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    yield { row, value };
  }
}

// plugins/provider-shared/nativeArgument.ts
function quoteWindowsArgument(value) {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}
function quoteNativeArgument(value, platform, quote) {
  const literal = quote(value, platform);
  if (platform !== "windows") return literal;
  return `$(if ($PSVersionTable.PSVersion -ge [version]'7.3') { ${literal} } else { ${quote(quoteWindowsArgument(value), platform)} })`;
}

// plugins/provider-shared/readHome.ts
function effectiveReadPath(inheritedHome, fallback, subpath, separator) {
  if (!inheritedHome) return fallback;
  if (!subpath) return inheritedHome;
  return inheritedHome + (/[\\/]$/.test(inheritedHome) ? "" : separator) + subpath;
}

// plugins/provider-claude/model-capabilities.json
var model_capabilities_default = {
  profiles: {
    standard: { efforts: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }, defaultEffort: "medium", contextWindowTokens: 2e5 },
    long: { efforts: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }, defaultEffort: "medium", contextWindowTokens: 1e6 },
    haiku: { efforts: {}, contextWindowTokens: 2e5 },
    opus47: { efforts: { low: "low", medium: "medium", high: "high", xhigh: "max", max: "max" }, defaultEffort: "xhigh", contextWindowTokens: 1e6 }
  },
  models: {
    "claude-opus-5-6": "long",
    "claude-sonnet-5-6": "long",
    "claude-haiku-5-5": "long",
    "claude-fable-5-2": "long",
    opus: "standard",
    sonnet: "standard",
    haiku: "standard",
    fable: "standard",
    best: "standard",
    opusplan: "standard",
    "opus[1m]": "long",
    "sonnet[1m]": "long",
    "fable[1m]": "long",
    "claude-opus-4-7": "opus47",
    "claude-haiku-4-5": "haiku"
  }
};

// plugins/provider-claude/src/modelCapabilities.ts
var MODEL_CAPABILITIES_FLAG = "--codeterm-model-capabilities";
function modelCapabilities(model) {
  const key = model_capabilities_default.models[model || ""];
  return key ? model_capabilities_default.profiles[key] || null : null;
}
function modelWithCapabilities(model) {
  const profile = modelCapabilities(model.id);
  if (!profile) return model;
  return {
    ...model,
    reasoningEfforts: Object.keys(profile.efforts).map((id) => ({ id, displayName: id })),
    ...profile.defaultEffort ? { defaultReasoningEffort: profile.defaultEffort } : {}
  };
}
function reasoningEffortLaunchArgsForModel(model, effort) {
  const profile = modelCapabilities(model);
  const mapped = profile ? profile.efforts[effort] : effort;
  return mapped ? ["--effort", mapped] : [];
}
function modelSettings(args) {
  const enabled = args.includes(MODEL_CAPABILITIES_FLAG);
  const rest = args.filter((arg) => arg !== MODEL_CAPABILITIES_FLAG);
  let model;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--model") model = rest[++i];
    else if (rest[i].startsWith("--model=")) model = rest[i].slice(8);
  }
  const profile = modelCapabilities(model);
  return { args: rest, env: enabled && profile ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(profile.contextWindowTokens) } : {} };
}

// plugins/provider-claude/src/context.ts
var LIMIT = 1e7;
function count2(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= LIMIT ? value : null;
}
function parseContextUsage(record5) {
  if (!record5 || typeof record5 !== "object") return null;
  if (record5.type === "system" && record5.subtype === "compact_boundary") {
    const tokens = count2(record5.compactMetadata?.postTokens);
    return tokens === null ? null : {
      used_tokens: tokens,
      window_tokens: 0,
      cost_usd: null,
      source: "claude-jsonl-compaction"
    };
  }
  const statusline = record5.context_window;
  const hasStatusline = Object.prototype.hasOwnProperty.call(record5, "context_window");
  const usage2 = hasStatusline ? statusline?.current_usage : record5.type === "assistant" ? record5.message?.usage : null;
  if (!usage2 || typeof usage2 !== "object") return null;
  const input = count2(usage2.input_tokens);
  const creation = usage2.cache_creation_input_tokens === void 0 ? 0 : count2(usage2.cache_creation_input_tokens);
  const read = usage2.cache_read_input_tokens === void 0 ? 0 : count2(usage2.cache_read_input_tokens);
  if (input === null || creation === null || read === null || input + creation + read > LIMIT) return null;
  const window = count2(statusline?.context_window_size !== void 0 ? statusline.context_window_size : usage2.context_window_size !== void 0 ? usage2.context_window_size : 0);
  if (window === null) return null;
  const rawCost = record5.cost?.total_cost_usd;
  const cost = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 && rawCost <= 1e6 ? rawCost : null;
  return {
    used_tokens: input + creation + read,
    window_tokens: window,
    cost_usd: cost,
    source: hasStatusline ? "claude-statusline" : "claude-jsonl"
  };
}
var STATUSLINE_FLAG = "--codeterm-statusline";
var STATUSLINE_FORWARD = 'payload=$(cat); if [ -n "${CODETERM_API_URL:-}" ] && [ -n "${CODETERM_API_TOKEN:-}" ] && [ -n "${CODETERM_TAB_ID:-}" ]; then printf \'%s\' "$payload" | curl -s --max-time 2 -o /dev/null -X POST "$CODETERM_API_URL/api/tabs/$CODETERM_TAB_ID/hook/context" -H \'Content-Type: application/json\' -H "Authorization: Bearer $CODETERM_API_TOKEN" -H "X-CodeTerm-Binding-Nonce: ${CODETERM_SESSION_BINDING_NONCE:-}" --data-binary @- || true; fi';
function statuslineSettings(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
  const line = settings.statusLine;
  if (line !== void 0 && (!line || line.type !== "command" || typeof line.command !== "string" || !line.command.trim())) return null;
  if (line) {
    let bytes2 = 0;
    for (const character of line.command) {
      const point = character.codePointAt(0);
      bytes2 += point > 65535 ? 4 : point > 2047 ? 3 : point > 127 ? 2 : 1;
    }
    if (bytes2 > 8192) return null;
    if (line.padding !== void 0 && (count2(line.padding) === null || line.padding > 1e3)) return null;
  }
  const command = STATUSLINE_FORWARD + (line ? `; printf '%s' "$payload" | ( ${line.command}
)` : "; true");
  return JSON.stringify({ statusLine: { command, ...line?.padding !== void 0 ? { padding: line.padding } : {}, type: "command" } });
}
function settingsObject(text2) {
  if (text2 === null || text2.length > 65536) return null;
  try {
    const value = JSON.parse(text2);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
function sortedJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
}
function* composeSettingsArgs(args) {
  const model = modelSettings(args);
  args = model.args;
  const enabled = args.includes(STATUSLINE_FLAG);
  const rest = [];
  let overlay = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === STATUSLINE_FLAG) continue;
    if (arg !== "--settings" && !arg.startsWith("--settings=")) {
      rest.push(arg);
      continue;
    }
    const raw = arg === "--settings" ? args[++index] : arg.slice("--settings=".length);
    if (typeof raw !== "string") return null;
    const value = settingsObject(raw) ?? settingsObject(yield* host.io.fs.readFileHead(raw, 65537));
    if (!value) return null;
    overlay = { ...overlay, ...value };
  }
  if (enabled) {
    const path = effectiveReadPath(host.envGet("CLAUDE_CONFIG_DIR"), host.expandHome("~/.claude/settings.json"), "settings.json", host.platform() === "windows" ? "\\" : "/");
    const user = path ? settingsObject((yield* host.io.fs.fileExists(path)) ? yield* host.io.fs.readFileHead(path, 65537) : "{}") : null;
    const composed = user ? statuslineSettings({ ...user, ...overlay }) : null;
    if (composed) overlay = { ...overlay, ...JSON.parse(composed) };
  }
  overlay.showThinkingSummaries = true;
  if (Object.keys(model.env).length) {
    const existing = overlay.env;
    if (existing !== void 0 && (!existing || typeof existing !== "object" || Array.isArray(existing))) return null;
    overlay.env = { ...existing, ...model.env };
  }
  return [...rest, "--settings", sortedJson(overlay)];
}
function* statuslineLaunchArgs(args) {
  const composed = yield* composeSettingsArgs(args);
  if (!composed) return null;
  const path = yield* host.io.fs.writeTempFile(composed[composed.length - 1], ".ct-settings.json");
  if (!path) return null;
  return [...composed.slice(0, -1), path];
}

// plugins/provider-claude/src/launchPromptRule.json
var launchPromptRule_default = "Ask every question through codeterm notify send --choice; never use your own question tool or menus.";

// plugins/provider-claude/src/launchPrompt.ts
function* writeClaudeLaunchPrompt(task) {
  const suffix = ".ct-task-" + Math.random().toString(16).slice(2, 10);
  const fragment = task + "\n\n" + launchPromptRule_default;
  const body = host.platform() === "windows" ? "\uFEFF" + fragment : fragment;
  return yield* host.io.fs.writeTempFile(body, suffix);
}

// plugins/provider-claude/src/launchSpec.ts
var FILE_TASK_PROMPT = "Execute the CodeTerm task provided in the appended system prompt. Follow its reporting instructions exactly.";
var IDLE_WAKEUP_START_PROMPT = "You are a newly started agent. Wait for instructions from the user or your orchestration parent.";
function starterPrompt(prompt, hostText) {
  if (hostText) return hostText;
  if (prompt === "no_starter") return void 0;
  if (prompt === "idle_wakeup") return IDLE_WAKEUP_START_PROMPT;
  if (prompt === "team_bootstrap") throw new Error("team_bootstrap requires host starterPromptText");
  return FILE_TASK_PROMPT;
}
function hostOwnedLaunchArgs(hostOwned) {
  const tools = [
    ...hostOwned?.questions ? ["AskUserQuestion"] : [],
    ...hostOwned?.todos ? ["TodoWrite"] : []
  ];
  return tools.length ? ["--disallowedTools", tools.join(",")] : [];
}
function hasResume(input) {
  const resume = input.resume;
  return typeof resume === "object" && resume !== null && "sessionId" in resume && typeof resume.sessionId === "string";
}
var MACOS_REGISTRY_ENVIRONMENT = { LC_ALL: "C", TZ: "UTC0" };
function claudeShellProgram() {
  return host.platform() === "macos" ? "LC_ALL=C TZ=UTC0 claude" : "claude";
}
function* buildClaudeLaunchSpec(input) {
  if ("resume" in input && !hasResume(input)) return null;
  const params = hasResume(input) ? {
    args: ["--resume", input.resume.sessionId, ...input.resume.args || []],
    task: input.resume.systemPrompt ?? void 0,
    skipPermissions: input.resume.skipPermissions,
    hostOwned: input.resume.hostOwned,
    starterPrompt: "no_starter"
  } : input;
  const args = [];
  if (params.skipPermissions) args.push("--dangerously-skip-permissions");
  if (params.agentName) args.push("--agent", params.agentName);
  if (params.sessionId) args.push("--session-id", params.sessionId);
  const extra = yield* statuslineLaunchArgs(params.args || []);
  if (!extra) return null;
  args.push(...extra);
  args.push(...hostOwnedLaunchArgs(params.hostOwned));
  const path = yield* writeClaudeLaunchPrompt(params.task || "");
  if (!path) return null;
  args.push("--append-system-prompt-file", path);
  const prompt = params.task ? starterPrompt(params.starterPrompt, params.starterPromptText) : void 0;
  if (prompt) {
    const framed = params.starterPromptPrefix ? params.starterPromptPrefix + prompt + "</domios>" : prompt;
    args.push("--", framed);
  }
  return { program: "claude", args, envSet: host.platform() === "macos" ? MACOS_REGISTRY_ENVIRONMENT : {}, envUnset: ["CLAUDECODE"] };
}
function* buildClaudeLaunchCommand(params) {
  const spec = yield* buildClaudeLaunchSpec(params);
  if (!spec) return "";
  const unset = host.platform() === "windows" ? "Remove-Item Env:CLAUDECODE -ErrorAction SilentlyContinue; $OutputEncoding = [Console]::OutputEncoding = [Console]::InputEncoding = [System.Text.Encoding]::UTF8; $PSNativeCommandArgumentPassing = 'Standard';" : "unset CLAUDECODE &&";
  const parts = [unset, claudeShellProgram()];
  let previous = "";
  for (const arg of spec.args) {
    if (previous === "--") parts.push(quoteNativeArgument(arg, host.platform(), host.shell.quoteFor));
    else if (["--agent", "--session-id", "--append-system-prompt-file"].includes(previous)) {
      parts.push(host.shell.quoteFor(arg, host.platform()));
    } else {
      parts.push(/^[A-Za-z0-9_\-.,:=@/+%]+$/.test(arg) ? arg : host.shell.quoteFor(arg, host.platform()));
    }
    previous = arg;
  }
  return parts.join(" ");
}

// plugins/provider-claude/src/imageMetadata.ts
var IMAGE_GEOMETRY = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/;
function isImageDisplayMetadata(entry) {
  return entry.type === "user" && entry.isMeta === true && typeof entry.message?.content === "string" && IMAGE_GEOMETRY.test(entry.message.content.trim());
}

// plugins/provider-claude/sdk-host/transcriptRecords.mjs
var COMMAND_TEXT = /^\s*<(?:local-command-|command-)/;
function object2(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function isCommandRecord(record5) {
  if (record5.type === "system") return true;
  const content = record5.type === "user" ? object2(record5.message)?.content : void 0;
  if (typeof content === "string") return COMMAND_TEXT.test(content);
  return Array.isArray(content) && content.some((block) => {
    const text2 = object2(block)?.text;
    return typeof text2 === "string" && COMMAND_TEXT.test(text2);
  });
}
function unansweredTurnReplies() {
  const commands = /* @__PURE__ */ new Set();
  return (entry) => {
    const record5 = object2(entry);
    if (!record5) return false;
    if (isCommandRecord(record5)) {
      if (typeof record5.uuid === "string") commands.add(record5.uuid);
      return false;
    }
    const message = object2(record5.message);
    const usage2 = object2(message?.usage);
    return record5.type === "assistant" && message?.model === "<synthetic>" && record5.isApiErrorMessage === false && record5.error == null && usage2?.input_tokens === 0 && usage2.output_tokens === 0 && !(typeof record5.parentUuid === "string" && commands.has(record5.parentUuid));
  };
}
function withQueuedPrompt(entry) {
  const attachment = object2(entry)?.type === "attachment" ? object2(entry.attachment) : null;
  if (attachment?.type !== "queued_command" || (attachment.commandMode ?? "prompt") !== "prompt") return entry;
  const { prompt } = attachment;
  if (!(typeof prompt === "string" ? prompt : Array.isArray(prompt) && prompt.length)) return entry;
  const { attachment: _, ...record5 } = entry;
  return {
    ...record5,
    type: "user",
    ...attachment.commandMode ? { promptSource: "queued" } : {},
    uuid: typeof attachment.source_uuid === "string" && attachment.source_uuid ? attachment.source_uuid : entry.uuid,
    message: { role: "user", content: prompt }
  };
}
function userMessageUuids(record5) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (value) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(record5?.mergedSendUuids)) {
    for (const id of record5.mergedSendUuids) add(id);
  }
  add(record5?.uuid);
  return out;
}
function splitMergedUserBlocks(raw, baseId, parts) {
  if (!Array.isArray(raw?.mergedSendUuids) || raw.mergedSendUuids.length === 0) return null;
  const ids = [];
  const seen = /* @__PURE__ */ new Set();
  for (const candidate of raw.mergedSendUuids) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  if (baseId && !seen.has(baseId)) ids.push(baseId);
  if (ids.length <= 1) return null;
  const textCount = parts.reduce((count5, part) => count5 + (part.kind === "text" ? 1 : 0), 0);
  if (textCount !== ids.length) return null;
  const buckets = ids.map((id) => ({ id, content: "", attachments: [] }));
  let bucketIndex = 0;
  for (const part of parts) {
    if (part.kind === "attachment") {
      buckets[Math.min(bucketIndex, ids.length - 1)].attachments.push(part);
    } else if (part.kind === "text") {
      const text2 = bucketIndex < ids.length - 1 && part.text.endsWith("\n") ? part.text.slice(0, -1) : part.text;
      buckets[bucketIndex].content = text2.trim();
      bucketIndex++;
    }
  }
  return buckets.map((bucket) => ({
    id: bucket.id,
    content: bucket.content,
    attachments: bucket.attachments.map((att, index) => ({
      id: `${bucket.id}:${att.tag}:${index + 1}`,
      mimeType: att.mimeType
    }))
  })).filter((bucket) => bucket.content || bucket.attachments.length > 0);
}

// plugins/provider-claude/src/recordPrefix.ts
function storedRecordType(line) {
  const tokens = /"type"\s*:\s*"([^"\\]*)"|"(?:\\.|[^"\\])*"|[\{\[]/g;
  const opening = tokens.exec(line);
  if (opening?.[0] !== "{") return void 0;
  for (let token = tokens.exec(line); token; token = tokens.exec(line)) {
    if (token[1] !== void 0) return token[1];
    if (token[0] === "{" || token[0] === "[") return void 0;
  }
  return void 0;
}
function shouldParseClaudeRecord(line, delta) {
  const type = storedRecordType(line);
  if (type === void 0 || type === "user" || type === "assistant") return true;
  if (!delta) return false;
  if (["system", "ai-title", "edited_text_file", "attachment"].includes(type)) return true;
  return /"(?:permissionMode|isApiErrorMessage|toolUseResult|message|attachment)"\s*:|\\u/.test(line);
}

// plugins/provider-shared/updateCheck.ts
function record(raw) {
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
  const installed = record(result);
  if (installed?.code !== 0 || typeof installed.stdout !== "string") return null;
  const version = installed.stdout.match(/(?:^|\s)(\d+\.\d+\.\d+)(?=\s|$)/)?.[1];
  return version && versionParts(version) ? version : null;
}
function availableUpdate(currentVersion, result, compatibility) {
  const response = record(result);
  if (response?.status !== 200) return null;
  const metadata = record(response.body);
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

// plugins/provider-claude/src/update.ts
function* checkClaudeUpdate() {
  return yield* checkProviderUpdate(host, "claude", "https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest");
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

// plugins/provider-claude/src/switchConfirmation.ts
function parseSwitchConfirmationPrompt(screen, selection) {
  if (!selection || /\s|[\x00-\x1f]/.test(selection)) return null;
  const lines = screen.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  const row = /^\s*(❯\s*)?([12])\.\s+(.+?)\s*$/;
  const second = row.exec(lines[lines.length - 1] ?? "");
  const first = row.exec(lines[lines.length - 2] ?? "");
  if (!first || !second || first[2] !== "1" || second[2] !== "2") return null;
  if (!first[1] || second[1]) return null;
  const before = lines.slice(0, -2);
  let questionIndex = -1;
  for (let index = before.length - 1; index >= 0; index--) {
    if (before[index].trim().endsWith("?")) {
      questionIndex = index;
      break;
    }
  }
  if (questionIndex < 0 || before.slice(questionIndex + 1).filter((line) => line.trim()).length < 1) return null;
  if (before.slice(questionIndex).some((line) => /[│┃┌└☐☑]|^\s*[❯>]\s*\d+\./.test(line))) return null;
  const escaped = selection.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const token = new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, "i");
  if (!token.test(first[3]) || token.test(second[3])) return null;
  return { question: before[questionIndex].trim(), options: [[first[3], "1"], [second[3], "2"]] };
}

// plugins/provider-claude/src/frameEdges.ts
var patterns = /* @__PURE__ */ new Map();
function trimFrameEdges(row, glyphs) {
  const { leading, lastContent } = edgePatterns(glyphs);
  leading.lastIndex = 0;
  const lead = leading.exec(row);
  const start = lead ? lead[0].length : 0;
  if (start === row.length) return "";
  const last = lastContent.exec(row);
  const end = last ? last.index + 1 : row.length;
  return start === 0 && end === row.length ? row : row.slice(start, end);
}
function edgePatterns(glyphs) {
  let found = patterns.get(glyphs);
  if (!found) {
    found = {
      leading: new RegExp(`[\\s${glyphs}]+`, "y"),
      lastContent: new RegExp(`[^\\s${glyphs}][\\s${glyphs}]*$`)
    };
    patterns.set(glyphs, found);
  }
  return found;
}

// plugins/provider-claude/src/externalImports.ts
function claudeExternalImportsPrompt(screen) {
  if (String(screen || "").toLowerCase().indexOf("claude.md") === -1) return null;
  const rows = String(screen || "").replace(/\r\n?/g, "\n").split("\n").map((row) => trimFrameEdges(row, "\u2502\u2503\u2551\u2500\u2501\u2550"));
  while (rows.length && !rows[rows.length - 1]) rows.pop();
  const footer = rows.length - 1;
  if (!/^Enter\s+to\s+confirm\s*[·•]\s*Esc\s+to\s+cancel$/i.test(rows[footer] || "")) return null;
  const options = [];
  for (let line = footer - 1; line >= 0; line--) {
    const row = rows[line];
    if (!row) continue;
    const match = /^([❯>])?\s*((?:No|Yes),\s*(?:disable|allow)\s+external\s+imports)$/i.exec(row);
    if (!match) break;
    options.unshift({ label: match[2], focused: Boolean(match[1]), line });
  }
  if (options.length !== 2 || options.filter((option) => option.focused).length !== 1) return null;
  if (!/^No,\s*disable/i.test(options[0].label) || !/^Yes,\s*allow/i.test(options[1].label)) return null;
  const before = rows.slice(0, options[0].line);
  let title = -1;
  for (let index = 0; index < before.length; index++) {
    if (/^Allow\s+external\s+CLAUDE\.md\s+file\s+imports\?$/i.test(before[index])) title = index;
  }
  if (title < 0) return null;
  const context = before.slice(title + 1);
  const imports = context.findIndex((row) => /^External\s+imports:$/i.test(row));
  if (imports < 0 || !/^(?:[A-Za-z]:[\\/]|\/|~[\\/]|\\\\)/.test(context[imports + 1] || "")) return null;
  if (context.some((row) => /^[❯>]/.test(row))) return null;
  return {
    question: "Claude is asking whether to allow external CLAUDE.md imports",
    options: options.map((option, index) => [option.label, String(index + 1)]),
    focusedIndex: options.findIndex((option) => option.focused)
  };
}

// plugins/provider-claude/src/permissionHook.ts
function permissionHookCapability() {
  return {
    protocol: "claude-permission-request",
    options: [
      { label: "Allow", value: "allow" },
      { label: "Deny", value: "deny" }
    ]
  };
}

// plugins/provider-claude/src/shared.ts
function manifest() {
  try {
    if (typeof host.manifest === "function") return host.manifest();
    return JSON.parse(host.manifestJson() || "null");
  } catch (e) {
    return null;
  }
}

// plugins/provider-claude/src/session.ts
var CLAUDE_SESSION_DELTA_TYPES = {
  system: true,
  user: true,
  assistant: true,
  attachment: true,
  "ai-title": true,
  edited_text_file: true
};
function cleanMetadataValue(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  return cleaned && !/[\u0000-\u001f\u007f]/.test(cleaned) ? cleaned : null;
}
function aiTitleFromEntry(entry) {
  return cleanMetadataValue(entry.aiTitle);
}
function editedTextFilePath(entry) {
  const attachment = entry.attachment;
  return cleanMetadataValue(entry.filename) || cleanMetadataValue(entry.path) || cleanMetadataValue(attachment?.filename) || cleanMetadataValue(attachment?.path);
}
function claudeSessionFilePath(cwd, sessionId) {
  const m = manifest();
  const root = m && m.sessions && m.sessions.rootDir || "~/.claude/projects";
  const ext = m && m.sessions && m.sessions.fileExtension || "jsonl";
  const sep = host.platform() === "windows" ? "\\" : "/";
  const expanded = effectiveReadPath(host.envGet("CLAUDE_CONFIG_DIR"), host.expandHome(root), "projects", sep);
  if (!expanded) return null;
  const encoded = encodeCwdDashed(cwd);
  return expanded + sep + encoded + sep + sessionId + "." + ext;
}
function* sessionModelTranscriptBoundary(cwd, sessionId) {
  const path = claudeSessionFilePath(cwd, sessionId);
  if (!path || !(yield* host.io.fs.fileExists(path))) return null;
  const contents = yield* host.io.fs.readFileTail(path, 4 * 1024 * 1024);
  if (contents === null) return null;
  if (!contents) {
    return {
      lastEntryUuid: null,
      lastEntryTimestamp: null,
      lastEntryType: null,
      boundaryFound: true
    };
  }
  const lines = contents.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.uuid === "string" && entry.uuid) {
      return {
        lastEntryUuid: entry.uuid,
        lastEntryTimestamp: null,
        lastEntryType: null,
        boundaryFound: true
      };
    }
    if (entry.type === "user" || entry.type === "assistant") {
      const timestamp2 = cleanMetadataValue(entry.timestamp);
      return timestamp2 ? {
        lastEntryUuid: null,
        lastEntryTimestamp: timestamp2,
        lastEntryType: entry.type,
        boundaryFound: true
      } : null;
    }
  }
  return lines.some((line) => line.trim()) ? null : {
    lastEntryUuid: null,
    lastEntryTimestamp: null,
    lastEntryType: null,
    boundaryFound: true
  };
}
function* detectSessionModelAfterBoundary(cwd, sessionId, boundary) {
  const path = claudeSessionFilePath(cwd, sessionId);
  if (!path || !(yield* host.io.fs.fileExists(path))) return null;
  const contents = yield* host.io.fs.readFileTail(path, 4 * 1024 * 1024);
  if (!contents) return null;
  if (!boundary.boundaryFound) return null;
  const entries = [];
  for (const line of contents.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object" && !Array.isArray(entry)) entries.push(entry);
    } catch (_) {
      continue;
    }
  }
  let boundaryIndex = -1;
  if (boundary.lastEntryUuid !== null) {
    for (let index = entries.length - 1; index >= 0; index--) {
      if (entries[index].uuid === boundary.lastEntryUuid) {
        boundaryIndex = index;
        break;
      }
    }
    if (boundaryIndex < 0) return null;
  } else if (boundary.lastEntryTimestamp !== null && boundary.lastEntryType !== null) {
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry.type === boundary.lastEntryType && cleanMetadataValue(entry.timestamp) === boundary.lastEntryTimestamp) {
        boundaryIndex = index;
        break;
      }
    }
    if (boundaryIndex < 0) return null;
  }
  for (let index = entries.length - 1; index > boundaryIndex; index--) {
    const entry = entries[index];
    if (entry.type !== "assistant") continue;
    const model = entry.message?.model;
    if (typeof model === "string" && model && model !== "<synthetic>") {
      return familyFromModelId(model);
    }
  }
  return null;
}
function encodeCwdDashed(cwd) {
  return String(cwd || "").replace(/[^a-zA-Z0-9]/g, "-");
}
function isValidClaudeSessionMessage(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (v.type !== "user" && v.type !== "assistant") return false;
  if (!v.message || typeof v.message !== "object" || Array.isArray(v.message)) return false;
  const content = v.message.content;
  if (typeof content !== "string" && !Array.isArray(content)) return false;
  return true;
}
function validateEntry(v) {
  return isValidClaudeSessionDelta(v);
}
function isValidClaudeSessionDelta(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (v.type === "ai-title") return aiTitleFromEntry(v) !== null;
  if (v.type === "edited_text_file") return editedTextFilePath(v) !== null;
  if (!CLAUDE_SESSION_DELTA_TYPES[v.type]) return false;
  if (v.type === "system") {
    const sc = v.content;
    if (typeof sc === "string" || Array.isArray(sc)) return true;
    return typeof v.subtype === "string" && v.subtype.length > 0;
  }
  if (v.type === "attachment") {
    const a = v.attachment;
    return !!a && typeof a === "object" && (a.type === "queued_command" && typeof a.prompt === "string" && a.prompt.length > 0 || a.type === "edited_text_file" && editedTextFilePath(v) !== null);
  }
  const msg = v.message;
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  if (typeof msg.content !== "string" && !Array.isArray(msg.content)) return false;
  return true;
}
function extractSetModelFamily(raw) {
  const prefix = "Set model to ";
  if (!raw.startsWith(prefix)) return null;
  const after = raw.slice(prefix.length);
  const cleaned = stripAnsi(after).replace(/^[\s`]+/, "");
  let fam = "";
  for (let i = 0; i < cleaned.length; i++) {
    const c = cleaned.charAt(i);
    if (!/[a-zA-Z]/.test(c)) break;
    fam += c;
  }
  return fam ? capitalize(fam) : null;
}
function stripAnsi(s) {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s.charCodeAt(i) === 27 && s.charAt(i + 1) === "[") {
      i += 2;
      while (i < s.length && !/[a-zA-Z]/.test(s.charAt(i))) i++;
      if (i < s.length) i++;
    } else {
      out += s.charAt(i);
      i++;
    }
  }
  return out;
}
function familyFromModelId(id) {
  const m = String(id || "").toLowerCase();
  const fams = ["opus", "sonnet", "haiku"];
  for (let i = 0; i < fams.length; i++) {
    if (m.indexOf(fams[i]) !== -1) return capitalize(fams[i]);
  }
  const body = m.indexOf("claude-") === 0 ? m.substring(7) : m;
  const head = body.split("-")[0] || body;
  return capitalize(head);
}
function capitalize(s) {
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.substring(1).toLowerCase();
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
var usage = ["usageLimitExceeded", "usage_limit", "sessionBudgetExceeded"];
var rate = ["429", "rate_limit", "rate_limit_error", "rateLimitExceeded"];
var server = ["overloaded", "overloaded_error", "serverOverloaded", "server_overloaded", "internalServerError", "internal_server_error"];
function statusCode(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}
function classifyAccessError(error, record5) {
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
    record5.status,
    record5.statusCode,
    record5.status_code,
    record5.apiErrorStatus,
    record5.apiErrorCode
  ];
  const named = (codes) => fields.some((value) => typeof value === "string" && codes.includes(value));
  const prefixed = (prefix) => fields.some((value) => typeof value === "string" && value.startsWith(prefix));
  const status = (match) => fields.some((value) => {
    const code = statusCode(value);
    return code != null && match(code);
  });
  if (named(["billing_error"])) return "billing";
  if (named(authExpiry)) return "auth_expiry";
  if (named(["authError"]) || prefixed("oauth_") || prefixed("authentication_") || status((code) => code === 401 || code === 403) || named(authentication)) return "authentication";
  if (named(usage)) return "usage_limit";
  if (status((code) => code === 429) || named(rate)) return "rate_limit";
  if (status((code) => code >= 500 && code <= 599) || named(server)) return "server_overloaded";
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
function retryAfterSecs(error, record5) {
  return readRetry(object3(error)) ?? readRetry(record5);
}
function observationTurnId(record5) {
  for (const key of ["uuid", "turn_id", "turnId", "requestId"]) {
    const value = record5[key];
    if (typeof value === "string" && value) return value;
  }
  const payload = object3(record5.payload);
  if (!payload) return null;
  for (const key of ["turn_id", "turnId", "uuid", "requestId"]) {
    const value = payload[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}
function observationRetrying(error, record5) {
  return record5.willRetry === true || object3(error)?.willRetry === true;
}
function observationExtras(error, record5) {
  const extras = {};
  const retry = retryAfterSecs(error, record5);
  if (retry != null) extras.retry_after_secs = retry;
  const turn = observationTurnId(record5);
  if (turn) extras.turn_id = turn;
  if (observationRetrying(error, record5)) extras.retrying = true;
  return extras;
}

// plugins/provider-shared/outputLimit.ts
function outputLimit(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record5 = value;
  const details = record5.incomplete_details;
  if (record5.stop_reason === "max_tokens") return true;
  if (record5.finish_reason === "length") return true;
  if (record5.status === "incomplete" && details?.reason === "max_output_tokens") return true;
  const message = record5.message;
  return typeof message === "string" && message.length <= 16384 && /incomplete response[^\n]*\bmax_output_tokens\b/i.test(message);
}

// plugins/provider-claude/src/retry.ts
var networkCodes = ["ENOTFOUND", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "api_connection_error", "connection_error"];
function retryError(record5) {
  const result = retrySignal(record5);
  const error = record5.error && typeof record5.error === "object" ? record5.error : {};
  const explicitQuota = record5.apiErrorCode === "usage_limit" || error.code === "usage_limit" || error.type === "usage_limit";
  if (result.retry_error && !result.retry_error.retryable && result.retry_error.retryableKind !== "output_limit" && explicitQuota && classifyAccessError(record5.error, record5) === "usage_limit") {
    const reset = record5.apiErrorResetAtMs ?? error.retryAtMs;
    result.retry_error.accountLimit = { ...typeof reset === "number" && Number.isSafeInteger(reset) && reset >= 0 ? { resetsAtMs: reset } : {} };
  }
  return result;
}
function retrySignal(record5) {
  if (record5.type !== "assistant" || record5.isSidechain === true) return {};
  if (outputLimit(record5.message) || record5.isApiErrorMessage === true && outputLimit(record5.error)) return { retry_error: { retryable: false, retryableKind: "output_limit" } };
  if (record5.isApiErrorMessage !== true) return {};
  const kind = classifyAccessError(record5.error, record5);
  const error = record5.error && typeof record5.error === "object" ? record5.error : {};
  const message = record5.message;
  const fields = [
    record5.error,
    record5.apiErrorCode,
    error.type,
    error.code,
    ...Array.isArray(message?.content) ? message.content.filter((p) => p != null && p.type === "text").map((p) => p.text) : []
  ];
  const network = fields.some((field2) => typeof field2 === "string" && field2.length <= 16384 && field2.split(/[^A-Za-z0-9_]+/).some((token) => networkCodes.includes(token)));
  let retryableKind;
  let retryAtMs;
  if (kind === "rate_limit") {
    const reset = record5.apiErrorResetAtMs ?? error.retryAtMs;
    const seconds = retryAfterSecs(record5.error, record5);
    const timestamp2 = typeof record5.timestamp === "string" ? Date.parse(record5.timestamp) : NaN;
    const due = reset ?? (seconds != null ? timestamp2 + seconds * 1e3 : NaN);
    if (typeof due !== "number" || !Number.isSafeInteger(due) || due < 0) return { retry_error: { retryable: observationRetrying(record5.error, record5) } };
    retryableKind = "rate_limited_until";
    retryAtMs = due;
  } else if (kind === "server_overloaded" || kind === "other" && network) {
    retryableKind = "transient";
  } else return { retry_error: { retryable: observationRetrying(record5.error, record5) } };
  return { retry_error: { retryable: observationRetrying(record5.error, record5), retryableKind, ...retryAtMs === void 0 ? {} : { retryAtMs } } };
}

// plugins/provider-claude/src/signals.ts
function authStatusProbe() {
  return { args: ["auth", "status"], timeoutMs: 15e3 };
}
function object4(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
var EXTERNAL_PROVIDERS = {
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  foundry: "Microsoft Foundry",
  gateway: "Gateway",
  anthropicAws: "Anthropic on AWS",
  anthropicGoogleCloud: "Anthropic on Google Cloud",
  mantle: "Mantle"
};
function externalProvider(record5) {
  return typeof record5?.apiProvider === "string" ? EXTERNAL_PROVIDERS[record5.apiProvider] : void 0;
}
function accountIdentity(value) {
  const record5 = object4(value);
  if (record5?.loggedIn !== true) return null;
  const email = record5.email;
  if (typeof email === "string" && email.includes("@") && email.length <= 320 && /^[\u0021-\u007e]+$/u.test(email)) return { subject: email, label: email };
  const external = externalProvider(record5);
  return external ? { subject: String(record5.apiProvider), label: external } : null;
}
var AUTH_METHODS = { api_key_helper: "api_key", oauth_token: "oauth" };
function parseAuthStatus(value) {
  const record5 = object4(value);
  if (!record5 || typeof record5.loggedIn !== "boolean") return null;
  const result = { loggedIn: record5.loggedIn };
  for (const key of ["authMethod", "subscriptionType", "configDirectory"]) {
    const field2 = record5[key];
    if (field2 !== void 0 && field2 !== null && (typeof field2 !== "string" || field2.length > 4096)) return null;
    result[key] = field2 ?? null;
  }
  if (record5.loggedIn && externalProvider(record5)) result.authMethod = "api";
  else if (typeof result.authMethod === "string") result.authMethod = AUTH_METHODS[result.authMethod] ?? result.authMethod;
  return result;
}
function billingRefusal(record5) {
  const kind = classifyAccessError(record5.error, record5);
  if (kind !== "billing" && kind !== "authentication") return null;
  const content = object4(record5.message)?.content;
  const page = (Array.isArray(content) ? content : []).map((part) => object4(part)).map((part) => part?.type === "text" && typeof part.text === "string" ? /https:\/\/[A-Za-z0-9.-]+\/settings\/billing/.exec(part.text)?.[0] : void 0).find((url) => url !== void 0);
  return page ? { action_url: page } : kind === "billing" ? {} : null;
}
function parseSessionObservations(value) {
  const record5 = object4(value);
  if (!record5) return null;
  const modes = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];
  const permission_mode = typeof record5.permissionMode === "string" && modes.includes(record5.permissionMode) ? record5.permissionMode : null;
  const retry = retryError(record5);
  const isError = record5.isApiErrorMessage === true || retry.retry_error?.retryableKind === "output_limit";
  const billing = isError ? billingRefusal(record5) : null;
  const api_error = billing ? "billing" : isError ? classifyAccessError(record5.error, record5) : null;
  const clears_api_error = record5.type === "assistant" && !isError && !!object4(record5.message);
  return isError || permission_mode || clears_api_error ? { api_error, permission_mode, clears_api_error, ...observationExtras(record5.error, record5), ...billing, ...retry, ...clears_api_error && record5.isSidechain !== true && ["end_turn", "stop_sequence"].includes(String(object4(record5.message)?.stop_reason)) ? { retry_succeeded: true } : {} } : null;
}

// plugins/provider-claude/src/runtimeAuth.ts
function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function normalizeBillingMode(value) {
  if (value === "subscription" || value === "api" || value === "sso") return value;
  return "unknown";
}
function normalizeConfirmedBillingMethod(value) {
  if (value === "subscription" || value === "api" || value === "sso") return value;
  return null;
}
function normalizeCliAuth(value) {
  if (value === "authenticated" || value === "signed_out") return value;
  return "unknown";
}
function normalizeSdkAuth(value) {
  if (value === "authorized" || value === "missing") return value;
  return "unknown";
}
function normalizeEntitlement(value) {
  if (value === "verified" || value === "blocked_unverified" || value === "api_key_authorized" || value === "not_required") {
    return value;
  }
  return "unknown";
}
function extractAuthAuthority(value) {
  const root = asObject(value);
  const src = root.account && typeof root.account === "object" ? asObject(root.account) : root;
  const billingMode = normalizeBillingMode(src.billingMode);
  const confirmedBillingMethod = normalizeConfirmedBillingMethod(src.confirmedBillingMethod);
  const cliAuth = normalizeCliAuth(src.cliAuth);
  const sdkAuth = normalizeSdkAuth(src.sdkAuth);
  let entitlement = normalizeEntitlement(src.entitlement);
  if (billingMode === "subscription" && entitlement !== "not_required") {
    entitlement = "blocked_unverified";
  }
  const skipLogin = cliAuth === "authenticated";
  const billingConfirmationRequired = src.billingConfirmationRequired === true;
  const allowedForInference = !billingConfirmationRequired && (billingMode === "api" && sdkAuth === "authorized" && entitlement === "api_key_authorized" || billingMode === "sso" && sdkAuth === "authorized" && entitlement === "verified" || billingMode === "subscription" && cliAuth === "authenticated" && sdkAuth === "authorized" && entitlement === "not_required" || billingMode === "unknown" && cliAuth === "authenticated" && sdkAuth === "authorized" && entitlement === "not_required");
  const recoveryAction = asText(src.recoveryAction) ?? (!allowedForInference ? entitlement === "blocked_unverified" ? "This Claude account can't be used here. Open Account settings to choose another one." : cliAuth === "signed_out" ? "You're signed out of Claude. Sign in here or in your terminal." : "Couldn't check your Claude account. Domios tries again by itself." : null);
  const shared = asObject(src.shared);
  const environment = asText(shared.environment);
  return {
    targetInstallationId: asText(src.targetInstallationId),
    targetAccountId: asText(src.targetAccountId),
    accountLabel: asText(src.accountLabel),
    organization: asText(src.organization),
    credentialFingerprint: asText(src.credentialFingerprint),
    billingSubject: asText(src.billingSubject),
    declinableKey: asText(src.declinableKey),
    signInBillingMode: asText(src.signInBillingMode),
    billingMode,
    apiProvider: asText(src.apiProvider),
    confirmedBillingMethod,
    billingConfirmationRequired,
    cliAuth,
    sdkAuth,
    entitlement,
    skipLogin,
    allowedForInference,
    ...environment ? { shared: { environment, commands: Array.isArray(shared.commands) ? shared.commands : [] } } : {},
    recoveryAction
  };
}
function structuredAuthAuthorityDetail(authority) {
  return JSON.stringify({
    kind: "auth_authority",
    version: 1,
    targetInstallationId: authority.targetInstallationId,
    targetAccount: authority.targetAccountId,
    accountLabel: authority.accountLabel,
    organization: authority.organization,
    credentialFingerprint: authority.credentialFingerprint,
    billingSubject: authority.billingSubject,
    declinableKey: authority.declinableKey,
    signInBillingMode: authority.signInBillingMode,
    billingMode: authority.billingMode,
    apiProvider: authority.apiProvider,
    confirmedBillingMethod: authority.confirmedBillingMethod,
    billingConfirmationRequired: authority.billingConfirmationRequired,
    cliAuth: authority.cliAuth,
    sdkAuth: authority.sdkAuth,
    entitlement: authority.entitlement,
    skipLogin: authority.skipLogin,
    allowedForInference: authority.allowedForInference,
    ...authority.shared ? { shared: authority.shared } : {}
  });
}
function accountAuthEvent(value) {
  const authority = extractAuthAuthority(value);
  const billingMode = authority.billingMode === "sso" ? "unknown" : authority.billingMode;
  const detail = structuredAuthAuthorityDetail(authority);
  if (authority.cliAuth === "signed_out") {
    return {
      kind: "auth",
      state: "signedOut",
      billingMode,
      detail
    };
  }
  if (authority.cliAuth === "authenticated") {
    return {
      kind: "auth",
      state: "signedIn",
      billingMode,
      detail
    };
  }
  return {
    kind: "auth",
    state: "unknown",
    billingMode,
    detail
  };
}

// plugins/provider-claude/sdk-host/modelIdentity.mjs
var FAMILIES = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable" };
function isModelAlias(id) {
  return /^(?:(?:opus|sonnet|haiku|fable)(?:\[1m\])?|best|opusplan)$/i.test(id);
}
function modelDisplayName(id, reported = "") {
  const alias = /^(opus|sonnet|haiku|fable)(\[1m\])?$/.exec(id.toLowerCase());
  if (alias) return `${FAMILIES[alias[1]]}${alias[2] ? " (1M context)" : ""} (CLI alias)`;
  if (id === "best") return "Claude Best (CLI alias)";
  if (id === "opusplan") return "Opus Plan (CLI alias)";
  const major = /^claude-(opus|sonnet|haiku|fable)-(\d+)$/.exec(id);
  if (major) return `${FAMILIES[major[1]]} ${major[2]}`;
  const exact = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d{1,3})(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (exact) return `${FAMILIES[exact[1]]} ${exact[2]}.${exact[3]}${exact[4] ? " (1M context)" : ""}`;
  return reported || id;
}

// plugins/provider-claude/src/models.ts
var FAMILIES2 = ["opus", "sonnet", "haiku", "fable"];
function decideAvailability(probe, minimum, declared) {
  if (declared === false) return "unavailable";
  if (probe.kind !== "version") return "unknown";
  return atLeast(probe.version, minimum) ? "available" : "unavailable";
}
function* discoverAnthropicModels() {
  const installed = yield* probeInstalledCli();
  const key = host.envGet("ANTHROPIC_API_KEY") || host.envGet("CLAUDE_API_KEY");
  const live = yield* fetchLiveModels(key);
  if (!live) return applyInstalledCapabilities(manifestModels(), installed);
  const mapped = mapAliasesToLive(manifestModels(), live, installed);
  return mapped.length ? applyInstalledCapabilities(mapped, installed, true) : null;
}
function manifestModels() {
  const m = manifest();
  if (!Array.isArray(m && m.models)) return [];
  return m.models.map((model) => modelWithCapabilities({
    ...model,
    id: model.id,
    displayName: modelDisplayName(model.id, model.displayName),
    ...model.description ? { description: model.description } : {}
  }));
}
function* fetchLiveModels(key) {
  if (!key) return null;
  let raw;
  try {
    raw = yield* ioEncoded(host.io.fetch({
      url: "https://api.anthropic.com/v1/models?limit=1000",
      method: "GET",
      timeoutMs: 3e3,
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01"
      }
    }));
  } catch (_) {
    return null;
  }
  const response = safeJson(raw);
  if (!response || response.status !== 200 || typeof response.body !== "string") return null;
  const body = safeJson(response.body);
  const data = body && body.data;
  if (!Array.isArray(data)) return null;
  const out = [];
  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (item && typeof item.id === "string" && item.id.trim()) out.push(item);
  }
  return out.length ? out : null;
}
function* probeInstalledCli() {
  let raw;
  try {
    raw = yield* ioJson({ op: "providerVersion" });
  } catch (_) {
    return { kind: "unreachable" };
  }
  const result = safeJson(raw);
  if (!result || result.status !== "detected") return { kind: "unreachable" };
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(result.version || ""));
  if (!match) return { kind: "unreachable" };
  return { kind: "version", version: [Number(match[1]), Number(match[2]), Number(match[3])] };
}
function applyInstalledCapabilities(models, probe, liveDiscovery = false) {
  return models.map((model) => {
    const declaredMinimum = minimumModelCli(model.id);
    const minimum = declaredMinimum?.split(".").map(Number);
    if (!minimum) return { ...model };
    const verdict = decideAvailability(probe, minimum, liveDiscovery ? model.available : void 0);
    if (verdict === "unknown") {
      const unknown = {
        ...model,
        availability: "unknown",
        description: `${model.description || model.displayName} Requires Claude Code ${declaredMinimum} or later; update Claude Code if this model is refused.`
      };
      delete unknown.available;
      return unknown;
    }
    const update = probe.kind === "version" && !atLeast(probe.version, minimum);
    return {
      ...model,
      available: verdict === "available",
      availability: verdict,
      ...update ? {
        badge: "Claude update required",
        description: `Update Claude Code to ${declaredMinimum} or later to use ${model.displayName}.`
      } : {}
    };
  });
}
function minimumModelCli(model) {
  if (!model) return void 0;
  const minimums = manifest()?.cliCompatibility?.modelMinimumCli;
  const pin = model.replace(/\[1m\]$/i, "").replace(/-\d{8}$/, "");
  return minimums?.[model] ?? minimums?.[pin];
}
function modelRefusalMessage(message, model, errorKind) {
  const minimum = minimumModelCli(model);
  if (!minimum) return message;
  const refusal = { error: errorKind, message: { content: [{ type: "text", text: message }] } };
  if (billingRefusal(refusal) || classifyAccessError(errorKind, refusal) !== "other") return message;
  return `${message}
This model requires Claude Code ${minimum} or later. Update Claude Code if this version cannot use it.`;
}
function atLeast(version, minimum) {
  for (let i = 0; i < minimum.length; i++) {
    const actual = version[i] || 0;
    if (actual !== minimum[i]) return actual > minimum[i];
  }
  return true;
}
function mapAliasesToLive(aliases, live, installed) {
  const out = [];
  for (let i = 0; i < aliases.length; i++) {
    const alias = aliases[i];
    const family = familyOf(alias, installed);
    const match = isModelAlias(alias.id) ? family ? bestLiveMatch(live, family) : null : live.find((model) => model.id === alias.id);
    const mapped = {
      ...alias,
      id: alias.id,
      displayName: modelDisplayName(alias.id, alias.displayName)
    };
    if (alias.description) mapped.description = alias.description;
    mapped.available = !!match;
    out.push(mapped);
  }
  for (const model of live) {
    if (!model.id || out.some((entry) => entry.id === model.id)) continue;
    out.push(modelWithCapabilities({
      id: model.id,
      displayName: modelDisplayName(model.id, liveDisplay(model)),
      available: true,
      group: isModelAlias(model.id) ? "CLI aliases" : "Additional models"
    }));
  }
  return out;
}
function familyOf(alias, installed) {
  const id = alias.id.toLowerCase();
  if (id === "best") return installed.kind === "version" && !atLeast(installed.version, [2, 1, 321]) ? "fable" : "opus";
  if (id === "opusplan") return "opus";
  const hay = (id.replace(/\[1m\]$/, "") + " " + alias.displayName).toLowerCase();
  for (let i = 0; i < FAMILIES2.length; i++) {
    if (hay.indexOf(FAMILIES2[i]) !== -1) return FAMILIES2[i];
  }
  return null;
}
function bestLiveMatch(live, family) {
  let best = null;
  let bestKey = -1;
  for (let i = 0; i < live.length; i++) {
    const m = live[i];
    const hay = (String(m.id || "") + " " + liveDisplay(m)).toLowerCase();
    if (hay.indexOf(family) === -1) continue;
    const k = versionKey(versionOf(m));
    if (k >= bestKey) {
      bestKey = k;
      best = m;
    }
  }
  return best;
}
function liveDisplay(m) {
  if (typeof m.display_name === "string" && m.display_name.trim()) return m.display_name.trim();
  if (typeof m.displayName === "string" && m.displayName.trim()) return m.displayName.trim();
  return "";
}
function versionOf(m) {
  const fromName = matchVersion(liveDisplay(m));
  if (fromName) return fromName;
  const id = String(m.id || "");
  const seg = /(\d+)-(\d+)/.exec(id);
  if (seg) return seg[1] + "." + seg[2];
  return matchVersion(id.replace(/-/g, "."));
}
function matchVersion(s) {
  const m = /(\d+(?:\.\d+)?)/.exec(s);
  return m ? m[1] : "";
}
function versionKey(v) {
  if (!v) return 0;
  const parts = v.split(".");
  const major = parseInt(parts[0], 10) || 0;
  const minor = parts.length > 1 ? parseInt(parts[1], 10) || 0 : 0;
  return major * 1e3 + minor;
}
function safeJson(s) {
  try {
    return JSON.parse(String(s || "null"));
  } catch (_) {
    return null;
  }
}

// plugins/provider-shared/elicitationForm.ts
var MAX_FIELDS = 32;
var MAX_CHOICES = 64;
var FORMATS = ["email", "uri", "date", "date-time", "password"];
var record2 = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
function shown(value, limit) {
  if (typeof value !== "string") return void 0;
  const clean = value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
  return clean ? clean.length > limit ? `${clean.slice(0, limit - 1)}\u2026` : clean : void 0;
}
var count3 = (value) => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : void 0;
};
var finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
function choices(spec) {
  const titled = Array.isArray(spec.oneOf) ? spec.oneOf : Array.isArray(spec.anyOf) ? spec.anyOf : void 0;
  if (titled) {
    const options = titled.map(record2);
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
        minLength: count3(spec.minLength),
        maxLength: count3(spec.maxLength)
      });
    }
    case "number":
    case "integer":
      return defined({ ...common, type: spec.type, minimum: finite(spec.minimum), maximum: finite(spec.maximum), default: finite(spec.default) });
    case "boolean":
      return defined({ ...common, type: "boolean", default: typeof spec.default === "boolean" ? spec.default : void 0 });
    case "array": {
      const options = choices(record2(spec.items));
      if (!options) return void 0;
      const preset = Array.isArray(spec.default) ? spec.default.filter((entry) => options.enum.includes(entry)) : void 0;
      return defined({ ...common, type: "array", ...options, minItems: count3(spec.minItems), maxItems: count3(spec.maxItems), default: preset });
    }
    default:
      return void 0;
  }
}
function elicitationFields(schema) {
  const form = record2(schema);
  const properties = record2(form.properties);
  const names = Object.keys(properties);
  const required = Array.isArray(form.required) ? form.required.map(String) : [];
  if (names.length > MAX_FIELDS || names.some((name) => !name || name.length > 128) || required.some((name) => !names.includes(name))) return void 0;
  const fields = names.map((name) => field(name, record2(properties[name]), required.includes(name)));
  return fields.every((entry) => entry !== void 0) ? fields : void 0;
}
function problem(spec, value) {
  const label = spec.title ?? spec.name;
  const outside = (size, low, high) => low !== void 0 && size < low || high !== void 0 && size > high;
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
  const given = record2(raw);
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

// plugins/provider-claude/src/runtimeElicitation.ts
var record3 = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
function fail(message) {
  throw { code: "provider_refused", message };
}
function shown2(value, limit = 2e3) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}\u2026 (${clean.length - limit} more characters)` : clean;
}
var CHOICES = {
  decline: { label: "Decline", value: "decline" },
  cancel: { label: "Cancel", value: "cancel" }
};
function serverRequest(params) {
  const server2 = shown2(params.serverName, 80);
  const said = [.../* @__PURE__ */ new Set([shown2(params.title), shown2(params.message), shown2(params.description)])].filter(Boolean).join("\n");
  const message = server2 && !said.toLowerCase().includes(server2.toLowerCase()) ? `${server2}: ${said || "this MCP server needs your answer"}` : said || "An MCP server needs your answer";
  const refusalOnly = (why) => ({
    prompt: { question: `${message}
Note: ${why} Decline to let Claude go on without it.`, options: [CHOICES.decline, CHOICES.cancel] }
  });
  if (params.mode === "url") {
    const link = safeLink(params.url);
    if (!link) return refusalOnly("This link is missing or not safe to open from here.");
    return {
      prompt: { question: `${message}
${link.url}`, options: [{ label: "Open link", value: "accept" }, CHOICES.decline, CHOICES.cancel] },
      elicitation: { mode: "url", message, ...link }
    };
  }
  const fields = elicitationFields(params.requestedSchema);
  if (!fields) return refusalOnly("Domios cannot show this form.");
  if (!fields.length) {
    return { prompt: { question: message, options: [{ label: "Accept", value: "accept" }, CHOICES.decline, CHOICES.cancel] } };
  }
  return {
    prompt: { question: message, options: [] },
    elicitation: {
      mode: "form",
      message,
      fields,
      required: fields.filter((field2) => field2.required).map((field2) => field2.name)
    }
  };
}
function buildElicitationPromptEvent(threadId, requestId, params, turnId) {
  return [
    { kind: "prompt", threadId, requestId, ...serverRequest(params) },
    { kind: "turnState", threadId, ...turnId ? { turnId } : {}, state: "needs_input", detail: "awaitingInput" }
  ];
}
function elicitationReply(params, answer2) {
  if (answer2.kind === "cancel") return { action: "cancel" };
  const { prompt } = serverRequest(params);
  if (answer2.kind === "choice") {
    const value = answer2.values[0];
    if (answer2.values.length !== 1 || !prompt.options.some((option) => option.value === value)) fail("Choose one of the offered answers.");
    if (value !== "accept") return { action: value };
    return params.mode === "url" ? { action: "accept" } : { action: "accept", content: {} };
  }
  if (prompt.options.length) fail("Choose one of the offered answers.");
  let given;
  try {
    given = record3(JSON.parse(answer2.text));
  } catch {
    return fail("The form could not be read. Fill it in again.");
  }
  if (given.action === "decline" || given.action === "cancel") return { action: given.action };
  if (given.action !== "accept") fail("The form could not be read. Fill it in again.");
  const checked = elicitationContent(elicitationFields(params.requestedSchema) ?? [], given.content);
  return "problem" in checked ? fail(checked.problem) : { action: "accept", content: checked.content };
}

// plugins/provider-claude/src/runtimePrompts.ts
function asObject2(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asText2(value) {
  return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
function toJson(value) {
  return JSON.parse(JSON.stringify(value));
}
function fail2(code, message) {
  throw { code, message };
}
function normalizePermissionAction(value) {
  if (value === "read" || value === "write" || value === "command" || value === "other") {
    return value;
  }
  return "other";
}
function extractQuestionItems(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seenIds = /* @__PURE__ */ new Set();
  for (let i = 0; i < list.length && out.length < 16; i++) {
    const item = asObject2(list[i]);
    const question = asText2(item.question);
    if (!question) continue;
    let id = asText2(item.id) ?? `q-${i + 1}`;
    if (seenIds.has(id)) id = `q-${i + 1}-${out.length + 1}`;
    seenIds.add(id);
    const header = asText2(item.header) ?? `Question ${out.length + 1}`;
    const rawOpts = Array.isArray(item.options) ? item.options : [];
    const options = [];
    const seenOpts = /* @__PURE__ */ new Set();
    for (const rawOpt of rawOpts) {
      const optObj = asObject2(rawOpt);
      const label = asText2(optObj.label) ?? (typeof rawOpt === "string" ? asText2(rawOpt) : void 0);
      if (!label || seenOpts.has(label)) continue;
      seenOpts.add(label);
      options.push({ label, description: asText2(optObj.description) ?? "" });
    }
    out.push({
      id,
      header,
      question,
      options,
      multiSelect: item.multiSelect === true
    });
  }
  return out;
}
function permissionChoices(params) {
  const deliberate = params.defaultToNo === true;
  const reject = { label: "Reject", value: "reject_once", decision: "reject_once" };
  const suffix = deliberate ? DELIBERATE_ANSWER_SUFFIX : "";
  const allow = [
    { label: "Allow once", value: `allow_once${suffix}`, decision: "allow_once" },
    ...params.allowAlways === true ? [{ label: asText2(params.allowAlwaysLabel) ?? "Always allow", value: `allow_always${suffix}`, decision: "allow_always" }] : []
  ];
  return deliberate ? [reject, ...allow] : [...allow, reject];
}
function needsInput(threadId, detail, turnId) {
  return { kind: "turnState", threadId, ...turnId ? { turnId } : {}, state: "needs_input", detail };
}
function besideTurn(events) {
  return events.flatMap((event) => event.kind === "prompt" ? [{ ...event, outlivesTurn: true }] : []);
}
function buildPermissionPromptEvent(threadId, requestId, params, turnId) {
  const toolName = asText2(params.toolName) ?? "tool";
  const summary = asText2(params.summary) ?? `Allow ${toolName}?`;
  const action = normalizePermissionAction(params.action);
  const choices2 = permissionChoices(params);
  const options = choices2.map(({ label, value }) => ({ label, value }));
  const permission = {
    action,
    options: choices2.map(({ value, decision }) => ({ value, decision }))
  };
  const fileDiffs = Array.isArray(params.fileDiffs) && params.fileDiffs.length > 0 ? toJson(params.fileDiffs) : void 0;
  const prompt = {
    question: summary,
    options
  };
  return [
    {
      kind: "prompt",
      threadId,
      requestId,
      prompt,
      permission,
      ...fileDiffs ? { fileDiffs } : {}
    },
    needsInput(threadId, "awaitingApproval", turnId)
  ];
}
function buildQuestionPromptEvent(threadId, requestId, params, turnId) {
  const questions = extractQuestionItems(params.questions ?? asObject2(params.input).questions);
  if (questions.length === 0) return [];
  const headline = questions.length === 1 ? questions[0].question : `${questions[0].header}: ${questions[0].question}`;
  const prompt = {
    question: headline,
    options: []
  };
  const document = asObject2(params.document);
  const markdown = asText2(document.markdown);
  const elicitation = toJson({
    mode: "questions",
    message: headline,
    questions,
    // Claude waits when a plan is not approved, so a plan offers "Keep planning" instead of Skip.
    ...markdown ? { document: { title: asText2(document.title) ?? "Document", markdown } } : { canSkip: true }
  });
  return [
    {
      kind: "prompt",
      threadId,
      requestId,
      prompt,
      elicitation
    },
    needsInput(threadId, "awaitingInput", turnId)
  ];
}
function buildRuntimeAnswerReply(method, params, answer2) {
  const data = asObject2(params);
  if (method === "elicitation/request") return elicitationReply(data, answer2);
  if (method === "permission/request") {
    if (answer2.kind === "cancel") {
      return { decision: "reject_once", message: "Permission cancelled by owner" };
    }
    if (answer2.kind !== "choice" || answer2.values.length !== 1) {
      fail2("invalid_schema", "Permission answer requires exactly one declared option");
    }
    const chosen = permissionChoices(data).find((choice) => choice.value === answer2.values[0]);
    if (!chosen) {
      fail2("invalid_schema", `Permission option '${answer2.values[0]}' is not valid for this request`);
    }
    return { decision: chosen.decision };
  }
  if (method === "question/request") {
    if (answer2.kind === "cancel") {
      return { action: "cancel" };
    }
    if (answer2.kind !== "text") {
      fail2("invalid_schema", "Structured question requires a JSON answer payload");
    }
    let parsed;
    try {
      const raw = JSON.parse(answer2.text);
      parsed = asObject2(raw);
    } catch {
      fail2("invalid_schema", "Structured question answer must be valid JSON");
    }
    if (parsed.action === "cancel") {
      return { action: "cancel" };
    }
    if (parsed.action !== "answer") {
      fail2("invalid_schema", "Structured question action must be 'answer' or 'cancel'");
    }
    const answersObj = asObject2(parsed.answers);
    const questions = extractQuestionItems(data.questions ?? asObject2(data.input).questions);
    if (questions.length === 0) {
      fail2("invalid_schema", "Pending question request has no declared questions");
    }
    const validIds = new Set(questions.map((q) => q.id));
    for (const key of Object.keys(answersObj)) {
      if (!validIds.has(key)) {
        fail2("invalid_schema", `Unknown question id '${key}'`);
      }
    }
    const normalized = {};
    for (const q of questions) {
      const rawValue = answersObj[q.id];
      if (Array.isArray(rawValue)) {
        const items = rawValue.filter((item) => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
        if (items.length === 0) {
          fail2("invalid_schema", `Question '${q.header}' requires at least one answer`);
        }
        if (!q.multiSelect && items.length > 1) {
          fail2("invalid_schema", `Question '${q.header}' accepts a single answer`);
        }
        normalized[q.id] = q.multiSelect ? items : items[0];
      } else if (typeof rawValue === "string" && rawValue.trim().length > 0) {
        normalized[q.id] = rawValue.trim();
      } else {
        fail2("invalid_schema", `Question '${q.header}' requires an answer`);
      }
    }
    return toJson({ action: "answer", answers: normalized });
  }
  fail2("unsupported", `Unsupported pending Claude runtime request: ${method}`);
}

// plugins/provider-claude/sdk-host/cliNotices.mjs
var WHOLE_NOTIFICATION = /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/;
var TURN_INTERRUPTED = /^\[Request interrupted by user(?:[ \t]+for[ \t]+([A-Za-z0-9](?:[A-Za-z0-9 _-]{0,46}[A-Za-z0-9_-])?))?\]$/;
function namesNoSource(record5) {
  return typeof record5?.origin?.kind !== "string" && typeof record5?.promptSource !== "string";
}
function isTaskNotification(record5, content) {
  if (record5?.origin?.kind === "task-notification") return true;
  return namesNoSource(record5) && WHOLE_NOTIFICATION.test(content);
}
function isQueuedTaskNotification(attachment, prompt) {
  if (typeof attachment?.commandMode === "string") return attachment.commandMode === "task-notification";
  return isTaskNotification(attachment, prompt);
}
function taskNotificationLabel(content) {
  const status = /<status>([\s\S]*?)<\/status>/.exec(content)?.[1].trim();
  return status ? `Task ${status}` : "Task notification";
}
function parseTurnInterruptedText(text2) {
  const match = TURN_INTERRUPTED.exec(text2.trim());
  if (!match) return null;
  return match[1] ? { reason: match[1] } : {};
}
function interruptionIn(record5, content) {
  if (!namesNoSource(record5)) return {};
  if (typeof content === "string") {
    const standalone = parseTurnInterruptedText(content);
    return standalone ? { standalone } : {};
  }
  if (!Array.isArray(content)) return {};
  const texts = [];
  let hasOther = false;
  content.forEach((block, index) => {
    if (!block || typeof block.type !== "string") return;
    if (block.type !== "text") hasOther = true;
    else if (typeof block.text === "string" && block.text.trim()) texts.push(index);
  });
  if (texts.length !== 1) return {};
  const event = parseTurnInterruptedText(content[texts[0]].text);
  if (!event) return {};
  return hasOther ? { trailing: event, skipIndex: texts[0] } : { standalone: event };
}
function interruptedRow(id, event, timestamp2) {
  return {
    id,
    type: "system",
    systemSubtype: "turn_interrupted",
    content: "",
    ...event.reason ? { toolInput: { reason: event.reason } } : {},
    ...timestamp2
  };
}
function storedNotice(record5, content, id, at) {
  const timestamp2 = at ? { timestamp: at } : {};
  if (typeof content === "string" && isTaskNotification(record5, content)) {
    return { row: {
      id,
      type: "status",
      systemSubtype: "task_notification",
      content: taskNotificationLabel(content),
      ...timestamp2
    } };
  }
  const { standalone, trailing, skipIndex } = interruptionIn(record5, content);
  if (standalone) return { row: interruptedRow(id, standalone, timestamp2) };
  return trailing ? { skipIndex, after: interruptedRow(`${id}:interrupted`, trailing, timestamp2) } : {};
}
function toolResultOutcome(record5, block, resultText) {
  const failed = block.is_error === true;
  if (failed && (record5?.toolDenialKind === "interrupted" || record5?.toolCallEnded === "stopped_during_run")) {
    return { toolStatus: "interrupted", toolInterrupted: true, toolError: false, toolPairing: "paired" };
  }
  return { toolStatus: failed ? "error" : "completed", toolResult: resultText, toolError: failed, toolPairing: "paired" };
}

// plugins/provider-claude/src/runtimeStoredHistory.ts
var MAX_TOOL_RESULT_CHARS = 32768;
var NATIVE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isNativeClaudeAssistantUuid(value) {
  return typeof value === "string" && value.length === 36 && NATIVE_UUID_RE.test(value);
}
function asObject3(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asText3(value) {
  return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
function toJson2(value) {
  return JSON.parse(JSON.stringify(value ?? {}));
}
function isSidechainRecord(raw) {
  return raw.isSidechain === true || raw.is_sidechain === true;
}
function isMetaRecord(raw) {
  return raw.isMeta === true || raw.is_meta === true;
}
function isTranscriptOnlyRecord(raw) {
  return raw.isVisibleInTranscriptOnly === true || raw.is_visible_in_transcript_only === true;
}
function isCompactSummaryRecord(raw) {
  return raw.isCompactSummary === true || raw.is_compact_summary === true;
}
function isApiErrorRecord(raw) {
  return raw.isApiErrorMessage === true || raw.is_api_error_message === true;
}
function toClaudeEntry(raw, messageContent) {
  const rawMessage = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message) ? asObject3(raw.message) : void 0;
  const content = messageContent !== void 0 ? messageContent : typeof rawMessage?.content === "string" ? rawMessage.content : typeof raw.content === "string" ? raw.content : void 0;
  const metaFlag = isMetaRecord(raw) ? true : typeof raw.isMeta === "boolean" ? raw.isMeta : typeof raw.is_meta === "boolean" ? raw.is_meta : void 0;
  return {
    ...typeof raw.type === "string" ? { type: raw.type } : {},
    ...metaFlag !== void 0 ? { isMeta: metaFlag } : {},
    ...content !== void 0 ? { message: { content } } : {}
  };
}
function summarizeTool(toolName, input) {
  const lower = toolName.toLowerCase();
  let toolKind = "generic";
  if (["read", "glob", "grep", "ls", "webfetch", "websearch", "notebookread"].includes(lower)) {
    toolKind = "read";
  } else if (["edit", "write", "multiedit", "notebookedit"].includes(lower)) {
    toolKind = "edit";
  } else if (["bash", "bashoutput", "killshell"].includes(lower)) {
    toolKind = "command";
  } else if (["agent", "task"].includes(lower)) {
    toolKind = "agent";
  }
  const obj = asObject3(input);
  const rawArg = asText3(obj.command) ?? asText3(obj.file_path) ?? asText3(obj.path) ?? asText3(obj.pattern) ?? asText3(obj.url) ?? asText3(obj.description);
  const toolArgs = rawArg ? rawArg.replace(/\s+/g, " ").slice(0, 140) : void 0;
  return { toolKind, ...toolArgs ? { toolArgs } : {} };
}
function extractToolResultText(content) {
  let raw = "";
  if (typeof content === "string") {
    raw = content;
  } else if (Array.isArray(content)) {
    raw = content.map((entry) => {
      if (typeof entry === "string") return entry;
      const obj = asObject3(entry);
      if (typeof obj.text === "string") return obj.text;
      return JSON.stringify(entry);
    }).join("\n");
  } else if (content && typeof content === "object") {
    raw = JSON.stringify(content);
  }
  return raw.length > MAX_TOOL_RESULT_CHARS ? `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}
[truncated]` : raw;
}
function claudeStoredHistoryAvailable(sessionId, head) {
  if (!sessionId || !head) return false;
  let matched = false;
  for (const line of head.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const obj = asObject3(parsed);
    const sid = asText3(obj.sessionId) ?? asText3(obj.session_id);
    if (sid && sid !== sessionId) return false;
    if (sid === sessionId) matched = true;
  }
  return matched;
}
function runtimeStoredHistory(sessionId, records) {
  const parsed = [];
  const lines = String(records || "").split("\n");
  for (let row = 0; row < lines.length; row++) {
    const trimmed = lines[row].trim();
    if (!trimmed) continue;
    try {
      parsed.push({ row, value: JSON.parse(trimmed) });
    } catch {
    }
  }
  return projectClaudeRecords(sessionId, parsed);
}
function runtimeStoredRecords(sessionId, records) {
  const normalized = [];
  for (const record5 of records) {
    const value = asObject3(record5.value);
    if (record5.oversized && !value.message && !value.attachment) {
      normalized.push({
        row: record5.row,
        offset: record5.offset,
        value: { uuid: `oversized-${record5.offset}`, ...value, type: "oversized_record" }
      });
    } else {
      normalized.push({ row: record5.row, offset: record5.offset, value: record5.value });
    }
  }
  return projectClaudeRecords(sessionId, normalized);
}
function isToolResultOnlyUserRecord(raw) {
  if (raw.type !== "user" || isCompactSummaryRecord(raw)) return false;
  const msg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message) ? asObject3(raw.message) : raw;
  if (!Array.isArray(msg.content) || msg.content.length === 0) return false;
  let sawToolResult = false;
  for (const entry of msg.content) {
    const block = asObject3(entry);
    if (block.type === "tool_result") {
      sawToolResult = true;
      continue;
    }
    if (block.type === "text" && typeof block.text === "string" && (!block.text.trim() || isImageDisplayMetadata(toClaudeEntry(raw, block.text)))) {
      continue;
    }
    return false;
  }
  return sawToolResult;
}
function assistantContentStats(raw) {
  const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message) ? asObject3(raw.message) : void 0;
  const msg = rawMsg ?? raw;
  const msgId = rawMsg ? asText3(rawMsg.id) : void 0;
  const syntheticModel = rawMsg?.model === "<synthetic>";
  const toolUseStopReason = rawMsg?.stop_reason === "tool_use" || rawMsg?.stop_reason === "pause_turn" || rawMsg?.stop_reason === "refusal";
  if (typeof msg.content === "string") {
    return {
      hasText: msg.content.length > 0,
      lastTextBlockIndex: msg.content.length > 0 ? 0 : -1,
      hasToolUse: false,
      msgId,
      syntheticModel,
      toolUseStopReason
    };
  }
  if (!Array.isArray(msg.content)) {
    return { hasText: false, lastTextBlockIndex: -1, hasToolUse: false, msgId, syntheticModel, toolUseStopReason };
  }
  let hasToolUse = false;
  let lastTextBlockIndex = -1;
  for (let b = 0; b < msg.content.length; b++) {
    const block = asObject3(msg.content[b]);
    if (block.type === "tool_use") hasToolUse = true;
    if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      lastTextBlockIndex = b;
    }
  }
  return {
    hasText: lastTextBlockIndex >= 0,
    lastTextBlockIndex,
    hasToolUse,
    msgId,
    syntheticModel,
    toolUseStopReason
  };
}
function withForkCursor(row, cursor) {
  return cursor ? { ...row, forkCursor: cursor } : row;
}
function computeEligibleAssistantCursors(records, sessionId) {
  const uuidCounts = /* @__PURE__ */ new Map();
  const byUuid = /* @__PURE__ */ new Map();
  const msgIdsWithToolUse = /* @__PURE__ */ new Set();
  const lastTextIndexByMsgId = /* @__PURE__ */ new Map();
  let hasChainLinks = false;
  let activeLeafUuid;
  for (let idx = 0; idx < records.length; idx++) {
    const raw = asObject3(records[idx].value);
    if (isSidechainRecord(raw)) continue;
    const uuid = asText3(raw.uuid);
    if (uuid) {
      uuidCounts.set(uuid, (uuidCounts.get(uuid) ?? 0) + 1);
      if (raw.type !== "progress") {
        byUuid.set(uuid, raw);
        const hasParentLink = Boolean(asText3(raw.parentUuid) || asText3(raw.logicalParentUuid));
        if (hasParentLink) hasChainLinks = true;
        const isChainNode = raw.type === "user" || raw.type === "assistant" || raw.type === "attachment" || raw.type === "system" && raw.subtype === "compact_boundary";
        if (isChainNode && hasParentLink) {
          activeLeafUuid = uuid;
        }
      }
    }
    if (raw.type === "assistant" && !isMetaRecord(raw) && !isTranscriptOnlyRecord(raw) && !isCompactSummaryRecord(raw) && !isApiErrorRecord(raw) && raw.parent_tool_use_id == null && !raw.parent_agent_id) {
      const stats = assistantContentStats(raw);
      if (stats.msgId) {
        if (stats.hasToolUse || stats.toolUseStopReason) msgIdsWithToolUse.add(stats.msgId);
        if (stats.hasText) lastTextIndexByMsgId.set(stats.msgId, idx);
      }
    }
  }
  let activeChainUuids = null;
  if (hasChainLinks && activeLeafUuid) {
    activeChainUuids = /* @__PURE__ */ new Set();
    let current = activeLeafUuid;
    while (current && !activeChainUuids.has(current)) {
      activeChainUuids.add(current);
      const node = byUuid.get(current);
      if (!node) break;
      current = asText3(node.parentUuid) ?? asText3(node.logicalParentUuid);
    }
  }
  const eligible = /* @__PURE__ */ new Map();
  for (let idx = 0; idx < records.length; idx++) {
    const raw = asObject3(records[idx].value);
    if (raw.type !== "assistant" || isSidechainRecord(raw) || isMetaRecord(raw) || isCompactSummaryRecord(raw) || isTranscriptOnlyRecord(raw) || isApiErrorRecord(raw) || raw.parent_tool_use_id != null || Boolean(raw.parent_agent_id)) {
      continue;
    }
    const recordSid = asText3(raw.sessionId) ?? asText3(raw.session_id);
    if (!recordSid || recordSid !== sessionId) continue;
    const rawUuid = asText3(raw.uuid);
    if (!isNativeClaudeAssistantUuid(rawUuid)) continue;
    if (uuidCounts.get(rawUuid) !== 1) continue;
    if (activeChainUuids !== null && !activeChainUuids.has(rawUuid)) continue;
    const stats = assistantContentStats(raw);
    if (stats.syntheticModel || stats.toolUseStopReason || stats.hasToolUse || !stats.hasText) continue;
    if (stats.msgId && (msgIdsWithToolUse.has(stats.msgId) || lastTextIndexByMsgId.get(stats.msgId) !== idx)) continue;
    let followedByToolResult = false;
    for (let next = idx + 1; next < records.length; next++) {
      const candidate = asObject3(records[next].value);
      if (isSidechainRecord(candidate) || isMetaRecord(candidate) || isTranscriptOnlyRecord(candidate) || isCompactSummaryRecord(candidate) || candidate.type === "progress" || candidate.type === "system") {
        continue;
      }
      if (isToolResultOnlyUserRecord(candidate)) followedByToolResult = true;
      break;
    }
    if (followedByToolResult) continue;
    eligible.set(idx, { uuid: rawUuid, lastTextBlockIndex: stats.lastTextBlockIndex });
  }
  return eligible;
}
function projectClaudeRecords(sessionId, records) {
  const rows = [];
  let offset, ordinal = 0;
  const beginnings = /* @__PURE__ */ new Map();
  const append = (...incoming) => {
    for (const row of incoming) {
      if (offset !== void 0) {
        const source = beginnings.get(row.id) ?? { kind: "jsonl", incarnation: "", record_start: offset, record_row: ordinal };
        ordinal++;
        beginnings.set(row.id, source);
        row.sourceRecord = source;
      }
      rows.push(row);
    }
  };
  const toolRowsById = /* @__PURE__ */ new Map();
  const blockCursorByMsgId = /* @__PURE__ */ new Map();
  const seenUuidBlockByMsgId = /* @__PURE__ */ new Map();
  let seq = 0;
  let childOrdinal = 0;
  for (const { value } of records) {
    const raw = asObject3(value);
    const recordSid = asText3(raw.sessionId) ?? asText3(raw.session_id);
    if (recordSid && recordSid !== sessionId) {
      throw new Error("Stored Claude session identity differs");
    }
  }
  const eligibleCursors = computeEligibleAssistantCursors(records, sessionId);
  const isUnansweredTurnReply = unansweredTurnReplies();
  for (let idx = 0; idx < records.length; idx++) {
    const { row, value } = records[idx];
    offset = records[idx].offset;
    ordinal = 0;
    const raw = withQueuedPrompt(asObject3(value));
    if (isSidechainRecord(raw) || isImageDisplayMetadata(toClaudeEntry(raw)) || isMetaRecord(raw) && !isCompactSummaryRecord(raw) || isUnansweredTurnReply(raw)) continue;
    const baseId = asText3(raw.uuid) ?? `hist-${row}`;
    const timestamp2 = asText3(raw.timestamp);
    if (raw.type === "oversized_record") {
      append({
        id: baseId,
        seq: ++seq,
        type: "system",
        content: "[content truncated: history item exceeds display budget]",
        ...timestamp2 ? { timestamp: timestamp2 } : {}
      });
      continue;
    }
    if (raw.type === "system") {
      if (raw.subtype === "compact_boundary") {
        append({
          id: baseId,
          seq: ++seq,
          type: "system",
          systemSubtype: "compact_boundary",
          content: "Context compacted",
          ...timestamp2 ? { timestamp: timestamp2 } : {}
        });
      } else if (raw.subtype === "api_error" && typeof raw.error === "string") {
        append({
          id: baseId,
          seq: ++seq,
          type: "system",
          systemSubtype: "api_error",
          content: raw.error,
          ...timestamp2 ? { timestamp: timestamp2 } : {}
        });
      }
      continue;
    }
    if (raw.type === "user") {
      const msg = raw.message && typeof raw.message === "object" ? asObject3(raw.message) : raw;
      if (isCompactSummaryRecord(raw)) {
        const text2 = typeof msg.content === "string" ? msg.content : "";
        if (text2.trim()) {
          append({
            id: baseId,
            seq: ++seq,
            type: "system",
            systemSubtype: "compact_summary",
            content: text2,
            collapsed: true,
            ...timestamp2 ? { timestamp: timestamp2 } : {}
          });
        }
        continue;
      }
      const notice = storedNotice(raw, msg.content, baseId, timestamp2);
      if (notice.row) {
        append({ ...notice.row, seq: ++seq });
        continue;
      }
      if (typeof msg.content === "string") {
        if (!msg.content || isImageDisplayMetadata(toClaudeEntry(raw, msg.content))) continue;
        append({
          id: baseId,
          seq: ++seq,
          type: "user",
          content: msg.content,
          ...timestamp2 ? { timestamp: timestamp2 } : {}
        });
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      const textParts = [];
      const attachments = [];
      const userParts = [];
      const userOrdinals = [];
      let userOrdinal;
      const reserveUser = () => {
        userOrdinal ?? (userOrdinal = ordinal);
        userOrdinals.push(ordinal++);
      };
      let imageIndex = 0;
      for (const [index, entry] of msg.content.entries()) {
        ordinal = index;
        if (index === notice.skipIndex) {
          ordinal++;
          continue;
        }
        const block = asObject3(entry);
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          let target = toolRowsById.get(block.tool_use_id);
          if (!target) {
            target = {
              id: `${block.tool_use_id}:result`,
              seq: ++seq,
              type: "tool_result",
              content: "",
              toolId: block.tool_use_id,
              ...timestamp2 ? { timestamp: timestamp2 } : {}
            };
            append(target);
            delete target.sourceRecord;
            beginnings.delete(target.id);
          } else {
            ordinal++;
          }
          Object.assign(target, toolResultOutcome(raw, block, extractToolResultText(block.content)));
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          if (!isImageDisplayMetadata(toClaudeEntry(raw, block.text))) {
            reserveUser();
            textParts.push(block.text);
            userParts.push({ kind: "text", text: block.text });
          } else {
            ordinal++;
          }
        } else if (block.type === "image") {
          reserveUser();
          imageIndex++;
          const source = asObject3(block.source);
          const mimeType = typeof source.media_type === "string" ? source.media_type : "image/png";
          attachments.push({
            id: `${baseId}:img:${imageIndex}`,
            mimeType
          });
          userParts.push({ kind: "attachment", tag: "img", mimeType });
        } else if (block.type === "document") {
          reserveUser();
          imageIndex++;
          const source = asObject3(block.source);
          const mimeType = typeof source.media_type === "string" ? source.media_type : "application/pdf";
          attachments.push({
            id: `${baseId}:doc:${imageIndex}`,
            mimeType
          });
          userParts.push({ kind: "attachment", tag: "doc", mimeType });
        } else {
          ordinal++;
        }
      }
      const nextOrdinal = msg.content.length;
      ordinal = userOrdinal ?? ordinal;
      const splitRows = splitMergedUserBlocks(raw, baseId, userParts);
      if (splitRows) {
        const starts = [];
        let bucket = 0;
        for (const [index, part] of userParts.entries()) {
          starts[bucket] ?? (starts[bucket] = userOrdinals[index]);
          if (part.kind === "text") bucket++;
        }
        const slots = new Map(userMessageUuids({ ...raw, uuid: baseId }).map((id, index) => [id, starts[index]]));
        for (const entry of splitRows) {
          ordinal = slots.get(entry.id) ?? nextOrdinal;
          append({
            id: entry.id,
            seq: ++seq,
            type: "user",
            content: entry.content,
            ...entry.attachments.length > 0 ? { attachments: entry.attachments } : {},
            ...timestamp2 ? { timestamp: timestamp2 } : {}
          });
        }
      } else {
        const content = textParts.join("\n").trim();
        if (content || attachments.length > 0) {
          append({
            id: baseId,
            seq: ++seq,
            type: "user",
            content,
            ...attachments.length > 0 ? { attachments } : {},
            ...timestamp2 ? { timestamp: timestamp2 } : {}
          });
        }
      }
      ordinal = Math.max(ordinal, nextOrdinal);
      if (notice.after) append({ ...notice.after, seq: ++seq });
      continue;
    }
    if (raw.type === "assistant") {
      const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message) ? asObject3(raw.message) : void 0;
      const msg = rawMsg ?? raw;
      const msgId = rawMsg ? asText3(rawMsg.id) : void 0;
      const rawUuid = asText3(raw.uuid);
      const cursorInfo = eligibleCursors.get(idx);
      if (typeof msg.content === "string") {
        if (!msg.content) continue;
        append(withForkCursor({
          id: msgId ? `${msgId}:text:0` : baseId,
          seq: ++seq,
          type: "assistant",
          content: msg.content,
          ...timestamp2 ? { timestamp: timestamp2 } : {}
        }, cursorInfo?.uuid));
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      let singleBlockIdx;
      if (msgId) {
        if (msg.content.length === 1) {
          const apiIdx = typeof raw.apiBlockIndex === "number" && Number.isSafeInteger(raw.apiBlockIndex) && raw.apiBlockIndex >= 0 ? raw.apiBlockIndex : void 0;
          const uuidKey = rawUuid ? `${msgId}:${rawUuid}` : void 0;
          if (apiIdx !== void 0) {
            singleBlockIdx = apiIdx;
          } else if (uuidKey && seenUuidBlockByMsgId.has(uuidKey)) {
            singleBlockIdx = seenUuidBlockByMsgId.get(uuidKey);
          } else {
            singleBlockIdx = blockCursorByMsgId.get(msgId) ?? 0;
          }
          if (uuidKey && singleBlockIdx !== void 0) {
            seenUuidBlockByMsgId.set(uuidKey, singleBlockIdx);
          }
          blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, (singleBlockIdx ?? 0) + 1));
        } else if (msg.content.length > 1) {
          blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, msg.content.length));
        }
      }
      for (let b = 0; b < msg.content.length; b++) {
        ordinal = b;
        const block = asObject3(msg.content[b]);
        const blockIdx = singleBlockIdx !== void 0 ? singleBlockIdx : b;
        if (block.type === "thinking") {
          const thought = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
          if (!thought) continue;
          append({
            id: msgId ? `${msgId}:thinking:${blockIdx}` : `${baseId}:thinking:${b}`,
            seq: ++seq,
            type: "thinking",
            content: thought,
            collapsed: true,
            ...timestamp2 ? { timestamp: timestamp2 } : {}
          });
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          append(withForkCursor({
            id: msgId ? `${msgId}:text:${blockIdx}` : b === 0 && msg.content.length === 1 ? baseId : `${baseId}:text:${b}`,
            seq: ++seq,
            type: "assistant",
            content: block.text,
            ...timestamp2 ? { timestamp: timestamp2 } : {}
          }, cursorInfo && cursorInfo.lastTextBlockIndex === b ? cursorInfo.uuid : void 0));
        } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          const { toolKind, toolArgs } = summarizeTool(block.name, block.input);
          const inputObj = asObject3(block.input);
          const row2 = toolKind === "agent" ? {
            id: block.id,
            seq: ++seq,
            type: "tool_call",
            content: "",
            toolId: block.id,
            toolKind: "agent",
            toolName: "agent_activity",
            toolStatus: "completed",
            ...toolArgs ? { toolArgs } : {},
            // Historical child rows never carry live binding markers so replay cannot invent active work.
            toolInput: toJson2({
              agent_ordinal: ++childOrdinal,
              agent_state: "completed",
              ...typeof inputObj.description === "string" ? { agent_description: inputObj.description } : {},
              ...typeof inputObj.model === "string" ? { agent_model: inputObj.model } : {}
            }),
            collapsed: true,
            ...timestamp2 ? { timestamp: timestamp2 } : {}
          } : {
            id: block.id,
            seq: ++seq,
            type: "tool_call",
            content: "",
            toolId: block.id,
            toolKind,
            toolName: block.name,
            toolStatus: "completed",
            ...toolArgs ? { toolArgs } : {},
            toolInput: toJson2(inputObj),
            collapsed: true,
            ...timestamp2 ? { timestamp: timestamp2 } : {}
          };
          toolRowsById.set(block.id, row2);
          append(row2);
        }
      }
    }
  }
  return rows;
}

// plugins/provider-claude/src/runtimeReduce.ts
var SEEN_NOTICES_CAP = 128;
var STREAM_ITEM_CAP = 256;
var TURN_MARKER_CAP = 128;
var ACTIVITY_STATE_BUDGET_BYTES = 64 * 1024;
var ASCII_ONLY = /^[\x00-\x7f]*$/;
var NON_ASCII_RUN = /[\x80-\u07ff]+|(?:[\ud800-\udbff][\udc00-\udfff])+|[\u0800-\ud7ff\ue000-\uffff]+|[\ud800-\udfff]/g;
function utf8ByteLength(value) {
  if (ASCII_ONLY.test(value)) return value.length;
  let bytes2 = value.length;
  NON_ASCII_RUN.lastIndex = 0;
  for (let match = NON_ASCII_RUN.exec(value); match; match = NON_ASCII_RUN.exec(value)) {
    const code = match[0].charCodeAt(0);
    bytes2 += code <= 2047 || code >= 55296 && code <= 56319 && match[0].length >= 2 ? match[0].length : match[0].length * 2;
  }
  return bytes2;
}
function boundStreamItems(map) {
  const keys = Object.keys(map);
  if (keys.length <= STREAM_ITEM_CAP) return;
  let excess = keys.length - STREAM_ITEM_CAP;
  for (const key of keys) {
    if (excess <= 0) break;
    if (map[key].finalized) {
      delete map[key];
      excess--;
    }
  }
  if (excess > 0) {
    for (const key of Object.keys(map)) {
      if (excess <= 0) break;
      delete map[key];
      excess--;
    }
  }
}
function isTerminalActivity(row) {
  const input = asObject4(row.toolInput);
  const status = input.background_status ?? input.agent_state;
  return status !== "running";
}
function boundItems(state) {
  const activity = Object.entries(state.items).map(([id, row]) => ({ id, bytes: utf8ByteLength(JSON.stringify(row)) }));
  let excess = activity.reduce((sum, row) => sum + row.bytes, 0) - ACTIVITY_STATE_BUDGET_BYTES;
  for (const { id, bytes: bytes2 } of activity) {
    if (excess <= 0) return;
    if (!isTerminalActivity(state.items[id])) continue;
    delete state.items[id];
    excess -= bytes2;
  }
  for (const { id } of activity) {
    if (excess <= 0) return;
    const row = state.items[id];
    const { background_output_tail: tail, ...toolInput } = asObject4(row?.toolInput);
    if (!row || typeof tail !== "string") continue;
    state.items[id] = { ...row, toolInput };
    excess -= utf8ByteLength(JSON.stringify(tail));
  }
  for (const { id } of activity) {
    if (excess <= 0) return;
    const row = state.items[id];
    if (!row) continue;
    delete state.items[id];
    excess -= utf8ByteLength(JSON.stringify(row));
  }
}
function rememberMarker(markers, id) {
  markers.push(id);
  if (markers.length > TURN_MARKER_CAP) markers.splice(0, markers.length - TURN_MARKER_CAP);
}
function asObject4(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asText4(value) {
  return typeof value === "string" && value.trim() ? value : void 0;
}
function asNonNegInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : void 0;
}
function toJson3(value) {
  return JSON.parse(JSON.stringify(value));
}
function initState(ctx, raw) {
  const prev = asObject4(raw);
  if (prev.epoch === ctx.epoch && prev.bindingNonce === ctx.bindingNonce && prev.threadId === ctx.threadId) {
    const items = /* @__PURE__ */ Object.create(null);
    const prevItems = asObject4(prev.items);
    for (const [id, item] of Object.entries(prevItems)) {
      items[id] = { ...item };
    }
    const streamItems = /* @__PURE__ */ Object.create(null);
    const prevStreamItems = asObject4(prev.streamItems);
    for (const [id, rawStream] of Object.entries(prevStreamItems)) {
      const s = asObject4(rawStream);
      const kind = s.type === "thinking" ? "thinking" : s.type === "assistant" ? "assistant" : void 0;
      if (kind && typeof s.seq === "number" && Number.isSafeInteger(s.seq) && typeof s.bytes === "number" && Number.isSafeInteger(s.bytes) && s.bytes >= 0) {
        streamItems[id] = {
          seq: s.seq,
          type: kind,
          ...typeof s.turnId === "string" && s.turnId ? { turnId: s.turnId } : {},
          bytes: s.bytes,
          finalized: s.finalized === true
        };
      }
    }
    const children = /* @__PURE__ */ Object.create(null);
    const prevChildren = asObject4(prev.children);
    for (const [id, child] of Object.entries(prevChildren)) {
      const c = asObject4(child);
      if (typeof c.parentThreadId === "string" && typeof c.ordinal === "number") {
        children[id] = { parentThreadId: c.parentThreadId, ordinal: c.ordinal };
      }
    }
    const seenNotices = /* @__PURE__ */ Object.create(null);
    for (const [k, rawNotice] of Object.entries(asObject4(prev.seenNotices))) {
      const entry = asObject4(rawNotice);
      if (typeof entry.message === "string" && entry.message) {
        seenNotices[k] = {
          message: entry.message,
          ...typeof entry.timestamp === "string" && entry.timestamp ? { timestamp: entry.timestamp } : {}
        };
      }
    }
    return {
      epoch: ctx.epoch,
      bindingNonce: ctx.bindingNonce,
      threadId: ctx.threadId,
      seq: typeof prev.seq === "number" ? prev.seq : 0,
      activeTurnId: typeof prev.activeTurnId === "string" ? prev.activeTurnId : ctx.activeTurnId,
      ...typeof prev.lastSuccessfulTurnId === "string" ? { lastSuccessfulTurnId: prev.lastSuccessfulTurnId } : {},
      items,
      streamItems,
      completedTurns: Array.isArray(prev.completedTurns) ? [...prev.completedTurns] : [],
      evidencedSends: Array.isArray(prev.evidencedSends) ? [...prev.evidencedSends] : [],
      withdrawnSends: Array.isArray(prev.withdrawnSends) ? [...prev.withdrawnSends] : [],
      children,
      ...prev.retryRow ? { retryRow: prev.retryRow } : {},
      ...prev.turnErrors ? { turnErrors: prev.turnErrors } : {},
      ...Object.keys(seenNotices).length > 0 ? { seenNotices } : {}
    };
  }
  return {
    epoch: ctx.epoch,
    bindingNonce: ctx.bindingNonce,
    threadId: ctx.threadId,
    seq: 0,
    activeTurnId: ctx.activeTurnId,
    items: /* @__PURE__ */ Object.create(null),
    streamItems: /* @__PURE__ */ Object.create(null),
    completedTurns: [],
    evidencedSends: [],
    withdrawnSends: [],
    children: /* @__PURE__ */ Object.create(null)
  };
}
function stamp(state, row, turnId) {
  const prev = state.items[row.id];
  const stamped = {
    ...row,
    seq: prev?.seq ?? ++state.seq,
    ...turnId && !row.toolFlowId ? { toolFlowId: turnId } : {}
  };
  state.items[row.id] = stamped;
  return stamped;
}
function stampSettled(state, row, turnId) {
  const stamped = stamp(state, row, turnId);
  delete state.items[row.id];
  return stamped;
}
var TURN_ERROR_CAP = 8;
var TURN_ERROR_TEXT = 300;
function turnErrorId(state, turnId, message) {
  if (state.turnErrors?.turnId !== turnId) state.turnErrors = { turnId, shown: [] };
  const { shown: shown3 } = state.turnErrors;
  if (shown3.some((text2) => message.includes(text2))) return void 0;
  if (shown3.length < TURN_ERROR_CAP) shown3.push(message.slice(0, TURN_ERROR_TEXT));
  return shown3.length === 1 ? `${turnId}:error` : `${turnId}:error:${shown3.length}`;
}
var ANSWER_FRAMES = /* @__PURE__ */ new Set(["item/started", "item/completed", "item/delta", "error", "turn/started", "turn/completed"]);
var RETRY_REASONS = {
  authentication: "Claude did not accept the sign-in",
  auth_expiry: "Claude did not accept the sign-in",
  billing: "Claude reported a payment problem",
  usage_limit: "Claude reached a usage limit",
  rate_limit: "Claude is getting too many requests"
};
function retryReason(params, kind) {
  if (params.error === "overloaded" || params.errorStatus === 529) return "Claude is overloaded";
  return RETRY_REASONS[kind] ?? "Claude did not answer";
}
function retryText(reason, params) {
  const delay = asNonNegInt(params.retryDelayMs);
  const attempt = asNonNegInt(params.attempt);
  const max = asNonNegInt(params.maxRetries);
  return `${reason}, trying again${delay ? ` in ${Math.ceil(delay / 1e3)} s` : ""}${attempt && max ? `, ${attempt} of ${max}` : ""}`;
}
function forgetTurnText(state, turnId) {
  for (const [id, stream] of Object.entries(state.streamItems)) {
    if (stream.turnId === turnId && stream.finalized) delete state.streamItems[id];
  }
}
function normalizeCommands(raw) {
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of raw) {
    if (out.length >= 128) break;
    const obj = asObject4(entry);
    const name = asText4(obj.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 256) : "";
    const argumentHint = asText4(obj.argumentHint);
    out.push({ name, description, ...argumentHint ? { argumentHint } : {} });
  }
  return out;
}
function parseUsage(params, threadId, turnId) {
  const u = asObject4(params.usage);
  const inputTokens = asNonNegInt(u.input_tokens);
  const outputTokens = asNonNegInt(u.output_tokens);
  if (inputTokens === void 0 || outputTokens === void 0) return void 0;
  const cacheRead = asNonNegInt(u.cache_read_tokens ?? u.cache_read_input_tokens);
  const cacheWrite = asNonNegInt(u.cache_write_tokens ?? u.cache_creation_input_tokens);
  const costMicros = asNonNegInt(u.cost_micros) ?? (typeof params.totalCostUsd === "number" && Number.isFinite(params.totalCostUsd) && params.totalCostUsd >= 0 ? Math.round(params.totalCostUsd * 1e6) : void 0);
  const responseId = asText4(params.responseId) ?? (turnId ? `${threadId}:${turnId}` : void 0);
  const usedTokens = asNonNegInt(params.used_tokens ?? u.used_tokens);
  const windowTokens = asNonNegInt(params.window_tokens ?? u.window_tokens);
  const threshold = asNonNegInt(params.compaction_threshold_tokens ?? u.compaction_threshold_tokens);
  return {
    ...responseId ? { response_id: responseId } : {},
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...costMicros !== void 0 ? { cost_micros: costMicros } : {},
    ...cacheRead !== void 0 ? { cache_read_tokens: cacheRead } : {},
    ...cacheWrite !== void 0 ? { cache_write_tokens: cacheWrite } : {},
    ...usedTokens !== void 0 ? { used_tokens: usedTokens } : {},
    ...windowTokens !== void 0 ? { window_tokens: windowTokens } : {},
    ...threshold !== void 0 ? { compaction_threshold_tokens: threshold } : {}
  };
}
function parseRateLimits(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= 8) break;
    const obj = asObject4(item);
    const window = asText4(obj.window);
    const usedPercent = typeof obj.usedPercent === "number" && Number.isFinite(obj.usedPercent) ? Math.max(0, Math.min(100, obj.usedPercent)) : void 0;
    if (!window || usedPercent === void 0) continue;
    const resetsAt = asNonNegInt(obj.resetsAt);
    const windowMinutes = asNonNegInt(obj.windowMinutes);
    out.push({
      window,
      usedPercent,
      ...resetsAt !== void 0 && resetsAt > 0 ? { resetsAt } : {},
      ...windowMinutes !== void 0 && windowMinutes > 0 ? { windowMinutes } : {}
    });
  }
  return out;
}
function extractLegacyDeltaText(message) {
  if (typeof message.text === "string") return message.text;
  if (typeof message.delta === "string") return message.delta;
  const nested = asObject4(message.message);
  if (typeof nested.content === "string") return nested.content;
  if (Array.isArray(nested.content)) {
    return nested.content.map((part) => {
      const block = asObject4(part);
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    }).join("");
  }
  return "";
}
function toClaudeEntry2(raw, messageContent) {
  const rawMessage = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message) ? asObject4(raw.message) : void 0;
  const content = messageContent !== void 0 ? messageContent : typeof rawMessage?.content === "string" ? rawMessage.content : typeof raw.content === "string" ? raw.content : void 0;
  return {
    ...typeof raw.type === "string" ? { type: raw.type } : {},
    ...typeof raw.isMeta === "boolean" ? { isMeta: raw.isMeta } : {},
    ...content !== void 0 ? { message: { content } } : {}
  };
}
var BG_TASK_PREFIX = "bg:task:";
var TERMINAL_BG_STATES = /* @__PURE__ */ new Set(["completed", "failed", "stopped"]);
function isTerminalBgState(value) {
  return typeof value === "string" && TERMINAL_BG_STATES.has(value);
}
function projectBackgroundTaskRow(ctx, state, rawTask, turnId) {
  const taskId = asText4(rawTask.taskId);
  if (!taskId) return null;
  const rowId = `${BG_TASK_PREFIX}${taskId}`;
  const prev = state.items[rowId];
  const prevInput = asObject4(prev?.toolInput);
  const incomingStatus = asText4(rawTask.status) ?? "running";
  const incomingRunToken = asText4(rawTask.runToken);
  const prevRunToken = asText4(prevInput.background_run_token);
  const sameRun = prevRunToken && incomingRunToken ? prevRunToken === incomingRunToken : !prevRunToken && !incomingRunToken;
  if (sameRun && isTerminalBgState(prevInput.background_status) && incomingStatus === "running" && (rawTask.toolUseId === void 0 || rawTask.toolUseId === prevInput.background_tool_use_id) && rawTask.startedAtMs === prevInput.background_started_at_ms) {
    return null;
  }
  const kind = rawTask.kind === "shell" || rawTask.kind === "subagent" ? rawTask.kind : "unknown";
  const nativeTaskId = asText4(rawTask.nativeTaskId);
  const agentId = asText4(rawTask.agentId);
  const toolUseId = asText4(rawTask.toolUseId) ?? (sameRun ? asText4(prevInput.background_tool_use_id) : void 0);
  const handleGeneration = asNonNegInt(rawTask.handleGeneration) ?? 0;
  const startedAtMs = asNonNegInt(rawTask.startedAtMs) ?? (sameRun ? asNonNegInt(prevInput.background_started_at_ms) : void 0);
  const completedAtMs = asNonNegInt(rawTask.completedAtMs);
  const recentSteps = Array.isArray(rawTask.recentSteps) ? rawTask.recentSteps.filter((step) => typeof step === "string" && Boolean(step.trim())).slice(-12) : sameRun && Array.isArray(prevInput.background_recent_steps) ? prevInput.background_recent_steps : void 0;
  const incomingOutputSeq = asNonNegInt(rawTask.outputSeq);
  const prevOutputSeq = sameRun ? asNonNegInt(prevInput.background_output_seq) : void 0;
  let outputTail;
  let outputSeq;
  if (typeof rawTask.outputTail === "string") {
    if (prevOutputSeq !== void 0 && incomingOutputSeq !== void 0 && incomingOutputSeq < prevOutputSeq) {
      outputTail = typeof prevInput.background_output_tail === "string" ? prevInput.background_output_tail : rawTask.outputTail;
      outputSeq = prevOutputSeq;
    } else {
      outputTail = rawTask.outputTail;
      outputSeq = incomingOutputSeq ?? (prevOutputSeq !== void 0 ? prevOutputSeq + 1 : 1);
    }
  } else if (sameRun && typeof prevInput.background_output_tail === "string") {
    outputTail = prevInput.background_output_tail;
    outputSeq = prevOutputSeq;
  }
  const nextInput = {
    background_task_id: taskId,
    ...nativeTaskId ? { background_native_task_id: nativeTaskId } : {},
    ...incomingRunToken ? { background_run_token: incomingRunToken } : {},
    ...agentId ? { background_agent_id: agentId } : {},
    ...toolUseId ? { background_tool_use_id: toolUseId } : {},
    background_kind: kind,
    background_status: incomingStatus,
    background_is_backgrounded: rawTask.isBackgrounded === true,
    background_can_stop: rawTask.canStop === true && incomingStatus === "running" && rawTask.stopping !== true && rawTask.stopUnconfirmed !== true && Boolean(nativeTaskId && incomingRunToken && handleGeneration > 0),
    background_stopping: rawTask.stopping === true && incomingStatus === "running",
    ...rawTask.stopUnconfirmed === true && incomingStatus === "running" ? { background_stop_unconfirmed: true } : {},
    ...asText4(rawTask.label) ? { background_label: asText4(rawTask.label) } : {},
    ...asText4(rawTask.command) ? { background_command: asText4(rawTask.command) } : {},
    ...asText4(rawTask.description) ? { background_description: asText4(rawTask.description) } : {},
    ...asText4(rawTask.progress) ? { background_progress: asText4(rawTask.progress) } : {},
    ...asText4(rawTask.summary) ? { background_summary: asText4(rawTask.summary) } : {},
    ...asText4(rawTask.model) ? { background_model: asText4(rawTask.model) } : {},
    ...typeof rawTask.exitCode === "number" && Number.isSafeInteger(rawTask.exitCode) ? { background_exit_code: rawTask.exitCode } : {},
    ...startedAtMs !== void 0 ? { background_started_at_ms: startedAtMs } : {},
    ...completedAtMs !== void 0 ? { background_completed_at_ms: completedAtMs } : {},
    ...asText4(rawTask.outputPath) ? { background_output_path: asText4(rawTask.outputPath) } : {},
    ...outputTail !== void 0 ? { background_output_tail: outputTail } : {},
    ...outputSeq !== void 0 ? { background_output_seq: outputSeq } : {},
    ...recentSteps?.length ? { background_recent_steps: recentSteps } : {},
    background_handle_generation: handleGeneration,
    background_binding_nonce: ctx.bindingNonce,
    background_runtime_epoch: ctx.epoch
  };
  return stamp(state, {
    id: rowId,
    seq: prev?.seq ?? state.seq + 1,
    type: "custom",
    content: "",
    ...startedAtMs !== void 0 ? { timestamp: new Date(startedAtMs).toISOString() } : {},
    toolName: "background_task",
    toolBackgroundTaskId: taskId,
    toolInput: nextInput
  }, turnId);
}
function normalizeIncomingItem(raw, state) {
  const id = asText4(raw.id) ?? asText4(raw.uuid);
  const type = asText4(raw.type);
  if (!id || !type) return null;
  const rawMessage = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message) ? asObject4(raw.message) : void 0;
  const content = typeof raw.content === "string" ? raw.content : typeof rawMessage?.content === "string" ? rawMessage.content : "";
  if (type === "user" && isImageDisplayMetadata(toClaudeEntry2(raw, content || void 0))) return null;
  const cleaned = { ...raw };
  delete cleaned.isMeta;
  delete cleaned.message;
  delete cleaned.uuid;
  const row = {
    ...cleaned,
    id,
    type,
    content,
    seq: state.streamItems[id]?.seq ?? state.items[id]?.seq ?? state.seq + 1
  };
  return row;
}
var PROMPT_EVENTS = {
  "permission/request": buildPermissionPromptEvent,
  "question/request": buildQuestionPromptEvent,
  "elicitation/request": buildElicitationPromptEvent
};
function runtimeReduce(ctx, raw, frames) {
  const state = initState(ctx, raw);
  const events = [];
  for (const frame of frames) {
    const params = asObject4(frame.params);
    if (frame.kind === "notification" && frame.method === "account/updated") {
      events.push(accountAuthEvent(params));
      continue;
    }
    const frameThreadId = asText4(params.threadId) ?? asText4(params.sessionId);
    if (!ctx.threadId || frameThreadId !== ctx.threadId) {
      continue;
    }
    const threadId = ctx.threadId;
    const turnId = asText4(params.turnId);
    if (frame.kind === "request") {
      const build = PROMPT_EVENTS[frame.method];
      const prompt = build?.(threadId, frame.requestId, params, turnId) ?? [];
      events.push(...params.outlivesTurn === true ? besideTurn(prompt) : prompt);
      continue;
    }
    if (state.retryRow && ANSWER_FRAMES.has(frame.method)) {
      const { id, turnId: retriedTurn } = state.retryRow;
      delete state.retryRow;
      const row = stampSettled(state, { id, seq: state.seq + 1, type: "system", content: "", systemSubtype: "provider_retry" }, retriedTurn);
      events.push({ kind: "chatItem", threadId, item: row });
    }
    switch (frame.method) {
      case "session/updated": {
        const model = asText4(params.model);
        const effort = asText4(params.effort);
        const mode = asText4(params.mode);
        const planReturnMode = asText4(params.planReturnMode);
        const commands = normalizeCommands(params.commands);
        const models = Array.isArray(params.models) && params.models.length ? params.models : void 0;
        const chosenModel = params.chosenModel === true && Boolean(model);
        const chosenEffort = params.chosenEffort === true && Boolean(effort);
        if (model || effort || mode || commands || models) {
          events.push({
            kind: "controlsConfirmed",
            threadId,
            settings: {
              ...model ? { model } : {},
              ...effort ? { effort } : {},
              ...mode ? { mode } : {},
              ...planReturnMode ? { planReturnMode } : {},
              ...commands ? { commands } : {},
              ...models ? { models } : {},
              ...chosenModel ? { chosenModel: true } : {},
              ...chosenEffort ? { chosenEffort: true } : {}
            }
          });
        }
        break;
      }
      case "turn/started": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        state.activeTurnId = turnId;
        delete state.lastSuccessfulTurnId;
        events.push({ kind: "turnState", threadId, turnId, state: "working" });
        break;
      }
      case "user/delivered": {
        const sendId = asText4(params.sendId);
        const itemId = asText4(params.itemId);
        if (!turnId || !sendId || !itemId || state.evidencedSends.includes(sendId)) break;
        const claim = ctx.claimedSends.find((c) => c.sendId === sendId && c.threadId === threadId);
        if (!claim) break;
        rememberMarker(state.evidencedSends, sendId);
        const userRow = stampSettled(state, {
          id: itemId,
          seq: state.seq + 1,
          type: "user",
          content: claim.input.text,
          ...claim.input.attachments.length > 0 ? { attachments: [...claim.input.attachments] } : {}
        }, turnId);
        events.push(
          { kind: "chatItem", threadId, item: userRow },
          { kind: "sendEvidence", threadId, sendId, turnId, itemId }
        );
        break;
      }
      case "user/withdrawn": {
        const sendId = asText4(params.sendId);
        const key = turnId && sendId ? `${turnId}:${sendId}` : void 0;
        if (!turnId || !sendId || !key || state.evidencedSends.includes(sendId) || state.withdrawnSends.includes(key)) break;
        if (!ctx.claimedSends.some((c) => c.sendId === sendId && c.threadId === threadId)) break;
        rememberMarker(state.withdrawnSends, key);
        events.push({ kind: "sendWithdrawn", threadId, sendId, turnId });
        break;
      }
      case "turn/completed": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        rememberMarker(state.completedTurns, turnId);
        forgetTurnText(state, turnId);
        if (state.activeTurnId === turnId) {
          delete state.activeTurnId;
        }
        const status = asText4(params.status);
        const rawErrorText = asText4(params.error);
        const errorText = rawErrorText && modelRefusalMessage(rawErrorText, ctx.settings.model, params.errorKind);
        const errorId = errorText && turnErrorId(state, turnId, errorText);
        if (errorText && errorId) {
          const row = stampSettled(state, {
            id: errorId,
            seq: state.seq + 1,
            type: "system",
            content: errorText,
            systemSubtype: "api_error"
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        const detail = status === "interrupted" ? "interrupted" : status === "failed" ? "failed" : void 0;
        if (detail) {
          delete state.lastSuccessfulTurnId;
        } else {
          state.lastSuccessfulTurnId = turnId;
        }
        events.push({
          kind: "turnState",
          threadId,
          turnId,
          state: "idle",
          ...detail ? { detail } : {}
        });
        break;
      }
      case "prompt/suggestion": {
        const suggestion = asText4(params.suggestion)?.trim();
        if (!turnId || !suggestion || state.activeTurnId || state.lastSuccessfulTurnId !== turnId) {
          break;
        }
        delete state.lastSuccessfulTurnId;
        events.push({
          kind: "promptSuggestion",
          threadId,
          turnId,
          suggestion: suggestion.slice(0, 512)
        });
        break;
      }
      case "item/started":
      case "item/completed": {
        const rawItem = asObject4(params.item);
        const parsed = normalizeIncomingItem(rawItem, state);
        if (!parsed) break;
        if (parsed.type === "assistant" || parsed.type === "thinking") {
          const stream = state.streamItems[parsed.id];
          if (stream?.turnId && turnId && stream.turnId !== turnId) {
            break;
          }
          const bytes2 = utf8ByteLength(parsed.content);
          if (frame.method === "item/started") {
            if (turnId && state.completedTurns.includes(turnId)) break;
            if (stream && (stream.finalized || stream.bytes > bytes2 || stream.type === parsed.type && stream.bytes === bytes2)) {
              break;
            }
            const seq2 = stream?.seq ?? state.items[parsed.id]?.seq ?? ++state.seq;
            const ownerTurn2 = stream?.turnId ?? turnId;
            state.streamItems[parsed.id] = {
              seq: seq2,
              type: parsed.type,
              ...ownerTurn2 ? { turnId: ownerTurn2 } : {},
              bytes: bytes2,
              finalized: false
            };
            boundStreamItems(state.streamItems);
            const row3 = {
              ...parsed,
              seq: seq2,
              ...ownerTurn2 && !parsed.toolFlowId ? { toolFlowId: ownerTurn2 } : {}
            };
            events.push({ kind: "chatItem", threadId, item: row3 });
            break;
          }
          const seq = stream?.seq ?? state.items[parsed.id]?.seq ?? ++state.seq;
          const ownerTurn = stream?.turnId ?? turnId;
          state.streamItems[parsed.id] = {
            seq,
            type: parsed.type,
            ...ownerTurn ? { turnId: ownerTurn } : {},
            bytes: bytes2,
            finalized: true
          };
          if (ownerTurn && state.completedTurns.includes(ownerTurn)) delete state.streamItems[parsed.id];
          boundStreamItems(state.streamItems);
          const row2 = {
            ...parsed,
            seq,
            ...ownerTurn && !parsed.toolFlowId ? { toolFlowId: ownerTurn } : {}
          };
          events.push({ kind: "chatItem", threadId, item: row2 });
          break;
        }
        const row = stampSettled(state, parsed, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      case "item/delta": {
        const structuredItemId = asText4(params.itemId);
        const deltaText = typeof params.delta === "string" ? params.delta : void 0;
        if (structuredItemId && deltaText) {
          if (turnId && state.completedTurns.includes(turnId)) break;
          if (params.offset !== void 0 && (typeof params.offset !== "number" || !Number.isSafeInteger(params.offset) || params.offset < 0)) {
            break;
          }
          const stream = state.streamItems[structuredItemId];
          if (stream) {
            if (stream.finalized) break;
            if (stream.turnId && turnId && stream.turnId !== turnId) break;
            const expectedOffset = stream.bytes;
            const reportedOffset = typeof params.offset === "number" ? params.offset : expectedOffset;
            if (reportedOffset === expectedOffset) {
              stream.bytes = expectedOffset + utf8ByteLength(deltaText);
              events.push({
                kind: "chatItemAppend",
                threadId,
                itemId: structuredItemId,
                content: deltaText,
                offset: expectedOffset
              });
            }
            break;
          }
          const prev2 = state.items[structuredItemId];
          const itemType2 = asText4(params.itemType) ?? prev2?.type ?? "assistant";
          if (!prev2) {
            if (params.offset !== void 0 && params.offset !== 0) break;
            const seq = ++state.seq;
            const deltaBytes = utf8ByteLength(deltaText);
            if (itemType2 === "assistant" || itemType2 === "thinking") {
              state.streamItems[structuredItemId] = {
                seq,
                type: itemType2,
                ...turnId ? { turnId } : {},
                bytes: deltaBytes,
                finalized: false
              };
              boundStreamItems(state.streamItems);
              events.push({
                kind: "chatItem",
                threadId,
                item: {
                  id: structuredItemId,
                  seq,
                  type: itemType2,
                  content: deltaText,
                  ...itemType2 === "thinking" ? { collapsed: true } : {},
                  ...turnId ? { toolFlowId: turnId } : {}
                }
              });
            } else {
              const row2 = stamp(state, {
                id: structuredItemId,
                seq,
                type: itemType2,
                content: deltaText
              }, turnId);
              events.push({ kind: "chatItem", threadId, item: row2 });
            }
          } else {
            if (prev2.toolFlowId && turnId && prev2.toolFlowId !== turnId) break;
            const expectedOffset = utf8ByteLength(prev2.content);
            const reportedOffset = typeof params.offset === "number" ? params.offset : expectedOffset;
            if (reportedOffset === expectedOffset) {
              prev2.content += deltaText;
              events.push({
                kind: "chatItemAppend",
                threadId,
                itemId: structuredItemId,
                content: deltaText,
                offset: expectedOffset
              });
            }
          }
          break;
        }
        if (turnId && state.completedTurns.includes(turnId)) break;
        const msg = asObject4(params.message);
        const text2 = extractLegacyDeltaText(msg);
        if (!text2 || isImageDisplayMetadata(toClaudeEntry2(msg, text2))) break;
        const nested = asObject4(msg.message);
        const itemId = asText4(msg.id) ?? asText4(msg.uuid) ?? asText4(nested.id) ?? `${turnId ?? "turn"}:assistant`;
        const prev = state.items[itemId];
        const msgType = asText4(msg.type);
        const itemType = prev?.type ?? (msgType === "user" ? "user" : msgType === "thinking" ? "thinking" : "assistant");
        const row = stamp(state, {
          ...prev ?? { id: itemId, seq: state.seq + 1, type: itemType, content: "" },
          content: (prev?.content ?? "") + text2
        }, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      case "subagent/updated": {
        const agentId = asText4(params.agentId);
        const parentThreadId = asText4(params.parentThreadId) ?? threadId;
        const ordinal = asNonNegInt(params.ordinal);
        if (!agentId || agentId === threadId || agentId === parentThreadId || !ordinal || ordinal > 64) {
          break;
        }
        const existing = state.children[agentId];
        if (existing && existing.parentThreadId !== parentThreadId) {
          break;
        }
        if (!existing && Object.keys(state.children).length >= 64) {
          break;
        }
        state.children[agentId] = { parentThreadId, ordinal };
        const prevRow = state.items[`agent:${agentId}`];
        const prevInput = asObject4(prevRow?.toolInput);
        const agentState = asText4(params.state) ?? "running";
        const incomingRunToken = asText4(params.runToken);
        const prevRunToken = asText4(prevInput.background_run_token);
        const sameRun = prevRunToken && incomingRunToken ? prevRunToken === incomingRunToken : !prevRunToken && !incomingRunToken;
        const prevStarted = asNonNegInt(prevInput.background_started_at_ms);
        const incomingStarted = asNonNegInt(params.startedAtMs);
        if (sameRun && isTerminalBgState(prevInput.agent_state) && agentState === "running" && incomingStarted === prevStarted) {
          break;
        }
        const description = asText4(params.description) ?? (sameRun ? asText4(prevInput.agent_description) : void 0);
        const model = asText4(params.model) ?? (sameRun ? asText4(prevInput.agent_model) : void 0);
        const summary = asText4(params.summary);
        const nativeTaskId = asText4(params.taskId) ?? (sameRun ? asText4(prevInput.background_task_id) : void 0);
        const toolUseId = asText4(params.toolUseId) ?? (sameRun ? asText4(prevInput.background_tool_use_id) : void 0);
        const handleGeneration = asNonNegInt(params.handleGeneration) ?? 0;
        const progress = asText4(params.progress);
        const recentSteps = Array.isArray(params.recentSteps) ? params.recentSteps.filter((step) => typeof step === "string" && Boolean(step.trim())).slice(-12) : void 0;
        const startedAtMs = incomingStarted ?? (sameRun ? prevStarted : void 0);
        const completedAtMs = asNonNegInt(params.completedAtMs);
        const toolStatus = agentState === "running" ? "running" : agentState === "failed" ? "error" : agentState === "stopped" ? "interrupted" : "completed";
        const canStopAgent = params.canStop === true && agentState === "running" && params.stopping !== true && params.stopUnconfirmed !== true && Boolean(nativeTaskId && incomingRunToken && handleGeneration > 0);
        const item = stamp(state, {
          id: `agent:${agentId}`,
          seq: state.seq + 1,
          type: "tool_call",
          content: "",
          ...startedAtMs !== void 0 ? { timestamp: new Date(startedAtMs).toISOString() } : {},
          toolId: agentId,
          toolKind: "agent",
          toolName: "agent_activity",
          toolStatus,
          ...summary ? { toolResult: summary } : {},
          toolInput: {
            agent_id: agentId,
            agent_parent_thread_id: parentThreadId,
            agent_ordinal: ordinal,
            agent_state: agentState,
            agent_binding_nonce: ctx.bindingNonce,
            agent_runtime_epoch: ctx.epoch,
            ...description ? { agent_description: description } : {},
            ...model ? { agent_model: model } : {},
            ...nativeTaskId ? { background_task_id: nativeTaskId } : {},
            ...incomingRunToken ? { background_run_token: incomingRunToken } : {},
            ...handleGeneration > 0 ? { background_handle_generation: handleGeneration } : {},
            ...toolUseId ? { background_tool_use_id: toolUseId } : {},
            ...typeof params.isBackgrounded === "boolean" ? { background_is_backgrounded: params.isBackgrounded } : {},
            ...canStopAgent ? { background_can_stop: true } : {},
            ...params.stopping === true && agentState === "running" ? { background_stopping: true } : {},
            ...params.stopUnconfirmed === true && agentState === "running" ? { background_stop_unconfirmed: true } : {},
            ...progress ? { background_progress: progress } : {},
            ...startedAtMs !== void 0 ? { background_started_at_ms: startedAtMs } : {},
            ...completedAtMs !== void 0 ? { background_completed_at_ms: completedAtMs } : {},
            ...recentSteps?.length ? { agent_actions: recentSteps.map((step, index) => ({ id: `${agentId}:step:${index}`, kind: "generic", summary: step, status: index === recentSteps.length - 1 && agentState === "running" ? "pending" : "success" })) } : {}
          },
          collapsed: true
        }, turnId);
        events.push(
          { kind: "chatItem", threadId, item },
          {
            kind: "turnState",
            threadId: agentId,
            parentThreadId,
            state: agentState === "running" ? "working" : "idle",
            ...agentState === "failed" ? { detail: "failed" } : agentState === "stopped" ? { detail: "interrupted" } : {}
          }
        );
        break;
      }
      case "background/taskUpdated": {
        const rawTask = asObject4(params.task);
        const row = projectBackgroundTaskRow(ctx, state, rawTask, turnId);
        if (row) {
          events.push({ kind: "chatItem", threadId, item: row });
        }
        break;
      }
      case "background/tasksChanged": {
        const list = Array.isArray(params.tasks) ? params.tasks : [];
        const presentRowIds = /* @__PURE__ */ new Set();
        for (const entry of list) {
          const rawTask = asObject4(entry);
          const row = projectBackgroundTaskRow(ctx, state, rawTask, turnId);
          if (row) {
            presentRowIds.add(row.id);
            events.push({ kind: "chatItem", threadId, item: row });
          }
        }
        for (const [id, existingRow] of Object.entries(state.items)) {
          if (!id.startsWith(BG_TASK_PREFIX) || presentRowIds.has(id)) continue;
          const prevInput = asObject4(existingRow.toolInput);
          if (prevInput.background_status !== "running") continue;
          const updated = stamp(state, {
            ...existingRow,
            toolInput: {
              ...prevInput,
              background_status: "unknown",
              background_can_stop: false,
              background_stopping: false,
              background_stop_unconfirmed: false
            }
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: updated });
        }
        break;
      }
      case "compaction/completed": {
        delete state.lastSuccessfulTurnId;
        for (const [id, existingRow] of Object.entries(state.items)) {
          if (!id.startsWith(BG_TASK_PREFIX)) continue;
          const prevInput = asObject4(existingRow.toolInput);
          if (prevInput.background_status !== "running") continue;
          const updated = stamp(state, {
            ...existingRow,
            toolInput: {
              ...prevInput,
              background_status: "unknown",
              background_can_stop: false,
              background_stopping: false,
              background_stop_unconfirmed: false
            }
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: updated });
        }
        const itemId = asText4(params.itemId);
        if (itemId) {
          events.push({ kind: "contextCompacted", threadId, itemId });
        }
        break;
      }
      case "context/updated": {
        const used = asNonNegInt(params.used_tokens);
        const windowTokens = asNonNegInt(params.window_tokens) ?? 0;
        if (used === void 0) break;
        const threshold = asNonNegInt(params.compaction_threshold_tokens);
        const costMicros = asNonNegInt(params.cost_micros);
        events.push({
          kind: "context",
          threadId,
          used_tokens: used,
          window_tokens: windowTokens,
          ...threshold !== void 0 ? { compaction_threshold_tokens: threshold } : {},
          ...costMicros !== void 0 ? { cost_micros: costMicros } : {}
        });
        break;
      }
      case "cache/updated": {
        const ttlMs = asNonNegInt(params.ttlMs);
        events.push({
          kind: "promptCache",
          threadId,
          contextTokens: asNonNegInt(params.contextTokens) ?? 0,
          ageMs: asNonNegInt(params.ageMs) ?? 0,
          ...ttlMs ? { ttlMs } : {}
        });
        break;
      }
      case "usage/updated": {
        const usage2 = parseUsage(params, threadId, turnId);
        if (usage2) {
          events.push({ kind: "usage", threadId, usage: usage2 });
        }
        break;
      }
      case "rateLimits/updated": {
        const rateLimits = parseRateLimits(params.rateLimits);
        if (rateLimits.length > 0) {
          const source = params.source === "plan" || params.source === "turn" ? params.source : void 0;
          events.push({ kind: "rateLimits", threadId, rateLimits, ...source ? { source } : {} });
        }
        break;
      }
      case "action/denied": {
        const itemId = asText4(params.itemId);
        const title = asText4(params.title), subject = asText4(params.subject), reason = asText4(params.reason);
        if (itemId && title && subject) {
          const row = stampSettled(state, {
            id: `${itemId}:denied`,
            seq: state.seq + 1,
            type: "system",
            systemSubtype: "action_denied",
            content: [title, subject, reason && `Reason: ${reason}`].filter(Boolean).join("\n"),
            toolInput: { title, subject, ...reason ? { reason } : {} }
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        break;
      }
      case "request/resolved": {
        const requestId = params.requestId;
        if (typeof requestId === "string" || typeof requestId === "number") {
          events.push({ kind: "promptResolved", threadId, requestId });
        }
        break;
      }
      case "error": {
        delete state.lastSuccessfulTurnId;
        const rawMessage = asText4(params.message) ?? asText4(asObject4(params.error).message);
        const message = rawMessage && modelRefusalMessage(rawMessage, ctx.settings.model, params.errorKind);
        const errorId = message && (turnId ? turnErrorId(state, turnId, message) : "runtime:error");
        if (message && errorId) {
          const refusal = { error: params.errorKind, message: { content: [{ type: "text", text: message }] } };
          const billing = billingRefusal(refusal);
          const kind = classifyAccessError(refusal.error, refusal);
          const row = stampSettled(state, {
            id: errorId,
            seq: state.seq + 1,
            type: "system",
            content: message,
            systemSubtype: "api_error",
            toolInput: {
              class: billing ? "billing" : kind,
              ...!billing && (kind === "authentication" || kind === "auth_expiry") ? { apiError: kind } : {},
              ...billing ? {
                apiError: "billing",
                ...billing.action_url ? { actionUrl: billing.action_url } : {},
                remediation: {
                  code: "billing",
                  title: "There is a payment problem with your Claude account",
                  message: "Check the payment to continue.",
                  ...billing.action_url ? { link: { url: billing.action_url, label: "Open billing" } } : {},
                  rawDetail: message.slice(0, 4096)
                }
              } : {}
            }
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        break;
      }
      case "turn/compacting": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        events.push({ kind: "turnState", threadId, turnId, state: "working", ...params.compacting === true ? { detail: "compacting" } : {} });
        break;
      }
      case "session/notice": {
        const message = asText4(params.message)?.slice(0, 1365).replace(/[\uD800-\uDBFF]$/, "");
        if (!message) break;
        const key = asText4(params.key);
        const standing = params.standing === true && Boolean(key);
        const prior = standing && key ? state.seenNotices?.[key] : void 0;
        if (prior && prior.message === message) break;
        const timestamp2 = prior?.timestamp ?? asText4(params.timestamp);
        if (standing && key) {
          const seen = state.seenNotices ?? (state.seenNotices = /* @__PURE__ */ Object.create(null));
          if (!(key in seen)) {
            const keys = Object.keys(seen);
            if (keys.length >= SEEN_NOTICES_CAP) delete seen[keys[0]];
          }
          seen[key] = { message, ...timestamp2 ? { timestamp: timestamp2 } : {} };
        }
        events.push({ kind: "notice", threadId, message });
        const row = stampSettled(state, {
          id: `notice:${key ?? `${ctx.epoch}:${state.seq + 1}`}`,
          seq: state.seq + 1,
          type: "system",
          systemSubtype: "runtime_warning",
          content: message,
          ...timestamp2 ? { timestamp: timestamp2 } : {}
        }, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      case "api/retry": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        state.retryRow ?? (state.retryRow = { id: `${turnId}:retry:${state.seq + 1}`, turnId });
        const kind = classifyAccessError(params.error, { status: params.errorStatus });
        const row = stampSettled(state, {
          id: state.retryRow.id,
          seq: state.seq + 1,
          type: "system",
          content: retryText(retryReason(params, kind), params),
          systemSubtype: "provider_retry",
          toolInput: { class: kind }
        }, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      default:
        break;
    }
  }
  boundItems(state);
  return {
    state: toJson3(state),
    events
  };
}

// plugins/provider-claude/src/runtime.ts
var PREWRITE_RPC_ERROR_CODES = /* @__PURE__ */ new Set([-32601, -32602, -32010, -32011, -32012, -32013, -32096]);
var ACTIVE_COMPACTIONS = /* @__PURE__ */ new Set();
function compactionBindingKey(ctx, threadId) {
  const thread = threadId ?? ctx.threadId;
  return thread ? `${ctx.tabId}\0${ctx.bindingNonce}\0${ctx.epoch}\0${thread}` : null;
}
function clearTabCompactions(tabId) {
  const prefix = `${tabId}\0`;
  for (const key of ACTIVE_COMPACTIONS) {
    if (key.startsWith(prefix)) ACTIVE_COMPACTIONS.delete(key);
  }
}
function asObject5(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asText5(value) {
  return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
function toJson4(value) {
  return JSON.parse(JSON.stringify(value));
}
function fail3(code, message) {
  throw { code, message };
}
function rpcRequest(method, params, state = { stage: method }, target) {
  return {
    action: {
      kind: "request",
      call: {
        method,
        params: toJson4(params),
        ...target ? { target } : {}
      }
    },
    state: toJson4(state)
  };
}
function refused(message, code = "provider_refused", beforeAcceptance = false) {
  return { kind: "refused", reason: { code, message }, beforeAcceptance };
}
function normalizeCommands2(raw) {
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of raw) {
    if (out.length >= 128) break;
    const obj = asObject5(entry);
    const name = asText5(obj.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 256) : "";
    const argumentHint = asText5(obj.argumentHint);
    out.push({ name, description, ...argumentHint ? { argumentHint } : {} });
  }
  return out;
}
var MCP_FORBIDDEN_KEYS = /* @__PURE__ */ new Set([
  "mcpServers",
  "servers",
  "config",
  "command",
  "args",
  "env",
  "url",
  "headers",
  "executable",
  "executablePath",
  "pathToClaudeCodeExecutable",
  "transport",
  "type"
]);
var MCP_KNOWN_STATUSES = /* @__PURE__ */ new Set([
  "connected",
  "failed",
  "needs-auth",
  "pending",
  "disabled"
]);
var MCP_ACTIONABLE_TRANSPORTS = /* @__PURE__ */ new Set([
  "stdio",
  "sse",
  "http",
  "claudeai-proxy"
]);
var MCP_DISPLAY_TRANSPORTS = /* @__PURE__ */ new Set([
  ...MCP_ACTIONABLE_TRANSPORTS,
  "sdk"
]);
var MCP_RECONNECTABLE_SCOPES = /* @__PURE__ */ new Set([
  "project",
  "user",
  "local",
  "dynamic",
  "plugin",
  "claudeai"
]);
var MCP_TOGGLEABLE_SCOPES = /* @__PURE__ */ new Set([
  "project",
  "user",
  "local",
  "dynamic"
]);
var MCP_DISPLAY_SCOPES = /* @__PURE__ */ new Set([
  ...MCP_RECONNECTABLE_SCOPES,
  "managed"
]);
var MCP_STATIC_ERRORS = /* @__PURE__ */ new Set([
  "Authentication required",
  "Sign-in needed",
  "Program not found",
  "Stopped right after start",
  "No answer in time",
  "Connection refused",
  "Address not found",
  "Connection failed",
  "Ambiguous server entry"
]);
var MCP_NUMBERED_ERROR_RE = /^(?:Stopped right after start \(exit code -?\d{1,4}\)|Server answered HTTP [45]\d{2})$/;
function sanitizeMcpError(raw) {
  if (typeof raw !== "string") return void 0;
  return MCP_STATIC_ERRORS.has(raw) || MCP_NUMBERED_ERROR_RE.test(raw) ? raw : void 0;
}
var MCP_STATIC_REASONS = /* @__PURE__ */ new Set([
  "Live session handle is not active.",
  "MCP server inspection is unavailable on this runtime."
]);
var MCP_INFO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
var MCP_INFO_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
var MCP_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
function sanitizeMcpServerList(raw) {
  if (!Array.isArray(raw) || raw.length > 64) return null;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const obj = entry;
    if (typeof obj.name !== "string") return null;
    const name = obj.name;
    if (!name || name.trim() !== name || name.length > 128 || MCP_CONTROL_CHARS_RE.test(name) || seen.has(name)) {
      return null;
    }
    seen.add(name);
    const rawStatus = typeof obj.status === "string" ? obj.status : "";
    const hasKnownStatus = MCP_KNOWN_STATUSES.has(rawStatus);
    const status = hasKnownStatus ? rawStatus : rawStatus === "unknown" ? "unknown" : null;
    if (!status) return null;
    const rawTransport = typeof obj.transport === "string" ? obj.transport : void 0;
    if (rawTransport !== void 0 && !MCP_DISPLAY_TRANSPORTS.has(rawTransport)) return null;
    const rawScope = typeof obj.scope === "string" ? obj.scope : void 0;
    if (rawScope !== void 0 && !MCP_DISPLAY_SCOPES.has(rawScope)) return null;
    let serverInfo;
    if (obj.serverInfo !== void 0) {
      if (!obj.serverInfo || typeof obj.serverInfo !== "object" || Array.isArray(obj.serverInfo)) return null;
      const infoObj = obj.serverInfo;
      if (typeof infoObj.name !== "string" || !MCP_INFO_NAME_RE.test(infoObj.name)) return null;
      let version;
      if (infoObj.version !== void 0) {
        if (typeof infoObj.version !== "string" || !MCP_INFO_VERSION_RE.test(infoObj.version)) return null;
        version = infoObj.version;
      }
      serverInfo = { name: infoObj.name, ...version ? { version } : {} };
    }
    const toolCount = typeof obj.toolCount === "number" && Number.isSafeInteger(obj.toolCount) && obj.toolCount >= 0 ? Math.min(1024, obj.toolCount) : void 0;
    const rawError = sanitizeMcpError(obj.error);
    const actionableTransport = rawTransport !== void 0 && MCP_ACTIONABLE_TRANSPORTS.has(rawTransport);
    const canReconnect = obj.canReconnect === true && hasKnownStatus && status !== "disabled" && actionableTransport && rawScope !== void 0 && MCP_RECONNECTABLE_SCOPES.has(rawScope);
    const canToggle = obj.canToggle === true && hasKnownStatus && actionableTransport && rawScope !== void 0 && MCP_TOGGLEABLE_SCOPES.has(rawScope);
    out.push({
      name,
      status,
      ...rawTransport ? { transport: rawTransport === "claudeai-proxy" ? "provider-proxy" : rawTransport } : {},
      ...rawScope ? { scope: rawScope === "claudeai" ? "provider" : rawScope } : {},
      ...serverInfo ? { serverInfo } : {},
      ...toolCount !== void 0 ? { toolCount } : {},
      ...rawError ? { error: rawError } : {},
      canReconnect,
      canToggle
    });
  }
  return out;
}
function planMcpControl(ctx, op) {
  const threadId = op.threadId ?? ctx.threadId;
  if (!threadId) {
    fail3("binding_mismatch", "MCP control requires a bound Claude SDK session");
  }
  if (!op.value || typeof op.value !== "object" || Array.isArray(op.value)) {
    fail3("invalid_schema", "MCP control requires an object payload");
  }
  const next = asObject5(op.value);
  for (const key of Object.keys(next)) {
    if (MCP_FORBIDDEN_KEYS.has(key)) {
      fail3("invalid_schema", "Caller-supplied MCP server configuration or executable is forbidden");
    }
    if (!["action", "serverName", "enabled", "expectedGeneration"].includes(key)) {
      fail3("invalid_schema", "Unexpected MCP control field");
    }
  }
  const action = asText5(next.action);
  const expectedGeneration = next.expectedGeneration;
  if (expectedGeneration !== void 0 && expectedGeneration !== null) {
    if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      fail3("invalid_schema", "MCP expectedGeneration must be a non-negative integer");
    }
  }
  const genParam = typeof expectedGeneration === "number" ? { expectedGeneration } : {};
  if (action === "status") {
    if (next.serverName !== void 0 || next.enabled !== void 0) {
      fail3("invalid_schema", "MCP status does not accept mutation fields");
    }
    return rpcRequest("session/mcpStatus", { threadId, ...genParam }, { stage: "session/mcp", action, threadId });
  }
  if (action === "reconnect" || action === "toggle") {
    if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
      fail3("invalid_schema", "MCP mutation requires a positive expectedGeneration");
    }
    const rawName = next.serverName;
    if (typeof rawName !== "string") {
      fail3("invalid_schema", "MCP control requires a serverName string");
    }
    const serverName = rawName.trim();
    if (!serverName || serverName !== rawName || serverName.length > 128 || MCP_CONTROL_CHARS_RE.test(serverName)) {
      fail3("invalid_schema", "MCP serverName is malformed");
    }
    if (action === "reconnect") {
      if (next.enabled !== void 0) {
        fail3("invalid_schema", "MCP reconnect does not accept enabled");
      }
      return rpcRequest(
        "session/mcpReconnect",
        { threadId, serverName, expectedGeneration },
        { stage: "session/mcp", action, threadId, serverName }
      );
    }
    if (typeof next.enabled !== "boolean") {
      fail3("invalid_schema", "MCP toggle requires a boolean enabled flag");
    }
    return rpcRequest(
      "session/mcpToggle",
      { threadId, serverName, enabled: next.enabled, expectedGeneration },
      { stage: "session/mcp", action, threadId, serverName, enabled: next.enabled }
    );
  }
  fail3("invalid_schema", "Unsupported MCP control action");
}
var TASK_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
var RUN_TOKEN_RE = /^[A-Za-z0-9_-]{8,160}$/;
var VALID_STOP_TASK_STATUSES = /* @__PURE__ */ new Set(["pending", "stopped", "completed", "failed"]);
function planBackgroundTaskControl(ctx, op, method) {
  const threadId = op.threadId ?? ctx.threadId;
  if (!threadId) {
    fail3("binding_mismatch", "Background task control requires a bound Claude SDK session");
  }
  if (!op.value || typeof op.value !== "object" || Array.isArray(op.value)) {
    fail3("invalid_schema", "Background task control requires an object payload");
  }
  const next = asObject5(op.value);
  for (const key of Object.keys(next)) {
    if (!["taskId", "runToken", "expectedGeneration"].includes(key)) {
      fail3("invalid_schema", "Unexpected background task control field");
    }
  }
  const taskId = asText5(next.taskId);
  if (!taskId || !TASK_ID_RE.test(taskId)) {
    fail3("invalid_schema", "Background task control requires a valid native taskId");
  }
  const runToken = asText5(next.runToken);
  if (!runToken || !RUN_TOKEN_RE.test(runToken)) {
    fail3("invalid_schema", "Background task control requires an exact runToken");
  }
  const expectedGeneration = next.expectedGeneration;
  if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
    fail3("invalid_schema", "Background task control requires a positive expectedGeneration");
  }
  return rpcRequest(
    method,
    { threadId, taskId, runToken, expectedGeneration },
    { stage: method, threadId, taskId, runToken, expectedGeneration }
  );
}
function ownsOrDescends(ctx, threadId) {
  if (ctx.threadId === threadId) return true;
  return ctx.threadParents.some((parent) => parent.threadId === threadId);
}
function validateBinding(ctx, op) {
  if (op.kind === "readHistory") {
    if (!ctx.threadId || !ownsOrDescends(ctx, op.threadId)) {
      fail3("binding_mismatch", "History thread does not belong to this Claude SDK session");
    }
    return;
  }
  if ("threadId" in op && op.threadId && ctx.threadId && op.threadId !== ctx.threadId) {
    fail3("binding_mismatch", "Thread differs from the bound Claude SDK session");
  }
  if ("activeTurnId" in op && op.activeTurnId && op.activeTurnId !== ctx.activeTurnId) {
    fail3("binding_mismatch", "Active turn differs from the bound Claude SDK turn");
  }
}
function planReturn(settings) {
  const mode = asText5(asObject5(settings).planReturnMode);
  return mode ? { planReturnMode: mode } : {};
}
function runtimePlan(ctx, op) {
  validateBinding(ctx, op);
  switch (op.kind) {
    case "initialize":
      return rpcRequest("initialize", {
        cwd: ctx.cwd,
        clientInfo: { name: "domios", version: ctx.hostVersion }
      });
    case "openThread":
      return rpcRequest("session/start", {
        ...planReturn(op.settings),
        cwd: ctx.cwd,
        model: op.settings.model,
        effort: op.settings.effort,
        mode: op.settings.mode ?? "approval-required",
        systemPrompt: op.instructions
      });
    case "resumeThread":
      return rpcRequest("session/resume", {
        ...planReturn(op.settings),
        threadId: op.threadId,
        cwd: ctx.cwd,
        model: op.settings.model,
        effort: op.settings.effort,
        mode: op.settings.mode ?? "approval-required",
        systemPrompt: op.instructions
      });
    case "forkThread": {
      if (ctx.threadId || ctx.activeTurnId) {
        fail3("binding_mismatch", "Fork requires an unbound child runtime");
      }
      const rawTurnId = asText5(op.turnId);
      const isWholeSession = !rawTurnId || rawTurnId === "latest";
      if (!isWholeSession && !isNativeClaudeAssistantUuid(rawTurnId)) {
        fail3("invalid_schema", "Claude message branch requires a verified native assistant UUID cursor");
      }
      return rpcRequest("session/fork", {
        sessionId: op.sourceThreadId,
        sourceThreadId: op.sourceThreadId,
        turnId: rawTurnId ?? "",
        ...isWholeSession ? {} : { upToMessageId: rawTurnId },
        cwd: ctx.cwd
      });
    }
    case "readHistory":
      if (!ctx.threadId) {
        fail3("binding_mismatch", "History requires a bound Claude SDK session");
      }
      return rpcRequest(
        "session/history",
        {
          threadId: op.threadId,
          cursor: op.cursor ?? null
        },
        { stage: "readHistory", threadId: op.threadId },
        { threadId: op.threadId }
      );
    case "submitTurn": {
      if (op.activeTurnId) {
        return rpcRequest(
          "turn/steer",
          {
            threadId: op.threadId,
            turnId: op.activeTurnId,
            sendId: op.sendId,
            prompt: op.input.text,
            attachments: op.input.attachments
          },
          { stage: "turn/steer" },
          { threadId: op.threadId, turnId: op.activeTurnId }
        );
      }
      const turnId = `${op.threadId}:turn:${op.sendId}`;
      return rpcRequest(
        "turn/start",
        {
          threadId: op.threadId,
          turnId,
          sendId: op.sendId,
          prompt: op.input.text,
          attachments: op.input.attachments,
          model: op.settings.model,
          effort: op.settings.effort,
          mode: op.settings.mode ?? "approval-required"
        },
        { stage: "turn/start", turnId },
        { threadId: op.threadId, turnId }
      );
    }
    case "interrupt": {
      const turnId = op.activeTurnId ?? ctx.activeTurnId;
      const isActive = turnId ? ctx.activeTurns.some((t) => t.threadId === op.threadId && t.turnId === turnId) : false;
      const compactKey = compactionBindingKey(ctx, op.threadId);
      const isCompacting = !turnId && !ctx.activeTurnId && compactKey !== null && ACTIVE_COMPACTIONS.has(compactKey);
      const beforeFirst = !turnId && !ctx.activeTurnId && ctx.claimedSends.some((c) => c.threadId === op.threadId);
      if (!isActive && !beforeFirst && !isCompacting) {
        fail3("provider_refused", "Interrupt requires an active Claude turn or pending first send");
      }
      return rpcRequest(
        "turn/interrupt",
        {
          threadId: op.threadId,
          ...turnId ? { turnId } : {}
        },
        { stage: "turn/interrupt" },
        { threadId: op.threadId, ...turnId ? { turnId } : {} }
      );
    }
    case "answer": {
      const pending = ctx.pendingRequest;
      if (!pending || pending.requestId !== op.requestId) {
        fail3("binding_mismatch", "Answer has no exact pending request");
      }
      const value = buildRuntimeAnswerReply(pending.method, pending.params, op.answer);
      return {
        action: {
          kind: "reply",
          requestId: op.requestId,
          result: { kind: "success", value }
        },
        state: { stage: "answer", method: pending.method }
      };
    }
    case "answerQuestion":
      fail3("unsupported", "Claude SDK answers AskUserQuestion in the same turn via structured prompt replies");
    case "control": {
      if (op.action === "auth") {
        return rpcRequest("account/read", op.value && typeof op.value === "object" ? op.value : {}, { stage: "auth" });
      }
      if (op.action === "compact") {
        const typed = Boolean(op.value && typeof op.value === "object" && op.value.typed === true);
        const threadId = op.threadId ?? ctx.threadId;
        const compactKey = compactionBindingKey(ctx, threadId);
        if (compactKey) {
          clearTabCompactions(ctx.tabId);
          ACTIVE_COMPACTIONS.add(compactKey);
        }
        return rpcRequest(
          "session/compact",
          { threadId, ...typed ? { typed: true } : {} },
          { stage: "compact", ...compactKey ? { compactKey } : {} }
        );
      }
      if (op.action === "commands") {
        return rpcRequest("commands/list", {}, { stage: "commands" });
      }
      if (op.action === "model") {
        if (typeof op.value !== "string" || !op.value.trim()) {
          fail3("invalid_schema", "Model control requires a non-empty model id");
        }
        return rpcRequest(
          "session/setModel",
          {
            threadId: op.threadId ?? ctx.threadId,
            model: op.value.trim()
          },
          { stage: "session/setModel", model: op.value.trim() }
        );
      }
      if (op.action === "mcp") {
        return planMcpControl(ctx, op);
      }
      if (op.action === "stopTask") {
        return planBackgroundTaskControl(ctx, op, "session/stopTask");
      }
      if (op.action === "taskOutput") {
        return planBackgroundTaskControl(ctx, op, "session/taskOutput");
      }
      if (op.action === "settings") {
        const next = asObject5(op.value);
        for (const key of Object.keys(next)) {
          if (MCP_FORBIDDEN_KEYS.has(key)) {
            fail3("invalid_schema", "Caller-supplied MCP server configuration or executable is forbidden");
          }
        }
        const payload = { threadId: op.threadId ?? ctx.threadId };
        if (next.model !== void 0) {
          if (typeof next.model !== "string" || !next.model.trim()) {
            fail3("invalid_schema", "Settings model must be a non-empty string");
          }
          payload.model = next.model.trim();
        }
        if (next.effort !== void 0) {
          if (next.effort !== null && typeof next.effort !== "string") {
            fail3("invalid_schema", "Settings effort must be a string or null");
          }
          payload.effort = next.effort;
        }
        if (next.mode !== void 0) {
          if (typeof next.mode !== "string" || !next.mode.trim()) {
            fail3("invalid_schema", "Settings mode must be a non-empty string");
          }
          payload.mode = next.mode.trim();
        }
        return rpcRequest("session/setSettings", payload, { stage: "session/setSettings" });
      }
      if (op.action === "close") {
        return rpcRequest("session/close", {}, { stage: "close" });
      }
      fail3("unsupported", `Unsupported Claude SDK control: ${op.action}`);
    }
    case "backgroundProcesses":
      fail3("unsupported", "Background process control is not supported by Claude SDK host");
  }
}
function runtimeResponse(ctx, op, rawState, reply) {
  validateBinding(ctx, op);
  const state = asObject5(rawState);
  if (state.stage === "compact") {
    const compactKey = asText5(state.compactKey) ?? compactionBindingKey(ctx, "threadId" in op ? op.threadId : void 0);
    if (compactKey) ACTIVE_COMPACTIONS.delete(compactKey);
  }
  if (reply.kind === "error") {
    if (op.kind === "resumeThread" && reply.error.code === -32004 && asObject5(reply.error.data).threadId === op.threadId) {
      return refused(reply.error.message, "thread_not_found", false);
    }
    if (op.kind === "control" && op.action === "mcp") {
      if (reply.error.code === -32012) {
        return refused("Live session handle changed or mismatched", "binding_mismatch", false);
      }
      if (reply.error.code === -32011) {
        return refused("Account access is blocked pending verified authority", "authentication_required", false);
      }
      if (reply.error.code === -32010) {
        return refused("Live session handle is unavailable", "provider_refused", false);
      }
      if (reply.error.code === -32601) {
        return refused("MCP server action is unsupported by this runtime", "provider_refused", false);
      }
      if (reply.error.code === -32602) {
        return refused("MCP control request was refused by session policy", "provider_refused", false);
      }
      return refused("MCP control failed", "provider_refused", false);
    }
    if (op.kind === "control" && (op.action === "stopTask" || op.action === "taskOutput")) {
      if (reply.error.code === -32011) {
        const errorData2 = asObject5(reply.error.data);
        const code2 = errorData2.cliAuth === "signed_out" ? "authentication_required" : "provider_refused";
        return refused("Account access is blocked pending verified billing or entitlement authority", code2, false);
      }
      if (reply.error.code === -32012) {
        return refused("Live session handle or task run changed or mismatched", "binding_mismatch", false);
      }
      if (reply.error.code === -32010) {
        return refused("Live session handle is unavailable", "provider_refused", false);
      }
      if (reply.error.code === -32601) {
        return refused("Background task action is unsupported by this runtime", "provider_refused", false);
      }
      if (reply.error.code === -32602) {
        return refused(reply.error.message || "Background task request was refused", "provider_refused", false);
      }
      return refused(reply.error.message || "Background task request failed", "provider_refused", false);
    }
    const errorData = asObject5(reply.error.data);
    const isEntitlementBlocked = reply.error.code === -32011;
    const code = reply.error.code === -32012 ? "binding_mismatch" : isEntitlementBlocked && (op.kind === "submitTurn" || errorData.cliAuth === "signed_out") ? "authentication_required" : "provider_refused";
    const beforeAcceptance = op.kind === "submitTurn" && PREWRITE_RPC_ERROR_CODES.has(reply.error.code);
    const rawMessage = isEntitlementBlocked ? "Account access is blocked pending verified billing or entitlement authority" : reply.error.message;
    const model = "settings" in op ? op.settings.model : op.kind === "control" && op.action === "model" ? asText5(op.value) : op.kind === "control" && op.action === "settings" ? asText5(asObject5(op.value).model) : void 0;
    const message = code === "provider_refused" && !isEntitlementBlocked && model ? modelRefusalMessage(rawMessage, model, reply.error.data) : rawMessage;
    return refused(message, code, beforeAcceptance);
  }
  const value = asObject5(reply.value);
  switch (op.kind) {
    case "initialize": {
      clearTabCompactions(ctx.tabId);
      const caps = asObject5(value.sessionCapabilities);
      return {
        kind: "complete",
        result: {
          kind: "initialized",
          ...asText5(value.binaryVersion) ? { binaryVersion: asText5(value.binaryVersion) } : {},
          ...asText5(value.agentName) ? { agentName: asText5(value.agentName) } : {},
          midTurnInput: value.midTurnInput === true,
          ...value.midTurnInput === true ? { midTurnReply: "queued" } : {},
          sessionCapabilities: {
            compact: caps.compact === true,
            ...asText5(caps.compactCommand) ? { compactCommand: asText5(caps.compactCommand) } : {},
            fork: caps.fork === true,
            ...caps.assistantCursorFork === true ? { assistantCursorFork: true } : {},
            list: caps.list === true,
            close: caps.close === true
          }
        },
        events: [accountAuthEvent(value.account)]
      };
    }
    case "openThread":
    case "resumeThread": {
      const threadId = asText5(value.threadId);
      if (!threadId) return refused("Claude SDK session identity unverified");
      if (op.kind === "resumeThread" && threadId !== op.threadId) {
        return refused("Resumed Claude SDK session identity mismatch", "binding_mismatch");
      }
      const commands = normalizeCommands2(value.commands);
      const models = Array.isArray(value.models) ? value.models : void 0;
      const effectiveSettings = {
        ...op.settings,
        ...asText5(value.model) ? { model: asText5(value.model) } : {},
        ...asText5(value.effort) ? { effort: asText5(value.effort) } : {},
        ...asText5(value.mode) ? { mode: asText5(value.mode) } : {},
        ...commands ? { commands } : {},
        ...models ? { models } : {}
      };
      return {
        kind: "complete",
        result: { kind: "threadLoaded", threadId, settings: effectiveSettings },
        ...value.account ? { events: [accountAuthEvent(value.account)] } : {}
      };
    }
    case "forkThread": {
      const threadId = asText5(value.threadId);
      const sourceThreadId = asText5(value.sourceThreadId);
      const expectedTurnId = asText5(op.turnId);
      const isCursorFork = Boolean(expectedTurnId && expectedTurnId !== "latest");
      const responseTurnId = asText5(value.turnId);
      if (!threadId || threadId === op.sourceThreadId) {
        return refused("Forked Claude SDK session identity unverified");
      }
      if (isCursorFork && !sourceThreadId) {
        return refused("Forked Claude SDK source session missing", "binding_mismatch");
      }
      if (sourceThreadId && sourceThreadId !== op.sourceThreadId) {
        return refused("Forked Claude SDK source session mismatch", "binding_mismatch");
      }
      if (isCursorFork && responseTurnId !== expectedTurnId) {
        return refused("Forked Claude SDK assistant cursor mismatch", "binding_mismatch");
      }
      return {
        kind: "complete",
        result: {
          kind: "threadForked",
          sourceThreadId: op.sourceThreadId,
          threadId,
          turnId: op.turnId
        }
      };
    }
    case "readHistory": {
      const responseThreadId = asText5(value.threadId);
      if (responseThreadId !== op.threadId || !Array.isArray(value.items)) {
        return refused("Claude SDK session history payload unverified", "binding_mismatch");
      }
      const items = value.items.filter(
        (row) => Boolean(row && typeof row === "object" && typeof row.id === "string")
      );
      const nextCursor = asText5(value.nextCursor);
      return {
        kind: "complete",
        result: {
          kind: "historyPage",
          threadId: op.threadId,
          items,
          openItems: [],
          ...nextCursor ? { nextCursor } : {},
          order: "desc"
        }
      };
    }
    case "submitTurn": {
      if (state.stage === "turn/steer") {
        if (value.queued !== true || value.threadId !== op.threadId || value.sendId !== op.sendId) {
          return refused("Claude did not confirm it queued this message", "protocol_error", false);
        }
        return { kind: "complete", result: { kind: "turnAccepted", threadId: op.threadId, sendId: op.sendId } };
      }
      const turnId = asText5(value.turnId) ?? asText5(state.turnId);
      const status = asText5(value.status);
      const ended = status === "completed" || status === "interrupted" || status === "failed";
      return {
        kind: "complete",
        result: {
          kind: "turnAccepted",
          threadId: op.threadId,
          sendId: op.sendId,
          ...turnId ? { turnId } : {}
        },
        // The SDK host answers a prompt only after its turn; the host drops an end it already has.
        ...turnId && ended ? {
          events: [{
            kind: "turnState",
            threadId: op.threadId,
            turnId,
            state: "idle",
            ...status === "completed" ? {} : { detail: status }
          }]
        } : {}
      };
    }
    case "interrupt":
    case "answer":
    case "answerQuestion":
      return { kind: "complete", result: { kind: "done" } };
    case "control": {
      if (state.stage === "auth") {
        return {
          kind: "complete",
          result: { kind: "done" },
          events: [accountAuthEvent(value)]
        };
      }
      if (state.stage === "session/setModel") {
        const model = asText5(value.model);
        const threadId = op.threadId ?? ctx.threadId;
        return {
          kind: "complete",
          result: { kind: "done" },
          ...threadId && model ? { events: [{ kind: "controlsConfirmed", threadId, settings: { model } }] } : {}
        };
      }
      if (state.stage === "session/setSettings") {
        const threadId = op.threadId ?? ctx.threadId;
        const commands = normalizeCommands2(value.commands);
        const confirmed = {
          ...asText5(value.model) ? { model: asText5(value.model) } : {},
          ...asText5(value.effort) ? { effort: asText5(value.effort) } : {},
          ...asText5(value.mode) ? { mode: asText5(value.mode) } : {},
          ...commands ? { commands } : {}
        };
        return {
          kind: "complete",
          result: { kind: "done" },
          ...threadId && Object.keys(confirmed).length > 0 ? { events: [{ kind: "controlsConfirmed", threadId, settings: confirmed }] } : {}
        };
      }
      if (state.stage === "session/mcp") {
        const expectedThreadId = asText5(state.threadId) ?? op.threadId ?? ctx.threadId;
        const responseThreadId = asText5(value.threadId);
        if (!expectedThreadId || responseThreadId !== expectedThreadId) {
          return refused("Claude SDK MCP status thread mismatch", "binding_mismatch");
        }
        if (typeof value.available !== "boolean") {
          return refused("Claude SDK MCP status availability unverified", "invalid_schema");
        }
        if (typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 0) {
          return refused("Claude SDK MCP status generation unverified", "invalid_schema");
        }
        if (value.available && value.generation <= 0) {
          return refused("Claude SDK MCP available status requires positive generation", "invalid_schema");
        }
        if (!value.available && value.generation !== 0) {
          return refused("Claude SDK MCP unavailable status requires zero generation", "invalid_schema");
        }
        const servers = sanitizeMcpServerList(value.servers);
        if (!servers || !value.available && servers.length > 0) {
          return refused("Claude SDK MCP server inventory payload unverified", "invalid_schema");
        }
        const reason = typeof value.reason === "string" && MCP_STATIC_REASONS.has(value.reason) ? value.reason : !value.available ? "Live session handle is not active." : void 0;
        return {
          kind: "complete",
          result: {
            kind: "mcpServers",
            threadId: expectedThreadId,
            available: value.available,
            ...reason ? { reason } : {},
            servers,
            generation: value.generation
          }
        };
      }
      if (state.stage === "session/stopTask" || state.stage === "session/taskOutput") {
        const expectedThreadId = asText5(state.threadId) ?? op.threadId ?? ctx.threadId;
        const responseThreadId = asText5(value.threadId);
        const expectedTaskId = asText5(state.taskId);
        const responseTaskId = asText5(value.taskId);
        const expectedRunToken = asText5(state.runToken);
        const responseRunToken = asText5(value.runToken);
        const expectedGeneration = typeof state.expectedGeneration === "number" ? state.expectedGeneration : 0;
        const responseGeneration = typeof value.generation === "number" && Number.isSafeInteger(value.generation) ? value.generation : 0;
        if (!expectedThreadId || responseThreadId !== expectedThreadId || !expectedTaskId || responseTaskId !== expectedTaskId || !expectedRunToken || responseRunToken !== expectedRunToken || expectedGeneration <= 0 || responseGeneration !== expectedGeneration) {
          return refused("Claude SDK background task reply identity mismatch", "binding_mismatch");
        }
        if (state.stage === "session/stopTask") {
          const status = asText5(value.status);
          if (!status || !VALID_STOP_TASK_STATUSES.has(status)) {
            return refused("Claude SDK stopTask reply status unverified", "invalid_schema");
          }
        } else {
          if (typeof value.output !== "string") {
            return refused("Claude SDK taskOutput reply lacked output payload", "invalid_schema");
          }
          if (typeof value.outputSeq !== "number" || !Number.isSafeInteger(value.outputSeq) || value.outputSeq <= 0) {
            return refused("Claude SDK taskOutput reply lacked valid outputSeq", "invalid_schema");
          }
        }
        return { kind: "complete", result: { kind: "done" } };
      }
      if (state.stage === "commands") {
        const threadId = op.threadId ?? ctx.threadId;
        const commands = normalizeCommands2(value.commands);
        return {
          kind: "complete",
          result: { kind: "done" },
          ...threadId && commands ? { events: [{ kind: "controlsConfirmed", threadId, settings: { commands } }] } : {}
        };
      }
      return { kind: "complete", result: { kind: "done" } };
    }
    case "backgroundProcesses":
      return refused("Unsupported operation");
  }
}

// plugins/provider-claude/src/backgroundWork.ts
var TASK_ID = /^[A-Za-z0-9_-]{1,256}$/;
function notificationEndState(status) {
  if (status === "completed" || status === "killed" || status === "failed") return status;
  if (status === "stopped") return "killed";
  if (status === "error") return "failed";
  return void 0;
}
function object5(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function validId(value) {
  return typeof value === "string" && TASK_ID.test(value) ? value : void 0;
}
function validShellOutputPath(path, session, id) {
  if (typeof path !== "string" || typeof session !== "string") return void 0;
  const [root, key, owner, directory, filename] = path.split(/[\\/]/).slice(-5);
  return /^claude(?:-[0-9]+)?$/.test(root ?? "") && key && owner === session && directory === "tasks" && filename === `${id}.output` ? path : void 0;
}
function shellOutputPath(content, session, id) {
  if (!Array.isArray(content) || typeof session !== "string") return;
  const prefix = `Command running in background with ID: ${id}. Output is being written to: `;
  for (const value of content) {
    const block = object5(value);
    if (block?.type !== "tool_result" || block.is_error === true || typeof block.content !== "string") continue;
    if (!block.content.startsWith(prefix)) continue;
    const end = block.content.indexOf(". You will be notified", prefix.length);
    if (end < 0) continue;
    return validShellOutputPath(block.content.slice(prefix.length, end), session, id);
  }
}
function classifyTaskKind(taskType, hasAgentId) {
  const normalized = typeof taskType === "string" ? taskType.trim().toLowerCase() : "";
  if (normalized === "local_bash" || normalized === "bash" || normalized === "shell" || normalized === "command" || normalized === "monitor") {
    return "shell";
  }
  if (normalized === "local_agent" || normalized === "remote_agent" || normalized === "in_process_teammate" || normalized === "subagent" || normalized === "agent") {
    return "subagent";
  }
  return !normalized && hasAgentId ? "subagent" : void 0;
}
function systemTaskId(row, patch, kind) {
  const direct = validId(row.task_id) ?? validId(patch?.task_id);
  if (direct) return direct;
  if (kind === "subagent") {
    return validId(row.agent_id) ?? validId(row.subagent_id) ?? validId(patch?.agent_id);
  }
  return void 0;
}
function boundedLabel(value) {
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  if (!trimmed) return void 0;
  return [...trimmed].slice(0, 256).join("");
}
function singleToolResultUseId(content) {
  if (!Array.isArray(content)) return void 0;
  const results = content.map(object5).filter((block) => block?.type === "tool_result");
  if (results.length !== 1 || results[0].is_error === true) return void 0;
  const id = results[0].tool_use_id;
  return typeof id === "string" && TASK_ID.test(id) ? id : void 0;
}
function parseBackgroundToolCalls(value) {
  const row = object5(value);
  if (!row || row.type !== "assistant") return [];
  const content = object5(row.message)?.content;
  if (!Array.isArray(content)) return [];
  const calls = [];
  for (const item of content) {
    const block = object5(item);
    if (block?.type !== "tool_use" || typeof block.id !== "string" || !TASK_ID.test(block.id)) continue;
    const name = typeof block.name === "string" ? block.name.trim() : "";
    const lower = name.toLowerCase();
    const input = object5(block.input);
    if (lower === "bash" || lower === "shell" || lower === "exec" || lower === "powershell" || lower === "pwsh") {
      const command = boundedLabel(input?.command);
      if (command) calls.push({ id: block.id, label: command, kind: "shell" });
    } else if ((name === "Agent" || name === "Task") && typeof input?.prompt === "string") {
      const description = boundedLabel(input.description);
      if (description) calls.push({ id: block.id, label: description, kind: "subagent" });
    }
  }
  return calls;
}
function parseBackgroundWork(value) {
  const row = object5(value);
  if (!row) return [];
  if (row.type === "summary" || row.isCompactSummary === true || row.type === "system" && ["compact_boundary", "init", "resume"].includes(String(row.subtype))) {
    return [{ id: "", state: "session_boundary" }];
  }
  if (row.type === "system") {
    const subtype = typeof row.subtype === "string" ? row.subtype : "";
    const session = row.sessionId ?? row.session_id;
    if (subtype === "task_started") {
      if (row.is_backgrounded === false) return [];
      const kind = classifyTaskKind(row.task_type, Boolean(validId(row.agent_id) || validId(row.subagent_id)));
      const id = systemTaskId(row, null, kind);
      if (!id) return [];
      const label = kind === "shell" ? boundedLabel(row.command ?? row.description) : boundedLabel(row.description ?? row.command);
      const toolUseId = validId(row.tool_use_id);
      const outputPath = kind === "shell" ? validShellOutputPath(row.output_file ?? row.output_path, session, id) : void 0;
      return [{
        id,
        state: "running",
        ...kind && { kind },
        ...label && { label },
        ...toolUseId && { tool_use_id: toolUseId },
        ...outputPath && { output_path: outputPath }
      }];
    }
    if (subtype === "task_updated") {
      const patch = object5(row.patch);
      if (!patch) return [];
      const kind = classifyTaskKind(
        patch.task_type ?? row.task_type,
        Boolean(validId(row.agent_id) || validId(row.subagent_id) || validId(patch.agent_id))
      );
      const id = systemTaskId(row, patch, kind);
      if (!id) return [];
      const toolUseId = validId(row.tool_use_id ?? patch.tool_use_id);
      const label = kind === "shell" ? boundedLabel(patch.command ?? row.command ?? patch.description ?? row.description) : boundedLabel(patch.description ?? row.description ?? patch.command ?? row.command);
      const endState = notificationEndState(typeof patch.status === "string" ? patch.status : void 0);
      if (endState) {
        return [{
          id,
          state: endState,
          ...kind && { kind },
          ...label && { label },
          ...toolUseId && { tool_use_id: toolUseId }
        }];
      }
      if (patch.is_backgrounded === true) {
        const outputPath = kind === "shell" ? validShellOutputPath(patch.output_file ?? patch.output_path ?? row.output_file ?? row.output_path, session, id) : void 0;
        return [{
          id,
          state: "running",
          ...kind && { kind },
          ...label && { label },
          ...toolUseId && { tool_use_id: toolUseId },
          ...outputPath && { output_path: outputPath }
        }];
      }
      return [];
    }
    if (subtype === "task_notification") {
      const endState = notificationEndState(typeof row.status === "string" ? row.status : void 0);
      if (!endState) return [];
      const kind = classifyTaskKind(row.task_type, Boolean(validId(row.agent_id) || validId(row.subagent_id)));
      const id = systemTaskId(row, null, kind);
      if (!id) return [];
      const toolUseId = validId(row.tool_use_id);
      const label = boundedLabel(row.description ?? row.command);
      return [{
        id,
        state: endState,
        ...kind && { kind },
        ...label && { label },
        ...toolUseId && { tool_use_id: toolUseId }
      }];
    }
    return [];
  }
  const result = object5(row.toolUseResult);
  const content = object5(row.message)?.content;
  const events = [];
  const resultToolUseId = singleToolResultUseId(content);
  const shellId = result?.backgroundTaskId;
  if (typeof shellId === "string" && TASK_ID.test(shellId)) {
    const label = boundedLabel(result?.command);
    const outputPath = shellOutputPath(content, row.sessionId, shellId);
    events.push({
      id: shellId,
      state: "running",
      kind: "shell",
      ...label && { label },
      ...resultToolUseId && { tool_use_id: resultToolUseId },
      ...outputPath && { output_path: outputPath }
    });
  }
  const agentId = result?.agentId;
  const agentStatus = result?.status === "async_launched" ? "running" : result?.status;
  if (typeof agentId === "string" && TASK_ID.test(agentId) && (agentStatus === "running" || agentStatus === "completed" || agentStatus === "killed" || agentStatus === "failed")) {
    const label = boundedLabel(result?.description);
    events.push({
      id: agentId,
      state: agentStatus,
      kind: "subagent",
      ...label && { label },
      ...resultToolUseId && { tool_use_id: resultToolUseId }
    });
  }
  const stoppedId = result?.task_id;
  if (row.type === "user" && result?.task_type === "local_bash" && typeof result.command === "string" && typeof stoppedId === "string" && TASK_ID.test(stoppedId) && !(Array.isArray(content) && content.some((block) => object5(block)?.is_error === true))) {
    const label = boundedLabel(result.command);
    events.push({ id: stoppedId, state: "killed", kind: "shell", ...label && { label } });
  }
  const attachment = object5(row.attachment);
  const origin = object5(row.origin);
  const attachmentOrigin = object5(attachment?.origin);
  const notification = row.type === "attachment" && attachment?.type === "queued_command" && (attachment.commandMode === "task-notification" || attachmentOrigin?.kind === "task-notification") ? attachment.prompt : row.type === "user" && (row.isMeta === true || origin?.kind === "task-notification") ? content : void 0;
  if (typeof notification === "string") {
    for (const block of notification.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []) {
      const status = /<status>([^<]+)<\/status>/.exec(block)?.[1].trim();
      const state = notificationEndState(status);
      if (!state) continue;
      for (const match of block.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
        const id = match[1].trim();
        if (TASK_ID.test(id)) events.push({ id, state });
      }
    }
  }
  return events;
}

// plugins/provider-claude/src/launchSession.ts
var PROCESS_REGISTRY_DIR_ENV = "CODETERM_CLAUDE_PROCESS_REGISTRY_DIR";
function registryDir() {
  const override = host.envGet(PROCESS_REGISTRY_DIR_ENV);
  if (override) return override;
  const sep = host.platform() === "windows" ? "\\" : "/";
  const home = host.homeDir();
  return effectiveReadPath(host.envGet("CLAUDE_CONFIG_DIR"), home ? home + sep + ".claude" + sep + "sessions" : null, "sessions", sep);
}
function registryStartRefusal(recorded, token, modifiedMs) {
  if (!token) return "missing_live_start";
  if (recorded === token) return null;
  if (!/^\d+$/.test(token)) return "invalid_live_start";
  const micros = Number(token);
  if (!Number.isSafeInteger(micros)) return "invalid_live_start";
  const start = new Date(Math.floor(micros / 1e6) * 1e3);
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const time = [start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds()].map((value) => String(value).padStart(2, "0")).join(":");
  const expected = `${weekdays[start.getUTCDay()]} ${months[start.getUTCMonth()]} ${String(start.getUTCDate()).padStart(2, " ")} ${time} ${start.getUTCFullYear()}`;
  if (recorded !== expected) return "start_mismatch";
  if (modifiedMs === void 0) return "missing_record_mtime";
  return modifiedMs <= Math.floor(micros / 1e3) ? "stale_record" : null;
}
function validateRegistrySession(raw, pid, startToken, modifiedMs) {
  let record5;
  try {
    record5 = JSON.parse(raw);
  } catch (_) {
    return { refusal: "invalid_json" };
  }
  if (!record5 || typeof record5 !== "object" || record5.pid !== pid) return { refusal: "pid_mismatch" };
  if (typeof record5.kind === "string" && record5.kind !== "interactive") return { refusal: "non_interactive" };
  if (typeof record5.procStart !== "string") return { refusal: "missing_recorded_start" };
  const refusal = registryStartRefusal(record5.procStart.trim(), startToken, modifiedMs);
  if (refusal) return { refusal };
  const sessionId = typeof record5.sessionId === "string" ? record5.sessionId.trim() : "";
  return sessionId ? { sessionId } : { refusal: "missing_session_id" };
}
function* detectClaudeLaunchSession(evidence) {
  const dir = registryDir();
  if (!dir) {
    host.log("debug", "[claude-pid-registry] refused: registry_directory_unavailable");
    return null;
  }
  if (!evidence?.processes?.length) {
    host.log("debug", "[claude-pid-registry] refused: process_tree_empty");
    return null;
  }
  const platform = host.platform();
  const sep = platform === "windows" ? "\\" : "/";
  const processes = evidence.processes.slice().sort((a, b) => a.depth - b.depth || a.pid - b.pid);
  for (let i = 0; i < processes.length; i++) {
    const proc = processes[i];
    const name = proc.pid + ".json";
    const path = dir + sep + name;
    const raw = yield* host.io.fs.readFile(path);
    if (typeof raw !== "string") {
      logRefusal(proc.pid, "record_unavailable");
      continue;
    }
    const token = String(proc.startToken || "");
    let result = validateRegistrySession(raw, proc.pid, token);
    if ("refusal" in result && result.refusal === "missing_record_mtime" && platform === "macos") {
      try {
        const entries = yield* host.io.fs.readDir(dir);
        const modifiedMs = entries.find((entry) => entry.name === name && entry.isFile)?.modifiedMs;
        result = validateRegistrySession(raw, proc.pid, token, modifiedMs ?? void 0);
        if ("sessionId" in result && raw !== (yield* host.io.fs.readFile(path))) {
          result = { refusal: "record_changed" };
        }
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        result = { refusal: "registry_listing_limit" };
      }
    }
    if ("sessionId" in result) return { sessionId: result.sessionId, source: "pid_registry" };
    logRefusal(proc.pid, result.refusal);
  }
  return null;
}
function logRefusal(pid, reason) {
  host.log("debug", `[claude-pid-registry] pid=${pid} refused: ${reason}`);
}

// plugins/provider-claude/src/usage.ts
function usageNormalize(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "" || ch === "\r") continue;
    if ("\u2588\u258C\u258D\u258E\u258F\u258A\u258B".indexOf(ch) !== -1) {
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}
var CLAUDE_USAGE_KIND = "codeterm_usage_v1";
function parseFetchedClaudeUsage(raw, nowMs) {
  const fetched = safeJson2(raw);
  if (stringAt(fetched, "kind") !== CLAUDE_USAGE_KIND) return void 0;
  return {
    provider: "claude",
    billing_mode: "subscription",
    limits_reported: numberAt(fetched, "session_pct") !== null || numberAt(fetched, "weekly_pct") !== null || !!objectAt2(fetched, "usage_details"),
    usage_details: objectAt2(fetched, "usage_details"),
    account_id: null,
    captured_at_ms: nowMs,
    session_pct: numberAt(fetched, "session_pct"),
    session_resets_at_ms: numberAt(fetched, "session_resets_at_ms"),
    weekly_pct: numberAt(fetched, "weekly_pct"),
    weekly_resets_at_ms: numberAt(fetched, "weekly_resets_at_ms"),
    raw_text: raw
  };
}
function safeJson2(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
function objectAt2(value, key) {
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
function usageBlockIsComplete(block) {
  return block.pct === null || block.resetsMs !== null;
}
function usageParseBlock(text2, marker, isWeekly, nowMs) {
  const markerMatch = new RegExp(marker).exec(text2);
  if (!markerMatch) return { pct: null, resetsMs: null };
  const tail = text2.slice(markerMatch.index + markerMatch[0].length, markerMatch.index + markerMatch[0].length + 800);
  const nextBlock = /\n\s*Current\s+/i.exec(tail);
  const block = nextBlock ? tail.slice(0, nextBlock.index) : tail;
  const pctCaps = /(\d+(?:\.\d+)?)\s*%\s*used/.exec(block);
  if (!pctCaps) return { pct: null, resetsMs: null };
  let pct = parseFloat(pctCaps[1]);
  if (isNaN(pct)) pct = null;
  const resetCaps = /Resets?\s*([^()\n]+?)\s*\(/.exec(block);
  const timeRaw = (resetCaps?.[1] || "").trim();
  const resetsMs = isWeekly ? usageParseWeeklyReset(timeRaw, nowMs) : usageParseTodayClock(timeRaw, nowMs);
  return { pct, resetsMs };
}
function usageParseHMmAmPm(s) {
  s = String(s || "").trim().toLowerCase();
  let pm;
  if (s.slice(-2) === "pm") pm = true;
  else if (s.slice(-2) === "am") pm = false;
  else return null;
  const stripped = s.slice(0, -2).trim();
  let hh, mm;
  const idx = stripped.indexOf(":");
  if (idx !== -1) {
    hh = parseInt(stripped.slice(0, idx).trim(), 10);
    mm = parseInt(stripped.slice(idx + 1).trim(), 10);
  } else {
    hh = parseInt(stripped, 10);
    mm = 0;
  }
  if (isNaN(hh) || isNaN(mm) || hh === 0 || hh > 12 || mm > 59) return null;
  return { hh, mm, pm };
}
function usageParseTodayClock(s, nowMs) {
  const t = usageParseHMmAmPm(s);
  if (!t) return null;
  const hour24 = t.hh % 12 + (t.pm ? 12 : 0);
  const now = new Date(nowMs);
  let cand = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour24, t.mm, 0, 0);
  if (cand.getTime() <= nowMs) cand = new Date(cand.getTime() + 24 * 3600 * 1e3);
  return cand.getTime();
}
function usageParseWeeklyReset(s, nowMs) {
  return usageParseMonthDayClock(s, nowMs) ?? usageParseRelativeDayClock(s, nowMs) ?? usageParseTodayClock(s, nowMs);
}
var USAGE_MONTHS = {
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
function usageParseMonthDayClock(s, nowMs) {
  const parts = usageCleanParts(s);
  while (parts.length > 0 && usageIsWeekday(parts[0])) parts.shift();
  if (parts.length < 3) return null;
  const month = USAGE_MONTHS[parts[0]];
  if (month === void 0) return null;
  const day = usageParseDayToken(parts[1]);
  if (day === null) return null;
  let idx = 2;
  let explicitYear = null;
  if (/^\d{4}$/.test(parts[idx] || "")) {
    explicitYear = parseInt(parts[idx], 10);
    idx++;
  }
  if (parts[idx] === "at") idx++;
  const t = usageParseHMmAmPm(parts.slice(idx).join(" "));
  if (!t) return null;
  const hour24 = t.hh % 12 + (t.pm ? 12 : 0);
  const now = new Date(nowMs);
  const year = explicitYear ?? now.getFullYear();
  let cand = new Date(year, month, day, hour24, t.mm, 0, 0);
  if (explicitYear === null && cand.getTime() < nowMs) {
    cand = new Date(year + 1, month, day, hour24, t.mm, 0, 0);
  }
  return cand.getTime();
}
function usageParseRelativeDayClock(s, nowMs) {
  const parts = usageCleanParts(s);
  const first = parts[0];
  let offsetDays;
  if (first === "today" || first === "tonight") offsetDays = 0;
  else if (first === "tomorrow") offsetDays = 1;
  else return null;
  let idx = 1;
  if (parts[idx] === "at") idx++;
  const t = usageParseHMmAmPm(parts.slice(idx).join(" "));
  if (!t) return null;
  const hour24 = t.hh % 12 + (t.pm ? 12 : 0);
  const now = new Date(nowMs);
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + offsetDays,
    hour24,
    t.mm,
    0,
    0
  ).getTime();
}
function usageCleanParts(s) {
  return String(s || "").trim().toLowerCase().replace(/,/g, " ").split(/\s+/).map((p) => p.replace(/[.;]+$/g, "")).filter(Boolean);
}
function usageParseDayToken(s) {
  const n = parseInt(String(s || "").replace(/(?:st|nd|rd|th)$/i, ""), 10);
  return Number.isFinite(n) && n >= 1 && n <= 31 ? n : null;
}
function usageIsWeekday(s) {
  return /^(mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday|sun|sunday)$/.test(s);
}

// plugins/provider-claude/src/fileDiffs.ts
var LINE_MARKERS = " +-\\";
function lineCount(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
function patchHunk(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const hunk = value;
  const oldStart = lineCount(hunk.oldStart);
  const oldLines = lineCount(hunk.oldLines);
  const newStart = lineCount(hunk.newStart);
  const newLines = lineCount(hunk.newLines);
  if (oldStart === null || oldLines === null || newStart === null || newLines === null || !Array.isArray(hunk.lines)) return null;
  const lines = [];
  for (const line of hunk.lines) {
    if (typeof line !== "string" || !line || LINE_MARKERS.indexOf(line.charAt(0)) < 0) return null;
    lines.push(line);
  }
  return { oldStart, oldLines, newStart, newLines, lines };
}
function createdHunks(content) {
  if (!content) return [];
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((line) => "+" + line) }];
}
function fileDiff(path, hunks) {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.charAt(0) === "+") additions++;
      else if (line.charAt(0) === "-") deletions++;
    }
  }
  return { path, additions, deletions, hunks };
}
function claudeFileDiffs(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const record5 = result;
  const path = typeof record5.filePath === "string" ? record5.filePath : "";
  if (!path.trim() || !Array.isArray(record5.structuredPatch)) return [];
  const hunks = [];
  for (const entry of record5.structuredPatch) {
    const hunk = patchHunk(entry);
    if (!hunk) return [];
    hunks.push(hunk);
  }
  if (hunks.length > 0) return [{ ...fileDiff(path, hunks), kind: record5.type === "create" ? "add" : "modify" }];
  return record5.type === "create" && typeof record5.content === "string" ? [{ ...fileDiff(path, createdHunks(record5.content)), kind: "add" }] : [];
}

// plugins/provider-claude/src/turnInterrupted.ts
function turnInterruptedBlock(event) {
  return {
    kind: "text",
    data: {
      text: "",
      subtype: "turn_interrupted",
      ...event.reason ? { reason: event.reason } : {}
    }
  };
}

// plugins/provider-claude/src/modelCommand.ts
var MODEL_COMMAND_ECHO_RE = /^\s*<command-name>\s*\/model\s*<\/command-name>\s*<command-message>\s*model\s*<\/command-message>(?:\s*<command-args>[^<>]*<\/command-args>)?\s*$/i;
var STDOUT_OPEN = "<local-command-stdout>";
var STDOUT_CLOSE = "</local-command-stdout>";
var ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
function unwrapStdout(text2) {
  const trimmed = text2.trim();
  if (!trimmed.startsWith(STDOUT_OPEN) || !trimmed.endsWith(STDOUT_CLOSE)) return null;
  const inner = trimmed.slice(STDOUT_OPEN.length, trimmed.length - STDOUT_CLOSE.length);
  if (inner.includes(STDOUT_CLOSE)) return null;
  return inner.replace(ANSI_CSI_RE, "").trim();
}
function cleanLabel(raw) {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return void 0;
  return trimmed;
}
function extractTargetLabel(rest) {
  const trimmed = rest.trim();
  const backtick = /^(`+)([^`\r\n]+?)\1/.exec(trimmed);
  if (backtick) return cleanLabel(backtick[2]);
  const bare = trimmed.split(
    /\s+(?:for this session only\b|and saved as your default\b|with\b|·)/i
  )[0];
  return cleanLabel(bare ?? "");
}
function isModelCommandEcho(text2) {
  return MODEL_COMMAND_ECHO_RE.test(text2);
}
function parseModelCommandStdout(text2) {
  const stdout = unwrapStdout(text2);
  if (!stdout) return null;
  const setMatch = /^Set model to\s+(.+)$/i.exec(stdout);
  if (setMatch) {
    const model = extractTargetLabel(setMatch[1]);
    return model ? { action: "switched", model } : null;
  }
  const keptMatch = /^Kept model as\s+(.+)$/i.exec(stdout);
  if (keptMatch) {
    const model = extractTargetLabel(keptMatch[1]);
    return model ? { action: "kept", model } : null;
  }
  if (/^Kept the workspace[’']s current model$/i.test(stdout) || /^Kept the model\b/i.test(stdout)) {
    return { action: "kept" };
  }
  return null;
}
function modelSwitchBlock(event) {
  return {
    kind: "text",
    data: {
      text: "",
      subtype: "model_switch",
      action: event.action,
      ...event.model ? { model: event.model } : {}
    }
  };
}
function modelCommandEchoBlock() {
  return {
    kind: "text",
    data: {
      text: "",
      subtype: "model_switch_command"
    }
  };
}

// plugins/provider-claude/src/toolFields.ts
function canonicalToolFields(name, input) {
  const tool = name.trim();
  const value = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const text2 = (key) => typeof value[key] === "string" ? value[key] : "";
  const command = text2("command");
  const path = text2("file_path") || text2("filePath") || text2("path");
  const pattern = text2("pattern");
  const edits = extractCanonicalEdits(value);
  const lower = tool.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "exec") {
    return { kind: "command", summary: cleanToolText(command, "Command"), detail: command, edits: [] };
  }
  if (lower === "edit" || lower === "multiedit" || lower === "write") {
    return { kind: "edit", summary: path || "File edit", detail: path, edits };
  }
  if (lower === "read") {
    return { kind: "read", summary: path || "Read file", detail: path, edits: [] };
  }
  if (lower === "glob" || lower === "grep" || lower === "search") {
    return { kind: "search", summary: cleanToolText(pattern || path, "Search"), detail: pattern || path, edits: [] };
  }
  return {
    kind: "generic",
    summary: cleanToolText(tool, "Tool"),
    detail: tool,
    edits
  };
}
function toolDescription(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const value = input.description;
  return typeof value === "string" ? value.replace(/[\r\n\t]+/g, " ").trim() : "";
}
function extractCanonicalEdits(input) {
  const parentPath = typeof input.file_path === "string" ? input.file_path : typeof input.filePath === "string" ? input.filePath : typeof input.path === "string" ? input.path : "";
  const pair = (value, fallbackPath) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value;
    const oldValue = typeof item.old_string === "string" ? item.old_string : item.oldString;
    const newValue = typeof item.new_string === "string" ? item.new_string : item.newString;
    if (typeof oldValue !== "string" && typeof newValue !== "string") return null;
    const path = typeof item.file_path === "string" ? item.file_path : typeof item.filePath === "string" ? item.filePath : typeof item.path === "string" ? item.path : fallbackPath;
    return { path, old: typeof oldValue === "string" ? oldValue : "", new: typeof newValue === "string" ? newValue : "" };
  };
  if (Array.isArray(input.edits)) return input.edits.map((edit2) => pair(edit2, parentPath)).filter((e) => e !== null);
  const single = pair(input, parentPath);
  return single ? [single] : [];
}
function cleanToolText(value, fallback) {
  const text2 = String(value || "").replace(/[\r\n\t]+/g, " ").trim();
  if (!text2) return fallback;
  const chars = [...text2];
  return chars.length > 120 ? chars.slice(0, 117).join("") + "..." : text2;
}

// plugins/provider-claude/src/subagents.ts
var SIDECHAIN_TAIL_BYTES = 256 * 1024;
var MAX_ACTIONS = 60;
var PLAIN_ID_RE = /^[A-Za-z0-9_-]+$/;
var AGENT_LOG_RE = /^agent-[A-Za-z0-9_-]+\.jsonl$/;
var LAUNCH_STATES = {
  async_launched: "running",
  running: "running",
  completed: "completed",
  failed: "failed"
};
var NOTIFICATION_STATES = {
  running: "running",
  completed: "completed",
  failed: "failed",
  error: "failed",
  killed: "interrupted",
  stopped: "interrupted",
  cancelled: "interrupted",
  canceled: "interrupted"
};
function record4(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function text(value) {
  return typeof value === "string" ? value.trim() : "";
}
function count4(value) {
  if (value === null || !/^\d+$/.test(value)) return void 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : void 0;
}
function modelFamily(value) {
  const model = text(value);
  return model ? familyFromModelId(model) : void 0;
}
function xmlTagBody(content, tag) {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = content.indexOf(open);
  if (start < 0) return null;
  const bodyStart = start + open.length;
  const end = content.indexOf(close, bodyStart);
  if (end < 0) return null;
  return content.slice(bodyStart, end).trim();
}
function agentBlock(callId, fields, summary) {
  const input = { agent_call_id: callId };
  for (const key in fields) {
    const value = fields[key];
    if (value !== void 0 && value !== "") input[key] = value;
  }
  return { kind: "tool_use", data: {
    name: "agent_activity",
    input,
    tool_kind: "agent",
    tool_summary: summary || callId,
    tool_status: "success",
    tool_flow_id: callId
  } };
}
function isAgentActivityBlock(block) {
  return block.kind === "tool_use" && block.data.tool_kind === "agent";
}
function isSubAgentCall(name, input) {
  const tool = text(name);
  return (tool === "Agent" || tool === "Task") && typeof record4(input)?.prompt === "string";
}
function subAgentCallBlock(id, input) {
  const callId = text(id);
  if (!callId) return null;
  const description = toolDescription(input);
  return agentBlock(callId, {
    agent_state: "started",
    agent_description: description,
    agent_model: modelFamily(record4(input)?.model)
  }, description);
}
function subAgentLaunchBlock(toolUseId, toolUseResult) {
  const callId = text(toolUseId);
  const result = record4(toolUseResult);
  const agentId = text(result?.agentId);
  const state = LAUNCH_STATES[text(result?.status)];
  if (!callId || !result || !PLAIN_ID_RE.test(agentId) || !state) return null;
  const description = toolDescription(result);
  return agentBlock(callId, {
    agent_id: agentId,
    agent_state: state,
    agent_description: description,
    agent_model: modelFamily(result.resolvedModel)
  }, description);
}
function subAgentNotification(content) {
  const start = content.indexOf("<task-notification>");
  const end = content.indexOf("</task-notification>", start);
  if (start < 0 || end < 0) return null;
  const block = content.slice(start, end);
  const callId = xmlTagBody(block, "tool-use-id") ?? "";
  const agentId = xmlTagBody(block, "task-id") ?? "";
  const result = xmlTagBody(block, "result");
  const usage2 = xmlTagBody(block, "usage");
  if (!callId || !PLAIN_ID_RE.test(agentId) || result === null && usage2 === null) return null;
  return {
    callId,
    agentId,
    state: NOTIFICATION_STATES[xmlTagBody(block, "status") ?? ""] ?? "unknown",
    ...result ? { result } : {},
    ...usage2 !== null ? {
      tokens: count4(xmlTagBody(usage2, "subagent_tokens")),
      toolUses: count4(xmlTagBody(usage2, "tool_uses")),
      durationMs: count4(xmlTagBody(usage2, "duration_ms"))
    } : {}
  };
}
function* readTail(path) {
  try {
    const raw = yield* host.io.fs.readFileTail(path, SIDECHAIN_TAIL_BYTES);
    return typeof raw === "string" ? raw : null;
  } catch (_) {
    return null;
  }
}
function* subAgentSidechain(entry, agentId) {
  const cwd = text(entry.cwd);
  const sessionId = text(entry.sessionId);
  if (!cwd || !PLAIN_ID_RE.test(sessionId) || !PLAIN_ID_RE.test(agentId)) return null;
  const mainPath = claudeSessionFilePath(cwd, sessionId);
  if (!mainPath || !mainPath.endsWith(`${sessionId}.jsonl`)) return null;
  const sep = mainPath.lastIndexOf("\\") > mainPath.lastIndexOf("/") ? "\\" : "/";
  const raw = yield* readTail(`${mainPath.slice(0, -".jsonl".length)}${sep}subagents${sep}agent-${agentId}.jsonl`);
  if (raw === null) return null;
  const actions = [];
  const byId = {};
  let model;
  for (const line of raw.split("\n")) {
    let row;
    try {
      row = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!row || row.isSidechain !== true || row.agentId !== agentId || row.sessionId !== sessionId) continue;
    if (row.type === "assistant" && !model) model = modelFamily(row.message?.model);
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block) continue;
      if (row.type === "assistant" && block.type === "tool_use") {
        const id = text(block.id);
        const canonical = canonicalToolFields(text(block.name), block.input);
        const description = toolDescription(block.input);
        const action = { id, kind: canonical.kind, summary: canonical.summary, status: "pending" };
        if (canonical.detail) action.detail = canonical.detail;
        if (description) action.description = description;
        actions.push(action);
        if (id) byId[id] = action;
      } else if (row.type === "user" && block.type === "tool_result") {
        const action = byId[text(block.tool_use_id)];
        if (action) action.status = block.is_error === true ? "error" : "success";
      }
    }
  }
  return { actions: actions.slice(-MAX_ACTIONS), ...model ? { model } : {} };
}
function* subAgentNotificationBlock(content, entry) {
  const notice = subAgentNotification(content);
  if (!notice) return null;
  const sidechain = yield* subAgentSidechain(entry, notice.agentId);
  return agentBlock(notice.callId, {
    agent_id: notice.agentId,
    agent_state: notice.state,
    agent_result: notice.result,
    agent_tokens: notice.tokens,
    agent_tool_uses: notice.toolUses,
    agent_duration_ms: notice.durationMs,
    agent_model: sidechain?.model,
    agent_actions: sidechain && sidechain.actions.length > 0 ? sidechain.actions : void 0
  }, notice.agentId);
}
function* subAgentUsageSources(sessionFilePath, sessionId) {
  const file = text(sessionFilePath);
  const id = text(sessionId);
  if (!file || !PLAIN_ID_RE.test(id)) return [];
  const cut = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  if (file.slice(cut + 1) !== `${id}.jsonl`) return [];
  const sep = cut >= 0 ? file.charAt(cut) : "/";
  let entries = [];
  try {
    entries = (yield* host.io.fs.readDir(`${file.slice(0, cut + 1)}${id}${sep}subagents`)) || [];
  } catch (_) {
    return [];
  }
  return entries.filter((entry) => entry && entry.isFile && AGENT_LOG_RE.test(entry.name)).map((entry) => entry.path).sort();
}

// plugins/provider-claude/src/folderTrust.ts
var FRAME_GLYPHS = "\u2502\u2503\u2551\u256D\u256E\u2570\u256F\u250C\u2510\u2514\u2518\u2554\u2557\u255A\u255D\u2500\u2501\u2550";
var ENTER = "DQ==";
var MOVE_DOWN = "G1tC";
var MOVE_UP = "G1tB";
function frameContent(line) {
  return trimFrameEdges(line, FRAME_GLYPHS);
}
function liveDialogRows(screen) {
  const rawRows = String(screen || "").split("\n");
  const rows = rawRows.map(frameContent);
  let anchor = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (isFooter(rows[i])) {
      anchor = i;
      break;
    }
  }
  if (anchor < 0) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (isTrustOption(optionRow(rows[i]).label)) {
        anchor = i;
        break;
      }
    }
  }
  if (anchor < 0 || rawRows.slice(anchor + 1).some((row) => /^[❯>]|^[─━]{3,}$/.test(row.trim()))) return null;
  let start = 0;
  for (let i = anchor - 1; i >= 0; i--) {
    if (isFooter(rows[i])) {
      start = i + 1;
      break;
    }
  }
  return rows.slice(start);
}
function isPathRow(row) {
  return /^(?:\/[^ ]|~[\/\\]|\\\\|[A-Za-z]:[\\\/])/.test(row);
}
function pointerLabel(row) {
  const m = /^[❯>]\s+/.exec(row);
  return m ? row.slice(m[0].length) : null;
}
function stripIndex(label) {
  const m = /^\d+\.\s+/.exec(label);
  return m ? label.slice(m[0].length) : label;
}
function optionRow(row) {
  const pointed = pointerLabel(row);
  return { focused: pointed !== null, label: stripIndex(pointed !== null ? pointed : row) };
}
var LEADING_WORD = { yes: /^yes(?:$|[, .])/i, no: /^no(?:$|[, .])/i };
function leadsWith(label, word) {
  return LEADING_WORD[word].test(label);
}
function claudeFolderTrustResponse(screen) {
  const rows = liveDialogRows(screen);
  if (!rows) return null;
  const header = findTrustHeader(rows);
  if (header && rows.slice(header.end + 1).some((row) => pointerLabel(row) !== null)) {
    if (hasUntitledLeadingPath(rows, header.start)) return [];
    const choices2 = choiceRows(rows, header.end);
    if (choices2 && !hasFolderTrustAffirmative(choices2.options)) return null;
    const hasPath = choices2 ? rows.slice(header.start, choices2.footer + 1).some(isPathRow) : rows.slice(header.start).some(isPathRow);
    return (choices2 ? answer(choices2.options, hasPath) : null) || [];
  }
  const path = rows.findIndex(isPathRow);
  if (path >= 0) {
    let trust = -1;
    for (let i = path + 1; i < rows.length; i++) {
      if (rows[i].toLowerCase().indexOf("trust") !== -1) {
        trust = i;
        break;
      }
    }
    if (trust < 0 || !rows.slice(trust + 1).some((row) => pointerLabel(row) !== null)) return null;
    if (rows.slice(0, path).some((row) => row.endsWith(":"))) {
      const choices2 = choiceRows(rows, trust);
      if (choices2) return answer(choices2.options, false) || [];
    }
    return [];
  }
  return null;
}
function answer(options, hasPath) {
  if (hasPath || options.length !== 2) return null;
  if (!trustChoices(options)) return null;
  if (options.filter((option) => option.focused).length !== 1) return null;
  const focused = options.findIndex((option) => option.focused);
  const yes = options.findIndex((option) => leadsWith(option.label, "yes"));
  if (focused === yes) return [ENTER];
  return [yes > focused ? MOVE_DOWN : MOVE_UP];
}
function claudeFolderTrustPrompt(screen) {
  if (!mayHoldPathlessTrustPrompt(screen)) return null;
  const rows = liveDialogRows(screen);
  if (!rows) return null;
  const prompt = pathlessPrompt(rows);
  if (!prompt || prompt.hasPath) return null;
  const options = prompt.choices.options;
  if (options.length !== 2) return null;
  if (options.filter((option) => option.focused).length !== 1 || !hasFolderTrustPromptChoices(options)) return null;
  return {
    question: prompt.header.question,
    options: options.map((option, index) => [option.label, String(index + 1)])
  };
}
function claudeFolderTrustHighlightedOptionIndex(screen) {
  if (!mayHoldPathlessTrustPrompt(screen)) return null;
  const rows = liveDialogRows(screen);
  if (!rows) return null;
  const prompt = pathlessPrompt(rows);
  if (!prompt || prompt.hasPath || prompt.choices.options.length !== 2) return null;
  if (prompt.choices.options.filter((option) => option.focused).length !== 1 || !hasFolderTrustPromptChoices(prompt.choices.options)) return null;
  return prompt.choices.options.findIndex((option) => option.focused);
}
function mayHoldPathlessTrustPrompt(screen) {
  const lower = String(screen || "").toLowerCase();
  return lower.indexOf("trust") !== -1 && lower.indexOf("enter") !== -1 && lower.indexOf("esc") !== -1;
}
function pathlessPrompt(rows) {
  const header = findTrustHeader(rows);
  if (!header || hasUntitledLeadingPath(rows, header.start)) return null;
  const choices2 = choiceRows(rows, header.end);
  if (!choices2) return null;
  return {
    header,
    choices: choices2,
    hasPath: rows.slice(header.start, choices2.footer + 1).some(isPathRow)
  };
}
function hasUntitledLeadingPath(rows, headerStart) {
  const leadingRows = rows.slice(0, headerStart);
  const path = leadingRows.findIndex(isPathRow);
  return path >= 0 && !leadingRows.slice(0, path).some((row) => row.endsWith(":"));
}
function findTrustHeader(rows) {
  for (let start = rows.length - 1; start >= 0; start--) {
    const header = trustHeader(rows, start);
    if (header) return header;
  }
  return null;
}
function trustHeader(rows, start) {
  if (isPathRow(rows[start])) return null;
  const colon = rows[start].indexOf(":");
  if (colon < 1) return null;
  const title = rows[start].slice(0, colon).trim();
  if (!title) return null;
  let question = rows[start].slice(colon + 1).trim();
  let end = start;
  while (!isTrustQuestion(question)) {
    const next = rows[end + 1];
    if (!next || isFooter(next) || isPathRow(next) || pointerLabel(next) !== null || isTrustOption(optionRow(next).label)) {
      return null;
    }
    question += ` ${next.trim()}`;
    end++;
  }
  return { start, end, question: `${title}: ${question}`.replace(/\s+/g, " ").trim() };
}
function isTrustQuestion(question) {
  return question.toLowerCase().indexOf("trust") !== -1 && question.indexOf("?") !== -1;
}
function isFooter(row) {
  const footer = row.toLowerCase();
  return footer.indexOf("enter") !== -1 && footer.indexOf("esc") !== -1;
}
function choiceRows(rows, trustEnd) {
  let footer = -1;
  for (let i = rows.length - 1; i > trustEnd; i--) {
    if (isFooter(rows[i])) {
      footer = i;
      break;
    }
  }
  if (footer < 0) return null;
  const start = rows.findIndex(
    (row, index) => index > trustEnd && index < footer && isTrustOption(optionRow(row).label)
  );
  if (start < 0) return null;
  const options = [];
  for (let i = start; i < footer; i++) {
    if (!rows[i]) continue;
    const option = optionRow(rows[i]);
    if (!isTrustOption(option.label)) return null;
    options.push(option);
  }
  return { options, footer };
}
function trustChoices(options) {
  const no = options.findIndex((option) => leadsWith(option.label, "no"));
  return hasFolderTrustAffirmative(options) && no >= 0 && options[no].label.toLowerCase().indexOf("exit") !== -1;
}
function hasFolderTrustPromptChoices(options) {
  return hasFolderTrustAffirmative(options) && options.some((option) => leadsWith(option.label, "no"));
}
function hasFolderTrustAffirmative(options) {
  const yes = options.findIndex((option) => leadsWith(option.label, "yes"));
  return yes >= 0 && /\btrust\b/i.test(options[yes].label);
}
function isTrustOption(label) {
  return leadsWith(label, "yes") || leadsWith(label, "no");
}

// plugins/provider-claude/src/prompts.ts
var WIZARD_SUBMIT_VALUE = 9e3;
var WIZARD_MULTI_MASK_BASE = 1e4;
function parseClaudeWizardPrompt(text2) {
  const raw = String(text2 || "");
  if (raw.indexOf("Submit") === -1 || raw.indexOf("Enter to select") === -1) return null;
  const tabLine = findWizardTabLine(raw);
  if (!tabLine) return null;
  const sections = parseWizardSections(tabLine);
  if (sections.length < 2) return null;
  const body = wizardBody(raw, tabLine);
  const options = parseWizardScreenOptions(body);
  if (options.length < 2) return null;
  const question = parseWizardQuestion(body) || "Choose an option";
  const multiSelect = options.some((opt) => opt.selected) || /\[[ xX]\]|☐|☑|☒/.test(body);
  return {
    question,
    options: options.map((opt) => [opt.label, opt.value]),
    sections,
    multiSelect,
    submitAvailable: tabLine.indexOf("Submit") !== -1,
    selectedValues: options.filter((opt) => opt.selected).map((opt) => opt.value)
  };
}
function findWizardTabLine(text2) {
  const lines = String(text2 || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.indexOf("Submit") !== -1 && (line.indexOf("\u2610") !== -1 || line.indexOf("\u2714") !== -1)) {
      return line;
    }
  }
  const m = /←[\s\S]{0,160}Submit\s*→/.exec(text2);
  return m ? m[0] : null;
}
function parseWizardSections(tabLine) {
  const sections = [];
  const re = /([☐☑☒✔])\s*([^☐☑☒✔←→]+?)(?=[☐☑☒✔]|→|$)/g;
  let m;
  while ((m = re.exec(tabLine)) !== null) {
    const label = m[2].trim();
    if (!label || /^submit$/i.test(label)) continue;
    sections.push({
      label,
      completed: m[1] === "\u2714" || m[1] === "\u2611" || m[1] === "\u2612"
    });
  }
  const active = sections.findIndex((s) => !s.completed);
  if (active >= 0) sections[active].active = true;
  return sections;
}
function wizardBody(text2, knownTabLine) {
  const tabLine = knownTabLine || findWizardTabLine(text2);
  if (!tabLine) return text2;
  return text2.slice(text2.indexOf(tabLine) + tabLine.length);
}
function parseWizardQuestion(body) {
  const optionStart = /^(?:\s*[❯>]\s*)?(?:\[[ xX]\]|☐|☑|☒|✔|\d+\.)/gm.exec(body)?.index;
  const beforeOptions = optionStart === void 0 ? body : body.slice(0, optionStart);
  return beforeOptions.replace(/^[\s←→☐☑☒✔A-Za-z]*Submit\s*→?/, "").replace(/─+/g, " ").replace(/\s+/g, " ").trim();
}
function parseWizardOptions(body) {
  const checkboxes = parseCheckboxOptions(body);
  if (checkboxes.length >= 2) return checkboxes;
  return parseNumberedOptions(body);
}
function parseWizardScreenOptions(body) {
  const options = [...parseCheckboxOptions(body), ...parseNumberedOptions(body)];
  options.sort((left, right) => left.line - right.line);
  return options;
}
function parseNumberedOptions(text2) {
  const options = [];
  const re = /^\s*[❯>]?\s*(\d+)\.[ ]+([^\r\n]*)/gm;
  let m;
  while ((m = re.exec(text2)) !== null) {
    const label = cleanOptionLabel(m[2]);
    if (!label) continue;
    options.push({
      label,
      value: m[1],
      highlighted: leadingMenuCursor(m[0]),
      selected: false,
      line: text2.slice(0, m.index).split("\n").length - 1
    });
  }
  return options;
}
function parseCheckboxOptions(text2) {
  const options = [];
  const re = /^\s*[❯>]?\s*((?:\[[ xX]\])|☐|☑|☒|✔)\s*([^\r\n]*)/gm;
  let m;
  while ((m = re.exec(text2)) !== null) {
    const label = cleanOptionLabel(m[2]);
    if (!label) continue;
    const mark = m[1];
    options.push({
      label,
      value: String(options.length + 1),
      highlighted: leadingMenuCursor(m[0]),
      selected: mark === "\u2611" || mark === "\u2612" || mark === "\u2714" || /\[[xX]\]/.test(mark),
      line: text2.slice(0, m.index).split("\n").length - 1
    });
  }
  return options;
}
function cleanOptionLabel(value) {
  return String(value || "").replace(/─+/g, " ").replace(/\s+/g, " ").trim();
}
function parseClaudeNumberedPrompt(text2) {
  const lines = String(text2 || "").replace(/\r\n?/g, "\n").split("\n");
  const allOptions = parseNumberedOptions(lines.join("\n"));
  const options = lastNumberedOptionCluster(allOptions);
  if (options.length < 2) return null;
  const lastOption = options[options.length - 1];
  if (lines.slice(lastOption.line + 1).some(composerPromptLine)) return null;
  const hasActiveFooter = lines.some(
    (line, index) => index > lastOption.line && index <= lastOption.line + 5 && /(?:Esc\s*to\s*(?:cancel|reject|exit)|Enter\s*to\s*(?:confirm|select)|Tab\s*to\s*amend)/i.test(line)
  );
  const cursorOnOption = options.some((option) => option.highlighted);
  if (!hasActiveFooter && !cursorOnOption) return null;
  const before = lines.slice(0, options[0].line).join("\n");
  const question = findQuestion(before) || "Choose an option";
  return {
    question,
    options: options.map((opt) => [opt.label, opt.value])
  };
}
function leadingMenuCursor(match) {
  return /^\s*[❯>]/.test(match);
}
function composerPromptLine(line) {
  const marked = /^[❯›](?:\s+([\s\S]*))?$/.exec(line.trim());
  if (!marked) return false;
  const body = (marked[1] || "").trim();
  if (!body) return true;
  return !/^(?:\d+|[A-C])[.)]\s/.test(body);
}
function lastNumberedOptionCluster(options) {
  let start = options.length - 1;
  while (start > 0 && options[start].line - options[start - 1].line <= 2) start--;
  return options.slice(start);
}
function parseClaudeLetteredPrompt(text2) {
  const lines = String(text2 || "").replace(/\r\n?/g, "\n").split("\n");
  const optionStarts = [];
  const optionRe = /^\s*(?:[-*]\s*)?([A-Z])[.)]\s+(.+?)\s*$/;
  for (let i = 0; i < lines.length; i++) {
    const m = optionRe.exec(lines[i]);
    if (!m || !/[A-C]/.test(m[1])) continue;
    optionStarts.push({ index: i, letter: m[1], label: m[2] });
  }
  if (optionStarts.length < 3) return null;
  const options = [];
  for (let i = 0; i < optionStarts.length; i++) {
    const start = optionStarts[i];
    const end = i + 1 < optionStarts.length ? optionStarts[i + 1].index : lines.length;
    const parts = [start.label];
    for (let j = start.index + 1; j < end; j++) {
      const t = lines[j].trim();
      if (!t) break;
      if (isClaudeFooterLine(t)) break;
      if (/^Step\s+\d+\s+of\s+\d+\b/i.test(t)) break;
      if (t.endsWith("?")) break;
      parts.push(t);
    }
    options.push({
      label: cleanOptionLabel(parts.join(" ")),
      value: start.letter,
      highlighted: false,
      selected: false,
      line: start.index
    });
  }
  const groups = groupLetteredOptions(lines, optionStarts);
  const question = groups.length > 1 ? findCompoundTitle(lines, groups[0].questionIndex) || groups[0].question || "Choose an option" : groups[0]?.question || findQuestion(lines.slice(0, optionStarts[0].index).join("\n")) || "Choose an option";
  const sections = groups.length > 1 ? groups.map((group, i) => ({
    label: group.title || "Step " + String(i + 1),
    active: i === 0,
    completed: false
  })) : void 0;
  return {
    question,
    options: options.map((opt) => [opt.label, opt.value]),
    sections,
    multiSelect: false,
    submitAvailable: false
  };
}
function isClaudeFooterLine(line) {
  return line.indexOf("Baked for") !== -1 || line.indexOf("Cogitated for") !== -1 || line.indexOf("Spelunking") !== -1 || line.indexOf("auto mode on") !== -1 || line.indexOf("\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500") !== -1 || line === "\u276F";
}
function groupLetteredOptions(lines, starts) {
  const groups = [];
  for (let i = 0; i < starts.length; i++) {
    if (starts[i].letter !== "A") continue;
    const questionIndex = nearestQuestionIndex(lines, starts[i].index);
    const title = nearestSectionTitle(lines, questionIndex);
    groups.push({
      question: questionIndex >= 0 ? cleanClaudeLine(lines[questionIndex]) : "",
      questionIndex,
      title
    });
  }
  return groups;
}
function nearestQuestionIndex(lines, beforeIndex) {
  const start = Math.max(0, beforeIndex - 8);
  for (let i = beforeIndex - 1; i >= start; i--) {
    const t = lines[i].trim();
    if (t.endsWith("?")) return i;
  }
  return -1;
}
function nearestSectionTitle(lines, questionIndex) {
  if (questionIndex < 0) return null;
  for (let i = questionIndex - 1; i >= Math.max(0, questionIndex - 5); i--) {
    const t = cleanClaudeLine(lines[i]);
    if (!t) continue;
    const step = /^Step\s+\d+\s+of\s+\d+\s+[—-]\s+(.+)$/i.exec(t);
    if (step && step[1]) return step[1].trim();
    if (!t.endsWith("?") && !/^[❯>]/.test(t)) return t;
  }
  return null;
}
function findCompoundTitle(lines, beforeQuestionIndex) {
  if (beforeQuestionIndex < 0) return null;
  for (let i = beforeQuestionIndex - 1; i >= Math.max(0, beforeQuestionIndex - 8); i--) {
    const t = cleanClaudeLine(lines[i]);
    if (!t) continue;
    if (/^Step\s+\d+\s+of\s+\d+\b/i.test(t)) continue;
    if (t.endsWith("?") || /^[❯>]/.test(t)) continue;
    return t;
  }
  return null;
}
function cleanClaudeLine(line) {
  return String(line || "").trim().replace(/^⏺\s*/, "").trim();
}
function findQuestion(text2) {
  const lines = String(text2 || "").split("\n").map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].endsWith("?")) return lines[i];
  }
  return lines.length > 0 ? lines[lines.length - 1] : "";
}
function buildClaudePromptResponse(optionIndex, screen) {
  const firstRun = firstRunResponse(optionIndex, screen);
  if (firstRun) return firstRun;
  if (isClaudeLoginScreen(screen)) return [];
  if (optionIndex === WIZARD_SUBMIT_VALUE - 1) return buildWizardSubmitResponse(screen);
  if (optionIndex >= WIZARD_MULTI_MASK_BASE - 1) {
    return buildWizardMultiSelectResponse(optionIndex - (WIZARD_MULTI_MASK_BASE - 1), screen);
  }
  const steps = moveToOption(optionIndex, screen);
  steps.push("DQ==");
  if (parseClaudeWizardPrompt(screen) && !parseClaudeWizardPrompt(screen)?.multiSelect) steps.push("CQ==");
  return steps;
}
function claudeOnboardingPrompt(screen) {
  const lines = String(screen || "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/).map(onboardingRow);
  const candidates = lines.flatMap((line, index) => {
    const match = /^\s*([❯>])?\s*(\d+)\.[ ]+(.*?)\s*$/.exec(line);
    return match ? [{ focused: Boolean(match[1]), number: match[2], label: match[3].trim(), line: index }] : [];
  });
  const options = candidates.slice(-3);
  if (options.length !== 3 || options.some((option, index) => option.number !== String(index + 1))) return null;
  if (options.filter((option) => option.focused).length !== 1) return null;
  const first = options[0].line;
  const last = options[2].line;
  if (last - first > 4) return null;
  const footer = lines.slice(last + 1, last + 4).join(" ").toLowerCase();
  if (!footer.includes("enter") || !footer.includes("esc")) return null;
  let question = "";
  for (let index = first - 1; index >= Math.max(0, first - 5); index--) {
    if (lines[index].endsWith("?")) {
      question = lines[index];
      break;
    }
  }
  const questionWords = question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!questionWords.includes("auto") || !questionWords.includes("environment")) return null;
  const labels = options.map((option) => normalizeOnboardingLabel(option.label));
  const target = labels.findIndex((label) => label.startsWith("not now"));
  if (target < 0 || labels.filter((label) => label.startsWith("yes")).length !== 1) return null;
  if (labels.filter((label) => label.startsWith("don't show again")).length !== 1) return null;
  const current = options.findIndex((option) => option.focused);
  const step = current === target ? "DQ==" : target > current ? "ag==" : "aw==";
  return {
    question,
    options: options.map((option) => [option.label, option.number]),
    frameKey: `onboarding:focus-${current}:target-${target}`,
    step,
    safeChoice: options[target].number
  };
}
function claudeOnboardingNotNowStep(screen) {
  const prompt = claudeOnboardingPrompt(screen);
  return prompt ? { frameKey: prompt.frameKey, step: prompt.step } : null;
}
function onboardingRow(row) {
  return row.replace(/^\s*[│┃║]\s*/, "").replace(/\s*[│┃║]\s*$/, "").trim();
}
function normalizeOnboardingLabel(label) {
  return label.toLowerCase().replace(/[’‘]/g, "'").trim();
}
function moveToOption(targetIndex, screen) {
  const trustIndex = claudeFolderTrustHighlightedOptionIndex(screen);
  const current = trustIndex ?? currentHighlightedOptionIndex(screen);
  const delta = targetIndex - current;
  const steps = [];
  const key = trustIndex !== null ? delta >= 0 ? "G1tC" : "G1tB" : delta >= 0 ? "ag==" : "aw==";
  for (let i = 0; i < Math.abs(delta); i++) steps.push(key);
  return steps;
}
function currentHighlightedOptionIndex(screen) {
  const imports = claudeExternalImportsPrompt(screen);
  if (imports) return imports.focusedIndex;
  const trustIndex = claudeFolderTrustHighlightedOptionIndex(screen);
  if (trustIndex !== null) return trustIndex;
  const body = wizardBody(screen);
  const numbered = parseNumberedOptions(body);
  const options = numbered.length >= 2 ? numbered : parseWizardOptions(body);
  const idx = options.findIndex((opt) => opt.highlighted);
  return idx >= 0 ? idx : 0;
}
function buildWizardMultiSelectResponse(mask, screen) {
  const options = parseWizardOptions(wizardBody(screen));
  const steps = [];
  let current = currentHighlightedOptionIndex(screen);
  for (let i = 0; i < options.length; i++) {
    const desired = (mask & 1 << i) !== 0;
    if (options[i].selected === desired) continue;
    const delta = i - current;
    const key = delta >= 0 ? "ag==" : "aw==";
    for (let j = 0; j < Math.abs(delta); j++) steps.push(key);
    steps.push("IA==");
    current = i;
  }
  steps.push("CQ==");
  return steps;
}
function buildWizardSubmitResponse(screen) {
  const parsed = parseClaudeWizardPrompt(screen);
  const steps = [];
  const active = parsed?.sections?.findIndex((section) => section.active) ?? -1;
  const count5 = parsed?.sections?.length ?? 0;
  const moves = active >= 0 && count5 > active ? count5 - active : 1;
  for (let i = 0; i < moves; i++) steps.push("G1tD");
  steps.push("DQ==");
  return steps;
}

// plugins/provider-claude/src/classify.ts
var CLASSIFY_THRESHOLD = 0.8;
var RESUME_BUFFER_MS = 60 * 1e3;
function classifyClaudeTabState(snapshot) {
  const screen = String(snapshot && snapshot.screenText || "").replace(/\r\n?/g, "\n");
  if (!screen.trim()) return null;
  const imports = claudeExternalImportsPrompt(screen);
  if (imports) {
    return {
      state: "clarifying_question",
      confidence: 1,
      data: { questions: [imports.question] },
      action: { surface: { kind: "clarifying_question", payload: { questions: [imports.question] } } }
    };
  }
  const firstRun = claudeFirstRunPrompt(screen);
  if (firstRun && isClaudeAuthQuestion(firstRun.prompt.question)) return {
    state: "waiting_on_auth",
    confidence: 0.95,
    action: { surface: { kind: "auth_prompt", payload: { reason: "login_detected" } } }
  };
  if (firstRun) return {
    state: "clarifying_question",
    confidence: 1,
    data: { questions: [firstRun.prompt.question] },
    action: { surface: { kind: "clarifying_question", payload: { questions: [firstRun.prompt.question] } } }
  };
  if (looksBusy(screen)) return { state: "working", confidence: 0 };
  const folderTrust = claudeFolderTrustPrompt(screen);
  if (folderTrust) {
    return {
      state: "clarifying_question",
      confidence: 1,
      data: { questions: [folderTrust.question] },
      action: { surface: { kind: "clarifying_question", payload: { questions: [folderTrust.question] } } }
    };
  }
  const activeChoice = activeTerminalChoiceBlock(screen);
  const authHeading = activeChoice ? choiceHeadingText(screen, activeChoice) : "";
  const authConfidence = activeChoice ? scoreAuthPrompt(
    [authHeading, ...activeChoice.options.map((option) => option.label)].filter(Boolean).join("\n")
  ) : scoreStandaloneAuthPrompt(screen);
  if (authConfidence >= CLASSIFY_THRESHOLD) {
    return {
      state: "waiting_on_auth",
      confidence: authConfidence,
      action: { surface: { kind: "auth_prompt", payload: { reason: "login_detected" } } }
    };
  }
  const rl = scoreRateLimit(screen, host.unixNowMs());
  if (rl.confidence >= CLASSIFY_THRESHOLD && rl.waitKeys && rl.waitKeys.length > 0) {
    const action = { keys: rl.waitKeys };
    const data = {};
    if (rl.resetAtMs !== null) {
      data.resetAt = new Date(rl.resetAtMs).toISOString();
      action.delayedResume = {
        at: new Date(rl.resetAtMs + RESUME_BUFFER_MS).toISOString(),
        text: "continue your work",
        thenKeys: ["enter"]
      };
    } else {
      action.surface = { kind: "rate_limit", payload: { reason: "reset_time_unparsed" } };
    }
    return {
      state: "rate_limited",
      confidence: rl.confidence,
      data: rl.resetAtMs !== null ? data : void 0,
      action
    };
  }
  const cq = scoreClarifyingQuestion(screen);
  if (cq.confidence >= CLASSIFY_THRESHOLD && cq.questions.length > 0) {
    return {
      state: "clarifying_question",
      confidence: cq.confidence,
      data: { questions: cq.questions },
      action: { surface: { kind: "clarifying_question", payload: { questions: cq.questions } } }
    };
  }
  const onboardingQuestion = detectFirstRunOnboardingPrompt(screen);
  if (onboardingQuestion) {
    return {
      state: "clarifying_question",
      confidence: 0.9,
      data: { questions: [onboardingQuestion] },
      action: { surface: { kind: "clarifying_question", payload: { questions: [onboardingQuestion] } } }
    };
  }
  const partial = rl.confidence > cq.confidence ? rl.confidence : cq.confidence;
  if (partial > 0) return { state: "unknown", confidence: partial };
  return { state: "working", confidence: 0 };
}
var CLAUDE_MENU_OPTION_RE = /^[ \t]*([>❯▶➤])?[ \t]*(\d+)[.)][ \t]+(.+?)[ \t]*$/;
function parseClaudeMenuOptions(screen) {
  const lines = String(screen || "").split("\n");
  const options = [];
  for (let i = 0; i < lines.length; i++) {
    const m = CLAUDE_MENU_OPTION_RE.exec(lines[i]);
    if (!m) continue;
    options.push({ highlighted: !!m[1], label: m[3] });
  }
  return options;
}
function navigationKeys(options, targetIdx) {
  let highlightIdx = -1;
  for (let i = 0; i < options.length; i++) {
    if (options[i].highlighted) {
      highlightIdx = i;
      break;
    }
  }
  if (highlightIdx === -1) highlightIdx = 0;
  const keys = [];
  const delta = targetIdx - highlightIdx;
  if (delta > 0) for (let i = 0; i < delta; i++) keys.push("down");
  else if (delta < 0) for (let i = 0; i < -delta; i++) keys.push("up");
  keys.push("enter");
  return keys;
}
function looksBusy(screen) {
  const s = String(screen || "");
  return /\besc to interrupt\b/i.test(s) || /\bctrl\+c to (?:cancel|stop|interrupt|quit)\b/i.test(s) || /\bWorking[….]/.test(s) || /\((?:esc|ctrl\+c) to interrupt\)/i.test(s);
}
function scoreRateLimit(screen, nowMs) {
  const options = parseClaudeMenuOptions(screen);
  let waitIdx = -1;
  let hasUpgradeOption = false;
  for (let i = 0; i < options.length; i++) {
    const label = options[i].label;
    if (/\bupgrade\b/i.test(label)) hasUpgradeOption = true;
    if (waitIdx === -1 && /\b(?:wait|stop and wait)\b/i.test(label) && !/\bupgrade\b/i.test(label)) {
      waitIdx = i;
    }
  }
  const sigWaitUpgradeMenu = waitIdx !== -1 && hasUpgradeOption;
  const sigLimitWord = /\b(?:session|usage|rate|message|weekly)\s+limit\b/i.test(screen) || /\blimit\b[\s\S]{0,40}\breset/i.test(screen);
  const sigResetClock = /\breset[s]?\b[\s\S]{0,40}\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(screen);
  const sigConfirmFooter = /\bto confirm\b/i.test(screen) && /\bto (?:cancel|exit)\b/i.test(screen);
  let confidence = 0;
  if (sigWaitUpgradeMenu) confidence += 0.5;
  if (sigLimitWord) confidence += 0.25;
  if (sigResetClock) confidence += 0.15;
  if (sigConfirmFooter) confidence += 0.1;
  if (confidence > 1) confidence = 1;
  const waitKeys = sigWaitUpgradeMenu ? navigationKeys(options, waitIdx) : null;
  const resetAtMs = parseResetClock(screen, nowMs);
  return { confidence, waitKeys, resetAtMs };
}
function parseResetClock(screen, nowMs) {
  const m = /\breset[s]?\b[^\n]{0,40}?(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i.exec(String(screen || ""));
  if (!m) return null;
  return usageParseTodayClock(m[1], nowMs);
}
function scoreClarifyingQuestion(screen) {
  const wizardPrompt = parseClaudeWizardPrompt(screen);
  if (wizardPrompt?.multiSelect === true) {
    return { confidence: 1, questions: [wizardPrompt.question] };
  }
  const block = activeClarifyingPromptBlock(screen);
  const options = block?.options ?? [];
  const questions = block?.questions ?? [];
  const sigMenu = options.length >= 2;
  const sigQuestion = questions.length > 0;
  const sigConfirmFooter = !!block;
  let confidence = 0;
  if (sigMenu) confidence += 0.35;
  if (sigQuestion) confidence += 0.3;
  if (sigConfirmFooter) confidence += 0.35;
  if (confidence > 1) confidence = 1;
  return { confidence, questions };
}
function activeTerminalChoiceBlock(screen) {
  const lines = String(screen || "").split("\n");
  for (let footerIdx = lines.length - 1; footerIdx >= 0; footerIdx--) {
    if (!isActiveChoiceFooter(lines[footerIdx])) continue;
    if (lastMeaningfulLineIndex(lines) > footerIdx) return null;
    const options = contiguousOptionsAbove(lines, footerIdx);
    if (options.length >= 2 && options.some((option) => option.highlighted)) {
      return { footerIdx, options };
    }
  }
  return null;
}
function activeClarifyingPromptBlock(screen) {
  const lines = String(screen || "").split("\n");
  const choice = activeTerminalChoiceBlock(screen);
  if (!choice) return null;
  const questions = questionsAbove(lines, choice.footerIdx);
  if (questions.length === 0) {
    const prompt = promptAboveOptions(lines, choice.footerIdx);
    if (prompt) questions.push(prompt);
  }
  return questions.length > 0 ? { questions, options: choice.options } : null;
}
function isActiveChoiceFooter(line) {
  const trimmed = line.trim();
  return /^(?:press\s+)?enter\s+\S/i.test(trimmed) || isCancelOnlyChoiceFooter(trimmed);
}
function isCancelOnlyChoiceFooter(line) {
  return /^esc\s+to\s+cancel(?:\s*[·•]\s*tab\s+to\s+amend)?$/i.test(line);
}
function lastMeaningfulLineIndex(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (isDividerLine(line)) continue;
    return i;
  }
  return -1;
}
function isDividerLine(line) {
  const stripped = line.replace(/\s/g, "");
  return stripped.length >= 8 && /^[─━═-]+$/.test(stripped);
}
function contiguousOptionsAbove(lines, footerIdx) {
  const options = [];
  for (let i = footerIdx - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) {
      if (options.length > 0) break;
      continue;
    }
    const m = CLAUDE_MENU_OPTION_RE.exec(lines[i]);
    if (!m) {
      if (options.length > 0) break;
      continue;
    }
    options.push({ highlighted: !!m[1], label: m[3] });
  }
  return options.reverse();
}
function promptAboveOptions(lines, footerIdx) {
  for (let i = footerIdx - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || CLAUDE_MENU_OPTION_RE.test(lines[i]) || isDividerLine(line)) continue;
    return line;
  }
  return null;
}
function questionsAbove(lines, footerIdx) {
  const out = [];
  for (let i = footerIdx - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.length > 1 && line.charAt(line.length - 1) === "?") out.push(line);
    if (out.length > 0 && CLAUDE_MENU_OPTION_RE.test(line)) continue;
    if (out.length > 0 && !line) break;
  }
  return out.reverse();
}
function scoreAuthPrompt(screen) {
  const s = String(screen || "");
  let score = 0;
  if (/\bsign[ -]?in\b/i.test(s)) score += 0.5;
  if (/\blog[ -]?in\b/i.test(s)) score += 0.5;
  if (/\bselect\s+login\s+method\b/i.test(s)) score += 0.5;
  if (/\bsession\s+expired\b/i.test(s)) score += 0.5;
  if (/\bauthenticat(?:e|ion|ing)\b/i.test(s)) score += 0.5;
  if (/\bo\s?auth\b/i.test(s)) score += 0.6;
  if (/\bapi key\b/i.test(s)) score += 0.6;
  if (/paste\b[^\n]*\b(token|key|code|credential)/i.test(s)) score += 0.6;
  if (/\bauthorization code\b/i.test(s)) score += 0.6;
  if (/enter your\b[^\n]*\b(api key|token|credential)/i.test(s)) score += 0.6;
  if (/\bclaude\s+account\b/i.test(s) && /\bconsole\s+account\b/i.test(s)) score += 0.4;
  return score > 1 ? 1 : score;
}
function hasLiveComposerPrompt(lines) {
  let seen = 0;
  for (let i = lines.length - 1; i >= 0 && seen < 4; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed || isDividerLine(trimmed)) continue;
    seen++;
    if (/^[❯›](?:\s+|$)/.test(trimmed) && !CLAUDE_MENU_OPTION_RE.test(lines[i]) && !/^[❯›]\s*[✔✓]\s+/.test(trimmed)) {
      return true;
    }
  }
  return false;
}
function hasHighlightedMenu(screen, lines) {
  const numbered = parseClaudeMenuOptions(screen);
  if (numbered.length >= 2 && numbered.some((option) => option.highlighted)) return true;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*[❯›]\s+\S/.test(lines[i])) continue;
    let siblings = 0;
    for (let j = i + 1; j < lines.length && j <= i + 8; j++) {
      const trimmed = lines[j].trim();
      if (!trimmed || isDividerLine(trimmed)) break;
      if (/^\s{2,}\S/.test(lines[j])) siblings++;
    }
    for (let j = i - 1; j >= 0 && j >= i - 8; j--) {
      const trimmed = lines[j].trim();
      if (!trimmed || isDividerLine(trimmed)) break;
      if (/^\s{2,}\S/.test(lines[j])) siblings++;
    }
    if (siblings >= 2) return true;
  }
  return false;
}
function choiceHeadingText(screen, choice) {
  const lines = String(screen || "").split("\n");
  const out = [];
  let passedOptions = false;
  for (let i = choice.footerIdx - 1; i >= 0 && out.length < 4; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed || isDividerLine(trimmed)) {
      if (passedOptions && out.length > 0) break;
      continue;
    }
    if (CLAUDE_MENU_OPTION_RE.test(lines[i])) {
      passedOptions = true;
      continue;
    }
    if (passedOptions) out.push(trimmed);
  }
  return out.reverse().join("\n");
}
function scoreStandaloneAuthPrompt(screen) {
  const lines = String(screen || "").split("\n");
  if (hasLiveComposerPrompt(lines)) return 0;
  const lastIdx = lastMeaningfulLineIndex(lines);
  if (lastIdx < 0) return 0;
  const tail = lines.slice(Math.max(0, lastIdx - 5), lastIdx + 1).join("\n");
  if (/paste\s+code\s+here\s+if\s+prompted/i.test(tail)) return 0.95;
  if (/\bselect\s+login\s+method\b/i.test(screen)) {
    const options = parseClaudeMenuOptions(screen);
    if (options.length >= 2 && options.some((option) => option.highlighted)) return 0.95;
  }
  return 0;
}
function detectFirstRunOnboardingPrompt(screen) {
  const lines = String(screen || "").split("\n");
  if (hasLiveComposerPrompt(lines)) return null;
  const lastIdx = lastMeaningfulLineIndex(lines);
  if (lastIdx < 0) return null;
  const lastLine = lines[lastIdx].trim();
  if (/^press\s+enter\s+to\s+continue(?:\s*[·•].*)?$/i.test(lastLine)) {
    for (let i = 0; i < lastIdx; i++) {
      const candidate = lines[i].trim();
      if (candidate && !isDividerLine(candidate) && candidate.length <= 120) return candidate;
    }
    return "Press Enter to continue";
  }
  if (/choose\s+the\s+text\s+style/i.test(screen) || /to\s+change\s+this\s+later,\s*run\s+\/theme/i.test(screen)) {
    if (hasHighlightedMenu(screen, lines)) {
      return "Choose the text style that looks best with your terminal";
    }
  }
  return null;
}

// plugins/provider-claude/src/permissionPrompt.ts
var PERMISSION_PROMPT_RULE = "claude.tool-permission.yes-once";
var USER_DECISION_TOOLS = ["AskUserQuestion", "ExitPlanMode"];
function optionLabel(option) {
  if (Array.isArray(option)) return String(option[0] ?? "");
  if (option && typeof option === "object") return String(option.label ?? "");
  return "";
}
function trimFrame(text2) {
  return String(text2 || "").replace(/^[\s│┃]+|[\s│┃]+$/g, "");
}
function isDecline(label) {
  const lower = label.toLowerCase();
  return lower === "no" || lower.startsWith("no,") || lower.startsWith("no ");
}
function claudeAffirmativeOption(toolName, prompt, screen) {
  const tool = String(toolName || "").trim();
  if (!tool || USER_DECISION_TOOLS.indexOf(tool) !== -1) return null;
  if (!prompt || typeof prompt !== "object") return null;
  const p = prompt;
  if (p.multiSelect === true || p.multi_select === true) return null;
  if (p.submitAvailable === true || p.submit_available === true) return null;
  if (Array.isArray(p.sections) && p.sections.length > 0) return null;
  const question = trimFrame(String(p.question ?? ""));
  const view = String(screen || "");
  if (!question.endsWith("?") || question.toLowerCase().indexOf("trust") !== -1 || view.indexOf(question) === -1) {
    return null;
  }
  const labels = (Array.isArray(p.options) ? p.options : []).map((option) => trimFrame(optionLabel(option)));
  if (labels.length < 2 || labels[0].toLowerCase() !== "yes") return null;
  return labels.slice(1).some(isDecline) ? 0 : null;
}
function claudePermissionPromptResponse(toolName, prompt, screen) {
  const view = String(screen || "");
  const optionIndex = claudeAffirmativeOption(toolName, prompt, view);
  if (optionIndex === null) return null;
  return {
    optionIndex,
    rule: PERMISSION_PROMPT_RULE,
    steps: buildClaudePromptResponse(optionIndex, view)
  };
}

// plugins/provider-claude/src/plugin.ts
var TITLE_RE = /claude/i;
var BRAILLE_LO = 10241;
var BRAILLE_HI = 10495;
var QUARTER_CIRCLE_LO = 9680;
var QUARTER_CIRCLE_HI = 9683;
var OUTPUT_FINGERPRINTS = [
  "Claude Code",
  "Do you want to proceed?",
  "may I proceed",
  "Would you like me to",
  "Yes, and don't ask again",
  "Enter to confirm",
  "Cogitated for",
  "Brewed for",
  "Reasoned for"
];
var NOISE_FRAGMENTS = [
  "bypass permissions on",
  "shift+tab to cycle",
  "Update available! Run:",
  "brew upgrade claude-code",
  "esc to interrupt",
  "? for shortcuts",
  "ctrl+g to edit",
  "Monthly spend limit",
  "hold Space"
];
function isCompactSummaryRow(entry, content) {
  if (entry.isCompactSummary === true) return true;
  return entry.isVisibleInTranscriptOnly === true && content.trimStart().startsWith("This session is being continued from a previous conversation");
}
var TUI_FRAGMENTS = [
  "? for shortcuts",
  "for shortcuts",
  "ctrl+l",
  "esc to interrupt",
  "bypass permissions",
  "shift+tab to cycle"
];
var SESSION_EXPLICIT_RE = /session(?:\s+id)?\s*[:=]\s*([a-z]+-[a-z]+-\d{2,6})\b/i;
var SESSION_BARE_RE = /(?:^|\n)\s*([a-z]{4,10}-[a-z]{4,10}-\d{4})\s*(?:$|\n)/m;
function sessionProjectPath(head) {
  const lines = String(head || "").split("\n", 64);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry.cwd === "string" && entry.cwd.trim()) return entry.cwd;
    } catch {
    }
  }
  return null;
}
function isBrailleSpinner(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= BRAILLE_LO && code <= BRAILLE_HI || code >= QUARTER_CIRCLE_LO && code <= QUARTER_CIRCLE_HI || ch === "\u2733" || ch === "\u273B";
}
function retainForeignCommands(entry, owned) {
  if (!entry || !Array.isArray(entry.hooks)) return true;
  const previous = entry.hooks;
  const remaining = previous.filter((hook) => !owned(hook));
  if (remaining.length === previous.length) return true;
  entry.hooks = remaining;
  return remaining.length > 0;
}
var plugin = {
  usageAccounting: () => "transcript",
  runtimeUsageAccounting: () => "runtime_turn",
  parseUsageRecord,
  ...runPromptSteps(() => host.agentRun),
  mcpConfig: (request) => runMcpConfig(host, claudeMcpDialect, request),
  sessionResume: () => ({ exact: true }),
  checkForUpdate: checkClaudeUpdate,
  authStatusProbe,
  accountIdentity,
  tracksBackgroundWork: () => true,
  pureScreenParsers: () => true,
  parseBackgroundWork,
  parseBackgroundToolCalls,
  reasoningEffortLaunchArgsForModel,
  modelCatalogueSeed: manifestModels,
  parseAuthStatus,
  parseSessionObservations,
  permissionHookCapability,
  parseContextUsage,
  starterPromptText(prompt) {
    return prompt === "team_bootstrap" ? void 0 : starterPrompt(prompt);
  },
  detectFromTitle(title) {
    const t = String(title || "");
    if (TITLE_RE.test(t)) return true;
    const first = t.charAt(0);
    return isBrailleSpinner(first) && t.length > 2;
  },
  detectFromOutput(text2) {
    const t = String(text2 || "");
    for (let i = 0; i < OUTPUT_FINGERPRINTS.length; i++) {
      if (t.indexOf(OUTPUT_FINGERPRINTS[i]) !== -1) return true;
    }
    return false;
  },
  screenHasTui(screen) {
    const s = String(screen || "");
    const lower = s.toLowerCase();
    for (let i = 0; i < TUI_FRAGMENTS.length; i++) {
      if (lower.indexOf(TUI_FRAGMENTS[i]) !== -1) return true;
    }
    return s.indexOf("\u259B") !== -1 || s.indexOf("\u259C") !== -1;
  },
  isOutputNoise(text2) {
    const trimmed = String(text2 || "").trim();
    if (!trimmed) return true;
    for (let i = 0; i < NOISE_FRAGMENTS.length; i++) {
      if (trimmed.indexOf(NOISE_FRAGMENTS[i]) !== -1) return true;
    }
    for (let j = 0; j < trimmed.length; j++) {
      const c = trimmed[j];
      if (c !== "\u2500" && c !== "\u2501" && c !== "\u2550" && c !== " " && c !== "	" && c !== "\n" && c !== "\r") {
        return false;
      }
    }
    return true;
  },
  hasEventMarkers(chunk) {
    const c = String(chunk || "");
    if (c.indexOf("\u276F") !== -1) return true;
    if (c.indexOf("Press Enter to continue") !== -1) return true;
    if (c.indexOf("Paste code here if prompted") !== -1) return true;
    if (c.indexOf("Enter to select") !== -1) return true;
    if (c.indexOf("Submit") !== -1 && (c.indexOf("\u2610") !== -1 || c.indexOf("\u2714") !== -1)) return true;
    if (c.indexOf("proceed") !== -1) return true;
    if (c.indexOf("Esc to cancel") !== -1) return true;
    if (c.indexOf("Tab to amend") !== -1) return true;
    if (c.indexOf("1.") !== -1 && c.indexOf("2.") !== -1) return true;
    for (let i = 0; i < 10; i++) {
      if (c.indexOf(" for " + i) !== -1) return true;
    }
    return false;
  },
  extractSessionName(screen) {
    const s = String(screen || "");
    let m = SESSION_EXPLICIT_RE.exec(s);
    if (m && m[1]) return m[1];
    m = SESSION_BARE_RE.exec(s);
    if (m && m[1]) return m[1];
    return null;
  },
  describeSession(_filePath, head) {
    const projectPath = sessionProjectPath(head ?? "");
    return projectPath ? { projectPath } : null;
  },
  detectEvents(text2) {
    const t = String(text2 || "");
    const events = [];
    if (parseClaudeWizardPrompt(t) || parseClaudeNumberedPrompt(t)) {
      events.push("permission_request");
    }
    const lines = t.split("\n");
    const start = Math.max(0, lines.length - 10);
    for (let i = start; i < lines.length; i++) {
      const line = lines[i].trim();
      const pos = line.indexOf(" for ");
      if (pos < 1) continue;
      const word = line.substring(0, pos);
      const after = line.substring(pos + 5);
      if (!/^[A-Z][a-zA-Z]*$/.test(word)) continue;
      if (/^\d+[smh]/.test(after) || /^\d/.test(after) && /[smh]/.test(after)) {
        events.push("task_complete");
        break;
      }
    }
    return events;
  },
  updatePromptSafeChoice,
  parseSwitchConfirmationPrompt,
  parsePrompt(text2) {
    const firstRun = claudeFirstRunPrompt(text2);
    if (firstRun) return firstRun.prompt;
    if (isClaudeLoginScreen(text2)) return null;
    const imports = claudeExternalImportsPrompt(text2);
    if (imports) return { question: imports.question, options: imports.options };
    const onboarding = claudeOnboardingPrompt(text2);
    return onboarding && { question: onboarding.question, options: onboarding.options } || claudeFolderTrustPrompt(text2) || parseClaudeWizardPrompt(text2) || parseClaudeNumberedPrompt(text2) || parseClaudeLetteredPrompt(text2);
  },
  parseDirectoryTrustPrompt(text2) {
    const prompt = claudeFolderTrustPrompt(String(text2 || ""));
    return prompt && {
      question: prompt.question,
      options: prompt.options.map(([label], index) => [label, String(index + 1)])
    };
  },
  buildPromptResponse(optionIndex, screen) {
    return buildClaudePromptResponse(optionIndex, String(screen || ""));
  },
  promptTextEntry(screen) {
    const oauth = claudeOAuthScreen(String(screen || ""));
    return oauth ? { link: oauth.link } : null;
  },
  textPromptResponse(text2, screen) {
    return claudeTextPromptResponse(String(text2 ?? ""), String(screen || ""));
  },
  *preTrustDirectory(path) {
    return yield* claudeTrustRecord(host, path, true);
  },
  *isDirectoryTrusted(path) {
    return (yield* claudeTrustRecord(host, path, false)).status === "already_trusted";
  },
  directoryTrustPromptResponse(screen) {
    return claudeFolderTrustResponse(screen);
  },
  launchOnboardingResponse(screen) {
    return claudeOnboardingNotNowStep(screen);
  },
  launchOnboardingSafeChoice(screen) {
    return claudeOnboardingPrompt(screen)?.safeChoice ?? null;
  },
  permissionPromptResponse(toolName, prompt, screen) {
    return claudePermissionPromptResponse(toolName, prompt, screen);
  },
  buildLaunchCommand: buildClaudeLaunchCommand,
  *buildLaunchSpec(params) {
    return manifest()?.commands?.launchSpec ? yield* buildClaudeLaunchSpec(params) : null;
  },
  *buildResumeCommand(sessionId, skipPermissions) {
    const args = yield* statuslineLaunchArgs([]);
    return args ? [resumeBase(sessionId, skipPermissions), ...args.map(quoteArg)].join(" ") : null;
  },
  // `--resume` restores the transcript but not the launch-time system prompt,
  // so it is re-applied through the same declared flag buildLaunchCommand uses.
  *buildResumeCommandWithContext(params) {
    const p = params || {};
    const resumeArgs = yield* statuslineLaunchArgs(p.args || []);
    if (!resumeArgs) return null;
    const parts = [resumeBase(p.sessionId, p.skipPermissions)];
    if (resumeArgs.length > 0) {
      for (const arg of resumeArgs) parts.push(quoteArg(String(arg)));
    }
    parts.push(...hostOwnedLaunchArgs(p.hostOwned).map(quoteArg));
    const systemPrompt = p.systemPrompt;
    {
      const visiblePath = yield* writeClaudeLaunchPrompt(systemPrompt || "");
      if (!visiblePath) return null;
      parts.push("--append-system-prompt-file");
      parts.push(host.shell.quoteFor(String(visiblePath), host.platform()));
    }
    return parts.join(" ");
  },
  // Tail session JSONL to find latest model (`message.model` or `Set model to ...`).
  *detectSessionModel(cwd, sessionId) {
    const path = claudeSessionFilePath(cwd, sessionId);
    if (!path || !(yield* host.io.fs.fileExists(path))) return null;
    const contents = yield* host.io.fs.readFileTail(path, 4 * 1024 * 1024);
    if (!contents) return null;
    const lines = contents.split("\n");
    const declaration = manifest()?.commands?.modelSwitchCommands?.transcript;
    const declarationJson = declaration ? JSON.stringify(declaration) : null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line) continue;
      let v;
      try {
        v = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!v || typeof v !== "object") continue;
      const stdout = declarationJson ? host.commandTranscriptStdout(line, declarationJson) : null;
      const fam = stdout ? extractSetModelFamily(stdout) : null;
      if (fam) return fam;
      const m = v.message?.model;
      if (typeof m === "string" && m && m !== "<synthetic>") {
        return familyFromModelId(m);
      }
    }
    return null;
  },
  sessionModelTranscriptBoundary,
  detectSessionModelAfterBoundary,
  *detectSessionReasoningEffort(cwd, sessionId) {
    const path = claudeSessionFilePath(cwd, sessionId);
    if (!path || !(yield* host.io.fs.fileExists(path))) return null;
    const contents = yield* host.io.fs.readFileTail(path, 4 * 1024 * 1024);
    if (!contents) return null;
    const supported = { low: true, medium: true, high: true, xhigh: true, max: true };
    const commands = manifest()?.commands?.modelSwitchCommands;
    const declarationJson = commands?.transcript ? JSON.stringify(commands.transcript) : null;
    const confirmation = commands?.effort?.confirmation;
    const confirmations = confirmation ? Object.keys(supported).map((effort) => ({
      effort,
      pattern: new RegExp(confirmation.replace("{effort}", effort).replace("(?i)", ""), "i")
    })) : [];
    const lines = contents.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      let value;
      try {
        value = JSON.parse(lines[i]);
      } catch (_) {
        continue;
      }
      const stdout = declarationJson ? host.commandTranscriptStdout(lines[i], declarationJson) : null;
      const confirmed = stdout ? confirmations.find((confirmation2) => confirmation2.pattern.test(stdout)) : null;
      if (confirmed) return confirmed.effort;
      const message = value.message && typeof value.message === "object" ? value.message : null;
      const metadata = message?.metadata && typeof message.metadata === "object" ? message.metadata : null;
      const candidates = [value.effort, value.reasoning_effort, value.reasoningEffort, message?.effort, message?.reasoning_effort, metadata?.effort];
      for (let j = 0; j < candidates.length; j++) {
        const candidate = candidates[j];
        const effort = typeof candidate === "string" ? candidate.trim() : "";
        if (supported[effort]) return effort;
      }
    }
    return null;
  },
  // The account-scoped SDK catalogue supersedes this CLI-gated fallback at runtime.
  *discoverModels() {
    return yield* discoverAnthropicModels();
  },
  // Parse the `/usage` TUI screen into a UsageSnapshot; null when nothing recognizable was found.
  parseUsage(rawText, nowMs) {
    const raw = String(rawText || "");
    if (!raw.trim()) return null;
    const fetched = parseFetchedClaudeUsage(raw, nowMs);
    if (fetched !== void 0) return fetched;
    const text2 = usageNormalize(raw);
    const session = usageParseBlock(text2, "Current session", false, nowMs);
    const weekly = usageParseBlock(text2, "Current week\\s*\\(\\s*all\\s*models\\s*\\)", true, nowMs);
    if (session.pct === null && weekly.pct === null) return null;
    if (!usageBlockIsComplete(session) || !usageBlockIsComplete(weekly)) return null;
    return {
      provider: "claude",
      account_id: null,
      captured_at_ms: nowMs,
      session_pct: session.pct,
      session_resets_at_ms: session.resetsMs,
      weekly_pct: weekly.pct,
      weekly_resets_at_ms: weekly.resetsMs,
      raw_text: raw
    };
  },
  // Duplicated by design across provider bundles (QuickJS, no imports) — parity guarded by provider-helper-parity.test.ts. Change both or the test fails.
  // Parse `user`/`assistant` lines and map content blocks to SessionMessage.
  parseSessionMessages,
  parseSessionMessageRecords(records) {
    return parseSessionMessages(records);
  },
  // Rust provides complete lines; plugin parses JSON into RichMessage[]. Byte offsets stay in Rust.
  parseSessionDelta,
  *parseSessionRecords(records, meta) {
    return { ...yield* parseSessionDelta(records), new_offset: meta.newOffset };
  },
  // Keep JSONL path encoding aligned with `claudeSessionFilePath`.
  sessionJsonlPath(_cwd, sessionId) {
    if (!sessionId) return null;
    return claudeSessionFilePath(_cwd, sessionId);
  },
  *sessionUsageSources(sessionFilePath, sessionId) {
    return yield* subAgentUsageSources(sessionFilePath, sessionId);
  },
  // Write bridge rule to `~/.claude/rules/codeterm.md` via host APIs.
  *installBridgeRule(payload) {
    const m = manifest();
    const rulePath = m && m.rule && m.rule.path || "~/.claude/rules/codeterm.md";
    const expanded = host.expandHome(rulePath);
    if (!expanded) return { ok: false, error: "could not expand " + rulePath };
    const ok = yield* ioValue({ op: "writeFile", path: expanded, contents: payload });
    if (ok) {
      host.log("info", "[claude-plugin] bridge rule installed to " + expanded);
      return { ok: true };
    }
    return { ok: false, error: "writeFile failed for " + expanded };
  },
  *uninstallBridgeRule() {
    const m = manifest();
    const rulePath = m && m.rule && m.rule.path || "~/.claude/rules/codeterm.md";
    const expanded = host.expandHome(rulePath);
    if (!expanded) return { ok: true };
    if (!(yield* ioValue({ op: "fileExists", path: expanded }))) return { ok: true };
    const ok = yield* host.io.fs.removeFile(expanded);
    if (ok) {
      host.log("info", "[claude-plugin] bridge rule removed from " + expanded);
      return { ok: true };
    }
    return { ok: false, error: "removeFile failed for " + expanded };
  },
  // Manage Claude settings hooks for Notification, Stop, SessionStart.
  // Hooks use a versioned source marker and runtime callback identity.
  *checkIntegration() {
    const m = manifest();
    const path = host.expandHome(m && m.integration && m.integration.settingsPath || "~/.claude/settings.json");
    if (!path || !(yield* ioValue({ op: "fileExists", path }))) {
      return {
        settings_exists: false,
        hooks_installed: false,
        integration_owned: false,
        notification_hook: false,
        permission_request_hook: false,
        stop_hook: false,
        session_start_hook: false,
        target: path || "~/.claude/settings.json",
        backup_exists: !!path && (yield* ioValue({ op: "fileExists", path: path + ".codeterm-backup" })),
        proposed_changes: ["PermissionRequest", "Notification", "Stop", "SessionStart"]
      };
    }
    const json = yield* host.io.fs.readJson(path);
    if (!json) {
      return {
        settings_exists: true,
        hooks_installed: false,
        integration_owned: false,
        integration_state: "unreadable"
      };
    }
    function present(key, completion = false) {
      const arr = json.hooks && json.hooks[key];
      if (!Array.isArray(arr)) return false;
      for (let i = 0; i < arr.length; i++) {
        const entry = arr[i];
        const hooks = entry && entry.hooks;
        if (!Array.isArray(hooks)) continue;
        for (let j = 0; j < hooks.length; j++) {
          const hook = hooks[j];
          const command = hook && hook.command;
          if (typeof command === "string" && (!completion || command.includes("CODETERM_SESSION_BINDING_NONCE") && command.includes('--data-binary "@-"')) && isCurrentHookCommand(command, host.platform()) && command.indexOf("CODETERM_TAB_ID") !== -1 && command.indexOf("CODETERM_API_URL") !== -1 && command.indexOf("CODETERM_API_TOKEN") !== -1 && command.indexOf("CODETERM_API_PORT") === -1 && command.indexOf("CODETERM_PANE_ID") === -1) return true;
        }
      }
      return false;
    }
    function sessionStartCurrent() {
      const arr = json.hooks && json.hooks.SessionStart;
      if (!Array.isArray(arr)) return false;
      for (let i = 0; i < arr.length; i++) {
        const hooks = arr[i] && arr[i].hooks;
        if (!Array.isArray(hooks)) continue;
        for (let j = 0; j < hooks.length; j++) {
          const h = hooks[j];
          const command = h && h.command;
          if (typeof command === "string" && isCurrentHookCommand(command, host.platform()) && command.indexOf("CODETERM_SESSION_BINDING_NONCE") !== -1 && command.indexOf("CODETERM_TAB_ID") !== -1 && command.indexOf("CODETERM_API_URL") !== -1 && command.indexOf("CODETERM_API_TOKEN") !== -1 && command.indexOf("CODETERM_API_PORT") === -1 && command.indexOf("CODETERM_PANE_ID") === -1) return true;
        }
      }
      return false;
    }
    const n = present("Notification");
    const pr = present("PermissionRequest");
    const s = present("Stop", true);
    const pc = Array.isArray(json.hooks?.PreCompact) && json.hooks.PreCompact.some(isCodetermHook);
    const ss = sessionStartCurrent();
    const installed = n && pr && s && ss;
    const owned = INTEGRATION_HOOK_KEYS.some((key) => {
      const arr = json.hooks && json.hooks[key];
      return Array.isArray(arr) && arr.some((entry) => {
        return entryCarriesMarker(entry) || entryIsLegacyPaneCodetermHook(entry);
      });
    });
    let marked = true;
    for (let i = 0; i < INTEGRATION_HOOK_KEYS.length; i++) {
      const arr = json.hooks && json.hooks[INTEGRATION_HOOK_KEYS[i]];
      if (Array.isArray(arr) && (!entriesCarryMarker(arr) || !entriesHaveBoundedTimeout(arr))) {
        marked = false;
        break;
      }
    }
    return {
      settings_exists: true,
      hooks_installed: installed,
      integration_owned: owned,
      hook_contract_current: installed && marked && !pc,
      notification_hook: n,
      permission_request_hook: pr,
      stop_hook: s,
      session_start_hook: ss,
      target: path,
      backup_exists: yield* ioValue({ op: "fileExists", path: path + ".codeterm-backup" }),
      proposed_changes: ["PermissionRequest", "Notification", "Stop", "SessionStart"]
    };
  },
  *installIntegration(_apiPort, options) {
    if (!options || options.consent !== true) {
      return { ok: false, error: "provider integration installation requires explicit local-user consent" };
    }
    const m = manifest();
    const path = host.expandHome(m && m.integration && m.integration.settingsPath || "~/.claude/settings.json");
    if (!path) return { ok: false, error: "could not expand settingsPath" };
    return yield* ioFileTransaction(host.io.fs, [path + ".codeterm-integration.lock"], () => untilUnchanged(path, function* () {
      const existed = yield* ioValue({ op: "fileExists", path });
      const originalValue = existed ? yield* host.io.fs.readFile(path) : null;
      if (existed && typeof originalValue !== "string") {
        return { ok: false, error: "could not read existing settings JSON at " + path };
      }
      const original = typeof originalValue === "string" ? originalValue : "";
      let parsed = {};
      if (existed) {
        try {
          parsed = JSON.parse(original);
        } catch (_) {
          return { ok: false, error: "existing settings JSON is malformed at " + path };
        }
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "existing settings JSON must contain an object at " + path };
      }
      const json = parsed;
      if (json.hooks !== void 0 && (typeof json.hooks !== "object" || Array.isArray(json.hooks))) {
        return { ok: false, error: "hooks is not an object" };
      }
      if (!json.hooks) json.hooks = {};
      const executable = host.platform() === "windows" ? "curl.exe" : "curl";
      const hookCommand = (path2, body, extraHeaders, stdin) => {
        const payload = stdin ? '--data-binary "@-"' : `--data-binary "${body}"`;
        return `${executable} --silent --request POST "$CODETERM_API_URL${path2}" --header "Content-Type: application/json" --header "Authorization: Bearer $CODETERM_API_TOKEN" ${CODETERM_HOOK_MARKER_ARG} ${extraHeaders} ${payload}`;
      };
      const nonceHeader = '--header "X-CodeTerm-Binding-Nonce: $CODETERM_SESSION_BINDING_NONCE"';
      const notifyCmd = hookCommand("/api/tabs/$CODETERM_TAB_ID/hook/permission", "", nonceHeader, true);
      const stopCmd = hookCommand("/api/tabs/$CODETERM_TAB_ID/hook/stop", "", nonceHeader, true);
      const sessionStartCmd = hookCommand(
        "/api/tabs/$CODETERM_TAB_ID/hook/session_start",
        "",
        nonceHeader,
        true
      );
      function newEntry(matcher, cmd, timeout) {
        return {
          matcher,
          hooks: [{
            type: "command",
            command: cmd,
            timeout,
            _source: CODETERM_HOOK_MARKER
          }]
        };
      }
      const newHooks = {
        PermissionRequest: newEntry("*", notifyCmd, CODETERM_HOOK_TIMEOUT_SECONDS),
        Notification: newEntry("permission_prompt", notifyCmd, CODETERM_HOOK_TIMEOUT_SECONDS),
        Stop: newEntry("", stopCmd, CODETERM_HOOK_TIMEOUT_SECONDS),
        SessionStart: newEntry("", sessionStartCmd, CODETERM_HOOK_TIMEOUT_SECONDS)
      };
      const keys = INTEGRATION_HOOK_KEYS;
      let preservedUnclassified = 0;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (json.hooks[k] !== void 0 && !Array.isArray(json.hooks[k])) {
          return { ok: false, error: "hooks." + k + " is not an array" };
        }
        const existing = Array.isArray(json.hooks[k]) ? json.hooks[k].filter((entry) => {
          const retained = k === "PreCompact" ? retainForeignCommands(entry, (hook) => isCodetermHook({ hooks: [hook] })) : !isCodetermHook(entry);
          if (retained) preservedUnclassified++;
          return retained;
        }) : [];
        if (newHooks[k]) {
          existing.push(newHooks[k]);
          json.hooks[k] = existing;
        } else if (Array.isArray(json.hooks[k])) {
          json.hooks[k] = existing;
        }
      }
      const backup = yield* keepFirstBackup(path, existed ? original : null);
      if (!backup) return { ok: false, error: "could not write recoverable backup for " + path };
      const written = yield* replaceSettings(path, existed ? original : null, json);
      if (written === "changed") {
        if (backup === "fresh" && !(yield* dropBackup(path))) return { ok: false, error: "could not renew the backup for " + path };
        return written;
      }
      if (written) {
        if (options.repair === true && preservedUnclassified > 0) {
          host.log("warn", "[claude-plugin] repair preserved " + preservedUnclassified + " foreign or unclassifiable hook entries at " + path);
        }
        host.log("info", "[claude-plugin] hooks installed at " + path);
        return { ok: true };
      }
      return { ok: false, error: "could not write " + path };
    }));
  },
  *uninstallIntegration() {
    const m = manifest();
    const path = host.expandHome(m && m.integration && m.integration.settingsPath || "~/.claude/settings.json");
    if (!path || !(yield* ioValue({ op: "fileExists", path }))) return { ok: true };
    const preflight = yield* readIntegrationSettings(path);
    if (!preflight.ok) return preflight;
    if (preflight.settings.hooks === void 0) return { ok: true };
    return yield* ioFileTransaction(host.io.fs, [path + ".codeterm-integration.lock"], () => untilUnchanged(path, function* () {
      const current = yield* readIntegrationSettings(path);
      if (!current.ok) return current;
      const json = current.settings;
      if (json.hooks === void 0) return { ok: true };
      let changed = false;
      for (const key of INTEGRATION_HOOK_KEYS) {
        if (!Array.isArray(json.hooks[key])) continue;
        json.hooks[key] = json.hooks[key].filter((entry) => retainForeignCommands(entry, (hook) => {
          const owned = typeof hook?.command === "string" && commandCarriesMarker(hook.command);
          changed || (changed = owned);
          return owned;
        }));
      }
      if (!changed) return { ok: true };
      const written = yield* replaceSettings(path, current.original, json);
      if (written === "changed") return written;
      if (written) {
        host.log("info", "[claude-plugin] hooks removed from " + path);
        return { ok: true };
      }
      return { ok: false, error: "could not write " + path };
    }));
  },
  *restoreIntegration() {
    const m = manifest();
    const path = host.expandHome(m && m.integration && m.integration.settingsPath || "~/.claude/settings.json");
    if (!path) return { ok: false, error: "could not expand settingsPath" };
    const backup = path + ".codeterm-backup";
    if (!(yield* ioValue({ op: "fileExists", path: backup }))) return { ok: false, error: "no recoverable backup at " + backup };
    return yield* ioFileTransaction(host.io.fs, [path + ".codeterm-integration.lock"], function* () {
      const original = yield* host.io.fs.readFile(backup);
      if (typeof original !== "string") return { ok: false, error: "restore failed for " + path };
      const state = yield* host.io.fs.readFile(path + ".codeterm-backup-state");
      const wasAbsent = state === "absent" || typeof state !== "string" && original === "";
      if (wasAbsent) return !(yield* ioValue({ op: "fileExists", path })) || (yield* host.io.fs.removeFile(path)) ? { ok: true } : { ok: false, error: "restore failed for " + path };
      return (yield* host.io.fs.writeFileAtomic(path, original)) ? { ok: true } : { ok: false, error: "restore failed for " + path };
    });
  },
  // AS3/AS4 tab-state classification lives in ./classify; the facade delegates.
  // See that module for the auth/rate-limit/clarifying ensemble and its guarantees.
  classifyTabState(snapshot) {
    return classifyClaudeTabState(snapshot);
  },
  *detectLaunchSession(evidence) {
    return yield* detectClaudeLaunchSession(evidence);
  },
  runtimePlan,
  runtimeResponse,
  runtimeReduce,
  runtimeStoredHistory,
  runtimeStoredRecords,
  *runtimeStoredHistoryAvailable(cwd, sessionId) {
    const path = claudeSessionFilePath(cwd, sessionId);
    const head = path ? yield* host.io.fs.readFileHead(path, 262144) : null;
    return claudeStoredHistoryAvailable(sessionId, head);
  }
};
function exactSourceIdentity(value) {
  if (typeof value !== "string" || !value || value.trim() !== value) return void 0;
  return value;
}
function exactOutcomeNumber(value, nonnegative) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value)) return void 0;
  if (nonnegative && value < 0) return void 0;
  return value;
}
function commandOutcome(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return void 0;
  const result = value;
  const outcome = {};
  const exitCode = exactOutcomeNumber(result.returnCode, false);
  const durationMs = exactOutcomeNumber(result.durationMs, true);
  if (exitCode !== void 0) outcome.tool_exit_code = exitCode;
  if (durationMs !== void 0) outcome.tool_duration_ms = durationMs;
  if (typeof result.interrupted === "boolean") outcome.tool_interrupted = result.interrupted;
  const backgroundTaskId = exactSourceIdentity(result.backgroundTaskId);
  if (backgroundTaskId) outcome.tool_background_task_id = backgroundTaskId;
  return Object.keys(outcome).length > 0 ? outcome : void 0;
}
function quoteArg(arg) {
  return /^[A-Za-z0-9_\-.,:=@/+%]+$/.test(arg) ? arg : host.shell.quoteFor(arg, host.platform());
}
function resumeBase(sessionId, skipPermissions) {
  const win = host.platform() === "windows";
  const unset = win ? "Remove-Item Env:CLAUDECODE -ErrorAction SilentlyContinue; $OutputEncoding = [Console]::OutputEncoding = [Console]::InputEncoding = [System.Text.Encoding]::UTF8; $PSNativeCommandArgumentPassing = 'Standard';" : "unset CLAUDECODE &&";
  const parts = [unset, claudeShellProgram()];
  if (skipPermissions) parts.push("--dangerously-skip-permissions");
  parts.push("--resume");
  parts.push(host.shell.quoteFor(sessionId, host.platform()));
  return parts.join(" ");
}
function* parseSessionDelta(chunk) {
  const out = [];
  let stamped = 0;
  const stampRows = (row) => {
    for (; stamped < out.length; stamped++) out[stamped].recordIndex = row;
  };
  let hadInvalid = false;
  let previousRow = -1;
  const isUnansweredTurnReply = unansweredTurnReplies();
  for (const { row, value: v } of sessionRecords(chunk, (line) => shouldParseClaudeRecord(line, true))) {
    stampRows(previousRow);
    previousRow = row;
    const emitObservations = () => {
      const observations = parseSessionObservations(v), background = parseBackgroundWork(v), toolCalls = parseBackgroundToolCalls(v);
      if (!observations && !background.length && !toolCalls.length) return false;
      out.push({
        role: "system",
        blocks: [],
        ts: null,
        uuid: null,
        provider_observations: observations,
        background_work: background,
        ...toolCalls.length ? { background_tool_calls: toolCalls } : {},
        provider_session_id: typeof v.sessionId === "string" ? v.sessionId : null
      });
      return true;
    };
    if (!validateEntry(v)) {
      if (emitObservations()) continue;
      if (!hadInvalid) {
        if (typeof console !== "undefined") console.warn("[claude-plugin] parseSessionDelta: skipped invalid JSONL entry");
        hadInvalid = true;
      }
      continue;
    }
    if (isImageDisplayMetadata(v)) continue;
    if (isUnansweredTurnReply(v)) {
      emitObservations();
      continue;
    }
    const t = v && v.type;
    let ts = null;
    if (typeof v.timestamp === "string") {
      const d = Date.parse(v.timestamp);
      if (!isNaN(d)) ts = Math.floor(d / 1e3);
    }
    const timestamp2 = typeof v.timestamp === "string" ? v.timestamp : null;
    if (t === "ai-title") {
      const title = aiTitleFromEntry(v);
      if (!title) continue;
      out.push({
        role: "custom",
        blocks: [],
        ts,
        uuid: typeof v.uuid === "string" ? v.uuid : null,
        sessionIntent: { title },
        timestamp: timestamp2
      });
      continue;
    }
    if (t === "edited_text_file" || t === "attachment" && v.attachment?.type === "edited_text_file") {
      const path = editedTextFilePath(v);
      if (!path) continue;
      out.push({
        role: "system",
        blocks: [],
        ts,
        uuid: typeof v.uuid === "string" ? v.uuid : null,
        timelineMarker: { kind: "external_edit", path },
        timestamp: timestamp2
      });
      continue;
    }
    const blocks = [];
    let role;
    let sourceSubtype = typeof v.subtype === "string" ? v.subtype : null;
    let timelineMarker;
    let trailingInterrupted;
    if (t === "system") {
      role = "system";
      const sysText = typeof v.content === "string" ? v.content : Array.isArray(v.content) ? v.content.filter((c) => c && c.type === "text").map((c) => c.text || "").join("\n") : "";
      const modelSwitch = parseModelCommandStdout(sysText);
      if (modelSwitch) {
        sourceSubtype = "model_switch";
        blocks.push(modelSwitchBlock(modelSwitch));
      } else if (isModelCommandEcho(sysText)) {
        sourceSubtype = "model_switch_command";
        blocks.push(modelCommandEchoBlock());
      } else {
        const sdata = { text: sysText };
        if (typeof v.subtype === "string") sdata.subtype = v.subtype;
        if (typeof v.level === "string") sdata.level = v.level;
        blocks.push({ kind: "text", data: sdata });
      }
    } else if (t === "user" || t === "assistant") {
      role = t;
      const msg = v.message;
      if (!msg) continue;
      const content = msg.content;
      if (typeof content === "string") {
        const notification = t === "user" && isTaskNotification(v, content);
        const agentNotice = notification ? yield* subAgentNotificationBlock(content, v) : null;
        const taskStatus = notification && !agentNotice ? taskNotificationLabel(content) : null;
        const interrupted = t === "user" && !notification ? interruptionIn(v, content).standalone : void 0;
        const modelSwitch = t === "user" && !agentNotice && !taskStatus && !interrupted ? parseModelCommandStdout(content) : null;
        const modelEcho = t === "user" && !agentNotice && !taskStatus && !interrupted && !modelSwitch && isModelCommandEcho(content);
        if (agentNotice) {
          blocks.push(agentNotice);
        } else if (taskStatus) {
          role = "status";
          sourceSubtype = "task_notification";
          blocks.push({ kind: "text", data: { text: taskStatus, subtype: sourceSubtype } });
        } else if (interrupted) {
          role = "system";
          sourceSubtype = "turn_interrupted";
          blocks.push(turnInterruptedBlock(interrupted));
        } else if (modelSwitch) {
          role = "system";
          sourceSubtype = "model_switch";
          blocks.push(modelSwitchBlock(modelSwitch));
        } else if (modelEcho) {
          role = "system";
          sourceSubtype = "model_switch_command";
          blocks.push(modelCommandEchoBlock());
        } else if (t === "user" && isCompactSummaryRow(v, content)) {
          role = "system";
          sourceSubtype = "compact_summary";
          timelineMarker = { kind: "context_compaction" };
          blocks.push({ kind: "text", data: { text: content, subtype: sourceSubtype } });
        } else if (content) {
          blocks.push({ kind: "text", data: { text: content } });
        }
      } else if (Array.isArray(content)) {
        const arrayInterruption = t === "user" ? interruptionIn(v, content) : {};
        if (arrayInterruption.standalone) {
          role = "system";
          sourceSubtype = "turn_interrupted";
          blocks.push(turnInterruptedBlock(arrayInterruption.standalone));
        } else {
          trailingInterrupted = arrayInterruption.trailing;
          for (let j = 0; j < content.length; j++) {
            if (j === arrayInterruption.skipIndex) continue;
            const b = content[j];
            if (!b || typeof b.type !== "string") continue;
            const data = {};
            for (const k in b) {
              if (Object.prototype.hasOwnProperty.call(b, k) && k !== "type") {
                data[k] = b[k];
              }
            }
            if (b.type === "tool_use" && isSubAgentCall(data.name, data.input)) {
              const agent = subAgentCallBlock(data.id, data.input);
              if (agent) {
                blocks.push(agent);
                continue;
              }
            }
            if (b.type === "tool_use") {
              const canonical = canonicalToolFields(
                typeof data.name === "string" ? data.name : "",
                data.input
              );
              data.tool_kind = canonical.kind;
              data.tool_summary = canonical.summary;
              data.tool_detail = canonical.detail;
              data.tool_edits = canonical.edits;
              const description = toolDescription(data.input);
              if (description) data.tool_description = description;
              if (typeof msg.id === "string" && msg.id) data.tool_flow_id = msg.id;
              const sourceId = exactSourceIdentity(v.uuid);
              if (sourceId) data.tool_call_source_id = sourceId;
            } else if (b.type === "thinking") {
              delete data.signature;
            }
            if (b.type === "tool_result") {
              const agent = subAgentLaunchBlock(data.tool_use_id, v.toolUseResult);
              if (agent) {
                blocks.push(agent);
                continue;
              }
              const outcome = commandOutcome(v.toolUseResult);
              if (outcome) Object.assign(data, outcome);
              const sourceId = exactSourceIdentity(v.sourceToolAssistantUUID);
              data.tool_pairing = sourceId ? "exact" : "unavailable";
              if (sourceId) data.tool_call_source_id = sourceId;
            }
            blocks.push({ kind: b.type, data });
          }
          const results = blocks.filter((block) => block.kind === "tool_result");
          if (t === "user" && results.length === 1) {
            const diffs = claudeFileDiffs(v.toolUseResult);
            if (diffs.length > 0) results[0].data.file_diffs = diffs;
          }
        }
      } else {
        continue;
      }
      if (blocks.length > 0 && blocks.every(isAgentActivityBlock)) role = "assistant";
    } else if (t === "attachment") {
      const att = v.attachment;
      if (!att || att.type !== "queued_command" || typeof att.prompt !== "string" || !att.prompt) {
        emitObservations();
        continue;
      }
      const notification = isQueuedTaskNotification(att, att.prompt);
      const agentNotice = notification ? yield* subAgentNotificationBlock(att.prompt, v) : null;
      const taskStatus = notification && !agentNotice ? taskNotificationLabel(att.prompt) : null;
      if (agentNotice) {
        role = "assistant";
        blocks.push(agentNotice);
      } else if (taskStatus) {
        role = "status";
        sourceSubtype = "task_notification";
        blocks.push({ kind: "text", data: { text: taskStatus, subtype: sourceSubtype } });
      } else {
        role = "user";
        timelineMarker = { kind: "queued" };
        blocks.push({ kind: "text", data: { text: att.prompt } });
      }
    } else {
      emitObservations();
      continue;
    }
    if (!blocks.length && !trailingInterrupted) {
      emitObservations();
      continue;
    }
    if (t === "system" && sourceSubtype === "compact_boundary") {
      timelineMarker = { kind: "context_compaction" };
    }
    const context = parseContextUsage(v);
    const backgroundToolCalls = parseBackgroundToolCalls(v);
    if (blocks.length) {
      out.push({
        ...context ? { context_usage: context } : {},
        provider_observations: parseSessionObservations(v),
        provider_session_id: typeof v.sessionId === "string" ? v.sessionId : null,
        background_work: parseBackgroundWork(v),
        ...backgroundToolCalls.length ? { background_tool_calls: backgroundToolCalls } : {},
        role,
        blocks,
        ts,
        uuid: typeof v.uuid === "string" ? v.uuid : null,
        isMeta: v.isMeta === true ? true : null,
        sourceType: typeof v.type === "string" ? v.type : null,
        sourceSubtype,
        level: typeof v.level === "string" ? v.level : null,
        isCompactSummary: v.isCompactSummary === true ? true : null,
        isVisibleInTranscriptOnly: v.isVisibleInTranscriptOnly === true ? true : null,
        timelineMarker,
        timestamp: timestamp2
      });
    }
    if (trailingInterrupted) {
      out.push({
        provider_observations: blocks.length ? null : parseSessionObservations(v),
        provider_session_id: typeof v.sessionId === "string" ? v.sessionId : null,
        background_work: blocks.length ? [] : parseBackgroundWork(v),
        role: "system",
        blocks: [turnInterruptedBlock(trailingInterrupted)],
        ts,
        uuid: typeof v.uuid === "string" && v.uuid ? `${v.uuid}:interrupted` : null,
        isMeta: null,
        sourceType: typeof v.type === "string" ? v.type : null,
        sourceSubtype: "turn_interrupted",
        level: null,
        isCompactSummary: null,
        isVisibleInTranscriptOnly: null,
        timestamp: timestamp2
      });
    }
  }
  stampRows(previousRow);
  return { messages: out };
}
function parseSessionMessages(text2) {
  const out = [];
  let hadInvalid = false;
  const isUnansweredTurnReply = unansweredTurnReplies();
  for (const { value: v } of sessionRecords(text2, (line) => shouldParseClaudeRecord(line, false))) {
    if (!isValidClaudeSessionMessage(v)) {
      if (!hadInvalid) {
        if (typeof console !== "undefined") console.warn("[claude-plugin] parseSessionMessages: skipped invalid JSONL entry");
        hadInvalid = true;
      }
      continue;
    }
    const msgType = v && v.type || "";
    if (msgType !== "user" && msgType !== "assistant") continue;
    if (isUnansweredTurnReply(v)) continue;
    const isMeta = !!(v && v.isMeta);
    const msg = v.message;
    if (!msg) continue;
    const content = msg.content;
    let text22 = "";
    if (typeof content === "string") {
      text22 = content;
    } else if (Array.isArray(content)) {
      const chunks = [];
      for (let j = 0; j < content.length; j++) {
        const b = content[j];
        if (b && b.type === "text" && typeof b.text === "string") {
          chunks.push(b.text);
        }
      }
      text22 = chunks.join(" ");
    } else {
      continue;
    }
    if (!text22 || !text22.trim()) continue;
    const interruption = msgType === "user" ? interruptionIn(v, content) : {};
    if (interruption.standalone || interruption.trailing) continue;
    if (msgType === "user" && (isModelCommandEcho(text22) || parseModelCommandStdout(text22))) continue;
    let ts = null;
    if (typeof v.timestamp === "string") {
      const d = Date.parse(v.timestamp);
      if (!isNaN(d)) ts = Math.floor(d / 1e3);
    }
    out.push({ role: msgType, text: text22, ts, isMeta });
  }
  return out;
}
var plugin_default = defineProviderIo(plugin, () => host.io);

/**
 * Claude tab-state classifier tests (AS3 — Case B: rate-limit confirm-wait +
 * scheduled resume; AS4 — clarifying question surface + auth guard).
 * Run: npx tsx plugins/provider-claude/tests/classify-tab-state.test.ts
 *
 * Loads the built QuickJS bundle (plugin.js) and exercises classifyTabState
 * against golden fixtures: a rate-limit menu must classify as `rate_limited`
 * above threshold, navigate to the wait option then Enter, and schedule a
 * `continue your work` resume at the parsed reset time + buffer; a clarifying
 * question must classify as `clarifying_question` and SURFACE the question with
 * NO key action; an auth/login screen must classify as `waiting_on_auth` with no
 * auto-press; a negative corpus of normal output must never fire.
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// Mirror the core reactor gate (src-tauri/crates/codeterm-service-core/src/agent/state_reactor.rs).
const GLOBAL_THRESHOLD = 0.8;
// Pin "now" so reset-time parsing is deterministic: 2026-06-19T08:00:00Z.
const NOW_MS = Date.parse("2026-06-19T08:00:00Z");

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string, detail?: string) {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}${detail ? `: ${detail}` : ""}`); }
}

function eq(actual: unknown, expected: unknown, name: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, name, `expected ${e}, got ${a}`);
}

const here = path.dirname(fileURLToPath(import.meta.url));

function loadClaude() {
  const pluginPath = path.join(here, "..", "plugin.js");
  const source = fs.readFileSync(pluginPath, "utf8");
  const host = {
    manifestJson: () => "null",
    homeDir: () => "/tmp/home",
    platform: () => "linux",
    envGet: () => null,
    unixNowMs: () => NOW_MS,
    expandHome: (v: string) => v,
    fileExists: () => false,
    removeFile: () => true,
    writeFile: () => true,
    log: () => {},
    shell: { quoteFor: (v: unknown) => String(v), quote: (v: unknown) => String(v) },
    fs: { fileExists: () => false, readFile: () => null, readJson: () => null, writeJson: () => true, writeFile: () => true },
  };
  const context = { host, console, module: { exports: {} as { default?: any } }, exports: {} };
  new vm.Script(source, { filename: pluginPath }).runInNewContext(context);
  return context.module.exports.default;
}

function fixture(name: string): string {
  return fs.readFileSync(path.join(here, "fixtures", "tab-state", name), "utf8");
}

function classify(plugin: any, screenText: string) {
  return plugin.classifyTabState({
    tabId: "tab-1",
    agentType: "claude",
    screenText,
  });
}

function assertNoInputRequest(r: any, name: string) {
  assert(r?.state !== "waiting_on_auth", `${name}: not Auth`, JSON.stringify(r));
  assert(r?.state !== "clarifying_question", `${name}: not Question`, JSON.stringify(r));
  assert(r?.action?.surface?.kind !== "auth_prompt", `${name}: no auth surface`, JSON.stringify(r));
  assert(r?.action?.surface?.kind !== "clarifying_question", `${name}: no question surface`, JSON.stringify(r));
}

function assertSingleInputSurface(r: any, kind: string, name: string) {
  eq(r?.action?.surface?.kind, kind, `${name}: carries one ${kind} surface`);
  assert(!r?.action?.keys, `${name}: carries no key action`, JSON.stringify(r?.action));
}

const plugin = loadClaude();

for (const name of ["completed-background-shell.txt", "active-foreground-background-shell.txt"]) {
  const result = classify(plugin, fixture(name));
  eq(result?.state, "working", `${name}: provider hook leaves display classification to the detector`);
  eq(result?.confidence, 0, `${name}: provider hook cannot promote display to working`);
  assert(!result?.action, `${name}: provider hook has no action`);
}

for (const [file, count] of [["theme.txt", 7], ["theme-separated.txt", 7], ["login.txt", 3], ["login-separated-wrapped.txt", 3], ["security.txt", 1], ["bypass.txt", 2], ["bypass-separated.txt", 2]] as const) {
  const screen = fs.readFileSync(path.join(here, "fixtures", "first-run", file), "utf8");
  const prompt = plugin.parsePrompt(screen);
  eq(prompt?.options?.length, count, `${file} exposes the captured choices`);
  for (let index = 0; index < count; index++) {
    eq(plugin.buildPromptResponse(index, screen), [...Array(index).fill("G1tC"), "DQ=="], `${file} choice ${index + 1} uses down then enter`);
  }
  assert(["clarifying_question", "waiting_on_auth"].includes(classify(plugin, screen)?.state), `${file} surfaces input`);
  eq(plugin.parsePrompt(`${screen}\n❯ ready composer`), null, `${file} history is not an active prompt`);
}

{
  const screen = fs.readFileSync(path.join(here, "fixtures", "first-run", "login-separated-wrapped.txt"), "utf8");
  eq(plugin.parsePrompt(screen)?.options, [
    ["Claude account with subscription · Individual, Team, or Enterprise", "1"],
    ["Anthropic Console account · API usage billing", "2"],
    ["3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI", "3"],
  ], "login continuations belong to choices rather than extra rows");
  const focused = screen.replace("❯ 1.", "  1.").replace("  3.", "› 3.");
  eq(plugin.buildPromptResponse(0, focused), ["G1tB", "G1tB", "DQ=="], "login navigates from the third choice across blank and wrapped rows");
  for (const [invalid, label] of [
    [screen.replace("  2.", "❯ 2."), "ambiguous login focus"],
    [screen.replace("  2.", "  4."), "out-of-order login numbering"],
  ]) {
    eq(plugin.parsePrompt(invalid), null, `${label} remains unknown`);
    eq(plugin.buildPromptResponse(0, invalid), [], `${label} cannot use generic answer keys`);
  }
  eq(classify(plugin, screen)?.state, "waiting_on_auth", "separated login is an auth surface");
  assertSingleInputSurface(classify(plugin, screen), "auth_prompt", "separated login never chooses a method automatically");
}

{
  const screen = fs.readFileSync(path.join(here, "fixtures", "first-run", "theme-separated.txt"), "utf8");
  const focused = screen.replace("❯ ✓ Auto", "    Auto").replace(/    Light mode\r?\n/, "❯ ✓ Light mode\n");
  eq(plugin.buildPromptResponse(0, focused), ["G1tB", "G1tB", "DQ=="], "theme response follows current focus after blank separator");
  const short = screen.split(/\r?\n/).filter(row => !row.includes("colorblind-friendly") && !row.includes("ANSI colors only")).join("\n");
  eq(plugin.parsePrompt(short)?.options.length, 3, "theme choices are bounded by the menu rather than seven rows");
}

{
  const screen = fs.readFileSync(path.join(here, "fixtures", "first-run", "oauth.txt"), "utf8");
  const stale = `${screen}\n❯ ready composer`;
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  eq(plugin.parsePrompt(screen)?.options, [["Back", "1"]], "oauth exposes Back");
  eq(plugin.buildPromptResponse(0, screen), ["Gw=="], "oauth Back is Esc");
  eq(classify(plugin, screen)?.state, "waiting_on_auth", "oauth waits on auth");
  const link = plugin.promptTextEntry(screen)?.link ?? "";
  assert(link.startsWith("https://claude.ai/oauth/authorize?") && link.endsWith("state=fixture-state") && !/\s/.test(link), "oauth link joins wrapped rows", link);
  eq(plugin.textPromptResponse(" opaque#1 ", screen), [b64("opaque#1"), "DQ=="], "code once then Enter");
  eq(plugin.textPromptResponse("é€𝄞", screen), [b64("é€𝄞"), "DQ=="], "code is utf8");
  for (const refused of ["", "  ", "a\nb", "a\u001bb"]) eq(plugin.textPromptResponse(refused, screen), null, `refuses ${JSON.stringify(refused)}`);
  eq(plugin.textPromptResponse("opaque", stale), null, "history screen refuses text");
  eq(plugin.promptTextEntry(stale), null, "history screen has no text entry");
  eq(plugin.parsePrompt(stale), null, "history oauth is not an active prompt");
}

assert(typeof plugin.classifyTabState === "function", "classifyTabState is exported");

{
  const screen = fs.readFileSync(
    path.join(here, "fixtures", "folder-trust", "mcp-server.txt"),
    "utf8",
  );
  const r = classify(plugin, screen);
  eq(r?.state, "clarifying_question", "MCP server approval is surfaced as a question");
  assert(!r?.action?.keys, "MCP approval has no automatic key action", JSON.stringify(r?.action));
}

console.log("\n--- positive: rate-limit menu, Stop-and-wait is the default highlight ---\n");
{
  const r = classify(plugin, fixture("rate-limit-menu.txt"));
  eq(r?.state, "rate_limited", "state is rate_limited");
  assert((r?.confidence ?? 0) >= GLOBAL_THRESHOLD, "confidence >= threshold", `conf=${r?.confidence}`);
  // Default highlight is already the wait option → a bare Enter confirms it.
  eq(r?.action?.keys, ["enter"], "confirms the wait option (already highlighted)");
  assert(
    Array.isArray(r?.action?.keys) && r.action.keys[r.action.keys.length - 1] === "enter",
    "action ends with enter",
  );
  // Reset 4:20pm parsed → a delayed resume scheduled after reset + buffer.
  const resume = r?.action?.delayedResume;
  assert(!!resume, "carries a delayed resume", JSON.stringify(r?.action));
  eq(resume?.text, "continue your work", "resume text is 'continue your work'");
  eq(resume?.thenKeys, ["enter"], "resume submits with enter");
  assert(typeof r?.data?.resetAt === "string", "data.resetAt is set", JSON.stringify(r?.data));
  const resetMs = Date.parse(r?.data?.resetAt ?? "");
  assert(!Number.isNaN(resetMs) && resetMs > NOW_MS, "resetAt parses and is in the future", r?.data?.resetAt);
  const resumeMs = Date.parse(resume?.at ?? "");
  assert(resumeMs > resetMs, "resume fires strictly after reset (buffer)", `${resume?.at} vs ${r?.data?.resetAt}`);
}

console.log("\n--- positive: wait option NOT the default highlight → navigate to it ---\n");
{
  const r = classify(plugin, fixture("rate-limit-wait-not-default.txt"));
  eq(r?.state, "rate_limited", "state is rate_limited");
  assert((r?.confidence ?? 0) >= GLOBAL_THRESHOLD, "confidence >= threshold", `conf=${r?.confidence}`);
  // Highlight is option 2 (Upgrade); wait is option 1 → move up once, then enter.
  eq(r?.action?.keys, ["up", "enter"], "navigates up off the Upgrade highlight to the wait option");
  // Cardinal-sin guard: never a bare Enter on a foreign (Upgrade) highlight.
  assert(
    Array.isArray(r?.action?.keys) && r.action.keys.length > 1 && r.action.keys[0] !== "enter",
    "action moves off the default highlight before confirming",
  );
}

console.log("\n--- positive: rate-limit menu, reset time unparseable → confirm + SURFACE (no schedule) ---\n");
{
  const r = classify(plugin, fixture("rate-limit-no-reset-time.txt"));
  eq(r?.state, "rate_limited", "state is rate_limited");
  assert((r?.confidence ?? 0) >= GLOBAL_THRESHOLD, "confidence >= threshold", `conf=${r?.confidence}`);
  eq(r?.action?.keys, ["enter"], "still confirms the wait (safe)");
  assert(!r?.action?.delayedResume, "no blind schedule when reset time didn't parse", JSON.stringify(r?.action));
  eq(r?.action?.surface?.kind, "rate_limit", "surfaces for a manual resume instead");
}

console.log("\n--- positive: clarifying question → surface only, NEVER auto-answered ---\n");
{
  const r = classify(plugin, fixture("clarifying-question.txt"));
  eq(r?.state, "clarifying_question", "state is clarifying_question");
  assert((r?.confidence ?? 0) >= GLOBAL_THRESHOLD, "confidence >= threshold", `conf=${r?.confidence}`);
  assert(!r?.action?.keys, "clarifying question carries NO key action (never auto-answered)", JSON.stringify(r?.action));
  eq(r?.action?.surface?.kind, "clarifying_question", "surfaces a clarifying_question card");
  const qs = r?.data?.questions;
  assert(Array.isArray(qs) && qs.length > 0, "extracts the question(s)", JSON.stringify(qs));
  assert(
    Array.isArray(qs) && qs.some((q: string) => /which database/i.test(q)),
    "surfaced question is the actual prompt",
    JSON.stringify(qs),
  );
}

console.log("\n--- positive: structural pending prompt and active terminal choice surface once ---\n");
for (const f of ["structured-pending-prompt.txt", "active-terminal-choice.txt"]) {
  const r = classify(plugin, fixture(f));
  eq(r?.state, "clarifying_question", `${f}: state is clarifying_question`);
  assertSingleInputSurface(r, "clarifying_question", f);
}

console.log("\n--- positive: cancel-only tool permission stays a live three-option prompt ---\n");
{
  const screen = fixture("outside-directory-permission.txt");
  const r = classify(plugin, screen);
  eq(r?.state, "clarifying_question", "outside-directory permission is clarifying_question");
  assert((r?.confidence ?? 0) >= GLOBAL_THRESHOLD, "outside-directory permission confidence >= threshold", `conf=${r?.confidence}`);
  assertSingleInputSurface(r, "clarifying_question", "outside-directory permission");
  const parsed = plugin.parsePrompt(screen);
  eq(
    parsed?.options,
    [
      ["Yes", "1"],
      ["Yes, and always allow access to D:\\outside-target from this project", "2"],
      ["No", "3"],
    ],
    "outside-directory permission parses three options",
  );
  eq(classify(plugin, `${screen}\n(esc to interrupt)`)?.state, "working", "busy tail is not a prompt");
  const idle = `${screen}\n────────────────────────────────────────────────────────────────────────────────\n❯\n`;
  eq(classify(plugin, idle)?.state, "working", "ready composer after the frame is not a prompt");
  eq(plugin.parsePrompt(idle), null, "ready composer after the frame parses no prompt");
}

console.log("\n--- existing tab-state fixtures keep their class ---\n");
for (const [name, state] of Object.entries({
  "active-terminal-choice.txt": "clarifying_question",
  "answered-clarifying-question.txt": "unknown",
  "auth-login.txt": "waiting_on_auth",
  "clarifying-question.txt": "clarifying_question",
  "completed-numbered-answer-dev67.txt": "working",
  "diff-and-shell.txt": "working",
  "normal-idle-numbered-history.txt": "working",
  "filled-composer-numbered-history.txt": "working",
  "normal-working.txt": "working",
  "prose-limit-mention.txt": "unknown",
  "rate-limit-menu.txt": "rate_limited",
  "rate-limit-no-reset-time.txt": "rate_limited",
  "rate-limit-wait-not-default.txt": "rate_limited",
  "stale-auth-ready-composer.txt": "working",
  "stale-auth-streaming.txt": "working",
  "structured-pending-prompt.txt": "clarifying_question",
  "tool-call-list.txt": "working",
})) {
  eq(classify(plugin, fixture(name))?.state, state, `${name} stays ${state}`);
}

console.log("\n--- auth guard: login screen → waiting_on_auth, NEVER auto-acted ---\n");
{
  const r = classify(plugin, fixture("auth-login.txt"));
  eq(r?.state, "waiting_on_auth", "auth/login classified as waiting_on_auth");
  assertSingleInputSurface(r, "auth_prompt", "auth/login");
  eq(r?.action?.surface?.payload?.reason, "login_detected", "auth/login uses the shared classifier reason");
}

console.log("\n--- stale auth prose at ready or streaming tail is neither Question nor Auth ---\n");
for (const f of ["stale-auth-ready-composer.txt", "stale-auth-streaming.txt"]) {
  assertNoInputRequest(classify(plugin, fixture(f)), f);
}
{
  const prose = "We discussed sign in, login, OAuth authentication, API keys, and authorization codes.";
  assertNoInputRequest(classify(plugin, prose), "prose similarity alone");
}

console.log("\n--- negatives: normal/resolved output never fires (no false positives) ---\n");
for (const f of [
  "normal-working.txt",
  "tool-call-list.txt",
  "diff-and-shell.txt",
  "prose-limit-mention.txt",
  "answered-clarifying-question.txt",
]) {
  const r = classify(plugin, fixture(f));
  const state = r?.state ?? "unknown";
  assert(state !== "rate_limited", `${f}: not classified rate_limited`, `state=${state}`);
  assert(state !== "clarifying_question", `${f}: not classified clarifying_question`, `state=${state}`);
  assert(state !== "waiting_on_auth", `${f}: not classified waiting_on_auth`, `state=${state}`);
  assert(!r?.action?.keys, `${f}: no auto-key action`, JSON.stringify(r?.action));
}

console.log("\n--- ensemble: a single weak signal must NOT reach threshold ---\n");
{
  // not actionable (no wait option to navigate to).
  const weak = "Heads up: your usage limit resets 5pm today. Continuing for now.\n";
  const r = classify(plugin, weak);
  const fires = r?.state === "rate_limited" && (r?.confidence ?? 0) >= GLOBAL_THRESHOLD && !!r?.action?.keys;
  assert(!fires, "weak single-signal screen does not produce an actionable rate-limit verdict", JSON.stringify(r));
}

console.log("\n--- CRLF robustness: Windows tab output (\\r\\n) classifies identically to LF ---\n");
// so the verdict (state + confidence + actions) is byte-identical to the LF read.
const toCrlf = (s: string) => s.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
for (const f of ["rate-limit-menu.txt", "rate-limit-wait-not-default.txt", "clarifying-question.txt", "auth-login.txt", "outside-directory-permission.txt"]) {
  const lf = fixture(f).replace(/\r\n?/g, "\n");
  const crlf = toCrlf(lf);
  assert(crlf.includes("\r\n"), `${f}: CRLF variant actually contains \\r\\n`);
  const rLf = classify(plugin, lf);
  const rCrlf = classify(plugin, crlf);
  eq(rCrlf, rLf, `${f}: CRLF classification equals LF classification`);
}

const modelPicker = fs.readFileSync(path.join(here, "../../../testbench/snapshots/claude/model-picker-r3/screen.txt"), "utf8");
const modelOptions = plugin.parsePrompt(modelPicker)?.options;
assert(modelOptions?.length >= 2, "retained model picker has parsed options");
for (const screen of [modelPicker, modelPicker.replace(/^\s*Enter .+$/m, "Enter opaque-action · Esc opaque-dismiss")]) {
  const result = classify(plugin, screen);
  eq(result?.state, "clarifying_question", "retained focused menu classifies independently of footer action wording");
  assert((result?.confidence ?? 0) >= GLOBAL_THRESHOLD, "focused menu meets live extraction threshold");
  assert(!result?.action?.keys, "model choice stays owner controlled");
  eq(plugin.parsePrompt(screen)?.options, modelOptions, "footer rewrite preserves all parsed options");
}
for (const screen of [
  `${modelPicker}\n❯ `,
  modelPicker.replace(/❯ (?=\d)/g, "  "),
  `${modelPicker}\nCurrent output continues`,
]) {
  assert(classify(plugin, screen)?.state !== "clarifying_question", "inactive menu is not extracted as a live choice");
}

console.log("\n--- filled composer under angle-bracket history is not a live menu ---\n");
{
  const parked = fixture("filled-composer-numbered-history.txt");
  eq(plugin.parsePrompt(parked), null, "a > inside numbered history does not arm a dialog over a filled composer");
  eq(classify(plugin, parked)?.state, "working", "that composer stays working");
  const glued = `${parked}\n\n<domios type="attachment" kind="voice" path="voice-note-b" label="voice" />\nsecond transcript`;
  eq(plugin.parsePrompt(glued), null, "a second frame still in the composer is not a dialog");
  const live = "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel · Tab to amend";
  assert(plugin.parsePrompt(live), "a live menu with no composer still parses");
  eq(
    plugin.parsePrompt(`${live}\n❯ <domios type="attachment" kind="voice" path="voice-note-a" label="voice" />`),
    null,
    "a filled composer below a menu is the input prompt",
  );
}

console.log("\n--- first-run & mid-session prompts (theme, security notes, login, oauth, session expired) ---\n");
{
  const themeScreen = [
    "Choose the text style that looks best with your terminal:",
    "To change this later, run /theme",
    "",
    "❯ 1. Dark mode ✔",
    "  2. Light mode",
    "  3. Dark mode (colorblind-friendly)",
    "",
    "╭────────────────────────╮",
    "│ Preview text           │",
    "╰────────────────────────╯",
  ].join("\n");
  const rTheme = classify(plugin, themeScreen);
  eq(rTheme?.state, "clarifying_question", "first-run theme picker with preview classifies as clarifying_question");
  assertSingleInputSurface(rTheme, "clarifying_question", "first-run theme picker");

  const securityNotes = [
    "Security notes:",
    "",
    "1. Claude can make mistakes.",
    "2. Only use Claude Code with code you trust.",
    "",
    "Press Enter to continue",
  ].join("\n");
  const rSec = classify(plugin, securityNotes);
  eq(rSec?.state, "clarifying_question", "security notes Press Enter to continue classifies as clarifying_question");
  assertSingleInputSurface(rSec, "clarifying_question", "security notes");
  assertNoInputRequest(classify(plugin, `${securityNotes}\n❯ `), "security notes with live composer does not fire");

  const loginMethod = [
    "Select login method:",
    "",
    "❯ 1. Claude account with subscription",
    "  2. Anthropic Console account",
  ].join("\n");
  const rLogin = classify(plugin, loginMethod);
  eq(rLogin?.state, "waiting_on_auth", "login method classifies as waiting_on_auth");
  assertSingleInputSurface(rLogin, "auth_prompt", "login method");

  const sessionExpired = [
    "Your session expired. Sign in again to continue.",
    "",
    "❯ 1. Claude account with subscription",
    "  2. Anthropic Console account",
    "",
    "Enter to confirm",
  ].join("\n");
  const rExpired = classify(plugin, sessionExpired);
  eq(rExpired?.state, "waiting_on_auth", "mid-session expired classifies as waiting_on_auth");
  assertSingleInputSurface(rExpired, "auth_prompt", "mid-session expired");

  const oauthPaste = [
    "Browser didn't open? Use the url below to sign in (c to copy)",
    "https://claude.ai/oauth/authorize?code_challenge=abc",
    "Paste code here if prompted >",
  ].join("\n");
  const rOauth = classify(plugin, oauthPaste);
  eq(rOauth?.state, "waiting_on_auth", "OAuth paste screen classifies as waiting_on_auth");
  assertSingleInputSurface(rOauth, "auth_prompt", "OAuth paste screen");
}

{
  // Real Claude v2.1.334 unnumbered first-run theme picker + mid-session /theme after scrollback composer.
  const firstRunUnnumberedTheme = [
    "Welcome to Claude Code v2.1.334",
    " Let's get started.",
    "",
    " Choose the text style that looks best with your terminal",
    " To change this later, run /theme",
    "",
    " ❯ ✔ Auto (match terminal)",
    "     Dark mode",
    "     Light mode",
    "     Dark mode (colorblind-friendly)",
    "",
    " ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
    "  1  function greet() {}",
    " ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
    "  Syntax theme: Monokai Extended (ctrl+t to disable)",
  ].join("\n");
  const r = classify(plugin, firstRunUnnumberedTheme);
  eq(r?.state, "clarifying_question", "v2.1.334 unnumbered theme picker classifies as clarifying_question");
  assertSingleInputSurface(r, "clarifying_question", "v2.1.334 unnumbered theme picker");

  const midSessionTheme = [
    "✻ Baked for 3s · done 19:43",
    "",
    "❯ /theme",
    "",
    "────────────────────────────────────────────",
    "  Theme",
    "  Choose the text style that looks best with your terminal",
    "",
    "      Auto (match terminal)",
    "  ❯ ✔ Dark mode",
    "      Light mode",
    "      Dark mode (colorblind-friendly)",
    "",
    "  ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
    "   Syntax theme: Monokai Extended (ctrl+t to disable)",
    "",
    "  Enter to select · Esc to cancel",
  ].join("\n");
  const rMid = classify(plugin, midSessionTheme);
  eq(rMid?.state, "clarifying_question", "mid-session /theme after scrollback prompt classifies as clarifying_question");
  assertSingleInputSurface(rMid, "clarifying_question", "mid-session /theme");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

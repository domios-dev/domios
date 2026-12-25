import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeSource } from "./transform.mjs";
import { auditDisplayStrings } from "./audit-display.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const LOCALE_PATH = path.join(REPO_ROOT, "src/i18n/locales/ru.json");

const AMBIGUOUS_SHORT_WORDS = new Set([
  "Open", "Close", "Clear", "Run", "Stop", "Reset", "Check", "Draft", "Filter",
  "Group", "Line", "Link", "Log", "Match", "Note", "Order", "Pin", "Plan",
  "Post", "Queue", "Record", "Reply", "Report", "Review", "Save", "Search",
  "Share", "Show", "Sort", "Split", "Start", "Switch", "Sync", "Tab", "Tag",
  "Target", "Test", "Track", "Trigger", "Update", "Use", "View", "Watch",
  "on", "off", "On", "Off", "Free", "Live", "More", "Less", "Back", "Next",
]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name === "test") continue;
      walk(full, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      if (/(?:\.(?:test|spec|testdata|fixtures?)|TestSetup|TestHelpers?)\.(ts|tsx)$/.test(entry.name)) continue;
      const norm = full.replace(/\\/g, "/");
      if (norm.includes("/src/i18n/") || norm.endsWith("/packages/chat-core/src/i18n.ts")) continue;
      out.push(full);
    }
  }
  return out;
}

function parseArgs(argv) {
  let scope = null;
  let json = false;
  let strict = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--scope" && argv[i + 1]) scope = argv[++i].replace(/\\/g, "/");
    else if (argv[i] === "--json") json = true;
    else if (argv[i] === "--strict") strict = true;
  }
  return { scope, json, strict };
}

function lineNumberAt(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

const args = parseArgs(process.argv.slice(2));
const dict = fs.existsSync(LOCALE_PATH)
  ? JSON.parse(fs.readFileSync(LOCALE_PATH, "utf8"))
  : { strings: {}, plurals: {} };
const strings = dict.strings ?? {};
const plurals = dict.plurals ?? {};

const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const ctxKey = (k, ctx) => (ctx ? `${k}@@${ctx}` : k);

const allFiles = [
  ...walk(path.join(REPO_ROOT, "src")),
  ...walk(path.join(REPO_ROOT, "packages/chat-ui/src")),
  ...walk(path.join(REPO_ROOT, "packages/chat-core/src")),
  ...walk(path.join(REPO_ROOT, "plugins/analytics/ui/src")),
];
const targetFiles = args.scope
  ? allFiles.filter((f) => path.relative(REPO_ROOT, f).replace(/\\/g, "/").includes(args.scope))
  : allFiles;

const usedStringKeys = new Set();
const usedPluralKeys = new Set();
const missingWrapped = [];
const missingExplicit = [];
const mixedSentences = [];
const uncheckedAttrs = [];
const ambiguousSeen = new Map();
let totalWrapped = 0;
let totalExplicit = 0;

const fileEntries = [];

for (const file of targetFiles) {
  const src = fs.readFileSync(file, "utf8");
  const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
  fileEntries.push({ path: file, code: src });
  const res = analyzeSource(src, file);

  for (const w of res.wrapped) {
    totalWrapped++;
    usedStringKeys.add(w.key);
    if (!hasOwn(strings, w.key)) {
      missingWrapped.push({ file: rel, line: lineNumberAt(src, w.start), kind: w.kind, key: w.key });
    }
    if (AMBIGUOUS_SHORT_WORDS.has(w.key)) {
      const list = ambiguousSeen.get(w.key) ?? [];
      list.push(`${rel}:${lineNumberAt(src, w.start)}`);
      ambiguousSeen.set(w.key, list);
    }
  }

  for (const c of res.explicitCalls) {
    totalExplicit++;
    const lookup = ctxKey(c.key, c.ctx);
    if (c.kind === "t" || c.kind === "msg") {
      usedStringKeys.add(lookup);
      if (!hasOwn(strings, lookup)) {
        missingExplicit.push({ file: rel, line: lineNumberAt(src, c.start), kind: c.kind, key: lookup });
      }
    } else {
      usedPluralKeys.add(lookup);
      if (!hasOwn(plurals, lookup)) {
        missingExplicit.push({ file: rel, line: lineNumberAt(src, c.start), kind: "tp", key: lookup });
      }
    }
  }

  for (const m of res.mixedSentences) {
    mixedSentences.push({ file: rel, line: lineNumberAt(src, m.start), tag: m.tag, preview: m.preview });
  }
  for (const u of res.uncheckedComponentAttrs) {
    uncheckedAttrs.push({ file: rel, line: lineNumberAt(src, u.start), tag: u.tag, attr: u.attr, text: u.text });
  }
}

const displayAudit = auditDisplayStrings(fileEntries, REPO_ROOT);

const deadStringKeys = args.scope
  ? []
  : Object.keys(strings).filter((k) => !usedStringKeys.has(k));
const deadPluralKeys = args.scope
  ? []
  : Object.keys(plurals).filter((k) => !usedPluralKeys.has(k));

const totalStrictFailures =
  missingWrapped.length +
  missingExplicit.length +
  displayAudit.untranslatedDisplayFields.length +
  displayAudit.untranslatedViewModelReturns.length +
  displayAudit.untranslatedMsgUsages.length +
  displayAudit.reasonlessIgnores.length;

const summary = {
  scope: args.scope ?? "all",
  filesScanned: targetFiles.length,
  localeKeys: { strings: Object.keys(strings).length, plurals: Object.keys(plurals).length },
  autoWrapped: { total: totalWrapped, missing: missingWrapped.length },
  explicitCalls: { total: totalExplicit, missing: missingExplicit.length },
  untranslatedDisplayFields: displayAudit.untranslatedDisplayFields.length,
  untranslatedViewModelReturns: displayAudit.untranslatedViewModelReturns.length,
  untranslatedMsgUsages: displayAudit.untranslatedMsgUsages.length,
  reasonlessIgnores: displayAudit.reasonlessIgnores.length,
  exceptions: displayAudit.exceptions.length,
  totalStrictFailures,
  mixedSentences: mixedSentences.length,
  uncheckedComponentAttrs: uncheckedAttrs.length,
  ambiguousWordsCount: ambiguousSeen.size,
  deadKeys: { strings: deadStringKeys.length, plurals: deadPluralKeys.length },
};

if (args.json) {
  console.log(JSON.stringify({
    summary,
    missingWrapped,
    missingExplicit,
    untranslatedDisplayFields: displayAudit.untranslatedDisplayFields,
    untranslatedViewModelReturns: displayAudit.untranslatedViewModelReturns,
    untranslatedMsgUsages: displayAudit.untranslatedMsgUsages,
    reasonlessIgnores: displayAudit.reasonlessIgnores,
    exceptions: displayAudit.exceptions,
    mixedSentences,
    uncheckedAttrs,
    ambiguousWords: Object.fromEntries([...ambiguousSeen.entries()].map(([k, v]) => [k, { count: v.length, sample: v.slice(0, 5) }])),
    deadStringKeys: deadStringKeys.slice(0, 50),
    deadPluralKeys: deadPluralKeys.slice(0, 50),
  }, null, 2));
} else {
  console.log(`Domios i18n report (${summary.scope}): ${summary.filesScanned} files`);
  console.log(`  Locale entries:                ${summary.localeKeys.strings} strings, ${summary.localeKeys.plurals} plurals`);
  console.log(`  Auto-wrapped JSX literals:     ${totalWrapped} (${missingWrapped.length} missing in ru.json)`);
  console.log(`  Explicit t()/tp()/msg() calls: ${totalExplicit} (${missingExplicit.length} missing in ru.json)`);
  console.log(`  Untranslated display fields:   ${displayAudit.untranslatedDisplayFields.length}`);
  console.log(`  Untranslated view-model text:  ${displayAudit.untranslatedViewModelReturns.length}`);
  console.log(`  Un-t()-ed msg() usages:        ${displayAudit.untranslatedMsgUsages.length}`);
  console.log(`  Reasonless i18n-ignore tags:   ${displayAudit.reasonlessIgnores.length}`);
  console.log(`  Documented exceptions:         ${displayAudit.exceptions.length}`);
  console.log(`  Total --strict failures:       ${totalStrictFailures}`);
  console.log(`  Mixed JSX sentences:           ${mixedSentences.length} (skipped by transform; need explicit t()/tp())`);
  console.log(`  Unchecked component props:     ${uncheckedAttrs.length} (skipped by transform; audit or wrap explicitly)`);
  console.log(`  Ambiguous short words:         ${ambiguousSeen.size} unique`);
  if (!args.scope) {
    console.log(`  Unreferenced locale keys:      ${deadStringKeys.length} strings, ${deadPluralKeys.length} plurals`);
  }
  if (missingWrapped.length > 0) {
    console.log("\nMissing auto-wrapped literals (first 30):");
    for (const item of missingWrapped.slice(0, 30)) {
      console.log(`  ${item.file}:${item.line} [${item.kind}] ${JSON.stringify(item.key)}`);
    }
  }
  if (missingExplicit.length > 0) {
    console.log("\nMissing explicit t()/tp()/msg() keys (first 30):");
    for (const item of missingExplicit.slice(0, 30)) {
      console.log(`  ${item.file}:${item.line} [${item.kind}] ${JSON.stringify(item.key)}`);
    }
  }
  if (displayAudit.untranslatedDisplayFields.length > 0) {
    console.log("\nUntranslated display fields (first 30):");
    for (const item of displayAudit.untranslatedDisplayFields.slice(0, 30)) {
      console.log(`  ${item.file}:${item.line} [${item.field}] ${JSON.stringify(item.text)}`);
    }
  }
  if (displayAudit.untranslatedViewModelReturns.length > 0) {
    console.log("\nUntranslated view-model / helper strings (first 30):");
    for (const item of displayAudit.untranslatedViewModelReturns.slice(0, 30)) {
      console.log(`  ${item.file}:${item.line} [${item.fn}] ${JSON.stringify(item.text)}`);
    }
  }
  if (displayAudit.untranslatedMsgUsages.length > 0) {
    console.log("\nUn-t()-ed msg() usages (first 30):");
    for (const item of displayAudit.untranslatedMsgUsages.slice(0, 30)) {
      console.log(`  ${item.file}:${item.line} ${item.expr}`);
    }
  }
  if (displayAudit.reasonlessIgnores.length > 0) {
    console.log("\nReasonless i18n-ignore comments:");
    for (const item of displayAudit.reasonlessIgnores) {
      console.log(`  ${item.file}:${item.line} ${JSON.stringify(item.comment)}`);
    }
  }
  if (mixedSentences.length > 0) {
    console.log("\nMixed JSX sentences (first 20):");
    for (const item of mixedSentences.slice(0, 20)) {
      console.log(`  ${item.file}:${item.line} <${item.tag}> ${JSON.stringify(item.preview)}`);
    }
  }
  if (uncheckedAttrs.length > 0) {
    console.log("\nUnchecked component string props (first 20):");
    for (const item of uncheckedAttrs.slice(0, 20)) {
      console.log(`  ${item.file}:${item.line} <${item.tag} ${item.attr}=${JSON.stringify(item.text)}>`);
    }
  }
}

if (args.strict && totalStrictFailures > 0) {
  process.exitCode = 1;
}

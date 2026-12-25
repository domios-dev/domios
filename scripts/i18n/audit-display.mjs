import path from "node:path";
import { createRequire } from "node:module";
import { isMeaningfulUiText } from "./transform.mjs";

const require = createRequire(import.meta.url);
let parseSyncCached = null;

function getParseSync() {
  if (!parseSyncCached) {
    let mod;
    try {
      mod = require("oxc-parser");
    } catch {
      const vitePkg = require.resolve("vite/package.json");
      mod = createRequire(vitePkg)("oxc-parser");
    }
    parseSyncCached = mod.parseSync;
  }
  return parseSyncCached;
}

/** Object fields and JSX/local bindings that carry visible UI text. */
export const DISPLAY_FIELD_NAMES = new Set([
  "label",
  "description",
  "desc",
  "title",
  "placeholder",
  "hint",
  "message",
  "tooltip",
  "caption",
  "summary",
  "menuLabel",
  "ariaLabel",
]);

const DISPLAY_FN_NAME_RE =
  /(?:Label|Title|Caption|Summary|Hint|Description|Desc|Message|Copy|Notice|Tooltip|Placeholder|Subtitle|Heading|Badge|BlockedReason)s?$/;

const DISPLAY_CONST_NAME_RE =
  /(?:^|_)(?:LABEL|LABELS|TITLE|TITLES|COPY|MESSAGE|MESSAGES|DESCRIPTION|DESCRIPTIONS|HINT|HINTS|CAPTION|CAPTIONS|PLACEHOLDER|SUMMARY|TOOLTIP)$/;

const VIEW_MODEL_FILE_RE = /(?:Model|Presentation|Labels|Copy|ViewState|State)\.(?:ts|tsx)$/;

const IGNORE_COMMENT_RE = /^\s*i18n-ignore(?:\s*:\s*(.*))?$/i;
const IGNORE_FILE_COMMENT_RE = /^\s*i18n-ignore-file(?:\s*:\s*(.*))?$/i;

function lineOffsets(source) {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

export function lineNumberFromOffsets(offsets, pos) {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= pos) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function parseIgnoreComments(code, comments, offsets) {
  const byLine = new Map();
  let fileIgnore = null;
  const reasonless = [];

  for (const c of comments || []) {
    const raw = (c.value ?? "").trim();
    const line = lineNumberFromOffsets(offsets, c.start);
    const fileMatch = raw.match(IGNORE_FILE_COMMENT_RE);
    if (fileMatch) {
      const reason = (fileMatch[1] ?? "").trim();
      if (reason.length < 3) {
        reasonless.push({ line, comment: raw });
      } else if (!fileIgnore) {
        fileIgnore = { line, reason };
      }
      continue;
    }
    const match = raw.match(IGNORE_COMMENT_RE);
    if (match) {
      const reason = (match[1] ?? "").trim();
      if (reason.length < 3) {
        reasonless.push({ line, comment: raw });
      } else {
        byLine.set(line, { line, reason });
      }
    }
  }

  // Also scan JSX comments `{/* i18n-ignore: reason */}` in case parser skips any
  const jsxRe = /\{\/\*\s*(i18n-ignore(?:-file)?(?:\s*:[^*]*)?)\s*\*\/\}/gi;
  let m;
  while ((m = jsxRe.exec(code)) !== null) {
    const line = lineNumberFromOffsets(offsets, m.index);
    if (byLine.has(line)) continue;
    const raw = m[1].trim();
    const match = raw.match(IGNORE_COMMENT_RE);
    if (match) {
      const reason = (match[1] ?? "").trim();
      if (reason.length < 3) reasonless.push({ line, comment: raw });
      else byLine.set(line, { line, reason });
    }
  }

  return { byLine, fileIgnore, reasonless };
}

function findIgnoreForLine(ignores, line) {
  if (ignores.fileIgnore) return ignores.fileIgnore;
  return ignores.byLine.get(line) ?? ignores.byLine.get(line - 1) ?? null;
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "ParenthesizedExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isTranslationCall(node) {
  const expr = unwrapExpr(node);
  if (!expr || expr.type !== "CallExpression") return false;
  if (expr.callee?.type === "Identifier") {
    const name = expr.callee.name;
    return name === "t" || name === "tp" || name === "msg" || name === "__t";
  }
  return false;
}

function staticPropertyName(key, computed) {
  if (computed) return null;
  if (key?.type === "Identifier") return key.name;
  if (key?.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

function isNonUiTechnicalString(text) {
  const trimmed = text.trim();
  if (!isMeaningfulUiText(trimmed)) return true;
  if (!/[A-Za-z]{2,}/.test(trimmed)) return true;
  // Pure CSS classes / Tailwind tokens, paths, CLI commands, mime types, query strings, single-letter shortcuts
  if (/^[a-z0-9-]+(?:\/[a-z0-9_.-]+)+$/i.test(trimmed)) return true;
  if (/^[a-z]+:[a-z0-9._-]+$/i.test(trimmed)) return true;
  if (/^--[a-z0-9-]+$/.test(trimmed)) return true;
  if (/^[a-z]+(?:-[a-z0-9]+){2,}$/.test(trimmed)) return true; // e.g. data-testid slugs
  if (/^#[0-9a-f]{3,8}$/i.test(trimmed)) return true;
  if (/^rgba?\s*\(/i.test(trimmed)) return true;
  if (/^\.[a-z0-9]+$/i.test(trimmed)) return true;
  // Tailwind utility class strings (e.g. "text-[11.5px] font-semibold text-[var(--ct-muted-fg)]")
  if (/(?:text-\[|bg-\[|border-\[|var\(--ct-)/.test(trimmed) && !/[.?!…]$/.test(trimmed)) return true;
  return false;
}

function isHumanProseOrUiPhrase(text) {
  const trimmed = text.trim();
  if (isNonUiTechnicalString(trimmed)) return false;
  // Multi-word prose, sentence punctuation, or capitalized UI label
  if (/\s/.test(trimmed)) return true;
  if (/[.?!…:]$/.test(trimmed)) return true;
  if (/^[A-Z][a-z]{2,}/.test(trimmed)) return true;
  return false;
}

function templatePreview(node) {
  let out = "";
  for (let i = 0; i < node.quasis.length; i++) {
    out += node.quasis[i].value?.cooked ?? node.quasis[i].value?.raw ?? "";
    if (i < node.expressions.length) out += "{…}";
  }
  return out;
}

function templateHasMeaningfulText(node) {
  const staticParts = (node.quasis || [])
    .map((q) => q.value?.cooked ?? q.value?.raw ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!staticParts) return false;
  // Ignore pure path/url/command/id templates like `/api/...`, `event-${id}`, `tab-${i}`, `text-${x}`
  const firstQuasi = (node.quasis?.[0]?.value?.cooked ?? "").trim();
  if (/^(\/|https?:\/\/|ws:\/\/|wss:\/\/|data:|#|--|mailto:)/.test(firstQuasi)) return false;
  if (/^[a-z][a-z0-9_.-]*[-_/:]$/.test(firstQuasi) && node.quasis.every((q) => !/[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(q.value?.cooked ?? ""))) {
    return false;
  }
  if (/^(?:[a-z][a-z0-9_-]*[:/_-])+$/.test(staticParts)) return false;
  return !isNonUiTechnicalString(staticParts);
}

/**
 * Collects untranslated string/template leaves inside an expression.
 * Returns array of `{ start, text, isTemplate }`.
 */
function collectUntranslatedLeaves(expr, proseOnly = false, out = []) {
  const node = unwrapExpr(expr);
  if (!node) return out;
  if (isTranslationCall(node)) return out;

  if (node.type === "Literal" && typeof node.value === "string") {
    const ok = proseOnly ? isHumanProseOrUiPhrase(node.value) : !isNonUiTechnicalString(node.value);
    if (ok) out.push({ start: node.start, text: node.value, isTemplate: false });
    return out;
  }
  if (node.type === "TemplateLiteral") {
    if (templateHasMeaningfulText(node)) {
      const preview = templatePreview(node);
      if (!proseOnly || isHumanProseOrUiPhrase(preview.replace(/\{…\}/g, "X"))) {
        out.push({ start: node.start, text: preview, isTemplate: true });
      }
    }
    return out;
  }
  if (node.type === "ConditionalExpression") {
    collectUntranslatedLeaves(node.consequent, proseOnly, out);
    collectUntranslatedLeaves(node.alternate, proseOnly, out);
    return out;
  }
  if (node.type === "LogicalExpression") {
    if (node.operator === "||" || node.operator === "??") {
      collectUntranslatedLeaves(node.left, proseOnly, out);
      collectUntranslatedLeaves(node.right, proseOnly, out);
    } else if (node.operator === "&&") {
      collectUntranslatedLeaves(node.right, proseOnly, out);
    }
    return out;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    collectUntranslatedLeaves(node.left, true, out);
    collectUntranslatedLeaves(node.right, true, out);
    return out;
  }
  return out;
}

function walkWithParents(node, parents, visitor) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkWithParents(item, parents, visitor);
    return;
  }
  if (!node.type) return;
  // Skip TypeScript type-only subtrees
  if (
    node.type.startsWith("TSType") ||
    node.type === "TSInterfaceDeclaration" ||
    node.type === "TSPropertySignature" ||
    node.type === "TSMethodSignature" ||
    node.type === "TSCallSignatureDeclaration" ||
    node.type === "TSConstructSignatureDeclaration" ||
    node.type === "TSIndexSignature" ||
    node.type === "TSEnumDeclaration" ||
    node.type === "TSDeclareFunction" ||
    node.type === "ImportDeclaration"
  ) {
    return;
  }
  const stop = visitor(node, parents);
  if (stop === false) return;
  parents.push(node);
  for (const key of Object.keys(node)) {
    if (
      key === "type" ||
      key === "start" ||
      key === "end" ||
      key === "loc" ||
      key === "range" ||
      key === "typeAnnotation" ||
      key === "typeParameters" ||
      key === "returnType"
    ) {
      continue;
    }
    const val = node[key];
    if (val && typeof val === "object") walkWithParents(val, parents, visitor);
  }
  parents.pop();
}

function resolveImportTarget(fromFile, sourceSpec, fileSet) {
  if (!sourceSpec || !sourceSpec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), sourceSpec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

function isMsgCall(node) {
  const expr = unwrapExpr(node);
  return (
    expr?.type === "CallExpression" &&
    expr.callee?.type === "Identifier" &&
    expr.callee.name === "msg" &&
    expr.arguments.length >= 1
  );
}

/**
 * Inspects an initializer expression to see if it produces `msg(...)` values:
 * - `{ kind: "scalar" }` for `const X = msg("...")`
 * - `{ kind: "map" }` for `const X = { a: msg("..."), ... }`
 * - `{ kind: "arrayOfObjects", fields: Set<string> }` for `const X = [{ label: msg("..."), desc: msg("...") }]`
 * - `{ kind: "objectWithFields", fields: Set<string> }` for `const X = { label: msg("...") }`
 */
function classifyMsgInitializer(initNode, msgFnNames, msgScalarNames) {
  const expr = unwrapExpr(initNode);
  if (!expr) return null;
  if (isMsgCall(expr)) return { kind: "scalar" };
  if (expr.type === "CallExpression" && expr.callee?.type === "Identifier" && msgFnNames.has(expr.callee.name)) {
    return { kind: "scalar" };
  }
  if (expr.type === "Identifier" && msgScalarNames.has(expr.name)) {
    return { kind: "scalar" };
  }
  if (expr.type === "ObjectExpression") {
    let msgPropCount = 0;
    const msgFields = new Set();
    let totalProps = 0;
    for (const prop of expr.properties || []) {
      if (prop.type !== "Property") continue;
      totalProps++;
      const sub = classifyMsgInitializer(prop.value, msgFnNames, msgScalarNames);
      if (sub?.kind === "scalar") {
        msgPropCount++;
        const keyName = staticPropertyName(prop.key, prop.computed);
        if (keyName) msgFields.add(keyName);
      }
    }
    if (msgPropCount > 0) {
      if (msgPropCount === totalProps) {
        return { kind: "map", fields: msgFields };
      }
      return { kind: "objectWithFields", fields: msgFields };
    }
  }
  if (expr.type === "ArrayExpression") {
    const fields = new Set();
    let hasObjectElement = false;
    let hasScalarMsg = false;
    for (const el of expr.elements || []) {
      const u = unwrapExpr(el);
      if (!u) continue;
      if (isMsgCall(u)) {
        hasScalarMsg = true;
      } else if (u.type === "ObjectExpression") {
        hasObjectElement = true;
        for (const prop of u.properties || []) {
          if (prop.type !== "Property") continue;
          const keyName = staticPropertyName(prop.key, prop.computed);
          if (!keyName) continue;
          const sub = classifyMsgInitializer(prop.value, msgFnNames, msgScalarNames);
          if (sub?.kind === "scalar") fields.add(keyName);
        }
      }
    }
    if (hasObjectElement && fields.size > 0) return { kind: "arrayOfObjects", fields };
    if (hasScalarMsg) return { kind: "map", fields: new Set() };
  }
  return null;
}

function functionReturnsMsg(fnNode, localMsgSymbols) {
  let foundMsg = false;
  let foundNonMsg = false;

  function checkExpr(e) {
    const u = unwrapExpr(e);
    if (!u) return;
    if (isMsgCall(u)) {
      foundMsg = true;
      return;
    }
    if (u.type === "ConditionalExpression") {
      checkExpr(u.consequent);
      checkExpr(u.alternate);
      return;
    }
    if (u.type === "LogicalExpression") {
      checkExpr(u.left);
      checkExpr(u.right);
      return;
    }
    if (u.type === "MemberExpression" && u.object?.type === "Identifier") {
      const sym = localMsgSymbols.get(u.object.name);
      if (sym && sym.kind === "map") {
        foundMsg = true;
        return;
      }
    }
    if (u.type === "Identifier" && localMsgSymbols.get(u.name)?.kind === "scalar") {
      foundMsg = true;
      return;
    }
    if (u.type === "Literal" && (u.value === null || u.value === "")) return;
    if (u.type === "Identifier" && u.name === "undefined") return;
    foundNonMsg = true;
  }

  if (fnNode.body?.type === "BlockStatement") {
    walkWithParents(fnNode.body, [], (n) => {
      if (n !== fnNode && (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression")) {
        return false;
      }
      if (n.type === "ReturnStatement" && n.argument) {
        checkExpr(n.argument);
      }
    });
  } else if (fnNode.body) {
    checkExpr(fnNode.body);
  }
  return foundMsg && !foundNonMsg;
}

function isWrappedInTCall(parents) {
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i];
    if (p.type === "CallExpression" && p.callee?.type === "Identifier" && (p.callee.name === "t" || p.callee.name === "__t")) {
      return true;
    }
    if (
      p.type === "JSXExpressionContainer" ||
      p.type === "Property" ||
      p.type === "ReturnStatement" ||
      p.type === "VariableDeclarator" ||
      p.type === "AssignmentExpression"
    ) {
      // Allow `const x = s.label` or `{ label: s.label }` to be flagged unless wrapped in `t(...)` above
      break;
    }
  }
  return false;
}

function isInsideMsgProducerDecl(parents, producerNodes) {
  for (let i = parents.length - 1; i >= 0; i--) {
    if (producerNodes.has(parents[i])) return true;
  }
  return false;
}

/**
 * Audits a batch of TS/TSX source files for:
 * - Untranslated display object fields (literals, templates, conditionals)
 * - Untranslated returned display strings in view models & display helpers
 * - Un-`t()`-ed `msg()` consumers (intra-file and cross-file)
 * - Reasoned `i18n-ignore` exceptions and reasonless ignore errors
 */
export function auditDisplayStrings(files, repoRoot) {
  const parseSync = getParseSync();
  const fileSet = new Set(files);
  const parsedFiles = new Map();

  // Pass 1: Parse all files and collect local + exported msg() producers
  for (const file of files) {
    const code = file.code;
    const filePath = file.path;
    const isTsx = filePath.endsWith(".tsx") || filePath.endsWith(".jsx");
    const parsed = parseSync(filePath, code, { lang: isTsx ? "tsx" : "ts" });
    const offsets = lineOffsets(code);
    const ignores = parseIgnoreComments(code, parsed.comments, offsets);
    const localMsgSymbols = new Map();
    const exportedMsgSymbols = new Map();
    const imports = [];
    const msgProducerNodes = new Set();

    // Record imports
    for (const stmt of parsed.program.body || []) {
      if (stmt.type === "ImportDeclaration" && typeof stmt.source?.value === "string") {
        for (const spec of stmt.specifiers || []) {
          if (spec.type === "ImportSpecifier" && spec.imported?.type === "Identifier" && spec.local?.type === "Identifier") {
            imports.push({
              local: spec.local.name,
              imported: spec.imported.name,
              source: stmt.source.value,
            });
          }
        }
      }
    }

    // Two quick local passes: first constants/objects/arrays, then functions returning msg()
    const collectDecl = (decl, isExported) => {
      if (!decl) return;
      if (decl.type === "VariableDeclaration") {
        for (const d of decl.declarations || []) {
          if (d.id?.type !== "Identifier" || !d.init) continue;
          const info = classifyMsgInitializer(d.init, new Set(), new Set());
          if (info) {
            localMsgSymbols.set(d.id.name, info);
            msgProducerNodes.add(d);
            if (isExported) exportedMsgSymbols.set(d.id.name, info);
          }
        }
      }
    };

    for (const stmt of parsed.program.body || []) {
      if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
        collectDecl(stmt.declaration, true);
      } else if (stmt.type === "VariableDeclaration") {
        collectDecl(stmt, false);
      }
    }

    // Functions returning msg()
    const collectFn = (decl, isExported) => {
      if (decl?.type === "FunctionDeclaration" && decl.id?.name) {
        if (functionReturnsMsg(decl, localMsgSymbols)) {
          const info = { kind: "fn" };
          localMsgSymbols.set(decl.id.name, info);
          msgProducerNodes.add(decl);
          if (isExported) exportedMsgSymbols.set(decl.id.name, info);
        }
      }
    };
    for (const stmt of parsed.program.body || []) {
      if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
        collectFn(stmt.declaration, true);
      } else if (stmt.type === "FunctionDeclaration") {
        collectFn(stmt, false);
      }
    }

    // Handle `export { FOO }` re-exports
    for (const stmt of parsed.program.body || []) {
      if (stmt.type === "ExportNamedDeclaration" && !stmt.declaration && !stmt.source) {
        for (const spec of stmt.specifiers || []) {
          const localName = spec.local?.name;
          const exportName = spec.exported?.name;
          if (localName && exportName && localMsgSymbols.has(localName)) {
            exportedMsgSymbols.set(exportName, localMsgSymbols.get(localName));
          }
        }
      }
    }

    parsedFiles.set(filePath, {
      filePath,
      rel: path.relative(repoRoot, filePath).replace(/\\/g, "/"),
      code,
      parsed,
      offsets,
      ignores,
      localMsgSymbols,
      exportedMsgSymbols,
      imports,
      msgProducerNodes,
    });
  }

  const filePathSet = new Set(parsedFiles.keys());

  // Resolve imported msg() symbols + propagate local constants built from imported msg() functions (e.g. BOARD_OPTIONS = [{ label: planViewModeLabel("board") }])
  for (const entry of parsedFiles.values()) {
    for (const imp of entry.imports) {
      const target = resolveImportTarget(entry.filePath, imp.source, filePathSet);
      if (!target) continue;
      const targetEntry = parsedFiles.get(target);
      const sym = targetEntry?.exportedMsgSymbols.get(imp.imported);
      if (sym) {
        entry.localMsgSymbols.set(imp.local, sym);
      }
    }

    const msgFnNames = new Set(
      [...entry.localMsgSymbols.entries()].filter(([, v]) => v.kind === "fn").map(([k]) => k),
    );
    const msgScalarNames = new Set(
      [...entry.localMsgSymbols.entries()].filter(([, v]) => v.kind === "scalar").map(([k]) => k),
    );

    if (msgFnNames.size > 0 || msgScalarNames.size > 0) {
      const checkVar = (decl, isExported) => {
        if (decl?.type !== "VariableDeclaration") return;
        for (const d of decl.declarations || []) {
          if (d.id?.type !== "Identifier" || !d.init || entry.localMsgSymbols.has(d.id.name)) continue;
          const info = classifyMsgInitializer(d.init, msgFnNames, msgScalarNames);
          if (info) {
            entry.localMsgSymbols.set(d.id.name, info);
            entry.msgProducerNodes.add(d);
            if (isExported) entry.exportedMsgSymbols.set(d.id.name, info);
          }
        }
      };
      for (const stmt of entry.parsed.program.body || []) {
        if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) checkVar(stmt.declaration, true);
        else if (stmt.type === "VariableDeclaration") checkVar(stmt, false);
      }
    }
  }

  // Pass 2: Audit every file
  const untranslatedDisplayFields = [];
  const untranslatedViewModelReturns = [];
  const untranslatedMsgUsages = [];
  const exceptions = [];
  const reasonlessIgnores = [];
  const seenExceptionKeys = new Set();

  const recordException = (rel, ig, snippet) => {
    const key = `${rel}:${ig.line}`;
    if (seenExceptionKeys.has(key)) return;
    seenExceptionKeys.add(key);
    exceptions.push({ file: rel, line: ig.line, reason: ig.reason, snippet });
  };

  for (const entry of parsedFiles.values()) {
    const { rel, parsed, offsets, ignores, localMsgSymbols, msgProducerNodes } = entry;
    const isViewModelFile = VIEW_MODEL_FILE_RE.test(rel);

    for (const bad of ignores.reasonless) {
      reasonlessIgnores.push({ file: rel, line: bad.line, comment: bad.comment });
    }
    if (ignores.fileIgnore) {
      recordException(rel, ignores.fileIgnore, "<file>");
      continue;
    }

    // Track callback/loop parameter aliases to msg() array-of-objects symbols (e.g. `SETTINGS_SECTIONS.map((s) => ...)`)
    // Scoped by AST callback node so an unrelated `option` parameter in another function never collides.
    const scopedMsgItemParams = []; // Array<{ ownerNode, paramName, fields }>

    // Collect local variable names that are passed to `t(varName)` in this file so `const x = MAP[k]; return x ? t(x) : fallback` is recognized.
    const varsPassedToT = new Set();
    walkWithParents(parsed.program, [], (n) => {
      if (
        n.type === "CallExpression" &&
        n.callee?.type === "Identifier" &&
        (n.callee.name === "t" || n.callee.name === "__t") &&
        n.arguments?.[0]?.type === "Identifier"
      ) {
        varsPassedToT.add(n.arguments[0].name);
      }
    });

    // Track current enclosing function name stack
    const fnStack = [];

    const checkDisplayLeaf = (kind, label, leaf) => {
      const line = lineNumberFromOffsets(offsets, leaf.start);
      const ig = findIgnoreForLine(ignores, line);
      if (ig) {
        recordException(rel, ig, `${label}: ${JSON.stringify(leaf.text)}`);
        return;
      }
      if (kind === "field") {
        untranslatedDisplayFields.push({ file: rel, line, field: label, text: leaf.text, isTemplate: leaf.isTemplate });
      } else {
        untranslatedViewModelReturns.push({ file: rel, line, fn: label, text: leaf.text, isTemplate: leaf.isTemplate });
      }
    };

    const flaggedOffsets = new Set();

    walkWithParents(parsed.program, [], (node, parents) => {
      // 1. Track function declarations / expressions for view-model return auditing
      if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
        let name = node.id?.name ?? "";
        if (!name && parents.length > 0) {
          const parent = parents[parents.length - 1];
          if (parent.type === "VariableDeclarator" && parent.id?.type === "Identifier") name = parent.id.name;
          else if (parent.type === "Property") name = staticPropertyName(parent.key, parent.computed) ?? "";
        }
        // Check if this arrow/fn is a callback on a msg() arrayOfObjects (e.g. SETTINGS_SECTIONS.map((s) => ...))
        const parent = parents[parents.length - 1];
        if (
          parent?.type === "CallExpression" &&
          parent.callee?.type === "MemberExpression" &&
          parent.callee.object?.type === "Identifier" &&
          parent.callee.property?.type === "Identifier" &&
          ["map", "forEach", "filter", "find", "flatMap", "some", "every"].includes(parent.callee.property.name)
        ) {
          const sym = localMsgSymbols.get(parent.callee.object.name);
          if (sym?.kind === "arrayOfObjects" && node.params?.[0]?.type === "Identifier") {
            scopedMsgItemParams.push({ ownerNode: node, paramName: node.params[0].name, fields: sym.fields });
          }
        }
        fnStack.push({ node, name });
        // Check arrow function concise body directly for display-returning helpers
        if (node.type === "ArrowFunctionExpression" && node.body?.type !== "BlockStatement") {
          const isDisplayFn = DISPLAY_FN_NAME_RE.test(name);
          if (isDisplayFn || isViewModelFile) {
            const leaves = collectUntranslatedLeaves(node.body, !isDisplayFn);
            for (const leaf of leaves) {
              if (!flaggedOffsets.has(leaf.start)) {
                flaggedOffsets.add(leaf.start);
                checkDisplayLeaf("return", name || "<arrow>", leaf);
              }
            }
          }
        }
        return;
      }

      // 2. Track `for (const s of SETTINGS_SECTIONS)` bindings
      if (
        node.type === "ForOfStatement" &&
        node.right?.type === "Identifier" &&
        node.left?.type === "VariableDeclaration"
      ) {
        const sym = localMsgSymbols.get(node.right.name);
        const declId = node.left.declarations?.[0]?.id;
        if (sym?.kind === "arrayOfObjects" && declId?.type === "Identifier") {
          scopedMsgItemParams.push({ ownerNode: node, paramName: declId.name, fields: sym.fields });
        }
      }

      // 3. Object literal display properties: `{ label: "...", description: ... }`
      if (node.type === "Property") {
        const parent = parents[parents.length - 1];
        if (parent?.type === "ObjectExpression") {
          const propName = staticPropertyName(node.key, node.computed);
          if (propName && DISPLAY_FIELD_NAMES.has(propName)) {
            const leaves = collectUntranslatedLeaves(node.value, false);
            for (const leaf of leaves) {
              if (!flaggedOffsets.has(leaf.start)) {
                flaggedOffsets.add(leaf.start);
                checkDisplayLeaf("field", propName, leaf);
              }
            }
          }
        }
      }

      // 4. JSX expression attributes in DISPLAY_FIELD_NAMES (e.g. `label={a ? "X" : "Y"}`, `title={`Foo ${x}`}`)
      if (node.type === "JSXAttribute" && node.value?.type === "JSXExpressionContainer") {
        const attrName = node.name?.type === "JSXIdentifier" ? node.name.name : null;
        if (attrName && DISPLAY_FIELD_NAMES.has(attrName)) {
          const leaves = collectUntranslatedLeaves(node.value.expression, false);
          for (const leaf of leaves) {
            if (!flaggedOffsets.has(leaf.start)) {
              flaggedOffsets.add(leaf.start);
              checkDisplayLeaf("field", `jsx:${attrName}`, leaf);
            }
          }
        }
      }

      // 5. Local display variables (`const menuLabel = mobile ? "More actions" : "Settings"`, `const FOO_LABELS = { ... }`)
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
        const varName = node.id.name;
        if (DISPLAY_FIELD_NAMES.has(varName)) {
          const leaves = collectUntranslatedLeaves(node.init, false);
          for (const leaf of leaves) {
            if (!flaggedOffsets.has(leaf.start)) {
              flaggedOffsets.add(leaf.start);
              checkDisplayLeaf("field", `var:${varName}`, leaf);
            }
          }
        } else if (DISPLAY_CONST_NAME_RE.test(varName)) {
          const u = unwrapExpr(node.init);
          if (u?.type === "ObjectExpression") {
            for (const prop of u.properties || []) {
              if (prop.type !== "Property") continue;
              const leaves = collectUntranslatedLeaves(prop.value, false);
              for (const leaf of leaves) {
                if (!flaggedOffsets.has(leaf.start)) {
                  flaggedOffsets.add(leaf.start);
                  checkDisplayLeaf("return", varName, leaf);
                }
              }
            }
          } else {
            const leaves = collectUntranslatedLeaves(node.init, false);
            for (const leaf of leaves) {
              if (!flaggedOffsets.has(leaf.start)) {
                flaggedOffsets.add(leaf.start);
                checkDisplayLeaf("return", varName, leaf);
              }
            }
          }
        }
      }

      // 6. Return statements in display-returning functions or view-model files
      if (node.type === "ReturnStatement" && node.argument) {
        // Find nearest enclosing function
        let enclosing = null;
        for (let i = parents.length - 1; i >= 0; i--) {
          const p = parents[i];
          if (p.type === "FunctionDeclaration" || p.type === "FunctionExpression" || p.type === "ArrowFunctionExpression") {
            enclosing = fnStack.find((f) => f.node === p) ?? { name: p.id?.name ?? "" };
            break;
          }
        }
        const fnName = enclosing?.name ?? "";
        const isDisplayFn = DISPLAY_FN_NAME_RE.test(fnName);
        if (isDisplayFn || isViewModelFile) {
          const leaves = collectUntranslatedLeaves(node.argument, !isDisplayFn);
          for (const leaf of leaves) {
            if (!flaggedOffsets.has(leaf.start)) {
              flaggedOffsets.add(leaf.start);
              checkDisplayLeaf("return", fnName || "<return>", leaf);
            }
          }
        }
      }

      // 7. Un-`t()`-ed `msg()` consumers
      if (isInsideMsgProducerDecl(parents, msgProducerNodes)) return;

      // Helper: check if a msg() expression is directly assigned to a local variable that is passed to `t(varName)`
      const isBoundToTranslatedVar = () => {
        for (let i = parents.length - 1; i >= 0; i--) {
          const p = parents[i];
          if (p.type === "VariableDeclarator" && p.id?.type === "Identifier" && varsPassedToT.has(p.id.name)) {
            return true;
          }
          if (p.type === "BlockStatement" || p.type === "ObjectExpression" || p.type === "JSXExpressionContainer") {
            break;
          }
        }
        return false;
      };

      // 7a. Member access on a msg() map (`KIND_LABELS[k]`) or msg() array item (`s.label`, `s.desc`)
      if (node.type === "MemberExpression" && node.object?.type === "Identifier") {
        const objName = node.object.name;
        const propName = !node.computed && node.property?.type === "Identifier" ? node.property.name : null;
        const sym = localMsgSymbols.get(objName);
        const activeScoped = scopedMsgItemParams.find(
          (entry) => entry.paramName === objName && parents.includes(entry.ownerNode),
        );
        const itemFields = activeScoped?.fields;
        const isMsgMapRead = sym?.kind === "map" && propName !== "length" && propName !== "map" && propName !== "filter";
        const isMsgObjFieldRead = Boolean(sym?.kind === "objectWithFields" && propName && sym.fields.has(propName));
        const isMsgItemFieldRead = Boolean(itemFields && propName && itemFields.has(propName));

        if ((isMsgMapRead || isMsgObjFieldRead || isMsgItemFieldRead) && !isWrappedInTCall(parents) && !isBoundToTranslatedVar()) {
          // Ignore safe condition-only checks like `if (MAP[k])`, `a && MAP[k] ? t(MAP[k]) : ""`, `!MAP[k]`
          let isConditionOnly = false;
          let child = node;
          for (let i = parents.length - 1; i >= 0; i--) {
            const p = parents[i];
            if ((p.type === "IfStatement" || p.type === "ConditionalExpression") && p.test === child) {
              isConditionOnly = true;
              break;
            }
            if (p.type === "UnaryExpression" && p.operator === "!") {
              isConditionOnly = true;
              break;
            }
            if (p.type === "LogicalExpression" && p.operator === "&&" && p.left === child) {
              isConditionOnly = true;
              break;
            }
            if (p.type === "LogicalExpression" || p.type === "BinaryExpression" || p.type === "UnaryExpression") {
              child = p;
              continue;
            }
            break;
          }
          // Ignore React JSX `key={item.label}` identity props
          const jsxAttrParent = parents.length >= 2 && parents[parents.length - 1]?.type === "JSXExpressionContainer" && parents[parents.length - 2]?.type === "JSXAttribute"
            ? parents[parents.length - 2]
            : null;
          if (jsxAttrParent?.name?.type === "JSXIdentifier" && jsxAttrParent.name.name === "key") {
            isConditionOnly = true;
          }
          if (!isConditionOnly) {
            const line = lineNumberFromOffsets(offsets, node.start);
            const ig = findIgnoreForLine(ignores, line);
            const exprText = propName ? `${objName}.${propName}` : `${objName}[…]`;
            if (ig) {
              recordException(rel, ig, `msg:${exprText}`);
            } else {
              untranslatedMsgUsages.push({ file: rel, line, expr: exprText });
            }
          }
        }
      }

      // 7b. Direct call to a `msg()`-returning function (`planViewModeLabel("board")`) outside `t(...)` and outside producer declarations
      if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
        const fnName = node.callee.name;
        if (localMsgSymbols.get(fnName)?.kind === "fn" && !isWrappedInTCall(parents) && !isBoundToTranslatedVar()) {
          const line = lineNumberFromOffsets(offsets, node.start);
          const ig = findIgnoreForLine(ignores, line);
          if (ig) {
            recordException(rel, ig, `msg:${fnName}()`);
          } else {
            untranslatedMsgUsages.push({ file: rel, line, expr: `${fnName}()` });
          }
        }
      }
    });
  }

  return {
    untranslatedDisplayFields,
    untranslatedViewModelReturns,
    untranslatedMsgUsages,
    exceptions,
    reasonlessIgnores,
  };
}

import { createRequire } from "node:module";
import path from "node:path";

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

export const I18N_VIRTUAL_SPECIFIER = "#domios-i18n";

/** Host DOM attributes whose string-literal values are pure visible UI chrome. */
export const TRANSLATABLE_HOST_ATTRS = new Set(["title", "placeholder", "aria-label"]);

/**
 * Short explicit allowlist of audited Domios components whose literal `title`, `placeholder`,
 * or `aria-label` props are forwarded straight to a host DOM element and never stored, compared, or sent.
 */
export const CHECKED_ATTRIBUTE_COMPONENTS = Object.freeze({
  // src/components/shared/Button.tsx -> spreads props onto <button>
  Button: new Set(["title", "aria-label"]),
  // src/components/shared/LiquidToggle.tsx -> spreads props onto <button role="switch">
  LiquidToggle: new Set(["title", "aria-label"]),
  // src/components/shared/LiquidToggle.tsx -> spreads buttonProps onto <button role="switch">
  LiquidFlip: new Set(["title", "aria-label"]),
  // src/components/shared/RowMenuButton.tsx -> forwards title onto <button title={title ?? label}>
  RowMenuButton: new Set(["title"]),
  // src/components/Sidebar/SidebarNavButton.tsx -> forwards title onto <button title={title ?? label}>
  SidebarNavButton: new Set(["title"]),
  // src/components/shared/DropdownMenu.tsx -> uses placeholder & aria-label strictly for trigger display/a11y
  DropdownSelect: new Set(["placeholder", "aria-label"]),
});

/** Elements whose literal text content is code, markup, or vector data rather than UI prose. */
export const NON_UI_TAGS = new Set(["style", "script", "svg", "path", "code", "pre", "kbd"]);

/**
 * Inline phrasing elements that typically sit inside a single sentence (`Press <code>Esc</code> to exit`).
 * When mixed with JSXText in the same parent, the whole sentence must use explicit `t()` instead of fragments.
 */
const INLINE_PHRASING_TAGS = new Set(["a", "abbr", "b", "br", "code", "em", "i", "kbd", "mark", "q", "s", "small", "span", "strong", "sub", "sup", "u"]);

const HTML_ENTITIES = {
  apos: "'",
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
  nbsp: "\u00a0",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
  times: "×",
  rsaquo: "›",
  lsaquo: "‹",
  rarr: "→",
  larr: "←",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

function decodeJsxEntities(text) {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
    }
    if (entity.startsWith("#")) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
    }
    return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, entity) ? HTML_ENTITIES[entity] : match;
  });
}

/** Normalize JSXText whitespace and HTML entities the same way React's JSX transform does. */
export function cleanJsxText(raw) {
  const lines = raw.split(/\r\n|\n|\r/);
  let str = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\t/g, " ");
    const isFirst = i === 0;
    const isLast = i === lines.length - 1;
    if (!isFirst) line = line.replace(/^[ ]+/, "");
    if (!isLast) line = line.replace(/[ ]+$/, "");
    if (line) {
      if (str && !isFirst) str += " ";
      str += line;
    }
  }
  return decodeJsxEntities(str);
}

export function isMeaningfulUiText(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!/[A-Za-z]/.test(trimmed)) return false;
  if (/^(https?:\/\/|mailto:|data:|\/api\/|var\(--|#[0-9a-fA-F]{3,8}$)/.test(trimmed)) return false;
  // Skip code/identifier tokens, JSON templates, and literal Windows/POSIX paths used as placeholder examples.
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(trimmed)) return false;
  if (/^\{.*\}$/.test(trimmed)) return false;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  return true;
}

export function isHostElementTag(tagName) {
  return /^[a-z][a-z0-9-]*$/.test(tagName);
}

export function isTranslatableFile(filePath) {
  const normalized = filePath.replace(/\\/g, "/");
  if (!normalized.endsWith(".tsx")) return false;
  if (/\.(test|spec|testdata)\.tsx$/.test(normalized)) return false;
  if (/(^|\/)(__tests__|test)\//.test(normalized)) return false;
  if (/(^|\/)src\/i18n\//.test(normalized)) return false;
  return /(^|\/)(src|packages\/chat-ui\/src)\//.test(normalized);
}

function getTagName(opening) {
  const n = opening?.name;
  if (!n) return "";
  if (n.type === "JSXIdentifier") return n.name;
  if (n.type === "JSXMemberExpression") return `${n.object?.name ?? ""}.${n.property?.name ?? ""}`;
  return "";
}

function hasIgnoreAttribute(opening) {
  if (!opening?.attributes) return false;
  for (const attr of opening.attributes) {
    if (attr.type !== "JSXAttribute") continue;
    const name = attr.name?.type === "JSXIdentifier" ? attr.name.name : "";
    if (name === "data-i18n-ignore") return true;
    if (name === "translate" && attr.value?.type === "Literal" && attr.value.value === "no") return true;
  }
  return false;
}

function isPureIconElement(node) {
  if (node.type !== "JSXElement") return false;
  if (node.children && node.children.length > 0) return false;
  const tag = getTagName(node.openingElement);
  // Self-closing PascalCase icons (<Settings size={15} />) or <svg /> without text children
  return /^[A-Z]/.test(tag) || tag === "svg";
}

function isDecorativeSpan(node) {
  if (node.type !== "JSXElement") return false;
  const tag = getTagName(node.openingElement);
  if (tag !== "span") return false;
  if (node.children && node.children.length > 0) return false;
  return Boolean(
    node.openingElement.attributes?.some(
      (a) => a.type === "JSXAttribute" && a.name?.type === "JSXIdentifier" && a.name.name === "aria-hidden",
    ),
  );
}

/**
 * Determines whether a JSXElement/JSXFragment's children form a mixed sentence (e.g. `Open task {name}`
 * or `Press <code>Esc</code> to exit`) rather than standalone UI text (optionally beside an icon).
 */
function classifyElementChildren(children) {
  const meaningfulTexts = [];
  let hasDynamicExpression = false;
  let hasInlineElement = false;
  let hasOtherElement = false;

  for (const child of children) {
    if (child.type === "JSXText") {
      const cleaned = cleanJsxText(child.value ?? child.raw ?? "");
      if (cleaned.trim()) {
        meaningfulTexts.push({ node: child, cleaned });
      }
    } else if (child.type === "JSXExpressionContainer") {
      if (child.expression && child.expression.type !== "JSXEmptyExpression") {
        hasDynamicExpression = true;
      }
    } else if (child.type === "JSXElement") {
      if (isPureIconElement(child) || isDecorativeSpan(child)) continue;
      const tag = getTagName(child.openingElement);
      if (INLINE_PHRASING_TAGS.has(tag)) hasInlineElement = true;
      else hasOtherElement = true;
    } else if (child.type === "JSXFragment") {
      hasOtherElement = true;
    }
  }

  const alphaTexts = meaningfulTexts.filter((entry) => isMeaningfulUiText(entry.cleaned));
  if (alphaTexts.length === 0) return { kind: "none", alphaTexts: [] };

  // Any dynamic expression or inline phrasing sibling or multiple text runs around elements makes it mixed.
  if (hasDynamicExpression || hasInlineElement || (alphaTexts.length > 1 && hasOtherElement)) {
    return { kind: "mixed", alphaTexts, hasDynamicExpression, hasInlineElement };
  }
  return { kind: "standalone", alphaTexts };
}

function walkAst(node, ctx, visitor) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, ctx, visitor);
    return;
  }
  if (!node.type) return;
  const nextCtx = visitor(node, ctx) ?? ctx;
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") continue;
    const val = node[key];
    if (val && typeof val === "object") walkAst(val, nextCtx, visitor);
  }
}

/**
 * Inspects a TSX/TS source file and returns:
 * - `edits`: exact spans to wrap with `__t(...)`
 * - `wrapped`: metadata for each auto-wrapped literal
 * - `mixedSentences`: mixed JSX elements skipped by the transform (need explicit `t()`/`tp()`)
 * - `uncheckedComponentAttrs`: literal `title`/`placeholder`/`aria-label`/`label`/`description` on unchecked components
 * - `explicitCalls`: explicit `t(...)` / `tp(...)` calls found in source
 */
export function analyzeSource(code, filename = "file.tsx") {
  const isTsx = filename.endsWith(".tsx") || filename.endsWith(".jsx");
  const parseSync = getParseSync();
  const parsed = parseSync(filename, code, { lang: isTsx ? "tsx" : "ts" });

  const edits = [];
  const wrapped = [];
  const mixedSentences = [];
  const uncheckedComponentAttrs = [];
  const explicitCalls = [];

  walkAst(parsed.program, { ignored: false }, (node, ctx) => {
    // Track explicit t(...) / tp(...) calls anywhere in TS/TSX
    if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
      const fnName = node.callee.name;
      if (fnName === "t" && node.arguments.length >= 1 && node.arguments[0]?.type === "Literal" && typeof node.arguments[0].value === "string") {
        const ctxArg = node.arguments[2]?.type === "Literal" && typeof node.arguments[2].value === "string"
          ? node.arguments[2].value
          : undefined;
        explicitCalls.push({ kind: "t", key: node.arguments[0].value, ctx: ctxArg, start: node.start });
      } else if (
        fnName === "msg" &&
        node.arguments.length >= 1 &&
        node.arguments[0]?.type === "Literal" &&
        typeof node.arguments[0].value === "string"
      ) {
        explicitCalls.push({ kind: "msg", key: node.arguments[0].value, start: node.start });
      } else if (
        fnName === "tp" &&
        node.arguments.length >= 2 &&
        node.arguments[0]?.type === "Literal" &&
        typeof node.arguments[0].value === "string" &&
        node.arguments[1]?.type === "Literal" &&
        typeof node.arguments[1].value === "string"
      ) {
        const ctxArg = node.arguments[4]?.type === "Literal" && typeof node.arguments[4].value === "string"
          ? node.arguments[4].value
          : undefined;
        explicitCalls.push({ kind: "tp", one: node.arguments[0].value, key: node.arguments[1].value, ctx: ctxArg, start: node.start });
      }
    }

    if (!isTsx) return ctx;

    if (node.type === "JSXElement" || node.type === "JSXFragment") {
      const opening = node.type === "JSXElement" ? node.openingElement : null;
      const tag = opening ? getTagName(opening) : "";
      const ignored = ctx.ignored || (opening ? NON_UI_TAGS.has(tag) || hasIgnoreAttribute(opening) : false);

      // Inspect attributes on this opening element (even if its children are non-UI like <svg aria-label="...">)
      if (opening && !ctx.ignored && !hasIgnoreAttribute(opening)) {
        const isHost = isHostElementTag(tag);
        const allowlistedAttrs = !isHost && Object.prototype.hasOwnProperty.call(CHECKED_ATTRIBUTE_COMPONENTS, tag)
          ? CHECKED_ATTRIBUTE_COMPONENTS[tag]
          : null;

        for (const attr of opening.attributes || []) {
          if (attr.type !== "JSXAttribute" || !attr.value) continue;
          const attrName = attr.name?.type === "JSXIdentifier" ? attr.name.name : "";
          if (attr.value.type !== "Literal" || typeof attr.value.value !== "string") continue;
          const val = attr.value.value;
          if (!isMeaningfulUiText(val)) continue;

          if (isHost && TRANSLATABLE_HOST_ATTRS.has(attrName)) {
            const replacement = `{__t(${JSON.stringify(val)})}`;
            edits.push({ start: attr.value.start, end: attr.value.end, replacement });
            wrapped.push({ kind: "attr", tag, attr: attrName, key: val, start: attr.value.start });
          } else if (allowlistedAttrs && allowlistedAttrs.has(attrName)) {
            const replacement = `{__t(${JSON.stringify(val)})}`;
            edits.push({ start: attr.value.start, end: attr.value.end, replacement });
            wrapped.push({ kind: "attr-allowlisted", tag, attr: attrName, key: val, start: attr.value.start });
          } else if (!isHost && (TRANSLATABLE_HOST_ATTRS.has(attrName) || attrName === "label" || attrName === "description" || attrName === "ariaLabel")) {
            uncheckedComponentAttrs.push({ tag, attr: attrName, text: val, start: attr.value.start });
          }
        }
      }

      if (!ignored) {
        const classification = classifyElementChildren(node.children || []);
        if (classification.kind === "standalone") {
          for (const { node: textNode, cleaned } of classification.alphaTexts) {
            const leadingSpace = /^\s/.test(cleaned) ? '{" "}' : "";
            const trailingSpace = /\s$/.test(cleaned) ? '{" "}' : "";
            const key = cleaned.trim();
            const replacement = `${leadingSpace}{__t(${JSON.stringify(key)})}${trailingSpace}`;
            edits.push({ start: textNode.start, end: textNode.end, replacement });
            wrapped.push({ kind: "text", tag, key, start: textNode.start });
          }
        } else if (classification.kind === "mixed") {
          const preview = (node.children || [])
            .map((ch) => {
              if (ch.type === "JSXText") return cleanJsxText(ch.value ?? ch.raw ?? "");
              if (ch.type === "JSXExpressionContainer") return "{…}";
              if (ch.type === "JSXElement") return `<${getTagName(ch.openingElement)}>`;
              return "";
            })
            .join("")
            .trim();
          mixedSentences.push({ tag, preview, start: node.start });
        }
      }

      return { ignored };
    }

    return ctx;
  });

  return { edits, wrapped, mixedSentences, uncheckedComponentAttrs, explicitCalls };
}

/**
 * Transforms a `.tsx` source string by wrapping standalone literal JSX text and audited
 * literal UI attributes in `__t("...")`, injecting the import only when needed.
 */
export function transformSource(code, filename, options = {}) {
  const importSpecifier = options.importSpecifier ?? I18N_VIRTUAL_SPECIFIER;
  const analysis = analyzeSource(code, filename);
  if (analysis.edits.length === 0) {
    return { code, changed: false, ...analysis };
  }

  // Apply edits from end to start so UTF-16 offsets remain exact.
  const sorted = [...analysis.edits].sort((a, b) => b.start - a.start);
  let out = code;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  const importLine = `import { t as __t } from ${JSON.stringify(importSpecifier)};\n`;
  out = importLine + out;
  return { code: out, changed: true, ...analysis };
}

export function resolveI18nModulePath(rootDir) {
  return path.resolve(rootDir, "src/i18n/index.ts");
}

import { parseDomiosAttributes } from "@codeterm/chat-core";

export const MAX_LOCAL_IMAGES = 16;

export interface LocalImageInput {
  type: "localImage";
  path: string;
}

const MAX_DEPTH = 64;
const DOMIOS_OPEN = "<domios";
const DOMIOS_CLOSE = "</domios>";
const TIP_OPEN = "<tip>";
const TIP_CLOSE = "</tip>";

// Matches codeterm-wire FrameKind::ALL except Neighbor (untrusted remote peer).
const ALLOWED_FRAME_SENDERS = new Set([
  "tab", "report", "system", "reminder", "mesh", "telegram",
  "pebble", "plugin", "plugin_config", "system_prompt", "voice", "app",
]);

// Matches codeterm-wire envelope/markup.rs CONTEXT_TAGS plus tool/transcript wrappers.
const CONTEXT_TAGS = new Set([
  "context", "quoted-context", "quoted_context",
  "handoff", "provider-handoff", "provider_handoff",
  "environment_context", "system-reminder",
  "instructions", "INSTRUCTIONS",
  "previous_messages", "conversation_history",
  "tool_result", "tool_output", "transcript",
]);

const RAW_HTML_TAGS = new Set([
  "script", "style", "title", "textarea", "xmp",
  "iframe", "noembed", "noframes", "noscript", "plaintext",
]);

function isTagBoundary(char: string | undefined): boolean {
  return char === undefined || char === " " || char === "\t" || char === "\r" || char === "\n" || char === "/" || char === ">";
}

function openingEnd(text: string, start: number): number | null {
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (ch === "<" && i > start && !quoted) return null;
    else if (ch === ">" && !quoted) return i + 1;
  }
  return null;
}

function quotedTagEnd(text: string, start: number): number | null {
  let quote: string | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return null;
}

function tagName(text: string, start: number): { name: string; closing: boolean } | null {
  if (text[start] !== "<") return null;
  let pos = start + 1;
  const closing = text[pos] === "/";
  if (closing) pos++;
  const first = text.charCodeAt(pos);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return null;
  const nameStart = pos;
  while (pos < text.length) {
    const code = text.charCodeAt(pos);
    const ok = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57) || code === 45 || code === 95;
    if (!ok) break;
    pos++;
  }
  if (pos === nameStart || !isTagBoundary(text[pos])) return null;
  return { name: text.slice(nameStart, pos), closing };
}

function tipEnd(text: string, start: number): number | null {
  if (!text.startsWith(TIP_OPEN, start)) return null;
  let depth = 1;
  let pos = start + TIP_OPEN.length;
  while (pos < text.length) {
    if (text.startsWith(TIP_OPEN, pos)) {
      depth++;
      pos += TIP_OPEN.length;
    } else if (text.startsWith(TIP_CLOSE, pos)) {
      depth--;
      pos += TIP_CLOSE.length;
      if (depth === 0) return pos;
    } else {
      pos++;
    }
  }
  return null;
}

function contextEnd(text: string, start: number): number | null {
  const open = tagName(text, start);
  if (!open || open.closing || !CONTEXT_TAGS.has(open.name)) return null;
  const firstEnd = quotedTagEnd(text, start);
  if (firstEnd === null) return text.length;
  if (text.slice(start, firstEnd).endsWith("/>")) return firstEnd;
  const stack = [open.name];
  let at = firstEnd;
  while (at < text.length) {
    if (text.startsWith("<!--", at)) {
      if (text.startsWith("<!-->", at)) { at += 5; continue; }
      const a = text.indexOf("-->", at + 4);
      const b = text.indexOf("--!>", at + 4);
      const close = a >= 0 && b >= 0 ? Math.min(a + 3, b + 4) : a >= 0 ? a + 3 : b >= 0 ? b + 4 : -1;
      if (close < 0) return text.length;
      at = close;
      continue;
    }
    if (text.startsWith("<![CDATA[", at)) {
      const end = text.indexOf("]]>", at + 9);
      if (end < 0) return text.length;
      at = end + 3;
      continue;
    }
    if (text.startsWith("<!", at) || text.startsWith("<?", at)) {
      const end = quotedTagEnd(text, at);
      if (end === null) return text.length;
      at = end;
      continue;
    }
    if (text[at] === "`") {
      let width = 1;
      while (text[at + width] === "`") width++;
      if (width < 3) {
        const delim = "`".repeat(width);
        const end = text.indexOf(delim, at + width);
        if (end >= 0) { at = end + width; continue; }
      }
      at += width;
      continue;
    }
    const inner = tagName(text, at);
    if (!inner) { at++; continue; }
    const end = quotedTagEnd(text, at);
    if (end === null) return text.length;
    const token = text.slice(at, end);
    if (CONTEXT_TAGS.has(inner.name)) {
      if (inner.closing) {
        if (stack[stack.length - 1] !== inner.name || token.slice(2 + inner.name.length, -1).trim()) {
          return text.length;
        }
        stack.pop();
        if (!stack.length) return end;
      } else if (!token.endsWith("/>")) {
        stack.push(inner.name);
      }
    } else if (!inner.closing && RAW_HTML_TAGS.has(inner.name.toLowerCase())) {
      const lower = inner.name.toLowerCase();
      if (lower === "plaintext") return text.length;
      let scan = end;
      let closed = false;
      while (scan < text.length) {
        const lt = text.indexOf("<", scan);
        if (lt < 0) break;
        const closeTag = tagName(text, lt);
        if (closeTag && closeTag.closing && closeTag.name.toLowerCase() === lower) {
          const closeEnd = quotedTagEnd(text, lt);
          if (closeEnd === null) return text.length;
          at = closeEnd;
          closed = true;
          break;
        }
        scan = lt + 1;
      }
      if (!closed) return text.length;
      continue;
    }
    at = end;
  }
  return text.length;
}

function isFrameTrailer(rest: string): boolean {
  let cursor = rest.trimStart();
  while (cursor.startsWith(TIP_OPEN)) {
    const end = tipEnd(cursor, 0);
    if (end === null) return false;
    cursor = cursor.slice(end).trimStart();
  }
  return cursor.startsWith(DOMIOS_CLOSE);
}

function quotedEnd(text: string, offset: number, forFrameExtent: boolean): number | null {
  if (offset === 0 || text[offset - 1] === "\n") {
    const nl = text.indexOf("\n", offset);
    const lineEnd = nl < 0 ? text.length : nl + 1;
    const line = text.slice(offset, lineEnd);
    if (/^(?: {4}|\t| {0,3}>)/.test(line)) {
      if (forFrameExtent) {
        const close = line.indexOf(DOMIOS_CLOSE);
        if (close >= 0) return close > 0 ? offset + close : null;
      }
      return lineEnd;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const count = fence[1].length;
      let cursor = lineEnd;
      while (cursor < text.length) {
        const nextNl = text.indexOf("\n", cursor);
        const end = nextNl < 0 ? text.length : nextNl + 1;
        const nextLine = text.slice(cursor, end);
        const trimmed = nextLine.trim();
        if (trimmed.length >= count && [...trimmed].every(ch => ch === marker)) return end;
        if (forFrameExtent) {
          const stripped = nextLine.replace(/^ +/, "");
          const indent = nextLine.length - stripped.length;
          if (indent <= 3) {
            let run = 0;
            while (stripped[run] === marker) run++;
            if (run >= count && isFrameTrailer(nextLine.slice(indent + run))) {
              return cursor + indent + run;
            }
          }
        }
        cursor = end;
      }
      if (forFrameExtent) {
        let search = lineEnd;
        while (search < text.length) {
          const close = text.indexOf(DOMIOS_CLOSE, search);
          if (close < 0) break;
          const after = text.slice(close + DOMIOS_CLOSE.length);
          if (!after.trim() || after.startsWith(DOMIOS_OPEN)) return close;
          search = close + DOMIOS_CLOSE.length;
        }
      }
      return text.length;
    }
  }
  if (text[offset] === "<") {
    const ctx = contextEnd(text, offset);
    if (ctx !== null) return ctx;
    if (!forFrameExtent && text.startsWith(TIP_OPEN, offset)) {
      const end = tipEnd(text, offset);
      if (end !== null) return end;
    }
  }
  if (text[offset] === "`") {
    let width = 1;
    while (text[offset + width] === "`") width++;
    let cursor = offset + width;
    while (cursor < text.length) {
      const next = text.indexOf("`", cursor);
      if (next < 0) return null;
      let runEnd = next + 1;
      while (text[runEnd] === "`") runEnd++;
      if (runEnd - next === width) {
        if (forFrameExtent && width < 3) {
          const inner = text.slice(offset + width, next);
          if ((inner.includes(DOMIOS_CLOSE) && !inner.includes(DOMIOS_OPEN)) || inner.includes(TIP_OPEN)) {
            return null;
          }
        }
        return runEnd;
      }
      cursor = runEnd;
    }
    return null;
  }
  return null;
}

interface DomiosOpening {
  end: number;
  selfClosing: boolean;
  attrs: Record<string, string>;
}

function parseDomiosOpening(text: string, start: number): DomiosOpening | null {
  if (!text.startsWith(DOMIOS_OPEN, start)) return null;
  if (!isTagBoundary(text[start + DOMIOS_OPEN.length])) return null;
  const end = openingEnd(text, start);
  if (end === null) return null;
  const selfClosing = text.slice(start, end).endsWith("/>");
  const rawAttrs = text.slice(start + DOMIOS_OPEN.length, end - (selfClosing ? 2 : 1)).trimEnd();
  const attrs = parseDomiosAttributes(rawAttrs);
  if (!attrs) return null;
  return { end, selfClosing, attrs };
}

function frameCloseEnd(text: string, afterOpen: number): number | null {
  let cursor = afterOpen;
  let nested = 0;
  while (cursor < text.length) {
    const quoted = quotedEnd(text, cursor, true);
    if (quoted !== null) { cursor = quoted; continue; }
    if (text.startsWith(DOMIOS_CLOSE, cursor)) {
      cursor += DOMIOS_CLOSE.length;
      if (nested === 0) return cursor;
      nested--;
      continue;
    }
    if (text.startsWith(DOMIOS_OPEN, cursor)) {
      const open = parseDomiosOpening(text, cursor);
      if (open) {
        if (!open.selfClosing) nested++;
        cursor = open.end;
        continue;
      }
    }
    cursor++;
  }
  return null;
}

function collectLocalImages(text: string, depth: number, out: LocalImageInput[], seen: Set<string>): void {
  if (depth >= MAX_DEPTH || out.length >= MAX_LOCAL_IMAGES) return;
  let offset = 0;
  while (offset < text.length && out.length < MAX_LOCAL_IMAGES) {
    const quoted = quotedEnd(text, offset, false);
    if (quoted !== null) { offset = quoted; continue; }
    if (text.startsWith(DOMIOS_OPEN, offset)) {
      const open = parseDomiosOpening(text, offset);
      if (open) {
        if (open.selfClosing) {
          if (open.attrs.type === "attachment" && open.attrs.kind === "image"
            && open.attrs.from === undefined && open.attrs.path) {
            if (!seen.has(open.attrs.path)) {
              seen.add(open.attrs.path);
              out.push({ type: "localImage", path: open.attrs.path });
            }
          }
          offset = open.end;
          continue;
        }
        if (open.attrs.from !== undefined) {
          const closeEnd = frameCloseEnd(text, open.end);
          if (closeEnd === null) {
            // Skip unclosed neighbor frames and unclosed line-start frames.
            if (open.attrs.from === "neighbor" || offset === 0 || text[offset - 1] === "\n") return;
            offset = open.end;
            continue;
          }
          if (ALLOWED_FRAME_SENDERS.has(open.attrs.from)) {
            collectLocalImages(text.slice(open.end, closeEnd - DOMIOS_CLOSE.length), depth + 1, out, seen);
          }
          offset = closeEnd;
          continue;
        }
      }
    }
    offset++;
  }
}

/** Extracts path-only Codex `localImage` parts from `<domios type="attachment" kind="image">` tags. */
export function localImageInputs(text: string): LocalImageInput[] {
  const out: LocalImageInput[] = [];
  collectLocalImages(text, 0, out, new Set());
  return out;
}

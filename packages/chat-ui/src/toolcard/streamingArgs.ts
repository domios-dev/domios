/** The newest edited line of tool-call arguments that are still streaming as a raw, unrepaired JSON prefix. */

/** Argument fields that carry edit text, by the side of the diff they land on. */
const EDIT_FIELD_MARKS = new Map<string, "+" | "-">([
  ["content", "+"], ["new", "+"], ["new_string", "+"], ["new_str", "+"], ["newText", "+"],
  ["old", "-"], ["old_string", "-"], ["old_str", "-"], ["oldText", "-"], ["expected", "-"],
]);

const BACKSLASH = 0x5c;
const QUOTE = 0x22;
const ANCHOR_CHARS = 32;
const KEY_CHARS = 64;
const MAX_DEPTH = 64;
/** Only this much of a value's tail is decoded per update, however long the value grew. */
const TAIL_WINDOW = 4096;

interface Frame { array: boolean; expectKey: boolean; key?: string }
interface EditField { key: string; start: number; end?: number }

/** Resumable scan state: arguments grow by appends, so the next update scans only the new text. */
export interface ArgsScan {
  readonly consumed: number;
  readonly anchor: string;
  readonly failed: boolean;
  readonly started: boolean;
  readonly stack: readonly Readonly<Frame>[];
  readonly inString: boolean;
  readonly escaped: boolean;
  readonly stringStart: number;
  readonly stringIsKey: boolean;
  /** The newest edit-text string value, open or closed, and the non-empty one before it. */
  readonly last?: EditField;
  readonly prior?: EditField;
}

export interface StreamingEditLine { mark: "+" | "-"; text: string; /** The line began before the decoded tail. */ clipped: boolean }

const FRESH: ArgsScan = { consumed: 0, anchor: "", failed: false, started: false, stack: [], inString: false, escaped: false, stringStart: 0, stringIsKey: false };

function isWhitespace(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
}

function isLiteralChar(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || c === 0x2b || c === 0x2d || c === 0x2e;
}

function failedAt(consumed: number): ArgsScan {
  return { ...FRESH, consumed, failed: true };
}

/** Scans `text` as the prefix of one JSON object, resuming from `from` when `text` still extends what it saw. */
export function scanStreamingArgs(text: string, from?: ArgsScan): ArgsScan {
  const resume = from && from.consumed <= text.length && text.startsWith(from.anchor, from.consumed - from.anchor.length) ? from : FRESH;
  if (resume.failed) return resume;
  const stack = resume.stack.map(frame => ({ ...frame }));
  let { started, inString, escaped, stringStart, stringIsKey, last, prior } = resume;
  for (let i = resume.consumed; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === BACKSLASH) escaped = true;
      else if (c === QUOTE) {
        inString = false;
        if (stringIsKey) stack[stack.length - 1].key = i - stringStart <= KEY_CHARS ? decodeJsonString(text, stringStart, i) : undefined;
        else if (last && last.start === stringStart) last = { ...last, end: i };
      }
      continue;
    }
    if (isWhitespace(c)) continue;
    if (!started) {
      if (c !== 0x7b) return failedAt(i);
      started = true;
      stack.push({ array: false, expectKey: true });
      continue;
    }
    const top = stack[stack.length - 1];
    if (!top) return failedAt(i);
    const keySlot = !top.array && top.expectKey;
    if (c === QUOTE) {
      inString = true;
      stringStart = i + 1;
      stringIsKey = keySlot;
      const key = keySlot || top.array ? undefined : top.key;
      if (key !== undefined && EDIT_FIELD_MARKS.has(key)) {
        if (last && (last.end ?? i) > last.start) prior = last;
        last = { key, start: stringStart };
      }
    } else if (c === 0x7b || c === 0x5b) {
      if (keySlot || stack.length >= MAX_DEPTH) return failedAt(i);
      stack.push({ array: c === 0x5b, expectKey: c === 0x7b });
    } else if (c === 0x7d || c === 0x5d) {
      if (top.array !== (c === 0x5d)) return failedAt(i);
      stack.pop();
    } else if (c === 0x3a) {
      if (!keySlot) return failedAt(i);
      top.expectKey = false;
    } else if (c === 0x2c) {
      if (!top.array) { top.expectKey = true; top.key = undefined; }
    } else if (keySlot || !isLiteralChar(c)) {
      return failedAt(i);
    }
  }
  const consumed = text.length;
  return {
    consumed, anchor: text.slice(Math.max(0, consumed - ANCHOR_CHARS), consumed), failed: false,
    started, stack, inString, escaped, stringStart, stringIsKey, last, prior,
  };
}

/** The newest non-blank line of the newest edit-text argument, or null when there is none yet or the text is not a JSON object. */
export function streamingEditLine(text: string, scan: ArgsScan): StreamingEditLine | null {
  if (scan.failed) return null;
  for (const field of [scan.last, scan.prior]) {
    const mark = field && EDIT_FIELD_MARKS.get(field.key);
    if (!field || !mark) continue;
    const line = lastLine(text, field.start, field.end ?? scan.consumed);
    if (line) return { mark, ...line };
  }
  return null;
}

function lastLine(text: string, start: number, end: number): { text: string; clipped: boolean } | null {
  const cut = end - start > TAIL_WINDOW ? tokenBoundary(text, start, end - TAIL_WINDOW) : start;
  const lines = decodeJsonString(text, cut, end).split(/\r\n|\r|\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim()) return { text: lines[i], clipped: i === 0 && cut > start };
  }
  return null;
}

/** Moves a cut inside a string value back so it never splits an escape sequence or a surrogate pair. */
function tokenBoundary(text: string, start: number, cut: number): number {
  for (let p = cut - 1; p >= Math.max(start, cut - 5); p--) {
    if (text.charCodeAt(p) !== BACKSLASH) continue;
    let run = 0;
    while (p - run >= start && text.charCodeAt(p - run) === BACKSLASH) run++;
    if (run % 2 === 1 && p + (text[p + 1] === "u" ? 6 : 2) > cut) cut = p;
    break;
  }
  const c = text.charCodeAt(cut);
  return c >= 0xdc00 && c <= 0xdfff && cut > start ? cut - 1 : cut;
}

const SIMPLE_ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Decodes the body of a JSON string between two offsets. Lenient: unknown escapes, a dangling escape and lone
 *  surrogates are dropped rather than thrown. */
export function decodeJsonString(text: string, from: number, to: number): string {
  let out = "";
  let run = from;
  let i = from;
  while (i < to) {
    if (text.charCodeAt(i) !== BACKSLASH) { i++; continue; }
    out += text.slice(run, i);
    const escape = text[i + 1];
    if (i + 1 >= to) { run = to; break; }
    if (escape === "u") {
      const hex = text.slice(i + 2, i + 6);
      if (i + 6 > to) { run = to; break; }
      if (/^[0-9a-fA-F]{4}$/.test(hex)) out += String.fromCharCode(parseInt(hex, 16));
      i += 6;
    } else {
      out += Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, escape) ? SIMPLE_ESCAPES[escape] : "";
      i += 2;
    }
    run = i;
  }
  if (run < to) out += text.slice(run, to);
  return wellFormed(out);
}

function wellFormed(text: string): string {
  let out = "";
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    const next = text.charCodeAt(i + 1);
    if (c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
    out += text.slice(run, i);
    run = i + 1;
  }
  return run === 0 ? text : out + text.slice(run);
}

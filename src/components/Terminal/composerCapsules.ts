import { ATTACHMENT_KINDS, attachmentKindForPath, attachmentMarkerSegments, formatAttachmentMarker, hasAttachmentMarkers, type AttachmentKind } from "@codeterm/chat-core";

export interface ComposerCapsule {
  label: string;
  kind: AttachmentKind;
  path: string;
  uploadId?: number;
  displayName?: string;
}

/** Capsules a draft may reference, keyed by label; entries outlive their token so undo can bring one back. */
export type CapsuleRegistry = Readonly<Record<string, ComposerCapsule>>;

export interface CapsuleSpan {
  start: number;
  end: number;
  label: string;
}

export interface CapsuleRequest {
  displayName?: string;
  kind: AttachmentKind;
  path: string;
  label?: string;
  /** What a numbered quote refers to: "quote1 · <detail>". */
  detail?: string;
  lines?: number;
}

export const EMPTY_CAPSULES: CapsuleRegistry = Object.freeze({});
export const LONG_PASTE_CHARS = 2000;
export const LONG_PASTE_LINES = 40;

// The textarea reserves the icon and padding widths and can wrap at the trailing zero-width space.
const OPEN = "\u2068";
const CLOSE = "\u2069";
const PAD = "\u2007";
export const CAPSULE_GAP = "\u200B";
export const CAPSULE_LEAD = `${OPEN}${PAD}${PAD} `;
export const CAPSULE_TRAIL = `\u00A0${CLOSE}`;
const TOKEN = /\u2068\u2007\u2007\u00A0([^\u2068\u2069\n]+?)\u00A0\u2069(?:\u2005?\u200B)?/g;
const LABEL_MAX = 32;
const FILE_LABEL_MAX = 24;

/** A label as the token spells it: spaces become no-break spaces so a capsule never wraps. */
export function labelChars(label: string): string {
  return label.replace(/ /g, "\u00A0");
}

// A generated ordinal ("image2") is typed as invisible word joiners after its kind so the token stays unique without showing a number.
const ORDINAL_MARK = "\u2060";
const GENERATED_LABEL = /^(image|video|text|quote)(\d+)(?=\s\u00B7|$)/;
const MARKED_KIND = /^(image|video|text|quote)(\u2060+)/;

export function typedLabel(label: string): string {
  const generated = GENERATED_LABEL.exec(label);
  return generated ? `${generated[1]}${ORDINAL_MARK.repeat(Number(generated[2]))}${label.slice(generated[0].length)}` : label;
}

function labelOfToken(typed: string): string {
  const marked = MARKED_KIND.exec(typed);
  return marked ? `${marked[1]}${marked[2].length}${typed.slice(marked[0].length)}` : typed;
}

export function capsuleToken(label: string): string {
  return `${CAPSULE_LEAD}${labelChars(typedLabel(label))}${CAPSULE_TRAIL}${CAPSULE_GAP}`;
}

export function capsuleTokenTail(token: string): string {
  const closeAt = token.indexOf(CLOSE);
  return closeAt < 0 ? "" : token.slice(closeAt + 1);
}

export function capsuleSpans(text: string): CapsuleSpan[] {
  return [...text.matchAll(TOKEN)].map((match) => ({
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
    label: labelOfToken(match[1].replace(/\u00A0/g, " ")),
  }));
}

export function hasCapsuleTokens(text: string): boolean {
  return text.includes(OPEN) && capsuleSpans(text).length > 0;
}

export function countLines(text: string): number {
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

export function isLongPaste(text: string): boolean {
  return text.length > LONG_PASTE_CHARS || countLines(text) > LONG_PASTE_LINES;
}

function baseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function cleanLabel(label: string, maxLength = LABEL_MAX): string {
  const flat = label.replace(/[\u2068\u2069\u2007\u00A0\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  return `${flat.slice(0, maxLength - 10)}…${flat.slice(-9)}`;
}

function numberedLabel(registry: CapsuleRegistry, prefix: string, suffix = ""): string {
  const pattern = new RegExp(`^${prefix}(\\d+)(?:\\s|$)`);
  let max = 0;
  for (const label of Object.keys(registry)) {
    const n = Number(pattern.exec(label)?.[1] ?? 0);
    if (n > max) max = n;
  }
  return `${prefix}${max + 1}${suffix}`;
}

function linesSuffix(lines: number): string {
  return ` · ${lines} ${lines === 1 ? "line" : "lines"}`;
}

const NUMBERED_KINDS: ReadonlySet<AttachmentKind> = new Set(["image", "video", "text", "quote"]);

function quoteDetail(request: CapsuleRequest): string {
  const detail = request.detail ?? request.label?.split(" · ").slice(1).join(" · ") ?? "";
  return detail ? ` · ${cleanLabel(detail)}` : "";
}

function generatedLabel(registry: CapsuleRegistry, request: CapsuleRequest): string {
  if (request.kind === "image") return numberedLabel(registry, "image");
  if (request.kind === "video") return numberedLabel(registry, "video");
  if (request.kind === "text") return numberedLabel(registry, "text", request.lines ? linesSuffix(request.lines) : "");
  if (request.kind === "quote") return numberedLabel(registry, "quote", quoteDetail(request));
  return cleanLabel(request.displayName ?? baseName(request.path), FILE_LABEL_MAX) || request.kind;
}

function uniqueLabel(registry: CapsuleRegistry, label: string): string {
  if (!registry[label]) return label;
  for (let n = 2; ; n += 1) {
    const candidate = `${label} (${n})`;
    if (!registry[candidate]) return candidate;
  }
}

function samePath(a: string, b: string): boolean {
  return a.replace(/\\/g, "/") === b.replace(/\\/g, "/");
}

/** Capsules whose tokens are still in the draft; a removed capsule frees its label and number. */
function liveCapsules(registry: CapsuleRegistry, draft: string | undefined): CapsuleRegistry {
  if (draft === undefined) return registry;
  return Object.fromEntries(capsulesInDraft(draft, registry).map((capsule) => [capsule.label, capsule]));
}

/** Registers a capsule for a path; the same path in one draft keeps its label. Pass the draft so removed capsules stop holding numbers. */
export function addCapsule(registry: CapsuleRegistry, request: CapsuleRequest, draft?: string): { registry: CapsuleRegistry; capsule: ComposerCapsule } {
  const taken = liveCapsules(registry, draft);
  const existing = Object.values(taken).find((capsule) => capsule.uploadId === undefined && capsule.kind === request.kind && samePath(capsule.path, request.path));
  if (existing) return { registry, capsule: existing };
  const preferred = request.label ? cleanLabel(request.label) : "";
  const label = preferred && !taken[preferred]
    ? preferred
    : uniqueLabel(taken, preferred && !NUMBERED_KINDS.has(request.kind) ? preferred : generatedLabel(taken, request));
  const capsule: ComposerCapsule = { label, kind: request.kind, path: request.path, ...(request.displayName ? { displayName: request.displayName } : {}) };
  return { registry: { ...registry, [label]: capsule }, capsule };
}

/** Capsule tokens for paths, in order, separated by spaces. */
export function capsulesForPaths(
  registry: CapsuleRegistry,
  items: ReadonlyArray<{ path: string; kind?: AttachmentKind; label?: string; detail?: string; displayName?: string }>,
  draft?: string,
): { registry: CapsuleRegistry; text: string } {
  let next = registry;
  let working = draft;
  const tokens: string[] = [];
  for (const item of items) {
    const added = addCapsule(next, { kind: item.kind ?? attachmentKindForPath(item.path), path: item.path, label: item.label, detail: item.detail, displayName: item.displayName }, working);
    next = added.registry;
    const token = capsuleToken(added.capsule.label);
    tokens.push(token);
    if (working !== undefined) working = `${working} ${token}`;
  }
  return { registry: next, text: tokens.join(" ") };
}

/** Turns attachment tags (a copied or stashed draft) into capsule tokens. */
export function absorbAttachmentTags(text: string, registry: CapsuleRegistry): { text: string; registry: CapsuleRegistry } {
  if (!hasAttachmentMarkers(text)) return { text, registry };
  let next = registry;
  let out = "";
  for (const segment of attachmentMarkerSegments(text)) {
    if ("text" in segment) {
      out += segment.text;
      continue;
    }
    const { kind, path, label } = segment.attachment;
    const added = addCapsule(next, { kind, path, label, displayName: kind === "file" ? label : undefined,
      lines: Number(/· (\d+) lines?$/.exec(label ?? "")?.[1]) || undefined });
    next = added.registry;
    out += capsuleToken(added.capsule.label);
  }
  return { text: out, registry: next };
}

/** Restores capsule tokens from a saved registry without touching raw @file mention tags. */
export function adoptRestoredCapsules(
  text: string,
  source: CapsuleRegistry,
  current: CapsuleRegistry,
): { text: string; registry: CapsuleRegistry } {
  if (!hasCapsuleTokens(text)) return { text, registry: current };
  let registry = current;
  let out = "";
  let cursor = 0;
  const remapped = new Map<string, string>();
  for (const span of capsuleSpans(text)) {
    out += text.slice(cursor, span.start);
    const capsule = source[span.label];
    if (!capsule) {
      out += text.slice(span.start, span.end);
      cursor = span.end;
      continue;
    }
    const existing = registry[span.label];
    if (!existing || (existing.uploadId === undefined && existing.kind === capsule.kind && samePath(existing.path, capsule.path))) {
      if (!existing) registry = { ...registry, [span.label]: capsule };
      out += text.slice(span.start, span.end);
    } else {
      let targetLabel = remapped.get(span.label);
      if (!targetLabel) {
        const added = addCapsule(registry, {
          kind: capsule.kind,
          path: capsule.path,
          label: capsule.label,
          displayName: capsule.displayName,
        });
        registry = added.registry;
        targetLabel = added.capsule.label;
        remapped.set(span.label, targetLabel);
      }
      out += capsuleToken(targetLabel);
    }
    cursor = span.end;
  }
  return { text: out + text.slice(cursor), registry };
}

/** Absorbs labeled capsules and media attachment tags from sent content while keeping unlabeled file/folder @mentions raw. */
export function absorbContentCapsules(text: string, registry: CapsuleRegistry): { text: string; registry: CapsuleRegistry } {
  if (!hasAttachmentMarkers(text)) return { text, registry };
  let next = registry;
  let out = "";
  for (const segment of attachmentMarkerSegments(text)) {
    if ("text" in segment) {
      out += segment.text;
      continue;
    }
    const { kind, path, label } = segment.attachment;
    if (!label && (kind === "file" || kind === "folder")) {
      out += formatAttachmentMarker(path, kind);
      continue;
    }
    const added = addCapsule(next, { kind, path, label, displayName: kind === "file" ? label : undefined,
      lines: Number(/· (\d+) lines?$/.exec(label ?? "")?.[1]) || undefined });
    next = added.registry;
    out += capsuleToken(added.capsule.label);
  }
  return { text: out, registry: next };
}

export function capsulesInDraft(text: string, registry: CapsuleRegistry): ComposerCapsule[] {
  const seen = new Set<string>();
  const capsules: ComposerCapsule[] = [];
  for (const { label } of capsuleSpans(text)) {
    const capsule = registry[label];
    if (!capsule || seen.has(label)) continue;
    seen.add(label);
    capsules.push(capsule);
  }
  return capsules;
}

export function capsuleMarker(capsule: ComposerCapsule): string {
  const label = capsule.kind === "file" ? capsule.displayName ?? capsule.label : capsule.label;
  return capsule.uploadId === undefined ? formatAttachmentMarker(capsule.path, capsule.kind, label) : capsuleToken(capsule.label);
}

export function requireCapsulePaths(text: string, registry: CapsuleRegistry, allowPendingUploads = false): void {
  for (const { label } of capsuleSpans(text)) {
    const capsule = registry[label];
    if (!capsule) throw new Error(`Attachment "${label}" is unavailable. Reattach it before sending.`);
    if (capsule.uploadId !== undefined && allowPendingUploads) continue;
    if (capsule.uploadId !== undefined || !capsule.path.trim()) {
      throw new Error(`Attachment "${label}" has no completed upload. Reattach it before sending.`);
    }
  }
}

export function serializeCapsuleDraft(
  text: string,
  registry: CapsuleRegistry,
  markerFor: (capsule: ComposerCapsule) => string = capsuleMarker,
): string {
  let out = "";
  let cursor = 0;
  for (const span of capsuleSpans(text)) {
    out += text.slice(cursor, span.start);
    const capsule = registry[span.label];
    out += capsule ? markerFor(capsule) : text.slice(span.start, span.end);
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

export type CapsuleSegment = { text: string } | { span: CapsuleSpan; capsule: ComposerCapsule | null; token: string };

export function capsuleSegments(text: string, registry: CapsuleRegistry): CapsuleSegment[] {
  const segments: CapsuleSegment[] = [];
  let cursor = 0;
  for (const span of capsuleSpans(text)) {
    if (span.start > cursor) segments.push({ text: text.slice(cursor, span.start) });
    segments.push({ span, capsule: registry[span.label] ?? null, token: text.slice(span.start, span.end) });
    cursor = span.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor) });
  return segments;
}

/** Widens a selection so it never cuts a capsule; a caret inside one snaps to its nearest edge. */
export function expandToCapsules(text: string, start: number, end: number): { start: number; end: number } {
  let from = start;
  let to = end;
  for (const span of capsuleSpans(text)) {
    if (start === end && span.start < start && start < span.end) {
      const edge = start - span.start <= span.end - start ? span.start : span.end;
      return { start: edge, end: edge };
    }
    if (span.start < from && from < span.end) from = span.start;
    if (span.start < to && to < span.end) to = span.end;
  }
  return { start: from, end: to };
}

/** The whole-capsule range Backspace or Delete removes, or null when the native edit is already safe. */
export function capsuleDeletionRange(
  text: string,
  start: number,
  end: number,
  key: "Backspace" | "Delete",
  word = false,
): { start: number; end: number } | null {
  const spans = capsuleSpans(text);
  if (start === end) {
    const hit = spans.find((span) => {
      if (key === "Backspace") {
        return (span.start < start && start <= span.end)
          || (word && span.end < start && /^[ \t]+$/.test(text.slice(span.end, start)));
      }
      return (span.start <= start && start < span.end)
        || (word && span.start > start && /^[ \t]+$/.test(text.slice(start, span.start)));
    });
    if (!hit) return null;
    if (word && key === "Backspace" && hit.end < start) return { start: hit.start, end: start };
    if (word && key === "Delete" && hit.start > start) return { start, end: hit.end };
    return { start: hit.start, end: hit.end };
  }
  const widened = expandToCapsules(text, start, end);
  return widened.start === start && widened.end === end ? null : widened;
}

/** Where an arrow key lands when the caret sits on a capsule edge; null leaves the move native. */
export function capsuleArrowTarget(text: string, position: number, direction: "left" | "right"): number | null {
  const span = capsuleSpans(text).find((candidate) => (direction === "left"
    ? candidate.start < position && position <= candidate.end
    : candidate.start <= position && position < candidate.end));
  if (!span) return null;
  return direction === "left" ? span.start : span.end;
}

export function encodeCapsuleRegistry(registry: CapsuleRegistry): string {
  // A pending upload's bytes die with the page, but its token stays in the draft and must stay explainable.
  const stored = Object.values(registry).map(({ uploadId, ...capsule }) => (uploadId === undefined ? capsule : { ...capsule, interrupted: true }));
  return stored.length ? JSON.stringify(stored) : "";
}

export function decodeCapsuleRegistry(raw: string): CapsuleRegistry {
  if (!raw) return EMPTY_CAPSULES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_CAPSULES;
    const registry: Record<string, ComposerCapsule> = {};
    for (const [index, item] of parsed.entries()) {
      if (!item || typeof item.label !== "string" || typeof item.path !== "string") continue;
      const kind = ATTACHMENT_KINDS.find((candidate) => candidate === item.kind);
      if (kind) registry[item.label] = { label: item.label, kind, path: item.path,
        ...(typeof item.displayName === "string" ? { displayName: item.displayName } : {}),
        // Negative ids never collide with live uploads.
        ...(item.interrupted === true ? { uploadId: -(index + 1) } : {}) };
    }
    return registry;
  } catch {
    return EMPTY_CAPSULES;
  }
}

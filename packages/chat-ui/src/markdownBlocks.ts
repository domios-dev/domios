import type React from "react";
import type { DsFenceSpan } from "@codeterm/chat-core";
import { hasReferenceDefinition, lineStart, parsedMarkdown } from "./markdownParse";
import { sharedCacheBudget } from "./cacheBudget";

const MARKDOWN_RENDER_CACHE_ENTRIES = 256;
const MARKDOWN_RENDER_CACHE_CHARS = 150_000;
const markdownRenderCache = new Map<string, { element: React.ReactElement; text: string; chars: number; tick: number }>();
let markdownRenderCacheChars = 0;

function removeMarkdownRenderEntry(key: string): number {
  const entry = markdownRenderCache.get(key);
  if (!entry) return 0;
  markdownRenderCacheChars -= entry.chars;
  markdownRenderCache.delete(key);
  sharedCacheBudget.release(entry.chars);
  return entry.chars;
}

sharedCacheBudget.register({
  name: "markdownRender",
  oldestTick: () => markdownRenderCache.values().next().value?.tick ?? Infinity,
  evictOldest: () => {
    const oldest = markdownRenderCache.keys().next().value;
    return oldest === undefined ? 0 : removeMarkdownRenderEntry(oldest);
  },
  chars: () => markdownRenderCacheChars,
  clear: () => {
    if (markdownRenderCacheChars > 0) sharedCacheBudget.release(markdownRenderCacheChars);
    markdownRenderCache.clear();
    markdownRenderCacheChars = 0;
  },
});

function hashMarkdownText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function markdownRenderCacheKey(
  text: string,
  fontScale: number | null,
  localArtifacts: boolean,
  interactivePreviews: boolean,
  sourcePositions: boolean,
  inlineParagraphs: boolean,
  hasOpenPlan: boolean,
  partId: string | null,
  sourceOffset: number,
): string {
  return `${hashMarkdownText(text)}|${fontScale ?? ""}|${+localArtifacts}${+interactivePreviews}${+sourcePositions}${+inlineParagraphs}${+hasOpenPlan}|${partId ?? ""}|${sourceOffset}`;
}

// Remounting a transcript (tab switch, reopened panel) would otherwise re-parse every message; elements are immutable and safe to reuse.
export function cachedMarkdownRender(key: string, text: string, render: () => React.ReactElement): React.ReactElement {
  const hit = markdownRenderCache.get(key);
  if (hit && hit.text === text) {
    hit.tick = sharedCacheBudget.nextTick();
    markdownRenderCache.delete(key);
    markdownRenderCache.set(key, hit);
    return hit.element;
  }
  const element = render();
  const chars = text.length;
  if (chars > MARKDOWN_RENDER_CACHE_CHARS / 10) return element;
  if (hit) removeMarkdownRenderEntry(key);
  markdownRenderCache.set(key, { element, text, chars, tick: sharedCacheBudget.nextTick() });
  markdownRenderCacheChars += chars;
  sharedCacheBudget.charge(chars);
  while (markdownRenderCache.size > MARKDOWN_RENDER_CACHE_ENTRIES || markdownRenderCacheChars > MARKDOWN_RENDER_CACHE_CHARS) {
    const oldest = markdownRenderCache.keys().next().value;
    if (oldest === undefined) break;
    removeMarkdownRenderEntry(oldest);
  }
  return element;
}

export function forgetMarkdownRender(key: string): void {
  removeMarkdownRenderEntry(key);
}

export interface MarkdownProseBlock {
  key: string;
  slice: string;
  sliceStart: number;
  origStart: number;
  origEnd: number;
  partId: string | null;
  hasRawHtml: boolean;
  fences: readonly DsFenceSpan[];
  pendingFence?: number;
}

interface BlockCacheEntry {
  childStartIdx: number;
  childEndIdx: number;
  firstNode: unknown;
  secondNode: unknown;
  block: MarkdownProseBlock;
}

export interface ProseBlocksState {
  text: string;
  sourceOffset: number;
  partIdPrefix: string | null;
  hasRefDef: boolean;
  entries: BlockCacheEntry[];
  byKey: Map<string, MarkdownProseBlock>;
}

export function createProseBlocksState(): ProseBlocksState {
  return {
    text: "",
    sourceOffset: 0,
    partIdPrefix: null,
    hasRefDef: false,
    entries: [],
    byKey: new Map(),
  };
}

interface MdastLikeNode {
  type?: string;
  value?: string;
  children?: MdastLikeNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

const EMPTY_FENCES: readonly DsFenceSpan[] = [];
const HTML_OPEN_CLOSE_RE = /<(\/)?([a-z][a-z0-9-]*)\b[^>]*>/gi;
const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

function inspectRawHtml(nodes: readonly MdastLikeNode[]): { hasRawHtml: boolean; unbalanced: boolean } {
  const htmlFragments: string[] = [];
  const visit = (node: MdastLikeNode) => {
    if (node.type === "code" || node.type === "inlineCode") return;
    if (node.type === "html" && typeof node.value === "string") {
      htmlFragments.push(node.value);
      return;
    }
    const children = node.children;
    if (!children) return;
    for (let i = 0; i < children.length; i++) visit(children[i]);
  };
  for (let i = 0; i < nodes.length; i++) visit(nodes[i]);
  if (htmlFragments.length === 0) return { hasRawHtml: false, unbalanced: false };

  let depth = 0;
  for (let i = 0; i < htmlFragments.length; i++) {
    HTML_OPEN_CLOSE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HTML_OPEN_CLOSE_RE.exec(htmlFragments[i])) !== null) {
      const closing = Boolean(match[1]);
      const tag = match[2].toLowerCase();
      if (HTML_VOID_TAGS.has(tag) || /\/\s*>$/.test(match[0])) continue;
      depth += closing ? -1 : 1;
      if (depth < 0) return { hasRawHtml: true, unbalanced: true };
    }
  }
  return { hasRawHtml: true, unbalanced: depth !== 0 };
}

function sameFences(a: readonly DsFenceSpan[], b: readonly DsFenceSpan[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].start !== b[i].start || a[i].bodyStart !== b[i].bodyStart || a[i].end !== b[i].end) return false;
  }
  return true;
}

function resetState(state: ProseBlocksState, text: string, sourceOffset: number, partIdPrefix: string | null, hasRefDef: boolean): void {
  state.text = text;
  state.sourceOffset = sourceOffset;
  state.partIdPrefix = partIdPrefix;
  state.hasRefDef = hasRefDef;
  state.entries = [];
  state.byKey.clear();
}

/**
 * Splits a markdown prose segment into independently memoizable top-level blocks using the
 * incremental mdast tree. Reuses unchanged prefix blocks in O(1) per block across streamed appends,
 * and returns null when whole-document rendering is required (e.g. reference definitions or raw HTML
 * spanning across top-level blocks).
 */
export function splitProseBlocks(input: {
  renderedText: string;
  hasEdits: boolean;
  sourceOffset: number;
  partIdPrefix: string | null;
  fences: readonly DsFenceSpan[];
  pendingFence?: number;
  state: ProseBlocksState;
}): MarkdownProseBlock[] | null {
  const { renderedText, hasEdits, sourceOffset, partIdPrefix, fences, pendingFence, state } = input;
  if (!renderedText || hasEdits) {
    resetState(state, "", sourceOffset, partIdPrefix, false);
    return null;
  }

  const isAppend = state.text.length > 0 && renderedText.startsWith(state.text);
  const hasRefDef = isAppend
    ? state.hasRefDef || hasReferenceDefinition(renderedText.slice(lineStart(renderedText, state.text.length)))
    : hasReferenceDefinition(renderedText);
  if (hasRefDef) {
    resetState(state, renderedText, sourceOffset, partIdPrefix, true);
    return null;
  }

  const tree = parsedMarkdown(renderedText);
  const children = tree.children as readonly MdastLikeNode[];
  if (children.length === 0) {
    resetState(state, renderedText, sourceOffset, partIdPrefix, false);
    return null;
  }

  const canReusePrefix = isAppend && state.sourceOffset === sourceOffset && state.partIdPrefix === partIdPrefix;
  const result: MarkdownProseBlock[] = [];
  const nextEntries: BlockCacheEntry[] = [];
  const nextByKey = new Map<string, MarkdownProseBlock>();
  let fenceCursor = 0;
  let i = 0;

  const collectFences = (blockOrigSliceStart: number, origEnd: number): readonly DsFenceSpan[] => {
    while (fenceCursor < fences.length && fences[fenceCursor].end <= blockOrigSliceStart) {
      fenceCursor++;
    }
    let blockFences: DsFenceSpan[] | readonly DsFenceSpan[] = EMPTY_FENCES;
    let scan = fenceCursor;
    while (scan < fences.length && fences[scan].start < origEnd) {
      if (fences[scan].end > blockOrigSliceStart) {
        if (blockFences === EMPTY_FENCES) blockFences = [];
        (blockFences as DsFenceSpan[]).push(fences[scan]);
      }
      scan++;
    }
    return blockFences;
  };

  if (canReusePrefix) {
    for (let e = 0; e < state.entries.length; e++) {
      const entry = state.entries[e];
      if (entry.childStartIdx !== i || entry.childEndIdx >= children.length) break;
      if (children[entry.childStartIdx] !== entry.firstNode) break;
      if (entry.childEndIdx - entry.childStartIdx === 2 && children[entry.childStartIdx + 1] !== entry.secondNode) break;
      const block = entry.block;
      const blockOrigSliceStart = sourceOffset + block.sliceStart;
      const blockPending = pendingFence !== undefined && pendingFence >= blockOrigSliceStart && pendingFence < block.origEnd
        ? pendingFence
        : undefined;
      if (blockPending !== block.pendingFence) break;
      const blockFences = collectFences(blockOrigSliceStart, block.origEnd);
      if (!sameFences(block.fences, blockFences)) break;
      result.push(block);
      nextEntries.push(entry);
      nextByKey.set(block.key, block);
      i = entry.childEndIdx;
    }
  }

  for (; i < children.length; i++) {
    const childStartIdx = i;
    const block = children[i];
    if (block.type === "definition") {
      resetState(state, renderedText, sourceOffset, partIdPrefix, true);
      return null;
    }
    const rawStart = block.position?.start?.offset;
    let rawEnd = block.position?.end?.offset;
    if (rawStart === undefined || rawEnd === undefined) {
      resetState(state, renderedText, sourceOffset, partIdPrefix, false);
      return null;
    }

    let secondNode: MdastLikeNode | undefined;
    // Preserve heading + following paragraph grouping when message part wrappers are active.
    if (partIdPrefix && block.type === "heading" && children[i + 1]?.type === "paragraph") {
      const nextEnd = children[i + 1].position?.end?.offset;
      if (nextEnd !== undefined) {
        secondNode = children[i + 1];
        rawEnd = nextEnd;
        i++;
      }
    }

    const html = inspectRawHtml(secondNode ? [block, secondNode] : [block]);
    if (html.unbalanced) {
      resetState(state, renderedText, sourceOffset, partIdPrefix, false);
      return null;
    }

    const sliceStart = lineStart(renderedText, rawStart);
    const slice = renderedText.slice(sliceStart, rawEnd);
    const origStart = sourceOffset + rawStart;
    const origEnd = sourceOffset + rawEnd;
    const blockOrigSliceStart = sourceOffset + sliceStart;
    const blockFences = collectFences(blockOrigSliceStart, origEnd);
    const blockPending = pendingFence !== undefined && pendingFence >= blockOrigSliceStart && pendingFence < origEnd
      ? pendingFence
      : undefined;

    const key = `${sliceStart}:${partIdPrefix ?? ""}`;
    const prev = state.byKey.get(key);
    const stableFences = prev && sameFences(prev.fences, blockFences) ? prev.fences : blockFences;
    const nextBlock: MarkdownProseBlock = prev &&
      prev.slice === slice &&
      prev.origStart === origStart &&
      prev.origEnd === origEnd &&
      prev.hasRawHtml === html.hasRawHtml &&
      prev.fences === stableFences &&
      prev.pendingFence === blockPending
      ? prev
      : {
          key,
          slice,
          sliceStart,
          origStart,
          origEnd,
          partId: partIdPrefix ? `${partIdPrefix}:${origStart}` : null,
          hasRawHtml: html.hasRawHtml,
          fences: stableFences,
          pendingFence: blockPending,
        };

    result.push(nextBlock);
    nextEntries.push({
      childStartIdx,
      childEndIdx: i + 1,
      firstNode: block,
      secondNode,
      block: nextBlock,
    });
    nextByKey.set(key, nextBlock);
  }

  state.text = renderedText;
  state.sourceOffset = sourceOffset;
  state.partIdPrefix = partIdPrefix;
  state.hasRefDef = false;
  state.entries = nextEntries;
  state.byKey = nextByKey;
  return result;
}

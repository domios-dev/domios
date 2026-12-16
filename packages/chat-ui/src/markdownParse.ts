import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { sharedCacheBudget, type SharedCacheBudget } from "./cacheBudget";

export function createMarkdownParser<T>(
  parse: (source: string) => T,
  maxChars = 150_000,
  maxEntries = 256,
  budget?: { pool: SharedCacheBudget; name: string },
) {
  const cache = new Map<string, { tree: T; tick: number }>();
  let chars = 0;

  const remove = (source: string): number => {
    if (!cache.delete(source)) return 0;
    chars -= source.length;
    budget?.pool.release(source.length);
    return source.length;
  };

  budget?.pool.register({
    name: budget.name,
    oldestTick: () => cache.values().next().value?.tick ?? Infinity,
    evictOldest: () => {
      const oldest = cache.keys().next().value;
      return oldest === undefined ? 0 : remove(oldest);
    },
    chars: () => chars,
    clear: () => {
      if (chars > 0) budget.pool.release(chars);
      cache.clear();
      chars = 0;
    },
  });

  const run = Object.assign((source: string): T => {
    const hit = cache.get(source);
    if (hit !== undefined) {
      hit.tick = budget ? budget.pool.nextTick() : 0;
      cache.delete(source);
      cache.set(source, hit);
      return hit.tree;
    }
    const tree = parse(source);
    if (source.length > maxChars) return tree;
    cache.set(source, { tree, tick: budget ? budget.pool.nextTick() : 0 });
    chars += source.length;
    budget?.pool.charge(source.length);
    while (chars > maxChars || cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
    }
    return tree;
  }, {
    forget(source: string): void {
      remove(source);
    },
  });
  return run;
}

interface Point { line: number; column: number; offset?: number }
interface SyntaxNode {
  type?: string;
  position?: { start: Point; end: Point };
  children?: SyntaxNode[];
  ordered?: boolean | null;
  start?: number | null;
  spread?: boolean | null;
}
interface SyntaxRoot extends SyntaxNode { type: "root"; children: SyntaxNode[] }

function shiftPositions(node: SyntaxNode, lines: number, offset: number): void {
  const shift = (point: Point): Point => point.offset === undefined
    ? { ...point, line: point.line + lines }
    : { ...point, line: point.line + lines, offset: point.offset + offset };
  if (node.position) node.position = { start: shift(node.position.start), end: shift(node.position.end) };
  node.children?.forEach((child) => shiftPositions(child, lines, offset));
}

export const HAS_REFERENCE_DEFINITION_RE = /^[ \t]{0,3}\[[^\]\n]+\]:/m;

export function hasReferenceDefinition(source: string): boolean {
  return HAS_REFERENCE_DEFINITION_RE.test(source);
}

export function lineStart(source: string, offset: number): number {
  let index = offset;
  while (index > 0 && source[index - 1] !== "\n" && source[index - 1] !== "\r") index--;
  return index;
}

function lineTerminated(source: string, offset: number): boolean {
  for (let index = offset; index < source.length; index++) {
    if (source[index] === "\n" || source[index] === "\r") return true;
  }
  return false;
}

function isClosedFencedCode(node: SyntaxNode, source: string): boolean {
  if (node.type !== "code") return false;
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (start === undefined || end === undefined || end <= start) return false;
  const raw = source.slice(lineStart(source, start), end);
  const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(raw);
  if (!open) return false;
  const nl = raw.lastIndexOf("\n");
  if (nl < 0) return false;
  const fenceChar = open[1][0];
  const fenceLen = open[1].length;
  const closingLine = raw.slice(nl + 1).replace(/\r$/, "");
  const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(closingLine);
  return Boolean(closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen);
}

function endsInOpenCode(node: SyntaxNode, source: string): boolean {
  let last = node;
  while (last.children?.length) last = last.children[last.children.length - 1];
  return last.type === "code" && !isClosedFencedCode(last, source);
}

/**
 * Index of the first block that later text can still change. A root block parses alone like in context only after a blank
 * line that closed the block above and once its first line is terminated (`2` may become `2.`); indented or unclosed code blocks carry flow state across blank lines.
 */
function openBlockIndex(children: readonly SyntaxNode[], source: string): number {
  for (let index = children.length - 1; index > 0; index--) {
    const start = children[index].position?.start;
    const previousEnd = children[index - 1].position?.end;
    if (start?.offset === undefined || !previousEnd || start.line <= previousEnd.line + 1) continue;
    if (children[index].type === "code" && !isClosedFencedCode(children[index], source)) continue;
    if (endsInOpenCode(children[index - 1], source)) continue;
    if (lineTerminated(source, start.offset)) return index;
  }
  return 0;
}

/** Index of the last list item whose marker line is terminated; the items before it are final. */
function openItemIndex(items: readonly SyntaxNode[], source: string): number {
  for (let index = items.length - 1; index > 0; index--) {
    const start = items[index].position?.start;
    if (start?.offset !== undefined && lineTerminated(source, start.offset)) return index;
  }
  return 0;
}

/**
 * Appending to a source re-parses only from its last open root block; earlier blocks are shared, so trees are immutable.
 * Reference definitions resolve across the whole document, so sources that may contain one always parse in full.
 */
const MAX_INCREMENTAL_STREAM_CHARS = 100_000;

export function createIncrementalMarkdownParser<T extends SyntaxRoot>(
  parse: (source: string) => T,
  maxStreams = 8,
  onSupersede?: (previousSource: string) => void,
) {
  const streams: Array<{ source: string; tree: T }> = [];
  return (source: string): T => {
    if (hasReferenceDefinition(source)) return parse(source);
    let base = -1;
    for (let index = 0; index < streams.length; index++) {
      const candidate = streams[index].source;
      if (candidate.length <= source.length && source.startsWith(candidate) && (base < 0 || candidate.length > streams[base].source.length)) base = index;
    }
    const previous = base >= 0 ? streams.splice(base, 1)[0] : null;
    if (previous?.source.length === source.length) {
      streams.unshift(previous);
      return previous.tree;
    }
    if (previous) onSupersede?.(previous.source);
    const tree = previous ? extend(previous, source, parse) : parse(source);
    if (source.length <= MAX_INCREMENTAL_STREAM_CHARS) {
      streams.unshift({ source, tree });
      if (streams.length > maxStreams) streams.length = maxStreams;
    }
    return tree;
  };
}

function extend<T extends SyntaxRoot>({ source: previousSource, tree: previous }: { source: string; tree: T }, source: string, parse: (source: string) => T): T {
  const open = openBlockIndex(previous.children, previousSource);
  const block = previous.children[open];
  const item = block?.type === "list" ? openItemIndex(block.children!, previousSource) : 0;
  const start = (item > 0 ? block.children![item] : block)?.position?.start;
  if ((open === 0 && item === 0) || start?.offset === undefined) return parse(source);
  const from = lineStart(source, start.offset);
  const tail = parse(source.slice(from));
  shiftPositions(tail, start.line - 1, from);
  let children = tail.children;
  if (item > 0) {
    const list = tail.children[0];
    if (list?.type !== "list" || list.ordered !== block.ordered || !list.children?.length) return parse(source);
    const items = block.children!.slice(0, item);
    // A list is spread when a blank line separates any two items; boundaries before the re-parsed item are final.
    const gap = items.some((entry, index) => (items[index + 1] ?? list.children![0]).position!.start.line > entry.position!.end.line + 1);
    children = [
      { ...list, start: block.start, spread: gap || list.spread, children: [...items, ...list.children], position: { start: block.position!.start, end: list.position!.end } },
      ...tail.children.slice(1),
    ];
  }
  return {
    ...tail,
    children: [...previous.children.slice(0, open), ...children],
    position: { start: previous.position!.start, end: tail.position!.end },
  };
}

const parser = unified().use(remarkParse).use(remarkGfm);
type MarkdownRoot = ReturnType<typeof parser.parse>;
// Evict superseded streaming prefixes from the outer LRU so intermediate chunks do not accumulate.
let forgetParsedMarkdown: ((source: string) => void) | undefined;
const incrementalMarkdown = createIncrementalMarkdownParser(
  (source: string) => parser.parse(source) as MarkdownRoot & SyntaxRoot,
  8,
  (previousSource) => forgetParsedMarkdown?.(previousSource),
);
export const parsedMarkdown = createMarkdownParser(incrementalMarkdown, 150_000, 256, { pool: sharedCacheBudget, name: "markdownParse" });
forgetParsedMarkdown = parsedMarkdown.forget;

// Dedicated block-slice parser so per-block renders never evict active whole-document streams from `incrementalMarkdown`.
const parsedBlockMarkdown = createMarkdownParser(
  (source: string) => parser.parse(source) as MarkdownRoot & SyntaxRoot,
  120_000,
  256,
  { pool: sharedCacheBudget, name: "markdownBlockParse" },
);

export function remarkCachedParse(this: Processor) {
  // Shared trees are never mutated: remark transformers here copy the paths they change.
  this.parser = (source: string) => parsedMarkdown(source);
}

export function remarkBlockCachedParse(this: Processor) {
  this.parser = (source: string) => parsedBlockMarkdown(source);
}

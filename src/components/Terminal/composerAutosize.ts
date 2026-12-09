export const COMPOSER_MIN_HEIGHT = 20;
export const COMPOSER_HEIGHT_EPSILON = 2;
export const COMPOSER_MAX_HEIGHT = COMPOSER_MIN_HEIGHT * 10;

export function composerHeight(el: HTMLTextAreaElement, maxPx = COMPOSER_MAX_HEIGHT): number {
  return clampComposerHeight(el.scrollHeight, maxPx);
}

function clampComposerHeight(measured: number, maxPx: number): number {
  if (measured <= COMPOSER_MIN_HEIGHT + COMPOSER_HEIGHT_EPSILON) return COMPOSER_MIN_HEIGHT;
  return Math.min(Math.max(measured, COMPOSER_MIN_HEIGHT), Math.max(maxPx, COMPOSER_MIN_HEIGHT));
}

export function resolveComposerAutosize(input: {
  focused: boolean;
  selectionStart: number;
  selectionEnd: number;
  textLength: number;
  contentPx: number;
  maxPx: number;
  priorScrollTop: number;
}) {
  const editorPx = clampComposerHeight(input.contentPx, input.maxPx);
  const maxScrollTop = Math.max(0, input.contentPx - editorPx);
  const revealEnd = input.focused && input.selectionStart === input.selectionEnd && input.selectionEnd === input.textLength;
  const scrollTop = revealEnd ? maxScrollTop : Math.max(0, Math.min(input.priorScrollTop, maxScrollTop));
  return { contentPx: input.contentPx, editorPx, scrollTop };
}

export interface ComposerMeasureMemo {
  value: string;
  widthPx: number;
  maxPx: number;
  heightStyle: string;
  contentPx: number;
}

export type ComposerMeasurePlan = { kind: "overflow"; contentPx: number } | { kind: "unchanged"; contentPx: number } | { kind: "collapse" };

/**
 * Collapsing the live editor to read its content height costs two document layouts per keystroke.
 * Overflowing content already reports its full extent, and a pure insertion cannot shrink content
 * that still fits the box this autosize last applied; only the remaining cases collapse.
 */
export function planComposerMeasure(input: {
  memo: ComposerMeasureMemo | undefined;
  value: string;
  widthPx: number;
  maxPx: number;
  heightStyle: string;
  scrollPx: number;
  clientPx: number;
}): ComposerMeasurePlan {
  if (input.scrollPx > input.clientPx) return { kind: "overflow", contentPx: input.scrollPx };
  const memo = input.memo;
  if (memo && memo.widthPx === input.widthPx && memo.maxPx === input.maxPx && memo.heightStyle === input.heightStyle
    && isPureInsertion(memo.value, input.value)) {
    return { kind: "unchanged", contentPx: memo.contentPx };
  }
  return { kind: "collapse" };
}

/** True when `next` is `prev` with one run of text inserted (or unchanged). */
export function isPureInsertion(prev: string, next: string): boolean {
  if (next.length < prev.length) return false;
  let prefix = 0;
  while (prefix < prev.length && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  const tail = prev.length - prefix;
  return tail === 0 || next.endsWith(prev.slice(prefix));
}

const measureMemos = new WeakMap<HTMLTextAreaElement, ComposerMeasureMemo>();

export function measureComposerAutosize(textarea: HTMLTextAreaElement, shell: HTMLElement | null, maxPx = COMPOSER_MAX_HEIGHT) {
  const selection = {
    focused: textarea.ownerDocument.activeElement === textarea,
    selectionStart: textarea.selectionStart,
    selectionEnd: textarea.selectionEnd,
    textLength: textarea.value.length,
    priorScrollTop: textarea.scrollTop,
  };
  const widthPx = textarea.clientWidth;
  const plan = planComposerMeasure({
    memo: measureMemos.get(textarea),
    value: textarea.value,
    widthPx,
    maxPx,
    heightStyle: textarea.style.height,
    scrollPx: textarea.scrollHeight,
    clientPx: textarea.clientHeight,
  });
  const contentPx = plan.kind === "collapse" ? collapsedContentHeight(textarea, shell) : plan.contentPx;
  const resolved = resolveComposerAutosize({ ...selection, contentPx, maxPx });
  const heightStyle = `${resolved.editorPx}px`;
  if (textarea.style.height !== heightStyle) textarea.style.height = heightStyle;
  // Reading or writing scrollTop after the height write forces a layout even when the value is unchanged.
  if (resolved.scrollTop !== selection.priorScrollTop) textarea.scrollTop = resolved.scrollTop;
  measureMemos.set(textarea, { value: textarea.value, widthPx, maxPx, heightStyle, contentPx });
  return { contentPx: resolved.contentPx, editorPx: resolved.editorPx };
}

function collapsedContentHeight(textarea: HTMLTextAreaElement, shell: HTMLElement | null): number {
  const frozenHeight = shell?.offsetHeight ?? 0;
  const freeze = shell != null && frozenHeight > 0;
  const previousMinHeight = shell?.style.minHeight ?? "";
  if (freeze) shell.style.minHeight = `${frozenHeight}px`;
  try {
    textarea.style.height = `${COMPOSER_MIN_HEIGHT}px`;
    return textarea.scrollHeight;
  } finally {
    if (freeze) shell.style.minHeight = previousMinHeight;
  }
}

export function applyComposerAutosize(textarea: HTMLTextAreaElement, shell: HTMLElement | null): number {
  return measureComposerAutosize(textarea, shell).editorPx;
}

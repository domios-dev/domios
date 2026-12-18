import { useLayoutEffect, type RefObject } from "react";

const MIRRORED_TEXT_STYLES = [
  "font-family", "font-size", "font-weight", "font-style", "font-stretch", "font-variant", "font-variant-ligatures",
  "font-optical-sizing", "font-feature-settings", "font-variation-settings",
  "font-kerning", "letter-spacing", "word-spacing", "line-height", "text-indent", "text-transform", "tab-size", "text-rendering",
  "white-space", "overflow-wrap", "word-break", "line-break", "hyphens", "direction", "text-align", "-webkit-text-size-adjust",
  "padding-top", "padding-bottom",
] as const;

const PROBE_FONT_STYLES = ["font-family", "font-size", "font-weight", "font-style", "font-stretch", "letter-spacing", "line-height"] as const;

export function mirrorFontKey(style: Pick<CSSStyleDeclaration, "getPropertyValue">): string {
  return PROBE_FONT_STYLES.map((name) => style.getPropertyValue(name)).join("|");
}

export function shouldMeasureMirrorBox(widthPx: number): boolean {
  return Number.isFinite(widthPx) && widthPx > 0;
}

/** The mirror's text box taken from the textarea itself, so every glyph and wrap lands where the textarea puts its caret. */
export function capsuleMirrorBox(style: Pick<CSSStyleDeclaration, "getPropertyValue">, clientWidth: number, innerInsetPx: number): Record<string, string> {
  const box: Record<string, string> = Object.fromEntries(MIRRORED_TEXT_STYLES.map((name) => [name, style.getPropertyValue(name)]));
  const padding = (side: "left" | "right") => `${(Number.parseFloat(style.getPropertyValue(`padding-${side}`)) || 0) + innerInsetPx}px`;
  return { ...box, "box-sizing": "border-box", width: `${clientWidth}px`, "padding-left": padding("left"), "padding-right": padding("right") };
}

/**
 * Per-side inset an engine adds inside a textarea's text box beyond its CSS padding (WebKit on iOS pads the
 * inner editor); computed style cannot see it, so an empty, zero-width, unpadded, unwrapped probe exposes it as overflow.
 */
export function textareaInnerInset(textarea: HTMLTextAreaElement): number {
  const style = textarea.ownerDocument?.defaultView?.getComputedStyle?.(textarea);
  if (!style) return 0;
  const probe = textarea.ownerDocument.createElement("textarea");
  probe.wrap = "off";
  probe.tabIndex = -1;
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;box-sizing:border-box;width:0;height:1px;min-width:0;min-height:0;margin:0;padding:0;border:0;overflow:hidden;resize:none";
  if (style.font) probe.style.font = style.font;
  for (const name of PROBE_FONT_STYLES) {
    const value = style.getPropertyValue(name);
    if (value) probe.style.setProperty(name, value);
  }
  textarea.after(probe);
  try {
    return probe.scrollWidth / 2;
  } finally {
    probe.remove();
  }
}

export interface ScrollOffset { top: number; left: number }

/** The scroll to write to a mirror, or null when it already matches; any scroll write forces a layout. */
export function mirrorScrollWrite(mirror: ScrollOffset, editor: ScrollOffset): ScrollOffset | null {
  return mirror.top === editor.top && mirror.left === editor.left ? null : editor;
}

// The inset belongs to the engine and the font, so one probe per font serves every composer.
const innerInsetByFont = new Map<string, number>();

export function clearInnerInsetCache() {
  innerInsetByFont.clear();
}

function innerInsetFor(editor: HTMLTextAreaElement, fontKey: string): number {
  let inset = innerInsetByFont.get(fontKey);
  if (inset === undefined) {
    inset = textareaInnerInset(editor);
    innerInsetByFont.set(fontKey, inset);
  }
  return inset;
}

interface MirrorRead {
  mirror: HTMLDivElement;
  box: Record<string, string> | null;
  scroll: ScrollOffset | null;
}

interface EditorMirrors {
  mirrors: Set<HTMLDivElement>;
  observer: ResizeObserver | null;
  onScroll: () => void;
}

const editors = new WeakMap<HTMLTextAreaElement, EditorMirrors>();

const scrollOf = (element: Element): ScrollOffset => ({ top: element.scrollTop, left: element.scrollLeft });

function readMirrors(editor: HTMLTextAreaElement, mirrors: Iterable<HTMLDivElement>, content: DOMRectReadOnly | null, withBox: boolean): MirrorRead[] {
  const style = withBox ? editor.ownerDocument?.defaultView?.getComputedStyle?.(editor) : undefined;
  let box: Record<string, string> | null = null;
  if (style) {
    const contentWidth = content ? content.width : editor.clientWidth;
    if (shouldMeasureMirrorBox(contentWidth) && (!content || content.height > 0)) {
      // ResizeObserver preserves the fractional text width after the scrollbar takes its gutter.
      const width = content
        ? content.width + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
        : editor.clientWidth;
      const inset = innerInsetFor(editor, mirrorFontKey(style) || style.font);
      box = capsuleMirrorBox(style, width, inset);
    }
  }
  const editorScroll = scrollOf(editor);
  return Array.from(mirrors, (mirror) => ({ mirror, box, scroll: mirrorScrollWrite(scrollOf(mirror), editorScroll) }));
}

function writeMirrors(reads: readonly MirrorRead[]) {
  for (const { mirror, box, scroll } of reads) {
    if (box) for (const [name, setting] of Object.entries(box)) mirror.style.setProperty(name, setting);
    if (scroll) {
      mirror.scrollTop = scroll.top;
      mirror.scrollLeft = scroll.left;
    }
  }
}

/**
 * Keeps a mirror on the editor's text box and scroll. Layout is read only where the engine has just
 * laid out (ResizeObserver delivery, scroll events), every read before any write, so no keystroke reads it.
 */
export function attachComposerMirror(editor: HTMLTextAreaElement, mirror: HTMLDivElement): () => void {
  let entry = editors.get(editor);
  if (!entry) {
    const mirrors = new Set<HTMLDivElement>();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
      const content = entries[entries.length - 1]?.contentRect ?? null;
      writeMirrors(readMirrors(editor, mirrors, content, true));
    });
    entry = { mirrors, observer, onScroll: () => writeMirrors(readMirrors(editor, mirrors, null, false)) };
    editors.set(editor, entry);
    editor.addEventListener("scroll", entry.onScroll);
  }
  const { mirrors, observer, onScroll } = entry;
  mirrors.add(mirror);
  if (observer) {
    // A fresh observation delivers the current size before paint, which lays out the new mirror.
    observer.unobserve(editor);
    observer.observe(editor);
  } else {
    writeMirrors(readMirrors(editor, [mirror], null, true));
  }
  return () => {
    mirrors.delete(mirror);
    if (mirrors.size || editors.get(editor) !== entry) return;
    editors.delete(editor);
    editor.removeEventListener("scroll", onScroll);
    observer?.disconnect();
  };
}

export function useComposerMirror(
  editorRef: RefObject<HTMLTextAreaElement | null>,
  mirrorRef: RefObject<HTMLDivElement | null>,
  active = true,
) {
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const mirror = mirrorRef.current;
    if (!active || !editor || !mirror) return;
    return attachComposerMirror(editor, mirror);
  }, [active, editorRef, mirrorRef]);
}

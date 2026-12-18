import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ComposerCapsuleField } from "./ComposerCapsuleField";
import { capsuleMirrorBox, clearInnerInsetCache, mirrorScrollWrite } from "./composerMirror";
import { ComposerMentionHighlight } from "./ComposerMentionHighlight";
import { capsuleToken } from "./composerCapsules";
import type { ComposerUpload } from "./composerUploadModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A ResizeObserver the test delivers by hand, the way the engine delivers it after layout. */
function stubResizeObserver() {
  const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
  vi.stubGlobal("ResizeObserver", class {
    private readonly targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) { observers.push({ callback, targets: this.targets }); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  });
  return {
    observed: () => observers.filter(({ targets }) => targets.size > 0).length,
    deliver: (contentRect: DOMRectReadOnly) => {
      for (const { callback, targets } of observers) {
        if (targets.size) callback([...targets].map((target) => ({ target, contentRect }) as ResizeObserverEntry), {} as ResizeObserver);
      }
    },
  };
}

test.each(["file", "image", "video"] as const)("paints the %s filename instead of the kind", async (kind) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const textareaRef = createRef<HTMLTextAreaElement>();
  const name = "quarterly-report.pdf";
  const path = `/tmp/${name}`;
  try {
    await act(async () => root.render(
      <ComposerCapsuleField tabId="opaque" value={capsuleToken(name)} active registry={{ [name]: { label: name, kind, path } }} textareaRef={textareaRef} marginPx={0} onRemove={() => {}}>
        <textarea ref={textareaRef} aria-label="Message" />
      </ComposerCapsuleField>,
    ));
    const capsule = host.querySelector<HTMLElement>("[data-capsule-start]")!;
    expect(capsule.textContent).toContain(name);
    expect(capsule.getAttribute("aria-label")).toContain(name);
    expect(capsule.title).toBe(path);
  } finally {
    await act(async () => root.unmount());
  }
});

test.each(["uploading", "failed"] as const)("%s capsule exposes removal and retry without hover", async (state) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onRemove = vi.fn();
  const onRetry = vi.fn();
  const textareaRef = createRef<HTMLTextAreaElement>();
  const upload: ComposerUpload = { id: 1, name: "clip.mp4", label: "video1", blob: new Blob(["x"]), state, failure: state === "failed" ? { message: "Interrupted", retryable: true } : undefined };
  const registry = { video1: { label: "video1", kind: "video" as const, path: "", uploadId: 1 } };
  try {
    await act(async () => root.render(
      <ComposerCapsuleField tabId="opaque" value={capsuleToken("video1")} active registry={registry} textareaRef={textareaRef} marginPx={0} onRemove={onRemove} onRetry={onRetry} uploads={[upload]}>
        <textarea ref={textareaRef} aria-label="Message" defaultValue={capsuleToken("video1")} />
      </ComposerCapsuleField>,
    ));
    expect(host.querySelector(`[role="status"][aria-label="${state === "uploading" ? "Uploading" : "Failed attachment"} clip.mp4"]`)).not.toBeNull();
    const editor = host.querySelector("textarea")!;
    expect(editor.disabled).toBe(false);
    expect(editor.readOnly).toBe(false);
    const retry = host.querySelector<HTMLButtonElement>('[aria-label="Retry attachment clip.mp4"]');
    if (state === "failed") {
      expect(retry).not.toBeNull();
      await act(async () => retry!.click());
      expect(onRetry).toHaveBeenCalledExactlyOnceWith(1);
    } else expect(retry).toBeNull();
    const remove = host.querySelector<HTMLButtonElement>('[aria-label="Remove attachment clip.mp4"]');
    expect(remove).not.toBeNull();
    await act(async () => remove!.click());
    expect(onRemove).toHaveBeenCalledExactlyOnceWith({ start: 0, end: capsuleToken("video1").length, label: "video1" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a touch opens the capsule preview, touch leave keeps it open and X closes it", async () => {
  const host = document.createElement("div");document.body.append(host);const root = createRoot(host);
  const textareaRef = createRef<HTMLTextAreaElement>();
  // A touch-only device: the preview offers its close button only where hover is unavailable.
  const matchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query === "(hover: none)", media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  try {
    await act(async () => root.render(<ComposerCapsuleField tabId="opaque" value={capsuleToken("image1")} active registry={{ image1: { label: "image1", kind: "image", path: "" } }} textareaRef={textareaRef} marginPx={0} onRemove={() => {}}><textarea ref={textareaRef} aria-label="Message" /></ComposerCapsuleField>));
    const capsule = host.querySelector<HTMLElement>("[data-capsule-start]")!;
    capsule.getClientRects = () => [{ left: 350, right: 385, top: 50, bottom: 70 }] as unknown as DOMRectList;
    await act(async () => textareaRef.current!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", clientX: 360, clientY: 60 })));
    const close = document.querySelector<HTMLButtonElement>('[aria-label="Close attachment preview"]');
    expect(close).not.toBeNull();
    await act(async () => textareaRef.current!.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "touch" })));
    expect(document.querySelector('[aria-label="Close attachment preview"]')).not.toBeNull();
    await act(async () => close!.click());
    expect(document.querySelector('[aria-label="Close attachment preview"]')).toBeNull();
  } finally { window.matchMedia = matchMedia; await act(async () => root.unmount());host.remove(); }
});

test("the mirror takes the textarea's own typography and text box", () => {
  const style = { getPropertyValue: (name: string) => ({ "font-family": "OpaqueFace", "font-size": "16px", "line-height": "20px", "letter-spacing": "0.25px", "padding-left": "2px", "padding-right": "4px" })[name] ?? "" };
  const box = capsuleMirrorBox(style, 287, 3);
  expect(box).toMatchObject({ "font-family": "OpaqueFace", "font-size": "16px", "line-height": "20px", "letter-spacing": "0.25px", width: "287px", "box-sizing": "border-box", "padding-left": "5px", "padding-right": "7px" });
});

test("the mirror keeps the exact token tail between the attachment and adjacent text", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const textareaRef = createRef<HTMLTextAreaElement>();
  const name = "report.html";
  const token = capsuleToken(name);
  const existingToken = "\u2068\u2007\u2007\u00A0report.html\u00A0\u2069";
  const legacyToken = "\u2068\u2007\u2007\u00A0report.html\u00A0\u2069\u2005\u200B";
  const value = `${existingToken}\n${legacyToken}\n${token}following text`;
  try {
    await act(async () => root.render(
      <ComposerCapsuleField tabId="opaque" value={value} active registry={{ [name]: { label: name, kind: "file", path: `/tmp/${name}` } }} textareaRef={textareaRef} marginPx={0} onRemove={() => {}}>
        <textarea ref={textareaRef} aria-label="Message" defaultValue={value} />
      </ComposerCapsuleField>,
    ));
    const mirror = host.querySelector('[data-testid="composer-capsule-mirror"]')!;
    const [existingCapsule, legacyCapsule, capsule] = mirror.querySelectorAll("[data-capsule-start]");
    expect(mirror.textContent).toBe(textareaRef.current!.value);
    expect(existingCapsule.nextSibling?.textContent).toBe("\n");
    expect(legacyCapsule.nextSibling?.textContent).toBe("\u2005\u200B");
    expect(capsule.nextSibling?.textContent).toBe("\u200B");
  } finally {
    await act(async () => root.unmount());
  }
});

test("with two image capsules the mirror wraps inside the textarea's hidden inner inset", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const textareaRef = createRef<HTMLTextAreaElement>();
  const value = `${capsuleToken("image1")} on mobile it slid and ${capsuleToken("image2")} to the whole`;
  const registry = { image1: { label: "image1", kind: "image" as const, path: "/tmp/a.png" }, image2: { label: "image2", kind: "image" as const, path: "/tmp/b.png" } };
  // An engine that pads the textarea's inner editor shows that padding as overflow of an empty, zero-width probe.
  const scrollWidth = vi.spyOn(HTMLTextAreaElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLTextAreaElement) { return this.wrap === "off" && this.value === "" ? 6 : 0; });
  const resize = stubResizeObserver();
  try {
    await act(async () => root.render(
      <ComposerCapsuleField tabId="opaque" value={value} active registry={registry} textareaRef={textareaRef} marginPx={0} onRemove={() => {}}>
        <textarea ref={textareaRef} aria-label="Message" defaultValue={value} style={{ fontFamily: "OpaqueFace", fontSize: "16px", lineHeight: "23px", letterSpacing: "0.5px", paddingLeft: "0px", paddingRight: "4px" }} />
      </ComposerCapsuleField>,
    ));
    resize.deliver(new DOMRectReadOnly(0, 0, 240, 46));
    const mirror = host.querySelector<HTMLElement>('[data-testid="composer-capsule-mirror"]')!;
    expect(mirror.querySelectorAll("[data-capsule-start]")).toHaveLength(2);
    expect(mirror.textContent).toBe(value);
    const editor = textareaRef.current!;
    expect(mirror.style.fontFamily).toBe(editor.style.fontFamily);
    expect(mirror.style.fontSize).toBe(editor.style.fontSize);
    expect(mirror.style.lineHeight).toBe(editor.style.lineHeight);
    expect(mirror.style.letterSpacing).toBe(editor.style.letterSpacing);
    const leftInset = Number.parseFloat(mirror.style.paddingLeft) - Number.parseFloat(editor.style.paddingLeft);
    const rightInset = Number.parseFloat(mirror.style.paddingRight) - Number.parseFloat(editor.style.paddingRight);
    expect(leftInset).toBeGreaterThan(0);
    expect(rightInset).toBe(leftInset);
    expect(host.querySelectorAll("textarea")).toHaveLength(1);
  } finally {
    scrollWidth.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

test("both mirrors follow the fractional visible text box and scroll position", async () => {
  const resize = stubResizeObserver();
  const inset = vi.spyOn(HTMLTextAreaElement.prototype, "scrollWidth", "get").mockReturnValue(4);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const textarea = createRef<HTMLTextAreaElement>();
  const text = `@Peer ${capsuleToken("image1")}\nwrapped content\n`;
  try {
    await act(async () => root.render(
      <ComposerCapsuleField tabId="opaque" value={text} active registry={{}} textareaRef={textarea} marginPx={0} onRemove={() => {}}>
        <textarea ref={textarea} defaultValue={text} style={{
          padding: "2px 4px 3px 1px", whiteSpace: "pre-wrap", wordBreak: "break-all", overflowWrap: "anywhere",
        }} />
        <ComposerMentionHighlight draft={{ text, canonical: text, tokens: [] }} textarea={textarea} marginPx={0} />
      </ComposerCapsuleField>,
    ));
    // Both mirrors of one editor share one delivery, so every read lands before any mirror write.
    expect(resize.observed()).toBe(1);
    resize.deliver(new DOMRectReadOnly(0, 0, 182.75, 74));
    const editor = textarea.current!;
    editor.scrollTop = 21;
    editor.scrollLeft = 6;
    editor.dispatchEvent(new Event("scroll"));
    const mirror = host.querySelector<HTMLDivElement>('[data-testid="composer-capsule-mirror"]')!;
    const highlight = host.querySelector<HTMLDivElement>('[data-testid="composer-mention-highlight"]')!;
    const mirrorWidth = Number.parseFloat(mirror.style.width);
    expect(Number.isFinite(mirrorWidth)).toBe(true);
    expect(mirrorWidth).toBeGreaterThan(0);
    expect(Number.isInteger(mirrorWidth)).toBe(false);
    for (const property of ["width", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "whiteSpace", "wordBreak", "overflowWrap"] as const) {
      expect(mirror.style[property]).toBe(highlight.style[property]);
    }
    for (const layer of [mirror, highlight]) {
      expect([layer.scrollTop, layer.scrollLeft]).toEqual([editor.scrollTop, editor.scrollLeft]);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    inset.mockRestore();
    vi.unstubAllGlobals();
  }
});

test("typing does not read the editor's layout to keep the mirrors aligned", async () => {
  const resize = stubResizeObserver();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const textarea = createRef<HTMLTextAreaElement>();
  const render = (text: string) => root.render(
    <ComposerCapsuleField tabId="opaque" value={text} active registry={{}} textareaRef={textarea} marginPx={0} onRemove={() => {}}>
      <textarea ref={textarea} value={text} onChange={() => {}} />
      <ComposerMentionHighlight draft={{ text, canonical: text, tokens: [] }} textarea={textarea} marginPx={0} />
    </ComposerCapsuleField>,
  );
  const first = `${capsuleToken("image1")} first`;
  try {
    await act(async () => render(first));
    resize.deliver(new DOMRectReadOnly(0, 0, 182.75, 74));
    const scrollTop = vi.spyOn(HTMLTextAreaElement.prototype, "scrollTop", "get");
    const clientWidth = vi.spyOn(HTMLTextAreaElement.prototype, "clientWidth", "get");
    for (const text of [`${first} s`, `${first} se`, `${first} sec`]) await act(async () => render(text));
    expect(scrollTop).not.toHaveBeenCalled();
    expect(clientWidth).not.toHaveBeenCalled();
    scrollTop.mockRestore();
    clientWidth.mockRestore();
    const editor = textarea.current!;
    editor.scrollTop = 13;
    editor.dispatchEvent(new Event("scroll"));
    for (const layer of host.querySelectorAll<HTMLElement>('[data-testid="composer-capsule-mirror"], [data-testid="composer-mention-highlight"]')) {
      expect(layer.scrollTop).toBe(13);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

test("a hidden zero-width delivery does not poison the cached iOS inner inset", async () => {
  clearInnerInsetCache();
  const resize = stubResizeObserver();
  let visible = false;
  const scrollWidth = vi.spyOn(HTMLTextAreaElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLTextAreaElement) {
    return visible && this.wrap === "off" && this.value === "" ? 6 : 0;
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const textareaRef = createRef<HTMLTextAreaElement>();
  const value = `${capsuleToken("image1")} after`;
  try {
    await act(async () => root.render(
      <ComposerCapsuleField tabId="opaque" value={value} active registry={{ image1: { label: "image1", kind: "image", path: "/tmp/a.png" } }} textareaRef={textareaRef} marginPx={0} onRemove={() => {}}>
        <textarea ref={textareaRef} aria-label="Message" defaultValue={value} style={{ fontFamily: "HiddenThenVisibleFace", fontSize: "14px", lineHeight: "20px", paddingLeft: "0px", paddingRight: "4px" }} />
      </ComposerCapsuleField>,
    ));
    resize.deliver(new DOMRectReadOnly(0, 0, 0, 0));
    visible = true;
    resize.deliver(new DOMRectReadOnly(0, 0, 320, 40));
    const mirror = host.querySelector<HTMLElement>('[data-testid="composer-capsule-mirror"]')!;
    expect(mirror.style.paddingLeft).toBe("3px");
    expect(mirror.style.paddingRight).toBe("7px");
  } finally {
    scrollWidth.mockRestore();
    clearInnerInsetCache();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

test("a mirror scroll is written only when it differs from the editor's", () => {
  expect(mirrorScrollWrite({ top: 40, left: 0 }, { top: 40, left: 0 })).toBeNull();
  expect(mirrorScrollWrite({ top: 0, left: 0 }, { top: 40, left: 0 })).toEqual({ top: 40, left: 0 });
  expect(mirrorScrollWrite({ top: 40, left: 3 }, { top: 40, left: 0 })).toEqual({ top: 40, left: 0 });
});

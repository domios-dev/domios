import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useComposerLayout } from "./useComposerLayout";
import { useComposerHeight } from "./useComposerHeight";
import { createCompositionGate } from "./composerComposition";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("caches panel bounds across keystrokes and refreshes on visualViewport resize, rotation, expanded exit, inputVisible, and ResizeObserver", async () => {
  const roCallbacks = new Map<Element, Set<(entries: ResizeObserverEntry[]) => void>>();
  vi.stubGlobal("ResizeObserver", class {
    private targets = new Set<Element>();
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      this.targets.add(target);
      const set = roCallbacks.get(target) ?? new Set();
      set.add((entries) => this.callback(entries, this as unknown as ResizeObserver));
      roCallbacks.set(target, set);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
      roCallbacks.get(target)?.clear();
    }
    disconnect() {
      for (const target of this.targets) roCallbacks.get(target)?.clear();
      this.targets.clear();
    }
  });

  const vvListeners = new Map<string, Set<() => void>>();
  const visualViewport = {
    height: 844,
    width: 390,
    offsetTop: 0,
    addEventListener(type: string, fn: () => void) {
      const set = vvListeners.get(type) ?? new Set();
      set.add(fn);
      vvListeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      vvListeners.get(type)?.delete(fn);
    },
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, value: visualViewport });

  let panelHeight = 844;
  let panelWidth = 390;
  let panelRectReads = 0;
  const gate = createCompositionGate();
  let lastLayout: ReturnType<typeof useComposerLayout>["layout"] | undefined;
  let panelEl: HTMLDivElement | null = null;
  let shellEl: HTMLDivElement | null = null;

  function Harness({ input, expanded = false, inputVisible = true, active = true }: {
    input: string; expanded?: boolean; inputVisible?: boolean; active?: boolean;
  }) {
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const shellRef = useRef<HTMLDivElement | null>(null);
    const { layout } = useComposerLayout(input, textareaRef, shellRef, gate, inputVisible, expanded, active);
    lastLayout = layout;
    return (
      <div
        data-testid="tab-session-chat"
        className="ct-chat-shell"
        ref={(el) => {
          panelEl = el;
          if (el) {
            el.getBoundingClientRect = () => {
              panelRectReads += 1;
              return { left: 0, top: 0, right: panelWidth, bottom: panelHeight, width: panelWidth, height: panelHeight, x: 0, y: 0, toJSON() {} };
            };
          }
        }}
      >
        <div
          ref={(el) => {
            shellRef.current = el;
            shellEl = el;
          }}
        >
          <textarea
            ref={(el) => {
              textareaRef.current = el;
              if (el) {
                Object.defineProperty(el, "clientWidth", { configurable: true, get: () => 340 });
                Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 20 });
                Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 20 });
              }
            }}
            value={input}
            onChange={() => {}}
          />
        </div>
      </div>
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => root!.render(<Harness input="" />));
  const readsAfterMount = panelRectReads;
  expect(readsAfterMount).toBe(1);

  // Typing 20 characters must NOT re-read panel.getBoundingClientRect() on every keystroke.
  for (let i = 1; i <= 20; i++) {
    await act(async () => root!.render(<Harness input={"a".repeat(i)} />));
  }
  expect(panelRectReads).toBe(readsAfterMount);

  // iOS keyboard / visualViewport resize refreshes panel bounds.
  panelHeight = 500;
  visualViewport.height = 500;
  await act(async () => {
    for (const fn of vvListeners.get("resize") ?? []) fn();
  });
  expect(panelRectReads).toBeGreaterThan(readsAfterMount);

  // Rotation (orientationchange) refreshes panel bounds.
  const readsBeforeRotate = panelRectReads;
  panelWidth = 844;
  panelHeight = 390;
  await act(async () => {
    window.dispatchEvent(new Event("orientationchange"));
  });
  expect(panelRectReads).toBeGreaterThan(readsBeforeRotate);

  // Entering and exiting expanded editor refreshes panel bounds.
  const readsBeforeExpand = panelRectReads;
  await act(async () => root!.render(<Harness input={"a".repeat(20)} expanded />));
  await act(async () => root!.render(<Harness input={"a".repeat(20)} expanded={false} />));
  expect(panelRectReads).toBeGreaterThan(readsBeforeExpand);

  // Secure input / prompt hiding and restoring inputVisible refreshes panel bounds.
  const readsBeforeInputVisible = panelRectReads;
  await act(async () => root!.render(<Harness input={"a".repeat(20)} inputVisible={false} />));
  await act(async () => root!.render(<Harness input={"a".repeat(20)} inputVisible />));
  expect(panelRectReads).toBeGreaterThan(readsBeforeInputVisible);

  // Attachments row resizing shell invalidates cached panel bounds.
  const readsBeforeShellResize = panelRectReads;
  await act(async () => {
    const entry = { target: shellEl!, contentRect: { width: 340, height: 110 } } as unknown as ResizeObserverEntry;
    for (const fn of roCallbacks.get(shellEl!) ?? []) fn([entry]);
  });
  expect(panelRectReads).toBeGreaterThan(readsBeforeShellResize);

  // ResizeObserver on panel updates cached bounds directly without a redundant getBoundingClientRect read.
  const readsBeforePanelRo = panelRectReads;
  await act(async () => {
    const entry = {
      target: panelEl!,
      borderBoxSize: [{ inlineSize: 420, blockSize: 700 }],
      contentRect: { width: 420, height: 700 },
    } as unknown as ResizeObserverEntry;
    for (const fn of roCallbacks.get(panelEl!) ?? []) fn([entry]);
  });
  expect(panelRectReads).toBe(readsBeforePanelRo);
  expect(lastLayout).toBeDefined();
});

it("useComposerHeight reads all rects before writing CSS properties and skips unchanged writes", async () => {
  const roCallbacks = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() { roCallbacks.add(() => this.callback([], this as unknown as ResizeObserver)); }
    disconnect() { roCallbacks.clear(); }
  });

  const ops: string[] = [];
  let surfaceHeight = 84;
  let bubbleTop = 24;

  function Harness() {
    const shellRef = useRef<HTMLDivElement | null>(null);
    useComposerHeight(shellRef);
    return (
      <div
        className="ct-chat-shell"
        ref={(el) => {
          if (el) {
            const origSet = el.style.setProperty.bind(el.style);
            el.style.setProperty = (prop: string, value: string | null, priority?: string) => {
              ops.push(`write:${prop}=${value}`);
              origSet(prop, value, priority);
            };
          }
        }}
      >
        <div
          ref={(el) => {
            shellRef.current = el;
            if (el) {
              el.getBoundingClientRect = () => {
                ops.push("read:surface");
                return { left: 0, top: 10, right: 390, bottom: 10 + surfaceHeight, width: 390, height: surfaceHeight, x: 0, y: 10, toJSON() {} };
              };
            }
          }}
        >
          <div
            className="ct-chat-bottom-bar"
            ref={(el) => {
              if (el) {
                el.getBoundingClientRect = () => {
                  ops.push("read:bubble");
                  return { left: 0, top: bubbleTop, right: 390, bottom: bubbleTop + 50, width: 390, height: 50, x: 0, y: bubbleTop, toJSON() {} };
                };
              }
            }}
          />
        </div>
      </div>
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));

  // Every read must happen before the first write (no read-write-read layout thrashing).
  const firstWriteIndex = ops.findIndex((op) => op.startsWith("write:"));
  const lastReadIndex = ops.reduce((last, op, idx) => (op.startsWith("read:") ? idx : last), -1);
  expect(firstWriteIndex).toBeGreaterThan(-1);
  expect(lastReadIndex).toBeLessThan(firstWriteIndex);

  // Re-firing ResizeObserver with identical geometry must perform zero style writes.
  ops.length = 0;
  await act(async () => { for (const fn of roCallbacks) fn(); });
  expect(ops.filter((op) => op.startsWith("write:"))).toEqual([]);

  // Changing height writes only the changed CSS custom property.
  surfaceHeight = 112;
  ops.length = 0;
  await act(async () => { for (const fn of roCallbacks) fn(); });
  expect(ops.filter((op) => op.startsWith("write:"))).toEqual(["write:--ct-composer-height=112px"]);
});

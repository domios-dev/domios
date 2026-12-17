import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundedMessageContent } from "./BoundedMessageContent";
import { CodeBlock } from "./CodeBlock";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
import { MessageBubble } from "./MessageBubble";
import {
  ChatRowMeasurementCache,
  ChatRowUiScopeProvider,
  ChatRowUiStateStore,
  decodeChatRowUiState,
  encodeChatRowUiState,
  resetChatRowUiState,
  resolveChatRowUiKey,
} from "./chatRowUiState";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function memoryStorage() {
  const data = new Map<string, string>();
  let writes = 0;
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes += 1;
      data.set(key, value);
    },
    writes: () => writes,
    raw: (key: string) => data.get(key) ?? null,
  };
}

describe("chatRowUiState pure model", () => {
  it("encodes, decodes, and filters corrupt or non-primitive entries", () => {
    const raw = JSON.stringify([
      ["row-1\0collapsible", true],
      ["row-2\0openId", "file-a.ts"],
      ["row-3\0index", 2],
      ["row-4\0none", null],
      ["", true],
      ["bad-object", { nested: true }],
      ["bad-array", [1, 2]],
      ["short-tuple"],
    ]);
    expect(decodeChatRowUiState(raw)).toEqual([
      ["row-1\0collapsible", true],
      ["row-2\0openId", "file-a.ts"],
      ["row-3\0index", 2],
      ["row-4\0none", null],
    ]);
    expect(decodeChatRowUiState("not-json")).toEqual([]);
    expect(decodeChatRowUiState("{}")).toEqual([]);
    expect(decodeChatRowUiState(null)).toEqual([]);

    const limited = decodeChatRowUiState(
      encodeChatRowUiState([["a", true], ["b", false], ["c", true]], 2),
    );
    expect(limited).toEqual([["b", false], ["c", true]]);
  });

  it("evicts oldest entries past capacity, survives reload via storage, and never writes storage on reads", () => {
    const storage = memoryStorage();
    const store = new ChatRowUiStateStore(3, 2, { storage, key: "row-ui-test" });

    expect(store.read("missing")).toBeUndefined();
    expect(storage.writes()).toBe(0);

    store.write("r1", true);
    store.write("r2", "alpha");
    store.write("r3", 7);
    expect(store.size()).toBe(3);
    expect(storage.writes()).toBe(3);

    // Writing a 4th key evicts the oldest in memory (r1).
    store.write("r4", false);
    expect(store.read("r1")).toBeUndefined();
    expect(store.read("r2")).toBe("alpha");
    expect(store.read("r3")).toBe(7);
    expect(store.read("r4")).toBe(false);
    expect(storage.writes()).toBe(4);

    // A fresh store simulating page reload restores only the bounded persisted tail (last 2: r3, r4).
    const reloaded = new ChatRowUiStateStore(3, 2, { storage, key: "row-ui-test" });
    expect(reloaded.read("r2")).toBeUndefined();
    expect(reloaded.read("r3")).toBe(7);
    expect(reloaded.read("r4")).toBe(false);
    expect(storage.writes()).toBe(4);
  });

  it("bounds in-memory measurement hints without touching persistence", () => {
    const cache = new ChatRowMeasurementCache(2);
    cache.write("m1", true);
    cache.write("m2", false);
    cache.write("m3", true);
    expect(cache.read("m1")).toBeUndefined();
    expect(cache.read("m2")).toBe(false);
    expect(cache.read("m3")).toBe(true);
  });

  it("resolves keys from explicit overrides or row scope + slot", () => {
    expect(resolveChatRowUiKey("scope-1", "collapsible")).toBe("scope-1\0collapsible");
    expect(resolveChatRowUiKey("scope-1", "collapsible", "explicit")).toBe("explicit");
    expect(resolveChatRowUiKey(null, "collapsible")).toBeNull();
    expect(resolveChatRowUiKey("scope-1", null)).toBeNull();
  });
});

describe("row UI state survives windowed unmount and remount", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetChatRowUiState();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    resetChatRowUiState();
  });

  it("caps CollapsibleMessageBody before measurement and preserves expanded state across unmount/remount", async () => {
    const rowKey = "session-1:msg-long-assistant";
    const renderBody = (mounted: boolean) =>
      act(async () => {
        root.render(
          mounted ? (
            <ChatRowUiScopeProvider rowKey={rowKey}>
              <CollapsibleMessageBody resetKey={rowKey} contentLength={4000}>
                <div data-testid="long-body">Very long assistant prose</div>
              </CollapsibleMessageBody>
            </ChatRowUiScopeProvider>
          ) : null,
        );
      });

    await renderBody(true);
    const clip = host.querySelector<HTMLElement>(".ct-collapsible-message__clip")!;
    const inner = host.querySelector<HTMLElement>(".ct-collapsible-message__inner")!;
    // Even before ResizeObserver/scrollHeight reports overflow, unexpanded height is capped so tall rows never flash full height.
    const capBeforeMeasurement = Number.parseFloat(clip.style.maxHeight);
    expect(Number.isFinite(capBeforeMeasurement)).toBe(true);
    expect(capBeforeMeasurement).toBeGreaterThan(0);
    expect(capBeforeMeasurement).toBeLessThan(3200);

    Object.defineProperty(inner, "scrollHeight", { configurable: true, value: 3200 });
    await act(async () => {
      root.render(
        <ChatRowUiScopeProvider rowKey={rowKey}>
          <CollapsibleMessageBody resetKey={rowKey} contentLength={4001}>
            <div data-testid="long-body">Very long assistant prose</div>
          </CollapsibleMessageBody>
        </ChatRowUiScopeProvider>,
      );
    });
    // Force remount with scrollHeight mocked before layout measurement.
    await renderBody(false);
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.classList?.contains("ct-collapsible-message__inner") ? 3200 : 0;
      },
    });
    try {
      await renderBody(true);
      const toggle = host.querySelector<HTMLButtonElement>(".ct-collapsible-message__toggle")!;
      expect(toggle).toBeTruthy();
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      await act(async () => toggle.click());
      expect(host.querySelector<HTMLButtonElement>(".ct-collapsible-message__toggle")?.getAttribute("aria-expanded")).toBe("true");
      expect(host.querySelector<HTMLElement>('[data-testid="long-body"]')?.textContent).toBe("Very long assistant prose");

      // Leave the mounted window, then re-enter: must remount ALREADY expanded with no height cap.
      await renderBody(false);
      await renderBody(true);
      expect(host.querySelector<HTMLButtonElement>(".ct-collapsible-message__toggle")?.getAttribute("aria-expanded")).toBe("true");
      expect(host.querySelector<HTMLElement>('[data-testid="long-body"]')?.textContent).toBe("Very long assistant prose");
    } finally {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  });

  it("preserves BoundedMessageContent and collapsible CodeBlock expansion across unmount/remount", async () => {
    const rowKey = "session-1:msg-long-code";
    const longCode = Array.from({ length: 30 }, (_, index) => `const line_${index + 1} = ${index + 1};`).join("\n");

    const renderRow = (mounted: boolean) =>
      act(async () => {
        root.render(
          mounted ? (
            <ChatRowUiScopeProvider rowKey={rowKey}>
              <BoundedMessageContent collapsedHeight="320px" stateKey={`user:${rowKey}`}>
                <div>Long user text</div>
              </BoundedMessageContent>
              <CodeBlock text={longCode} language="ts" collapsible collapseAfterLines={20} stateKey="code:0:ts" />
            </ChatRowUiScopeProvider>
          ) : null,
        );
      });

    await renderRow(true);
    // On desktop, collapsible CodeBlock renders expanded on commit 1 (no post-paint jump) with a "Hide" toggle.
    const hideToggle = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Hide"),
    )!;
    expect(hideToggle).toBeTruthy();

    await act(async () => hideToggle.click());
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>("button")).some((btn) => btn.textContent?.includes("Show all")),
    ).toBe(true);

    // Unmount and remount: CodeBlock stays collapsed ("Show all" visible, not reset to "Hide").
    await renderRow(false);
    await renderRow(true);
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>("button")).some((btn) => btn.textContent?.includes("Show all")),
    ).toBe(true);
  });
});

class TrackedResizeObserver {
  static instances: TrackedResizeObserver[] = [];
  static created = 0;
  static disconnected = 0;
  static observeCalls = 0;
  static unobserveCalls = 0;

  readonly callback: ResizeObserverCallback;
  readonly observed = new Set<Element>();
  isDisconnected = false;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    TrackedResizeObserver.created += 1;
    TrackedResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    TrackedResizeObserver.observeCalls += 1;
    this.observed.add(target);
  }

  unobserve(target: Element): void {
    TrackedResizeObserver.unobserveCalls += 1;
    this.observed.delete(target);
  }

  disconnect(): void {
    this.isDisconnected = true;
    this.observed.clear();
    TrackedResizeObserver.disconnected += 1;
  }

  trigger(target: Element): void {
    if (this.isDisconnected || !this.observed.has(target)) return;
    this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver);
  }

  static reset(): void {
    TrackedResizeObserver.instances = [];
    TrackedResizeObserver.created = 0;
    TrackedResizeObserver.disconnected = 0;
    TrackedResizeObserver.observeCalls = 0;
    TrackedResizeObserver.unobserveCalls = 0;
  }
}

describe("BoundedMessageContent ResizeObserver reuse", () => {
  let host: HTMLDivElement;
  let root: Root;
  let originalResizeObserver: typeof ResizeObserver | undefined;

  beforeEach(() => {
    resetChatRowUiState();
    TrackedResizeObserver.reset();
    originalResizeObserver = globalThis.ResizeObserver;
    (globalThis as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      TrackedResizeObserver as unknown as typeof ResizeObserver;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    if (originalResizeObserver === undefined) {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    } else {
      (globalThis as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = originalResizeObserver;
    }
    resetChatRowUiState();
  });

  function mockHeights(el: HTMLElement, heights: { scrollHeight: number; clientHeight: number }): { reads: () => number } {
    let reads = 0;
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => {
        reads += 1;
        return heights.scrollHeight;
      },
    });
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      get: () => heights.clientHeight,
    });
    return { reads: () => reads };
  }

  function showAllButton(): HTMLButtonElement | undefined {
    return Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Show all",
    );
  }

  it("reuses one ResizeObserver when text grows inside an existing child, and observes appended or replaced children", async () => {
    const renderContent = (node: React.ReactNode) =>
      act(async () => {
        root.render(
          <BoundedMessageContent collapsedHeight="320px" data-testid="bounded">
            {node}
          </BoundedMessageContent>,
        );
      });

    await renderContent(<div data-testid="child-a">chunk 0</div>);
    const box = host.querySelector<HTMLElement>('[data-testid="bounded"]')!;
    const childA = host.querySelector<HTMLElement>('[data-testid="child-a"]')!;
    const heights = { scrollHeight: 120, clientHeight: 120 };
    const counter = mockHeights(box, heights);

    expect(TrackedResizeObserver.created).toBe(1);
    expect(TrackedResizeObserver.disconnected).toBe(0);
    const observer = TrackedResizeObserver.instances[0];
    expect(observer.observed.has(box)).toBe(true);
    expect(observer.observed.has(childA)).toBe(true);
    const initialObserveCalls = TrackedResizeObserver.observeCalls;

    // 1. Text grows inside an existing child across 10 streamed updates: 0 teardowns, 0 recreates, 0 sync reads.
    for (let i = 1; i <= 10; i += 1) {
      await renderContent(<div data-testid="child-a">{`chunk ${i}`}</div>);
    }
    expect(TrackedResizeObserver.created).toBe(1);
    expect(TrackedResizeObserver.disconnected).toBe(0);
    expect(TrackedResizeObserver.observeCalls).toBe(initialObserveCalls);
    expect(TrackedResizeObserver.unobserveCalls).toBe(0);
    expect(counter.reads()).toBe(0);

    // At max-height the box itself stops resizing, so growth reported on childA must still reveal "Show all".
    heights.scrollHeight = 640;
    heights.clientHeight = 320;
    await act(async () => observer.trigger(childA));
    expect(showAllButton()).toBeTruthy();

    // Shrink back below cap before testing append.
    heights.scrollHeight = 180;
    heights.clientHeight = 180;
    await act(async () => observer.trigger(box));
    expect(showAllButton()).toBeUndefined();

    // 2. Appending a new child element observes only the added child on the same observer.
    await renderContent(
      <>
        <div data-testid="child-a">chunk 10</div>
        <div data-testid="child-b">appended</div>
      </>,
    );
    const childB = host.querySelector<HTMLElement>('[data-testid="child-b"]')!;
    expect(TrackedResizeObserver.created).toBe(1);
    expect(TrackedResizeObserver.disconnected).toBe(0);
    expect(observer.observed.has(childA)).toBe(true);
    expect(observer.observed.has(childB)).toBe(true);

    heights.scrollHeight = 700;
    heights.clientHeight = 320;
    await act(async () => observer.trigger(childB));
    expect(showAllButton()).toBeTruthy();

    // Shrink back below cap before testing replacement.
    heights.scrollHeight = 180;
    heights.clientHeight = 180;
    await act(async () => observer.trigger(box));
    expect(showAllButton()).toBeUndefined();

    // 3. Replacing a child unobserves the removed element and observes the replacement on the same observer.
    await renderContent(
      <>
        <div data-testid="child-a">chunk 10</div>
        <section data-testid="child-c">replacement</section>
      </>,
    );
    const childC = host.querySelector<HTMLElement>('[data-testid="child-c"]')!;
    expect(TrackedResizeObserver.created).toBe(1);
    expect(TrackedResizeObserver.disconnected).toBe(0);
    expect(observer.observed.has(childB)).toBe(false);
    expect(observer.observed.has(childC)).toBe(true);
    expect(TrackedResizeObserver.unobserveCalls).toBe(1);

    heights.scrollHeight = 760;
    heights.clientHeight = 320;
    await act(async () => observer.trigger(childC));
    expect(showAllButton()).toBeTruthy();
  });

  it("still reveals Show all for direct text-only pre content without recreating the ResizeObserver", async () => {
    const renderPre = (text: string) =>
      act(async () => {
        root.render(
          <BoundedMessageContent as="pre" collapsedHeight="192px" data-testid="bounded-pre">
            {text}
          </BoundedMessageContent>,
        );
      });

    await renderPre("line 1");
    const pre = host.querySelector<HTMLElement>('[data-testid="bounded-pre"]')!;
    const heights = { scrollHeight: 192, clientHeight: 192 };
    mockHeights(pre, heights);
    expect(TrackedResizeObserver.created).toBe(1);
    expect(showAllButton()).toBeUndefined();

    // Once pre hits max-height its own box stops resizing; raw text growth must still measure and reveal Show all.
    heights.scrollHeight = 640;
    heights.clientHeight = 192;
    await renderPre("line 1\nline 2\nline 3");
    expect(TrackedResizeObserver.created).toBe(1);
    expect(TrackedResizeObserver.disconnected).toBe(0);
    expect(showAllButton()).toBeTruthy();
  });
});

describe("MessageBubble onContentLayout", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetChatRowUiState();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    resetChatRowUiState();
  });

  it("skips initial mount and non-layout prop churn, and fires once per real content or layout change", async () => {
    const onContentLayout = vi.fn();
    const baseMsg = {
      id: "assistant-1",
      type: "assistant" as const,
      content: "hello",
      timestamp: "2026-10-11T08:00:00.000Z",
    };

    const renderBubble = (props: Partial<React.ComponentProps<typeof MessageBubble>> = {}) =>
      act(async () => {
        root.render(<MessageBubble message={baseMsg} onContentLayout={onContentLayout} {...props} />);
      });

    // Initial mount: useChatScroll already repairs/pins in its own commit layout effect.
    await renderBubble({ streaming: true });
    expect(onContentLayout).toHaveBeenCalledTimes(0);

    // Non-layout prop changes must not trigger extra scroll writes.
    await renderBubble({ streaming: true, resolveTabName: () => "Other", onFocusTab: () => {} });
    expect(onContentLayout).toHaveBeenCalledTimes(0);

    // Real streamed content change fires once.
    await renderBubble({ message: { ...baseMsg, content: "hello world" }, streaming: true });
    expect(onContentLayout).toHaveBeenCalledTimes(1);

    // Real streaming completion fires once.
    await renderBubble({ message: { ...baseMsg, content: "hello world" }, streaming: false });
    expect(onContentLayout).toHaveBeenCalledTimes(2);

    // Expanding a collapsed thinking bubble fires once.
    const thinkingMsg = {
      id: "think-1",
      type: "thinking" as const,
      content: "step 1\nstep 2",
      timestamp: "2026-10-11T08:00:01.000Z",
    };
    const thinkLayout = vi.fn();
    await act(async () => {
      root.render(<MessageBubble key={thinkingMsg.id} message={thinkingMsg} onContentLayout={thinkLayout} />);
    });
    expect(thinkLayout).toHaveBeenCalledTimes(0);
    const toggle = host.querySelector<HTMLButtonElement>("button");
    expect(toggle).toBeTruthy();
    await act(async () => toggle!.click());
    expect(thinkLayout).toHaveBeenCalledTimes(1);
  });
});

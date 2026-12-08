import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoundedMessageContent } from "./BoundedMessageContent";
import { CodeBlock } from "./CodeBlock";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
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

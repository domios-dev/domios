import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatBlockHostProvider, type ChatBlockHost, type ChatMentionValue } from "./blocks/ChatBlockHost";
import { configureLocalArtifactLoader } from "./localArtifactLoader";
import { LocalArtifactScope } from "./LocalArtifactScope";
import { MessageBubble } from "./MessageBubble";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ObservedRecord {
  target: Element;
  callback: ResizeObserverCallback;
  observer: ResizeObserver;
}

class ControlledResizeObserver implements ResizeObserver {
  static instances = new Set<ControlledResizeObserver>();
  static totalCreated = 0;
  static totalDisconnected = 0;
  static callbackInvocations = 0;
  readonly observed = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    ControlledResizeObserver.totalCreated += 1;
    ControlledResizeObserver.instances.add(this);
  }

  observe(target: Element): void {
    this.observed.add(target);
  }

  unobserve(target: Element): void {
    this.observed.delete(target);
  }

  disconnect(): void {
    this.observed.clear();
    ControlledResizeObserver.instances.delete(this);
    ControlledResizeObserver.totalDisconnected += 1;
  }

  static reset(): void {
    ControlledResizeObserver.instances.clear();
    ControlledResizeObserver.totalCreated = 0;
    ControlledResizeObserver.totalDisconnected = 0;
    ControlledResizeObserver.callbackInvocations = 0;
  }

  static records(): ObservedRecord[] {
    const all: ObservedRecord[] = [];
    for (const observer of ControlledResizeObserver.instances) {
      for (const target of observer.observed) {
        all.push({ target, callback: observer.callback, observer });
      }
    }
    return all;
  }

  static deliverHeight(target: Element, height: number): void {
    for (const observer of ControlledResizeObserver.instances) {
      if (!observer.observed.has(target)) continue;
      ControlledResizeObserver.callbackInvocations += 1;
      const entry = {
        target,
        contentRect: {
          x: 0,
          y: 0,
          width: 720,
          height,
          top: 0,
          right: 720,
          bottom: height,
          left: 0,
          toJSON: () => ({}),
        },
        borderBoxSize: [{ blockSize: height, inlineSize: 720 }],
        contentBoxSize: [{ blockSize: height, inlineSize: 720 }],
        devicePixelContentBoxSize: [{ blockSize: height, inlineSize: 720 }],
      } as unknown as ResizeObserverEntry;
      observer.callback([entry], observer);
    }
  }
}

function buildLongProse(targetChars: number, prefix = "Long response section"): string {
  const paragraph = `${prefix}: deterministic narrative paragraph with inline \`code_token\` and structured details explaining architecture invariants across streaming turns.\n\n`;
  let out = "";
  let index = 1;
  while (out.length < targetChars) {
    out += `### Section ${index}\n\n${paragraph}`;
    index += 1;
  }
  return out.slice(0, targetChars);
}

function findButtonByText(root: ParentNode, label: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (node) => node.textContent?.trim() === label,
  );
}

function createHostStub(onChoice?: (option: string) => void): ChatBlockHost {
  const mentions: Record<string, ChatMentionValue> = {
    "tab-ref-1": { kind: "tab", id: "tab-ref-1", title: "Planner", tabKind: "agent", providerName: "Claude" },
  };
  let choiceSnapshot: { reply: string | null } = { reply: null };
  const choiceListeners = new Set<() => void>();
  return {
    mentions: {
      binding: {
        read(key: string) {
          const parsed = JSON.parse(key) as [string, string, string];
          return mentions[parsed[2]] ?? null;
        },
        subscribe() {
          return () => {};
        },
        refresh() {},
      },
      open() {},
    },
    choice: {
      binding: {
        read: () => choiceSnapshot,
        subscribe: (listener) => {
          choiceListeners.add(listener);
          return () => {
            choiceListeners.delete(listener);
          };
        },
        refresh() {},
      },
      choose: async (_id, value) => {
        choiceSnapshot = { reply: value };
        onChoice?.(value);
        for (const listener of choiceListeners) listener();
        return true;
      },
    },
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  ControlledResizeObserver.reset();
  vi.stubGlobal("ResizeObserver", ControlledResizeObserver);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  configureLocalArtifactLoader(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("CollapsibleMessageBody synthetic stress suite", () => {
  it("keeps long streaming answers free of duplicate work status and preserves disclosure through completion", async () => {
    const fullText = buildLongProse(15_200, "Streaming analysis");
    const chunks = [
      { length: 420, height: 320 },
      { length: 1_800, height: 920 },
      { length: 4_500, height: 1_360 },
      { length: 9_600, height: 2_380 },
      { length: 15_200, height: 3_640 },
    ];

    const render = (content: string, streaming: boolean) =>
      act(async () => {
        root.render(
          <div className="ct-chat-surface" style={{ overflowY: "auto" }}>
            <MessageBubble
              message={{ id: "stream-long", type: "assistant", content }}
              streaming={streaming}
            />
          </div>,
        );
      });

    await render(fullText.slice(0, chunks[0].length), true);
    const surface = host.querySelector<HTMLDivElement>(".ct-chat-surface")!;
    const inner = ControlledResizeObserver.records()[0]?.target;
    expect(inner).toBeTruthy();

    await act(async () => ControlledResizeObserver.deliverHeight(inner!, chunks[0].height));
    expect(findButtonByText(host, "Full view")).toBeUndefined();
    expect(host.querySelector('[role="status"]')).toBeNull();

    await render(fullText.slice(0, chunks[1].length), true);
    await act(async () => ControlledResizeObserver.deliverHeight(inner!, chunks[1].height));
    expect(findButtonByText(host, "Full view")).toBeUndefined();

    for (const chunk of chunks.slice(2)) {
      await render(fullText.slice(0, chunk.length), true);
      await act(async () => ControlledResizeObserver.deliverHeight(inner!, chunk.height));

      const fullViewBtn = findButtonByText(host, "Full view");
      expect(fullViewBtn).toBeTruthy();
      expect(fullViewBtn!.getAttribute("aria-expanded")).toBe("false");

      const regionId = fullViewBtn!.getAttribute("aria-controls")!;
      const clipped = host.querySelector<HTMLElement>(`#${CSS.escape(regionId)}`)!;
      const cap = Number.parseFloat(clipped.style.maxHeight);
      expect(Number.isFinite(cap)).toBe(true);
      expect(cap).toBeGreaterThan(0);
      expect(cap).toBeLessThan(chunk.height);
      expect(clipped.style.overflowY).toBe("hidden");

      expect(host.querySelector('[role="status"]')).toBeNull();
      expect(host.querySelector(".activity-dots")).toBeNull();
      expect(host.textContent).not.toContain("Generating…");
      expect(host.textContent).not.toContain("chars");
    }

    // Observer is mounted once for the message identity rather than torn down per streaming chunk.
    expect(ControlledResizeObserver.totalCreated).toBe(1);
    expect(ControlledResizeObserver.totalDisconnected).toBe(0);

    const streamingDisclosure = findButtonByText(host, "Full view")!;
    const streamingBar = streamingDisclosure.parentElement;
    await render(fullText, false);
    expect(findButtonByText(host, "Full view")).toBe(streamingDisclosure);
    expect(streamingDisclosure.parentElement).toBe(streamingBar);
    expect(streamingDisclosure.getAttribute("aria-expanded")).toBe("false");
    await render(fullText, true);
    expect(findButtonByText(host, "Full view")).toBe(streamingDisclosure);

    // Explicit expansion lifts the cap without adding another work announcement.
    const fullViewButton = findButtonByText(host, "Full view")!;
    await act(async () => fullViewButton.click());
    const collapseButton = findButtonByText(host, "Collapse")!;
    expect(collapseButton).toBeTruthy();
    expect(collapseButton.getAttribute("aria-expanded")).toBe("true");
    const expandedRegion = host.querySelector<HTMLElement>(`#${CSS.escape(collapseButton.getAttribute("aria-controls")!)}`)!;
    expect(host.querySelector('[role="status"]')).toBeNull();

    const disclosureBar = collapseButton.parentElement;
    await render(fullText, false);
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(findButtonByText(host, "Collapse")).toBe(collapseButton);
    expect(collapseButton.parentElement).toBe(disclosureBar);
    expect(collapseButton.getAttribute("aria-controls")).toBe(expandedRegion.id);

    // Collapsing back from a scrolled position preserves scroll stability by shifting scrollTop.
    let currentScrollTop = 2_800;
    Object.defineProperty(surface, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });
    const rectAt = (top: number) => ({
      x: 0,
      y: top,
      width: 96,
      height: 28,
      top,
      right: 96,
      bottom: top + 28,
      left: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(collapseButton, "getBoundingClientRect")
      .mockReturnValueOnce(rectAt(620))
      .mockReturnValue(rectAt(-1_180));

    await act(async () => collapseButton.click());

    const restoredFullView = findButtonByText(host, "Full view")!;
    expect(restoredFullView).toBeTruthy();
    expect(restoredFullView.getAttribute("aria-expanded")).toBe("false");
    const collapsedCap = Number.parseFloat(expandedRegion.style.maxHeight);
    expect(Number.isFinite(collapsedCap)).toBe(true);
    expect(collapsedCap).toBeGreaterThan(0);
    expect(collapsedCap).toBeLessThan(chunks[chunks.length - 1].height);
    expect(expandedRegion.style.overflowY).toBe("hidden");
    expect(currentScrollTop).toBe(1_000);
  });

  it("never shows collapse chrome on short or boundary-height assistant messages", async () => {
    const heights = [120, 480, 800, 1000];
    const renderAll = (streaming: boolean) =>
      act(async () => {
        root.render(
          <div>
            {heights.map((height, index) => (
              <MessageBubble
                key={`short-${index}`}
                message={{ id: `short-${index}`, type: "assistant", content: `Short reply ${index} with **markdown**.` }}
                streaming={streaming}
              />
            ))}
          </div>,
        );
      });

    await renderAll(true);
    const records = ControlledResizeObserver.records();
    expect(records).toHaveLength(heights.length);
    await act(async () => {
      records.forEach((record, index) => ControlledResizeObserver.deliverHeight(record.target, heights[index]));
    });

    const streamingText = host.textContent;
    expect(findButtonByText(host, "Full view")).toBeUndefined();
    expect(findButtonByText(host, "Collapse")).toBeUndefined();
    expect(host.querySelector('[role="status"]')).toBeNull();

    await renderAll(false);
    expect(host.textContent).toBe(streamingText);
    expect(findButtonByText(host, "Full view")).toBeUndefined();
    expect(findButtonByText(host, "Collapse")).toBeUndefined();
  });

  it("renders rich blocks, tool groups, and thinking blocks cleanly alongside and inside collapsed long responses without remounting", async () => {
    const chosen: string[] = [];
    const blockHost = createHostStub((value) => chosen.push(value));
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const canvasDoc = JSON.stringify({
      format: "domios.canvas/2",
      title: "Release Board",
      items: [{ id: "note-1", kind: "note", title: "Release Note", markdown: "Verified board item" }],
    });
    configureLocalArtifactLoader(async (path, kind) => {
      if (kind === "image") return { data: `data:image/png;base64,${pngBase64}`, media_type: "image/png" };
      if (path.endsWith(".canvas.json")) return { data: canvasDoc, media_type: "application/json" };
      return { data: "plain text", media_type: "text/plain" };
    });

    const richLongAssistant = [
      'Reviewing <domios type="tab" id="tab-ref-1" /> before rollout.',
      "",
      "```ts",
      "export function clampHeight(height: number): boolean {",
      "  return height > 1101;",
      "}",
      "```",
      "",
      '<ds-image src="/tmp/chart.png" />',
      "",
      '<ds-canvas src="/tmp/board.canvas.json" />',
      "",
      '<ds-choice options=\'["Ship it","Needs work"]\' />',
      "",
      "<ds-html><section><h1>Release Preview</h1><p>Sandboxed report</p></section></ds-html>",
      "",
      buildLongProse(6_000, "Detailed appendix"),
    ].join("\n");

    const toolMessages: NormalizedChatMessage[] = [
      {
        id: "tool-group-1",
        type: "tool_call",
        content: "",
        toolId: "t1",
        toolKind: "command",
        toolSummary: "git status --short; pnpm test:vitest",
        toolDetail: "git status --short; pnpm test:vitest",
        toolStatus: "completed",
        toolResult: "clean working tree",
      },
      {
        id: "tool-read-2",
        type: "tool_call",
        content: "",
        toolId: "t2",
        toolKind: "read",
        toolSummary: "packages/chat-ui/src/MessageBubble.tsx",
        toolStatus: "completed",
        toolResult: "assistant bubble source",
      },
    ];
    const timelineTools = reduceToolEvents(toolMessages);

    await act(async () => {
      root.render(
        <ChatBlockHostProvider value={blockHost}>
          <LocalArtifactScope tabId="tab-owner">
            <div className="ct-chat-surface">
              <MessageBubble message={{ id: "user-1", type: "user", content: "Summarize the rollout with visuals." }} />
              <MessageBubble message={{ id: "think-1", type: "thinking", content: "Checking artifacts and tool results before replying." }} />
              {timelineTools.map((item) => {
                const msg = item.kind === "message" ? item.message : item.event.message;
                return <MessageBubble key={msg.id} message={msg} item={item.kind === "tool" ? item : undefined} />;
              })}
              <MessageBubble message={{ id: "assistant-rich", type: "assistant", content: richLongAssistant }} streaming={false} />
            </div>
          </LocalArtifactScope>
        </ChatBlockHostProvider>,
      );
    });
    // Flush local artifact loader promises.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const assistantInner = ControlledResizeObserver.records().find((record) =>
      record.target.textContent?.includes("Detailed appendix"),
    )?.target;
    expect(assistantInner).toBeTruthy();

    await act(async () => ControlledResizeObserver.deliverHeight(assistantInner!, 2_450));

    // Verify all rich blocks rendered inside the collapsed assistant message.
    const iframe = host.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute("srcdoc")).toContain("Release Preview");
    expect(host.querySelector('[data-chat-block="choice"]')).toBeTruthy();
    const tabChip = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("Planner"),
    );
    expect(tabChip).toBeTruthy();
    expect(host.textContent).toContain("clampHeight");
    expect(host.querySelector('img[src^="data:image/png;base64,"]')).toBeTruthy();
    expect(host.textContent).toContain("Release Board");
    expect(host.textContent).toContain("1 item");

    // Toggle Full view -> Collapse -> Full view and verify zero remounting of iframe or controls.
    const fullView = findButtonByText(host, "Full view")!;
    expect(fullView).toBeTruthy();
    await act(async () => fullView.click());
    expect(host.querySelector("iframe")).toBe(iframe);
    expect(findButtonByText(host, "Collapse")).toBeTruthy();

    await act(async () => findButtonByText(host, "Collapse")!.click());
    expect(host.querySelector("iframe")).toBe(iframe);
    expect(findButtonByText(host, "Full view")).toBeTruthy();

    await act(async () => findButtonByText(host, "Full view")!.click());
    expect(host.querySelector("iframe")).toBe(iframe);

    // Interactive choice block remains responsive inside expanded view.
    const shipButton = findButtonByText(host, "Ship it")!;
    expect(shipButton).toBeTruthy();
    await act(async () => shipButton.click());
    expect(chosen).toEqual(["Ship it"]);

    // Sibling thinking block and tool group remain independently interactive.
    const thinkingToggle = host.querySelector<HTMLButtonElement>('[aria-label="Thinking"] button[aria-expanded], button[aria-expanded]');
    expect(thinkingToggle).toBeTruthy();
    const commandGroup = host.querySelector('[data-testid="chat-command-group"]');
    const groupToggle = commandGroup?.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(groupToggle?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => groupToggle?.click());
    expect(groupToggle?.getAttribute("aria-expanded")).toBe("true");
  });

  it("maintains bounded render time, observer count, and zero scroll-frame overhead across 120 mixed messages", async () => {
    const messages: NormalizedChatMessage[] = [];
    const expectedHeights = new Map<string, number>();
    const expectedLongIds = new Set<string>();

    for (let i = 0; i < 120; i += 1) {
      const mod = i % 6;
      if (mod === 0) {
        messages.push({ id: `m-${i}`, type: "user", content: `User prompt #${i}` });
      } else if (mod === 1) {
        messages.push({ id: `m-${i}`, type: "thinking", content: `Reasoning step #${i}` });
      } else if (mod === 2) {
        messages.push({
          id: `m-${i}`,
          type: "tool_call",
          content: "",
          toolId: `tool-${i}`,
          toolKind: "read",
          toolSummary: `src/module_${i}.ts`,
          toolStatus: "completed",
          toolResult: `contents of module ${i}`,
        });
      } else if (mod === 3 || mod === 4) {
        const id = `m-${i}`;
        messages.push({
          id,
          type: "assistant",
          content: `Short assistant response #${i} with \`inline_code_${i}\` and a concise summary.`,
        });
        expectedHeights.set(id, 240 + (i % 5) * 90);
      } else {
        const id = `m-${i}`;
        const body = [
          `## Long Analysis #${i}`,
          "",
          "```ts",
          `export const batch_${i} = ${i};`,
          "```",
          "",
          buildLongProse(2_200, `Heavy turn ${i}`),
        ].join("\n");
        messages.push({ id, type: "assistant", content: body });
        expectedHeights.set(id, 1_650 + (i % 4) * 300);
        expectedLongIds.add(id);
      }
    }

    const expectedLongCount = expectedLongIds.size;
    const expectedAssistantCount = expectedHeights.size;
    expect(expectedLongCount).toBe(20);
    expect(expectedAssistantCount).toBe(60);

    const mountStart = performance.now();
    await act(async () => {
      root.render(
        <div className="ct-chat-surface">
          {messages.map((message) => (
            <div key={message.id} data-synthetic-id={message.id}>
              <MessageBubble message={message} />
            </div>
          ))}
        </div>,
      );
    });
    const mountMs = performance.now() - mountStart;

    // Exactly one collapsible ResizeObserver per assistant message; zero for user/thinking/tool rows.
    const assistantRecords = ControlledResizeObserver.records().filter(
      (record) =>
        record.target.closest("[data-collapsible-state]") !== null
        && record.target.closest("[data-bounded-message]") === null,
    );
    expect(assistantRecords).toHaveLength(expectedAssistantCount);

    await act(async () => {
      for (const record of assistantRecords) {
        const wrapper = record.target.closest<HTMLElement>("[data-synthetic-id]");
        const id = wrapper?.dataset.syntheticId;
        if (id && expectedHeights.has(id)) {
          ControlledResizeObserver.deliverHeight(record.target, expectedHeights.get(id)!);
        }
      }
    });

    const fullViewButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
      (btn) => btn.textContent?.trim() === "Full view",
    );
    expect(fullViewButtons).toHaveLength(expectedLongCount);

    // Scrolling the chat surface repeatedly must not trigger ResizeObserver work.
    const surface = host.querySelector<HTMLDivElement>(".ct-chat-surface")!;
    const callbacksBeforeScroll = ControlledResizeObserver.callbackInvocations;
    await act(async () => {
      for (let step = 0; step < 50; step += 1) {
        surface.scrollTop = step * 120;
        surface.dispatchEvent(new Event("scroll"));
      }
    });
    expect(ControlledResizeObserver.callbackInvocations).toBe(callbacksBeforeScroll);

    // Toggling one message in a 120-message loaded chat is fast and affects only that message.
    const toggleStart = performance.now();
    await act(async () => fullViewButtons[10].click());
    const toggleMs = performance.now() - toggleStart;

    const remainingFullViews = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
      (btn) => btn.textContent?.trim() === "Full view",
    );
    const collapseButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
      (btn) => btn.textContent?.trim() === "Collapse",
    );
    expect(remainingFullViews).toHaveLength(expectedLongCount - 1);
    expect(collapseButtons).toHaveLength(1);

    // Generous upper bounds that catch pathological O(N^2) regressions without flaking on loaded hosts.
    expect(mountMs).toBeLessThan(10_000);
    expect(toggleMs).toBeLessThan(1_000);

    // Unmounting disconnects every ResizeObserver with zero leaks.
    const createdBeforeUnmount = ControlledResizeObserver.totalCreated;
    await act(async () => root.render(null));
    expect(ControlledResizeObserver.instances.size).toBe(0);
    expect(ControlledResizeObserver.totalDisconnected).toBe(createdBeforeUnmount);
  });
});

import { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import { topRowVersion } from "./chatPagingModel";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { HoldWhileHidden } from "./HoldWhileHidden";
import { MountedHostSource } from "./mountedHostSource.testSupport";
import { useChatSession } from "./useChatSession";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll } from "./useChatScroll";
import { clearPersistedChatScrollState } from "./chatViewport";
import { resetHostChatFrameNotifierForTest } from "./hostChatFrameNotifier";
import { forgetChatSendsInMemory } from "./chatSendStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TAB = "top-wall-prepend-tab";
const SESSION = "sess-top-wall";
const VIEWPORT = 800;
const PREFIX_HEIGHT = 83;
const MIXED_HEIGHTS = [44, 120, 68, 160, 52, 96];

function bashPair(id: string, toolId: string, command: string): NormalizedChatMessage[] {
  return [
    {
      id,
      type: "tool_call",
      content: "",
      sourceSessionId: SESSION,
      toolId,
      toolName: "Bash",
      toolKind: "command",
      toolSummary: command,
      toolStatus: "completed",
      toolInput: { command },
    },
    {
      id: `${id}:res`,
      type: "tool_result",
      content: "",
      sourceSessionId: SESSION,
      toolId,
      toolKind: "command",
      toolDetail: "ok",
    },
  ];
}

function mixedRows(prefix: string, count: number, heights: Map<string, number>): NormalizedChatMessage[] {
  const out: NormalizedChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    const id = `${prefix}-${i}`;
    heights.set(id, MIXED_HEIGHTS[i % MIXED_HEIGHTS.length]);
    out.push({
      id,
      type: i % 5 === 0 ? "user" : "assistant",
      content: `${prefix} message ${i}`,
      sourceSessionId: SESSION,
    });
  }
  return out;
}

describe("top-wall older-page prepend placement", () => {
  let host: HTMLElement;
  let root: Root;
  let source: MountedHostSource;
  let frames: Map<number, FrameRequestCallback>;

  function extent(element: HTMLElement): number {
    if (element.dataset.height) return Number(element.dataset.height);
    if (element.style.height) return Number.parseFloat(element.style.height) || 0;
    return Math.max(
      Number.parseFloat(element.style.minHeight) || 0,
      Array.from(element.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0),
    );
  }

  function offset(element: HTMLElement): number {
    const parent = element.parentElement;
    if (!parent || parent.dataset.testid === "scroller") return 0;
    let top = offset(parent);
    for (const sibling of Array.from(parent.children)) {
      if (sibling === element) break;
      top += extent(sibling as HTMLElement);
    }
    return top + (Number.parseFloat(element.style.transform.slice(11)) || 0);
  }

  beforeEach(() => {
    resetHostChatFrameNotifierForTest();
    forgetChatSendsInMemory();
    clearPersistedChatScrollState(TAB);
    clearPersistedChatScrollState(JSON.stringify([TAB, "mounted-host-visit"]));
    frames = new Map();
    let nextFrame = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.set(++nextFrame, cb);
      return nextFrame;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    source = new MountedHostSource(TAB);
    source.install();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    source.close();
    host.remove();
    vi.restoreAllMocks();
    resetHostChatFrameNotifierForTest();
    forgetChatSendsInMemory();
    clearPersistedChatScrollState(TAB);
    clearPersistedChatScrollState(JSON.stringify([TAB, "mounted-host-visit"]));
  });

  it("keeps the visible row at scrollTop 0 across two slow 86-row prepends while wheel events continue and boundary thinking rows fold into tool runs", async () => {
    let nowMs = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const customHeights = new Map<string, number>([
      ["anchor-1", 210],
      ["anchor-2", 210],
      ["page2-first", 86],
    ]);

    // Page 2: 86 visible rows (~7400px), ending with Bash so page 1's leading thinking + Bash fold into one toolRun.
    const page2: NormalizedChatMessage[] = [
      { id: "page2-first", type: "assistant", content: "Top of page 2", sourceSessionId: SESSION },
      ...mixedRows("p2", 84, customHeights),
      ...bashPair("bash-before-2", "tu-before-2", "git status"),
    ];
    // Page 1: 86 visible rows (~7400px), starting with thinking -> Bash -> anchor-2 and ending with Bash so initial's thinking + Bash fold.
    const page1: NormalizedChatMessage[] = [
      { id: "think-boundary-2", type: "thinking", content: "Checking next command...", sourceSessionId: SESSION },
      ...bashPair("bash-after-2", "tu-after-2", "git diff"),
      { id: "anchor-2", type: "assistant", content: "Visible prose after page 2 boundary", sourceSessionId: SESSION },
      ...mixedRows("p1", 82, customHeights),
      ...bashPair("bash-before-1", "tu-before-1", "git log -1"),
    ];
    // Initial loaded tail: starts with thinking -> Bash -> anchor-1 followed by enough mixed rows to exceed multiple viewports.
    const initial: NormalizedChatMessage[] = [
      { id: "think-boundary-1", type: "thinking", content: "Inspecting command output...", sourceSessionId: SESSION },
      ...bashPair("bash-after-1", "tu-after-1", "ls -la"),
      { id: "anchor-1", type: "assistant", content: "Visible prose after page 1 boundary", sourceSessionId: SESSION },
      ...mixedRows("init", 56, customHeights),
    ];
    const all = [...page2, ...page1, ...initial];
    const p1Start = page2.length;
    const initStart = page2.length + page1.length;
    source.seed(initial, initStart, all.length);

    let resolveOlder: (() => void) | null = null;
    source.older = async (before) => {
      await new Promise<void>((resolve) => { resolveOlder = resolve; });
      const end = Math.round(before);
      if (end === initStart) return source.history(page1, p1Start, initStart);
      if (end === p1Start) return source.history(page2, 0, p1Start);
      return source.history([], 0, 0);
    };

    const rowHeight = (item: TimelineItem | undefined, msg: NormalizedChatMessage): number => {
      if (item?.kind === "tool" && item.event.toolRun) return 44;
      if (msg.type === "thinking") return 105;
      if (msg.type === "tool_call") return 95;
      return customHeights.get(msg.id) ?? 86;
    };

    const followTail = { current: false };
    const userScrollingRef = { current: false };
    let view!: ReturnType<typeof useChatSession>;
    let mountApi!: ReturnType<typeof useMountedChatWindow>;
    let top = 0;

    function WallHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      view = useChatSession({
        tabId: TAB,
        agentSessionId: SESSION,
        sessionBindingNonce: "nonce-wall-1",
        followTailRef: followTail,
        mountedRangeKeysRef,
      });
      const prependVersion = useMemo(() => topRowVersion(view.enrichedMessages[0]?.item), [view.enrichedMessages[0]?.item]);
      mountApi = useMountedChatWindow({
        rows: view.enrichedMessages,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: view.displaySessionKey,
        prependVersion,
        userScrollingRef,
        mountedRangeKeysRef,
      });
      const scroll = useChatScroll({
        scrollRef,
        contentRef: mountApi.contentRef,
        sessionKey: view.displaySessionKey,
        active: true,
        loading: false,
        messageCount: view.enrichedMessages.length,
        contentVersion: `${view.enrichedMessages.length}:${mountApi.range.start}:${mountApi.range.end}:${mountApi.revision}`,
        prependVersion,
        followTailRef: followTail,
        userScrollingRef,
        reconcileDetachedLayout: mountApi.reconcileDetachedLayout,
        applyViewportIntent: mountApi.applyViewportIntent,
        readMountedAnchor: mountApi.readContentAnchor,
        finishLayoutGesture: mountApi.finishLayoutGesture,
      });
      const attachScroller = useMemo(() => (element: HTMLDivElement | null) => {
        scrollRef.current = element;
        if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
        const max = () => Math.max(0, extent(element) - VIEWPORT);
        Object.defineProperties(element, {
          onscrollend: { configurable: true, writable: true, value: null },
          clientHeight: { configurable: true, get: () => VIEWPORT },
          scrollHeight: { configurable: true, get: () => extent(element) },
          scrollTop: {
            configurable: true,
            get: () => Math.min(top, max()),
            set: (value: number) => {
              top = Math.max(0, Math.min(value, max()));
            },
          },
        });
      }, []);
      return (
        <div data-testid="scroller" ref={attachScroller} onScroll={scroll.handleScroll}>
          <div ref={mountApi.extentGuardRef}>
            <div ref={mountApi.contentRef}>
              <div data-height={PREFIX_HEIGHT} />
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                <HoldWhileHidden visible>
                  {view.enrichedMessages.slice(mountApi.range.start, mountApi.range.end).map(({ msg, item }, i) => (
                    <div key={msg.id} data-chat-window-row={msg.id} data-height={rowHeight(item, msg)}>
                      <div
                        data-message-id={msg.id}
                        data-source-message-id={msg.sourceMessageId ?? msg.id}
                        data-source-message-ordinal={mountApi.identities[mountApi.range.start + i].ordinal}
                      >
                        {msg.id}
                      </div>
                    </div>
                  ))}
                </HoldWhileHidden>
              </div>
              <div ref={mountApi.bottomSpacerRef} />
            </div>
          </div>
        </div>
      );
    }

    const scroller = () => host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const s = scroller();
      const rectTop = !s || this === s ? 0 : offset(this) - s.scrollTop;
      return { top: rectTop, bottom: rectTop + extent(this), height: extent(this), left: 0, right: 800, width: 800, x: 0, y: rectTop, toJSON: () => ({}) };
    });

    const flush = async () => {
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          const cbs = Array.from(frames.values());
          frames.clear();
          cbs.forEach((cb) => cb(0));
          await Promise.resolve();
        });
      }
    };

    const wheelStep = async (deltaY: number) => {
      nowMs += 50;
      await act(async () => {
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY }));
        const nextTop = Math.max(0, scroller().scrollTop + deltaY);
        if (nextTop !== scroller().scrollTop) {
          top = nextTop;
          scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
        }
        const cbs = Array.from(frames.values());
        frames.clear();
        cbs.forEach((cb) => cb(0));
        await Promise.resolve();
      });
    };

    await act(async () => { root.render(<WallHarness />); });
    await flush();

    // Wheel up from the tail just like the live run until scrollTop is within ~780px of the top (detached + owned).
    for (let guard = 0; guard < 40 && scroller().scrollTop > 780; guard++) await wheelStep(-300);
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expect(scroller().scrollTop).toBeLessThanOrEqual(780);
    expect(followTail.current).toBe(false);
    expect(userScrollingRef.current).toBe(true);

    // Page 1: slow 390 ms response while the reader reaches scrollTop 0 and keeps turning the wheel with no scrollend.
    await act(async () => { view.loadOlder(false); await Promise.resolve(); });
    for (let i = 0; i < 30 && scroller().scrollTop > 0; i++) await wheelStep(-100);
    await flush();
    expect(scroller().scrollTop).toBe(0);
    expect(userScrollingRef.current).toBe(true);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="think-boundary-1"]')!.getBoundingClientRect().top).toBe(PREFIX_HEIGHT);
    const anchor1Before = host.querySelector<HTMLElement>('[data-chat-window-row="anchor-1"]')!.getBoundingClientRect().top;

    // Keep wheeling at scrollTop 0 until 390 ms have elapsed since page start, then deliver the 86-row page.
    for (let i = 0; i < 3; i++) await wheelStep(-100);
    expect(userScrollingRef.current).toBe(true);
    expect(scroller().scrollTop).toBe(0);
    await act(async () => { resolveOlder?.(); resolveOlder = null; await Promise.resolve(); });
    await flush();

    expect(scroller().scrollTop).toBeGreaterThan(6_500);
    const anchor1After = host.querySelector<HTMLElement>('[data-chat-window-row="anchor-1"]');
    expect(anchor1After, "anchor-1 must stay mounted after page 1 folds think-boundary-1").not.toBeNull();
    expect(Math.abs(anchor1After!.getBoundingClientRect().top - anchor1Before)).toBeLessThanOrEqual(2);
    const page1Top = host.querySelector<HTMLElement>('[data-chat-window-row="think-boundary-2"]');
    expect(page1Top == null || page1Top.getBoundingClientRect().bottom <= 0).toBe(true);

    // Continue wheeling up through page 1 down to ~780, start page 2, hit scrollTop 0, keep wheeling for 390 ms.
    for (let guard = 0; guard < 40 && scroller().scrollTop > 780; guard++) await wheelStep(-300);
    await act(async () => { view.loadOlder(false); await Promise.resolve(); });
    for (let i = 0; i < 30 && scroller().scrollTop > 0; i++) await wheelStep(-100);
    await flush();
    expect(scroller().scrollTop).toBe(0);
    expect(userScrollingRef.current).toBe(true);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="think-boundary-2"]')!.getBoundingClientRect().top).toBe(PREFIX_HEIGHT);
    const anchor2Before = host.querySelector<HTMLElement>('[data-chat-window-row="anchor-2"]')!.getBoundingClientRect().top;

    for (let i = 0; i < 3; i++) await wheelStep(-100);
    expect(userScrollingRef.current).toBe(true);
    expect(scroller().scrollTop).toBe(0);
    await act(async () => { resolveOlder?.(); resolveOlder = null; await Promise.resolve(); });
    await flush();

    expect(scroller().scrollTop).toBeGreaterThan(6_500);
    const anchor2After = host.querySelector<HTMLElement>('[data-chat-window-row="anchor-2"]');
    expect(anchor2After, "anchor-2 must stay mounted after page 2 folds think-boundary-2").not.toBeNull();
    expect(Math.abs(anchor2After!.getBoundingClientRect().top - anchor2Before)).toBeLessThanOrEqual(2);
    const page2Top = host.querySelector<HTMLElement>('[data-chat-window-row="page2-first"]');
    expect(page2Top == null || page2Top.getBoundingClientRect().bottom <= 0).toBe(true);
  });

  it("holds the visible row at scrollTop 0 when the leading row vanishes without any alias (idle and owned)", async () => {
    const rowHeight = (id: string): number => (id.startsWith("vanished") ? 40 : id.startsWith("survivor") ? 180 : 90);
    const makeRow = (id: string) => ({ msg: { id, sourceMessageId: id } });
    const tailRows = Array.from({ length: 40 }, (_, i) => makeRow(`tail-${i}`));
    const initialRows = [makeRow("vanished-1"), makeRow("survivor-1"), makeRow("survivor-2"), ...tailRows];
    const page1Rows = [
      makeRow("vanished-2"),
      makeRow("survivor-3"),
      ...Array.from({ length: 84 }, (_, i) => makeRow(`older-a-${i}`)),
      makeRow("survivor-1"),
      makeRow("survivor-2"),
      ...tailRows,
    ];
    const page2Rows = [
      makeRow("older-b-top"),
      ...Array.from({ length: 85 }, (_, i) => makeRow(`older-b-${i}`)),
      makeRow("survivor-3"),
      ...Array.from({ length: 84 }, (_, i) => makeRow(`older-a-${i}`)),
      makeRow("survivor-1"),
      makeRow("survivor-2"),
      ...tailRows,
    ];

    const followTail = { current: false };
    const userScrollingRef = { current: false };
    let mountApi!: ReturnType<typeof useMountedChatWindow>;
    let top = 0;

    function VanishedTopHarness({ rows, prependVersion }: { rows: { msg: { id: string; sourceMessageId: string } }[]; prependVersion: string }) {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      mountApi = useMountedChatWindow({
        rows,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: `${TAB}:vanished`,
        prependVersion,
        userScrollingRef,
      });
      const attachScroller = useMemo(() => (element: HTMLDivElement | null) => {
        scrollRef.current = element;
        if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
        const max = () => Math.max(0, extent(element) - VIEWPORT);
        Object.defineProperties(element, {
          clientHeight: { configurable: true, get: () => VIEWPORT },
          scrollHeight: { configurable: true, get: () => extent(element) },
          scrollTop: {
            configurable: true,
            get: () => Math.min(top, max()),
            set: (value: number) => {
              top = Math.max(0, Math.min(value, max()));
            },
          },
        });
      }, []);
      return (
        <div data-testid="scroller" ref={attachScroller}>
          <div ref={mountApi.extentGuardRef}>
            <div ref={mountApi.contentRef}>
              <div data-height={PREFIX_HEIGHT} />
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                <HoldWhileHidden visible>
                  {rows.slice(mountApi.range.start, mountApi.range.end).map(({ msg }, i) => (
                    <div key={msg.id} data-chat-window-row={msg.id} data-height={rowHeight(msg.id)}>
                      <div
                        data-message-id={msg.id}
                        data-source-message-id={msg.sourceMessageId}
                        data-source-message-ordinal={mountApi.identities[mountApi.range.start + i].ordinal}
                      >
                        {msg.id}
                      </div>
                    </div>
                  ))}
                </HoldWhileHidden>
              </div>
              <div ref={mountApi.bottomSpacerRef} />
            </div>
          </div>
        </div>
      );
    }

    const scroller = () => host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const s = scroller();
      const rectTop = !s || this === s ? 0 : offset(this) - s.scrollTop;
      return { top: rectTop, bottom: rectTop + extent(this), height: extent(this), left: 0, right: 800, width: 800, x: 0, y: rectTop, toJSON: () => ({}) };
    });

    const settle = async () => {
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          const cbs = Array.from(frames.values());
          frames.clear();
          cbs.forEach((cb) => cb(0));
          await Promise.resolve();
        });
      }
    };

    await act(async () => { root.render(<VanishedTopHarness rows={initialRows} prependVersion="v1" />); });
    await settle();
    followTail.current = false;
    await act(async () => { mountApi.jumpToTop(false); });
    await act(async () => { mountApi.applyViewportIntent({ kind: "start" }); });
    await settle();
    expect(scroller().scrollTop).toBe(0);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="vanished-1"]')).not.toBeNull();
    const survivor1Before = host.querySelector<HTMLElement>('[data-chat-window-row="survivor-1"]')!.getBoundingClientRect().top;

    // 1. Idle prepend: vanished-1 disappears with zero alias; survivor-1 stays in place and scrollTop folds immediately.
    await act(async () => { root.render(<VanishedTopHarness rows={page1Rows} prependVersion="v2" />); });
    await settle();
    expect(scroller().scrollTop).toBeGreaterThan(6_500);
    const survivor1After = host.querySelector<HTMLElement>('[data-chat-window-row="survivor-1"]');
    expect(survivor1After).not.toBeNull();
    expect(Math.abs(survivor1After!.getBoundingClientRect().top - survivor1Before)).toBeLessThanOrEqual(2);
    const page1Top = host.querySelector<HTMLElement>('[data-chat-window-row="vanished-2"]');
    expect(page1Top == null || page1Top.getBoundingClientRect().bottom <= 0).toBe(true);

    // 2. Owned prepend at scrollTop 0: vanished-2 disappears with zero alias while userScrollingRef is true.
    await act(async () => { mountApi.jumpToTop(false); });
    await act(async () => { mountApi.applyViewportIntent({ kind: "start" }); });
    await settle();
    expect(scroller().scrollTop).toBe(0);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="vanished-2"]')).not.toBeNull();
    const survivor3Before = host.querySelector<HTMLElement>('[data-chat-window-row="survivor-3"]')!.getBoundingClientRect().top;
    userScrollingRef.current = true;
    await act(async () => { root.render(<VanishedTopHarness rows={page2Rows} prependVersion="v3" />); });
    await settle();
    expect(scroller().scrollTop).toBeGreaterThan(6_500);
    const survivor3After = host.querySelector<HTMLElement>('[data-chat-window-row="survivor-3"]');
    expect(survivor3After).not.toBeNull();
    expect(Math.abs(survivor3After!.getBoundingClientRect().top - survivor3Before)).toBeLessThanOrEqual(2);
    const page2Top = host.querySelector<HTMLElement>('[data-chat-window-row="older-b-top"]');
    expect(page2Top == null || page2Top.getBoundingClientRect().bottom <= 0).toBe(true);
  });
});

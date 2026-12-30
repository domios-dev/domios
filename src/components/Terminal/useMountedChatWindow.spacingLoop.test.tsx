import { act, Component, useMemo, useRef, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import chatLayout from "./chatLayout.css?raw";
import { MountedChatRows } from "./MountedChatRows";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll } from "./useChatScroll";
import { clearPersistedChatScrollState } from "./chatViewport";
import type { EnrichedChatEntry } from "./chatEnrichment";
import type { ChatTranscriptRowContext } from "./ChatTranscriptRow";

const KEY = "spacing-loop";
const entries: EnrichedChatEntry[] = Array.from({ length: 220 }, (_, index) => {
  const msg = { id: `row-${index}`, type: index === 209 ? "user" as const : "assistant" as const, content: "opaque" };
  return { msg, item: { kind: "message", message: msg },
    origin: index === 209 ? { kind: "tab", title: "Sender", tabIdShort: "sender" } : undefined };
});

it.each(["observer", "layout-fallback"] as const)("row spacing stays stable across the actual mounted overscan boundary (%s)", async mode => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  if (mode === "layout-fallback") vi.stubGlobal("ResizeObserver", undefined);
  const failures: string[] = [];
  const ranges: number[] = [];
  const padding = new Set<number>();
  let sawCard = false;
  let scroller: HTMLDivElement | null = null;
  class CaptureFailure extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    componentDidCatch(error: Error, info: ErrorInfo) { failures.push(`${error.message}\n${info.componentStack}`); }
    render() { return this.state.failed ? <p role="alert">Chat failed</p> : this.props.children; }
  }
  const inset = (element: HTMLElement, side: "paddingTop" | "paddingBottom") => Number.parseFloat(window.getComputedStyle(element)[side]) || 0;
  function extent(element: HTMLElement): number {
    const id = element.dataset.chatWindowRow;
    if (id) {
      const top = inset(element, "paddingTop"), bottom = inset(element, "paddingBottom");
      if (id === "row-210") padding.add(top);
      if (id === "row-209" && element.querySelector(".ct-communication")) sawCard = true;
      return (id === "row-210" ? 94 : 100) + top + bottom;
    }
    if (element.style.height) return Number.parseFloat(element.style.height) || 0;
    return Math.max(Number.parseFloat(element.style.minHeight) || 0,
      Array.from(element.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0));
  }
  function offset(element: HTMLElement): number {
    const parent = element.parentElement;
    if (!parent || element === scroller) return 0;
    let top = offset(parent) + (parent.hasAttribute("data-chat-window-row") ? inset(parent, "paddingTop") : 0);
    for (const sibling of parent.children) {
      if (sibling === element) break;
      top += extent(sibling as HTMLElement);
    }
    return top + (Number.parseFloat(element.style.transform.slice(11)) || 0);
  }
  const boxes = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    const top = this === scroller ? 0 : offset(this) - (scroller?.scrollTop ?? 0);
    return { top, bottom: top + extent(this), height: extent(this), left: 0, right: 800, width: 800,
      x: 0, y: top, toJSON: () => ({}) };
  });
  const tops = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function(this: HTMLElement) { return offset(this); });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const style = document.createElement("style"); style.textContent = chatLayout; document.head.append(style);
  const host = document.createElement("main"); document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const followTailRef = useRef(true);
    const mounted = useMountedChatWindow({ rows: entries, scrollRef, active: true, followTailRef, sessionKey: KEY });
    ranges.push(mounted.range.start);
    const contentVersion = useMemo(() => ({ revision: mounted.revision, start: mounted.range.start, end: mounted.range.end }),
      [mounted.revision, mounted.range.start, mounted.range.end]);
    const scroll = useChatScroll({ scrollRef, contentRef: mounted.contentRef, sessionKey: KEY, active: true, loading: false,
      messageCount: entries.length, contentVersion, followTailRef, applyViewportIntent: mounted.applyViewportIntent,
      reconcileDetachedLayout: mounted.reconcileDetachedLayout, readMountedAnchor: mounted.readContentAnchor,
      finishLayoutGesture: mounted.finishLayoutGesture, onViewportChange: mounted.syncViewport });
    const noop = () => {};
    const context: ChatTranscriptRowContext = {
      tabId: KEY, promptAnswers: true, answeredInteractiveIds: new Set(),
      handlers: { clipFor: () => null, partsFor: () => [], selectedFor: () => false, cursorFor: () => false,
        joinNextFor: () => false, select: noop, rowMouseDown: noop, toggle: noop, range: noop, endRange: noop, quote: noop, ask: noop },
      onContentLayout: scroll.handleContentLayout, resolveTabName: () => undefined, resolvePeerName: () => undefined,
      onOpenPlan: noop, resolvePlanRef: () => null, onRerunShellCommand: noop, onStopReminder: noop, onOpenJobs: noop,
      onFocusTab: noop, onJumpToMessage: noop, onAnswerAsk: noop, deleteSend: noop, retrySend: noop, forkFrom: noop, revertTo: noop,
    };
    return <div className="ct-chat-surface" ref={element => {
      scroller = element; scrollRef.current = element;
      if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
      let top = 0;
      const maximum = () => Math.max(0, extent(element) - 500);
      Object.defineProperties(element, {
        clientHeight: { get: () => 500 }, clientWidth: { get: () => 800 },
        scrollHeight: { get: () => extent(element) },
        scrollTop: { get: () => Math.min(top, maximum()), set: (value: number) => { top = Math.max(0, Math.min(value, maximum())); } },
      });
    }} onScroll={scroll.handleScroll}>
      <div ref={mounted.extentGuardRef}><div ref={mounted.contentRef}>
        <div ref={mounted.topSpacerRef} />
        <div ref={mounted.rowsRef}><MountedChatRows visible rows={entries} start={mounted.range.start} end={mounted.range.end}
          identities={mounted.identities} liveToolId={null} daySeparators={new Map()} originPropsById={new Map()}
          reportRowsByRow={new Map()} reportAfterIndex={new Map()} outboundReports={[]} askAfterIndex={new Map()} asks={[]}
          deliverySends={[]} claimedSendIds={[]} agentActivityKind="working" agentActive
          selected={new Set()} selecting={false} cursor={null} streamingId={null} latestFailedToolCallId={null}
          latestStopNoticeId={null} readOnly={false} forkableMessages={new Set()} canRevertTurns={false} rowContext={context} /></div>
        <div ref={mounted.bottomSpacerRef} />
      </div></div>
    </div>;
  }
  try {
    const probe = document.createElement("div"); probe.className = "ct-chat-surface";
    probe.innerHTML = '<div data-chat-window-row><div class="ct-communication"></div></div><div data-chat-window-row data-chat-space-before></div>';
    host.append(probe);
    expect(inset(probe.lastElementChild as HTMLElement, "paddingTop")).toBe(12);
    probe.remove();
    await act(async () => root.render(<CaptureFailure><Harness /></CaptureFailure>));
    console.info("spacing loop", { mode, ranges: ranges.slice(-12), padding: [...padding], sawCard, failures });
    expect(failures).toEqual([]);
    expect(sawCard).toBe(true);
    expect(padding.has(12)).toBe(true);
    expect(host.querySelector('[data-message-id="row-219"]')).not.toBeNull();
    const previous = ranges.length;
    await act(async () => root.render(<CaptureFailure><Harness /></CaptureFailure>));
    expect(ranges.length - previous).toBe(1);
  } finally {
    await act(async () => root.unmount()); host.remove(); style.remove(); boxes.mockRestore(); tops.mockRestore(); errors.mockRestore();
    clearPersistedChatScrollState(KEY); vi.unstubAllGlobals();
  }
});

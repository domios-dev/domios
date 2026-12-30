import { act, useLayoutEffect, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostTranscriptPage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostPage, hostRow } from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";
import { useChatScrollRestore } from "./useChatScrollRestore";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { clearPersistedChatScrollState, getPersistedChatScrollState } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const TAB = "restart-scroll", SESSION = "same-source-session", MEMORY = `${TAB}:${SESSION}`, HEIGHT = 500;
let root: Root, host: HTMLDivElement, scroll: UseChatScrollResult;
let page: HostTranscriptPage;
let requests: Array<{ epoch: unknown; target: unknown }>;
let answer: ((value: unknown) => void) | undefined;
let frames: Map<number, FrameRequestCallback>;
let paints: Array<{ epoch: string | null; top: number; anchor: number | null }>;

function extent(el: HTMLElement): number {
  if (el.dataset.height) return Number(el.dataset.height);
  return Math.max(parseFloat(el.style.height) || 0, parseFloat(el.style.minHeight) || 0,
    Array.from(el.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0));
}
function offset(el: HTMLElement): number {
  const parent = el.parentElement;
  if (!parent || parent.dataset.testid === "viewport") return 0;
  let result = offset(parent);
  for (const sibling of parent.children) { if (sibling === el) break; result += extent(sibling as HTMLElement); }
  return result + (parseFloat(el.style.transform.slice(11)) || 0);
}
function viewport(): HTMLDivElement { return host.querySelector('[data-testid="viewport"]')!; }
function row(id: string): HTMLElement | null { return host.querySelector(`[data-message-id="${id}"]`); }
function makePage(epoch: string, start = 0, end = 80): HostTranscriptPage {
  return hostPage(Array.from({ length: end - start }, (_, i) => hostRow(`row-${start + i}`, start + i)),
    { epoch, start, end, older: start > 0 ? "available" : "complete" });
}
function Harness() {
  const follow = useRef(true), ref = useRef<HTMLDivElement>(null);
  const session = useChatSession({ tabId: TAB, agentSessionId: SESSION, sessionBindingNonce: "binding", followTailRef: follow });
  const restore = useChatScrollRestore({ tabId: TAB, sessionId: SESSION, epoch: session.epoch, ready: session.snapshotReady,
    active: true, rows: session.allMessages, prepareMessage: session.prepareMessage });
  const mounted = useMountedChatWindow({ rows: session.enrichedMessages, sourceRevision: session.committedRows, scrollRef: ref,
    active: restore.ready, sessionKey: session.displaySessionKey, scrollMemoryKey: restore.memoryKey, followTailRef: follow });
  const version = useMemo(() => ({ rows: session.enrichedMessages, range: mounted.range, revision: mounted.revision }),
    [session.enrichedMessages, mounted.range.start, mounted.range.end, mounted.revision]);
  scroll = useChatScroll({ scrollRef: ref, contentRef: mounted.contentRef, sessionKey: session.displaySessionKey,
    scrollMemoryKey: restore.memoryKey, active: restore.ready, loading: session.loading || !restore.ready,
    messageCount: session.enrichedMessages.length, contentVersion: version, prependVersion: session.enrichedMessages[0]?.msg.id,
    followTailRef: follow, onViewportChange: mounted.syncViewport, readMountedAnchor: mounted.readContentAnchor,
    reconcileDetachedLayout: mounted.reconcileDetachedLayout, applyViewportIntent: mounted.applyViewportIntent,
    finishLayoutGesture: mounted.finishLayoutGesture, onModeChange: mode => session.setHistoryReading(mode === "detached") });
  useLayoutEffect(() => {
    if (!restore.ready || !session.snapshotReady) return;
    paints.push({ epoch: session.epoch, top: ref.current!.scrollTop,
      anchor: row("row-30") ? offset(row("row-30")!) - ref.current!.scrollTop : null });
  });
  return <>{restore.loader}<div data-testid="viewport" style={{ visibility: restore.ready ? undefined : "hidden" }}
    ref={el => {
      ref.current = el;
      if (!el || Object.prototype.hasOwnProperty.call(el, "scrollHeight")) return;
      let top = 0;
      const maximum = () => Math.max(0, extent(el) - HEIGHT);
      Object.defineProperties(el, {
        clientHeight: { configurable: true, get: () => HEIGHT },
        scrollHeight: { configurable: true, get: () => extent(el) },
        scrollTop: { configurable: true, get: () => Math.min(top, maximum()), set: value => { top = Math.max(0, Math.min(value, maximum())); } },
      });
    }} onScroll={scroll.handleScroll}>
    <div ref={mounted.extentGuardRef}><div ref={mounted.contentRef}>
      <div ref={mounted.topSpacerRef} /><div ref={mounted.rowsRef}>
      {session.enrichedMessages.slice(mounted.range.start, mounted.range.end).map(({ msg }, i) => <div key={msg.id} data-chat-window-row={msg.id} data-height="100">
        <div data-message-id={msg.id} data-source-message-id={msg.id} data-source-message-ordinal={mounted.identities[mounted.range.start + i].ordinal}>{msg.content}</div>
      </div>)}
      </div><div ref={mounted.bottomSpacerRef} />
    </div></div>
  </div></>;
}
async function frame() {
  await act(async () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(0)); });
}
async function readMiddle() {
  await act(async () => { scroll.detach(); viewport().scrollTop = 3017; viewport().dispatchEvent(new Event("scroll", { bubbles: true })); });
  await frame();
  expect(row("row-30")).not.toBeNull();
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(getPersistedChatScrollState(MEMORY)?.anchor?.id).toBe("row-30");
}
async function open() { await act(async () => root.render(<Harness />)); }

beforeEach(() => {
  page = makePage("before-restart"); requests = []; paints = []; answer = undefined; frames = new Map();
  clearHostChatPictures(); clearPersistedChatScrollState(MEMORY); setEventStreamId("before-carrier");
  __setListenForTest(async () => () => {});
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "chat_start") return { transcript: { kind: "page", page }, subscription_id: args.subscriptionId };
    if (command === "chat_page") {
      requests.push({ epoch: args.epoch, target: args.target });
      return new Promise(resolve => { answer = resolve; });
    }
    return [];
  }) as never);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  let next = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.set(++next, callback); return next; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function(this: HTMLElement) { return offset(this); });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    const top = this === viewport() ? 0 : offset(this) - (viewport()?.scrollTop ?? 0), height = extent(this);
    return { top, bottom: top + height, height, left: 0, right: 390, width: 390, x: 0, y: top, toJSON: () => ({}) };
  });
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks();
  __setInvokeForTest(null); __setListenForTest(null); clearHostChatPictures(); clearPersistedChatScrollState(MEMORY); setEventStreamId(null);
});

for (const mounted of [false, true]) {
  for (const outcome of ["loaded", "older", "gone"] as const) {
    it(`restores the same row and pixel after restart, mounted=${mounted}, anchor=${outcome}`, async () => {
      await open(); await readMiddle();
      if (!mounted) { await act(async () => root.render(null)); clearHostChatPictures(); }
      paints = [];
      page = makePage("after-restart", outcome === "loaded" ? 0 : 60);
      await act(async () => { setEventStreamId("after-carrier"); });
      if (!mounted) await open();
      if (outcome !== "loaded") {
        expect(requests).toEqual([{ epoch: "after-restart", target: { kind: "around", id: "row-30" } }]);
        expect(viewport().style.visibility).toBe("hidden");
        expect(host.querySelector('[role="status"]')).not.toBeNull();
        expect(paints.filter(paint => paint.epoch === "after-restart")).toEqual([]);
        await act(async () => answer!(outcome === "gone"
          ? { transcript: { kind: "unavailable", reason: "not_found" } }
          : { transcript: { kind: "page", page: makePage("after-restart", 20, 50) } }));
      } else expect(requests).toEqual([]);
      expect(viewport().style.visibility).not.toBe("hidden");
      const first = paints.find(paint => paint.epoch === "after-restart");
      expect(first).toBeDefined();
      if (outcome === "gone") {
        expect(first!.top).toBe(viewport().scrollHeight - HEIGHT);
        expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("pinned");
      } else {
        expect(first!.anchor).toBe(-17);
        expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
      }
      await frame();
      expect(paints.filter(paint => paint.epoch === "after-restart").every(paint =>
        outcome === "gone" ? paint.top === first!.top : paint.anchor === first!.anchor)).toBe(true);
      expect(requests.length).toBe(outcome === "loaded" ? 0 : 1);
    });
  }
}
it("keeps a tail reader at the tail across restart without an Around read", async () => {
  await open();
  page = makePage("after-restart", 60); paints = [];
  await act(async () => setEventStreamId("after-carrier"));
  expect(paints.find(paint => paint.epoch === "after-restart")?.top).toBe(viewport().scrollHeight - HEIGHT);
  expect(requests).toEqual([]);
});

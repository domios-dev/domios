import { act, startTransition, Suspense, useLayoutEffect, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostTranscriptPage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostPage, hostRow } from "./hostTranscript.testSupport";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useChatSession } from "./useChatSession";
import { useChatScrollRestore } from "./useChatScrollRestore";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { clearPersistedChatScrollState, getPersistedChatScrollState } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const TAB = "restart-scroll", SESSION = "same-source-session", MEMORY = `${TAB}:${SESSION}`, HEIGHT = 500;
let root: Root, host: HTMLDivElement, scroll: UseChatScrollResult;
let sessionView: ReturnType<typeof useChatSession>, visibility: boolean[];
let nativeGesture: { current: boolean };
let page: HostTranscriptPage;
let requests: Array<{ epoch: unknown; target: unknown }>;
let answer: ((value: unknown) => void) | undefined;
let rejectAnswer: ((reason: unknown) => void) | undefined;
let slowStart = false;
let failStart = false;
let finishStart: (() => void) | undefined;
let changed: ((event: { payload: unknown }) => void) | undefined;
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
type Handover = { epoch: string; start: number; suspend?: Promise<void>;
  prepareMessage: (id: string, epoch: string, signal: AbortSignal) => Promise<boolean> };
function HandoverBarrier({ wait }: { wait?: Promise<void> }) { if (wait) throw wait; return null; }
function Harness({ handover }: { handover?: Handover }) {
  const follow = useRef(true), userScrolling = useRef(false), ref = useRef<HTMLDivElement>(null);
  nativeGesture = userScrolling;
  const session = useChatSession({ tabId: TAB, agentSessionId: SESSION, sessionBindingNonce: "binding", followTailRef: follow });
  sessionView = session;
  const restore = useChatScrollRestore({ tabId: TAB, sessionId: SESSION, epoch: handover?.epoch ?? session.epoch, ready: session.snapshotReady,
    active: true, rows: handover ? session.enrichedMessages.filter(({ msg }) => msg.seq! >= handover.start) : session.enrichedMessages,
    sessionKey: handover ? JSON.stringify([TAB, handover.epoch]) : session.displaySessionKey, prepareMessage: handover?.prepareMessage ?? session.prepareMessage });
  const mounted = useMountedChatWindow({ rows: restore.rows, sourceRevision: session.committedRows, scrollRef: ref,
    active: restore.ready, sessionKey: restore.sessionKey, scrollMemoryKey: restore.memoryKey, initialPosition: restore.initialPosition, followTailRef: follow, userScrollingRef: userScrolling });
  const version = useMemo(() => ({ rows: restore.rows, range: mounted.range, revision: mounted.revision }),
    [restore.rows, mounted.range.start, mounted.range.end, mounted.revision]);
  scroll = useChatScroll({ scrollRef: ref, contentRef: mounted.contentRef, sessionKey: restore.sessionKey,
    scrollMemoryKey: restore.memoryKey, initialPosition: restore.initialPosition, active: restore.ready, loading: (session.loading && restore.rows.length === 0) || !restore.ready,
    messageCount: restore.rows.length, contentVersion: version, prependVersion: restore.rows[0]?.msg.id,
    followTailRef: follow, userScrollingRef: userScrolling, capturePositionRef: restore.capturePositionRef, onViewportChange: mounted.syncViewport, readMountedAnchor: mounted.readContentAnchor,
    reconcileDetachedLayout: mounted.reconcileDetachedLayout, applyViewportIntent: mounted.applyViewportIntent,
    finishLayoutGesture: mounted.finishLayoutGesture, onModeChange: mode => { restore.onModeChange(mode); session.setHistoryReading(mode === "detached"); } });
  useLayoutEffect(() => {
    visibility.push(restore.ready);
    if (!restore.ready || !session.snapshotReady) return;
    const id = window.requestAnimationFrame(() => paints.push({ epoch: restore.epoch, top: ref.current!.scrollTop,
      anchor: row("row-30") ? offset(row("row-30")!) - ref.current!.scrollTop : null }));
    return () => window.cancelAnimationFrame(id);
  });
  return <>{restore.loader}<div data-testid="viewport"
    ref={el => {
      ref.current = el;
      if (!el || Object.prototype.hasOwnProperty.call(el, "scrollHeight")) return;
      let top = 0;
      const maximum = () => Math.max(0, extent(el) - HEIGHT);
      Object.defineProperties(el, {
        clientHeight: { configurable: true, get: () => HEIGHT },
        scrollHeight: { configurable: true, get: () => Math.max(HEIGHT, extent(el)) },
        scrollTop: { configurable: true, get: () => Math.min(top, maximum()), set: value => { top = Math.max(0, Math.min(value, maximum())); } },
      });
    }} onScroll={scroll.handleScroll}>
    {session.error && <InlineErrorNotice error={session.error} actions={[{ label: "Retry", onClick: session.retry }]} />}
    <div ref={mounted.extentGuardRef}><div ref={mounted.contentRef}>
      <div ref={mounted.topSpacerRef} /><div ref={mounted.rowsRef} data-testid="restore-rows" style={{ visibility: restore.ready ? undefined : "hidden" }}>
      {restore.rows.slice(mounted.range.start, mounted.range.end).map(({ msg }, i) => <div key={msg.id} data-chat-window-row={msg.id} data-height="100">
        <div data-message-id={msg.id} data-source-message-id={msg.id} data-source-message-ordinal={mounted.identities[mounted.range.start + i].ordinal}>{msg.content}</div>
      </div>)}
      </div><div ref={mounted.bottomSpacerRef} />
    </div></div>
  </div><HandoverBarrier wait={handover?.suspend} /></>;
}
async function frame() {
  await act(async () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(0)); });
}
async function readMiddle() {
  await act(async () => { scroll.detach(); });
  await act(async () => { viewport().scrollTop = 3017; viewport().dispatchEvent(new Event("scroll", { bubbles: true })); });
  await frame();
  await act(async () => { viewport().scrollTop += offset(row("row-30")!) - viewport().scrollTop + 17; viewport().dispatchEvent(new Event("scroll", { bubbles: true })); });
  await frame();
  expect(row("row-30")).not.toBeNull();
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(getPersistedChatScrollState(MEMORY)?.anchor?.id).toBe("row-31");
  expect(getPersistedChatScrollState(MEMORY)?.anchor?.offset).toBe(83);
}
function surface(handover?: Handover) { return <Suspense fallback={<div data-testid="suspended" />}><Harness handover={handover} /></Suspense>; }
async function open(handover?: Handover) { await act(async () => root.render(surface(handover))); }

beforeEach(() => {
  page = makePage("before-restart"); requests = []; paints = []; visibility = []; answer = undefined; rejectAnswer = undefined; slowStart = false; failStart = false; finishStart = undefined; frames = new Map();
  clearHostChatPictures(); clearPersistedChatScrollState(MEMORY); setEventStreamId("before-carrier");
  __setListenForTest((async (name: string, callback: (event: { payload: unknown }) => void) => {
    if (name === `tab-chat-msg-${TAB}`) changed = callback;
    return () => {};
  }) as never);
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "chat_start") {
      if (failStart) throw new Error("attachment refused");
      if (slowStart) await new Promise<void>(resolve => { finishStart = resolve; });
      return { transcript: { kind: "page", page }, subscription_id: args.subscriptionId };
    }
    if (command === "chat_page") {
      requests.push({ epoch: args.epoch, target: args.target });
      return new Promise((resolve, reject) => { answer = resolve; rejectAnswer = reject; });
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
        expect(requests).toEqual([{ epoch: "after-restart", target: { kind: "around", id: "row-31" } }]);
        if (mounted) {
          expect((host.querySelector<HTMLElement>('[data-testid="restore-rows"]')!.style.visibility)).not.toBe("hidden");
          expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
          expect(host.querySelector('.ct-deferred-loader')).toBeNull();
        } else {
          expect((host.querySelector<HTMLElement>('[data-testid="restore-rows"]')!.style.visibility)).toBe("hidden");
          expect(host.querySelector('.ct-deferred-loader')).not.toBeNull();
          expect(host.querySelector('.ct-deferred-loader')?.textContent).toBe("");
        }
        expect(paints.filter(paint => paint.epoch === "after-restart")).toEqual([]);
        await act(async () => answer!(outcome === "gone"
          ? { transcript: { kind: "unavailable", reason: "not_found" } }
          : { transcript: { kind: "page", page: makePage("after-restart", 20, 50) } }));
      } else expect(requests).toEqual([]);
      await frame();
      expect((host.querySelector<HTMLElement>('[data-testid="restore-rows"]')!.style.visibility)).not.toBe("hidden");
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
  await frame();
  expect(paints.find(paint => paint.epoch === "after-restart")?.top).toBe(viewport().scrollHeight - HEIGHT);
  expect(requests).toEqual([]);
});

it("shows a detached kept picture immediately on return while the host is slow", async () => {
  await open(); await readMiddle();
  await act(async () => root.render(null));
  slowStart = true;
  await open();
  expect((host.querySelector<HTMLElement>('[data-testid="restore-rows"]')!.style.visibility)).not.toBe("hidden");
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(host.querySelector(".ct-deferred-loader")).toBeNull();
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => finishStart!());
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(requests).toEqual([]);
});
it("adopts live rows at the current reading anchor after scrolling during Around", async () => {
  await open(); await readMiddle();
  page = makePage("after-restart", 60);
  await act(async () => setEventStreamId("after-carrier"));
  expect(requests).toHaveLength(1);
  const kept = row("row-30");
  await act(async () => {
    viewport().dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
    viewport().scrollTop += 40;
    viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await frame();
  const ownedOffset = offset(row("row-30")!) - viewport().scrollTop;
  await act(async () => answer!({ transcript: { kind: "page", page: makePage("after-restart", 20, 50) } }));
  await frame();
  expect(kept).not.toBeNull();
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(ownedOffset);
  expect((host.querySelector<HTMLElement>('[data-testid="restore-rows"]')!.style.visibility)).not.toBe("hidden");
  expect(requests).toHaveLength(1);
});
it("releases live rows on a transport failure instead of freezing a kept picture", async () => {
  await open(); await readMiddle();
  const saved = getPersistedChatScrollState(MEMORY);
  page = makePage("after-restart", 60);
  await act(async () => setEventStreamId("after-carrier"));
  await act(async () => rejectAnswer!(new Error("connection lost")));
  expect(saved?.mode).toBe("detached");
  expect(host.querySelector('.ct-error-notice')).toBeNull();
  expect(host.textContent).toContain("row-79");
  expect(row("row-30")).toBeNull();
  expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("pinned");
  expect(viewport().scrollTop).toBe(viewport().scrollHeight - HEIGHT);
});

it("releases a held picture immediately when a new live user row arrives", async () => {
  await open(); await readMiddle();
  page = makePage("after-restart", 60);
  await act(async () => setEventStreamId("after-carrier"));
  expect(requests).toHaveLength(1);
  await act(async () => scroll.followSend());
  await act(async () => changed!({ payload: { tab_id: TAB, transcript_change: {
    epoch: "after-restart", revision: 2, upserts: [hostRow("new-own-send", 80, "new own input", { type: "user" })], removals: [], appends: [],
  } } }));
  expect(host.textContent).toContain("new own input");
  expect((host.querySelector<HTMLElement>('[data-testid="restore-rows"]')!.style.visibility)).not.toBe("hidden");
  expect(row("row-30")).toBeNull();
  await act(async () => answer!({ transcript: { kind: "page", page: makePage("after-restart", 20, 50) } }));
  expect(host.textContent).toContain("new own input");
});
it("uses only one additional Around when scrolling moves beyond the first answer", async () => {
  await open(); await readMiddle();
  page = makePage("after-restart", 60);
  await act(async () => setEventStreamId("after-carrier"));
  await act(async () => { viewport().scrollTop += 900; viewport().dispatchEvent(new Event("scroll", { bubbles: true })); });
  await frame();
  const live = Array.from(host.querySelectorAll<HTMLElement>("[data-message-id]")).find(element => offset(element) >= viewport().scrollTop)!;
  const expectedId = live.dataset.messageId!, expectedOffset = offset(live) - viewport().scrollTop;
  expect(expectedId).not.toBe("row-31");
  await act(async () => answer!({ transcript: { kind: "page", page: makePage("after-restart", 20, 35) } }));
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual({ epoch: "after-restart", target: { kind: "around", id: expectedId } });
  await act(async () => answer!({ transcript: { kind: "page", page: makePage("after-restart", 35, 55) } }));
  await frame();
  expect(offset(row(expectedId)!) - viewport().scrollTop).toBe(expectedOffset);
  expect(requests).toHaveLength(2);
  await act(async () => changed!({ payload: { tab_id: TAB, transcript_change: {
    epoch: "after-restart", revision: 2, upserts: [hostRow(expectedId, Number(expectedId.slice(4)), "live amendment")], removals: ["row-45"], appends: [],
  } } }));
  expect(host.textContent).toContain("live amendment");
  expect(row("row-45")).toBeNull();
});

it("places a pinned kept picture at the tail before a slow host answers", async () => {
  await open();
  await act(async () => root.render(null));
  slowStart = true;
  await open();
  expect(viewport().scrollTop).toBe(viewport().scrollHeight - HEIGHT);
  expect(host.querySelector(".ct-deferred-loader")).toBeNull();
  await act(async () => finishStart!());
  expect(viewport().scrollTop).toBe(viewport().scrollHeight - HEIGHT);
});
it("keeps failure and Retry visible without a kept picture or an epoch", async () => {
  await open(); await readMiddle();
  await act(async () => root.render(null)); clearHostChatPictures();
  failStart = true;
  await open();
  expect(host.querySelector(".ct-error-notice")).not.toBeNull();
  expect(Array.from(host.querySelectorAll("button")).some(button => button.textContent === "Retry")).toBe(true);
  expect(viewport().style.visibility).not.toBe("hidden");
  expect(host.querySelector(".ct-deferred-loader")).toBeNull();
  expect(requests).toEqual([]);
});
it("does not mistake a relay or historical user on another slice for an own send", async () => {
  await open(); await readMiddle();
  page = makePage("after-restart", 60);
  page.rows[10] = { ...page.rows[10], type: "user" };
  await act(async () => setEventStreamId("after-carrier"));
  expect(requests).toHaveLength(1);
  await act(async () => changed!({ payload: { tab_id: TAB, transcript_change: {
    epoch: "after-restart", revision: 2, upserts: [hostRow("relay-input", 80, "a relay", { type: "user" })], removals: [], appends: [],
  } } }));
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  const around = makePage("after-restart", 20, 50); around.revision = 2;
  around.rows[5] = { ...around.rows[5], type: "user" };
  await act(async () => answer!({ transcript: { kind: "page", page: around } }));
  await frame();
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(requests).toHaveLength(1);
});

it("does not serialize or persist each scroll in a native gesture", async () => {
  await open(); await readMiddle();
  const write = vi.spyOn(window.sessionStorage, "setItem");
  const before = write.mock.calls.length;
  await act(async () => {
    viewport().dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true }));
    for (let i = 0; i < 120; i++) {
      viewport().scrollTop += 1;
      viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
    }
  });
  expect(write.mock.calls.length - before).toBeLessThanOrEqual(1);
});
async function wheelToReadingRow() {
  await act(async () => { viewport().dispatchEvent(new WheelEvent("wheel", { deltaY: -350, bubbles: true })); });
  for (let step = 0; step < 100 && !row("row-30"); step++) {
    await act(async () => {
      viewport().scrollTop = Math.max(0, viewport().scrollTop - 350);
      viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await frame();
  }
  expect(row("row-30"), "native wheel must reach the reading row before testing replacement").not.toBeNull();
  for (let placement = 0; placement < 2; placement++) {
    await act(async () => {
      viewport().scrollTop = offset(row("row-30")!) + 17;
      viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await frame();
  }
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
}
async function beginOwnerHandover(epoch = "live-owner") {
  page = makePage(epoch, 120, 200); slowStart = true;
  await act(async () => changed!({ payload: { tab_id: TAB, transcript_change: {
    epoch, revision: 1, upserts: [], removals: [], appends: [],
  } } }));
  expect(sessionView.attachmentState).toBe("attaching");
  expect(finishStart).toBeDefined();
}
async function finishOwnerAtReadingRow(epoch = "live-owner") {
  await act(async () => finishStart!());
  expect(requests[requests.length - 1]).toEqual({ epoch, target: { kind: "around", id: "row-31" } });
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  await act(async () => answer!({ transcript: { kind: "page", page: makePage(epoch, 20, 70) } }));
  await frame();
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("detached");
  expect(visibility.every(Boolean)).toBe(true);
}

for (const wheelBeforeRequest of [false, true]) {
  it(`keeps the live wheel anchor through a 200-row stopped to 80-row owner handover, wheelBeforeRequest=${wheelBeforeRequest}`, async () => {
    page = makePage("stopped-owner", 0, 200); await open(); await frame(); visibility = [];
    if (wheelBeforeRequest) await wheelToReadingRow();
    await beginOwnerHandover();
    if (!wheelBeforeRequest) await wheelToReadingRow();
    await finishOwnerAtReadingRow();
    expect(requests).toHaveLength(1);
    await act(async () => { expect(sessionView.loadOlder(false)).toBe(true); });
    expect(requests[1]).toEqual({ epoch: "live-owner", target: { kind: "before", id: "row-20" } });
    await act(async () => answer!({ transcript: { kind: "page", page: makePage("live-owner", 0, 20) } }));
    await frame();
    expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
    await act(async () => { expect(sessionView.revealNewer()).toBe(true); });
    expect(requests[2]).toEqual({ epoch: "live-owner", target: { kind: "after", id: "row-69" } });
    await act(async () => answer!({ transcript: { kind: "page", page: makePage("live-owner", 70, 120) } }));
    await frame();
    expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
    expect(visibility.every(Boolean)).toBe(true);
  });
}
it("keeps a pinned stopped chat at the tail through its deferred owner handover", async () => {
  page = makePage("stopped-owner", 0, 200); await open(); await frame(); visibility = [];
  await beginOwnerHandover();
  expect(viewport().scrollTop).toBe(viewport().scrollHeight - HEIGHT);
  await act(async () => finishStart!()); await frame();
  expect(viewport().scrollTop).toBe(viewport().scrollHeight - HEIGHT);
  expect(requests).toEqual([]);
  expect(visibility.every(Boolean)).toBe(true);
});
it("restores the current middle after a same-epoch full reread shrinks its loaded window", async () => {
  page = makePage("live-owner", 0, 200); await open(); await frame(); await wheelToReadingRow(); visibility = [];
  page = makePage("live-owner", 120, 200); slowStart = true;
  await act(async () => setEventStreamId("replacement-carrier"));
  expect(sessionView.attachmentState).toBe("attaching");
  await finishOwnerAtReadingRow();
  expect(requests).toHaveLength(1);
});
it("does not hide or page a loaded middle during an ordinary same-epoch reread", async () => {
  page = makePage("live-owner", 0, 200); await open(); await frame(); await wheelToReadingRow(); visibility = [];
  page = makePage("live-owner", 20, 100); slowStart = true;
  await act(async () => setEventStreamId("replacement-carrier"));
  await act(async () => finishStart!()); await frame();
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(requests).toEqual([]);
  expect(visibility.every(Boolean)).toBe(true);
});
it("keeps a saved middle when a returning chat then hands over to a short live-owner page", async () => {
  page = makePage("stopped-owner", 0, 200); await open(); await frame(); await wheelToReadingRow();
  await act(async () => { viewport().dispatchEvent(new Event("scrollend")); });
  await act(async () => root.render(null));
  await open(); await frame(); visibility = [];
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  await beginOwnerHandover(); await finishOwnerAtReadingRow();
  expect(requests).toHaveLength(1);
});
for (const landing of ["top", "middle"] as const) {
  it(`a delivered first-wheel scroll records the reading position during owner attach at ${landing}`, async () => {
    page = makePage("first-owner", 0, 80); await open(); await frame(); visibility = [];
    expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("pinned");
    page = makePage("replacement-owner", 0, 80); slowStart = true;
    await act(async () => changed!({ payload: { tab_id: TAB, transcript_change: {
      epoch: page.epoch, revision: 1, upserts: [], removals: [], appends: [],
    } } }));
    expect(sessionView.attachmentState).toBe("attaching");
    await act(async () => {
      viewport().dispatchEvent(new WheelEvent("wheel", { deltaY: -100000, bubbles: true }));
      viewport().scrollTop = landing === "top" ? 0 : (viewport().scrollHeight - HEIGHT) / 2;
      viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await frame();
    expect(nativeGesture.current).toBe(true);
    expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("detached");
    const witness = Array.from(host.querySelectorAll<HTMLElement>("[data-message-id]")).find(element => {
      const top = offset(element) - viewport().scrollTop; return top >= 0 && top < HEIGHT;
    });
    expect(witness, "the first native wheel must expose a real reading row").toBeDefined();
    const id = witness!.dataset.messageId!, before = offset(witness!) - viewport().scrollTop;
    await act(async () => finishStart!()); await frame();
    expect(row(id)).not.toBeNull();
    expect(offset(row(id)!) - viewport().scrollTop).toBe(before);
    expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("detached");
    expect(requests).toEqual([]);
    expect(visibility.every(Boolean)).toBe(true);
    if (landing === "top") expect(viewport().scrollTop).toBe(0);
  });
}

it("does not consume a suspended handover and captures the continued wheel at its actual commit", async () => {
  page = makePage("committed-owner", 0, 200); await open(); await frame(); await wheelToReadingRow();
  const saved = getPersistedChatScrollState(MEMORY);
  const prepared: string[] = [];
  const handover: Handover = { epoch: "speculative-owner", start: 120,
    prepareMessage: (id, _epoch, signal) => {
      prepared.push(id);
      return new Promise(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
    } };
  const suspended = new Promise<void>(() => {});
  await act(async () => { startTransition(() => root.render(surface({ ...handover, suspend: suspended }))); });
  expect(host.querySelector('[data-testid="suspended"]')).toBeNull();
  expect(offset(row("row-30")!) - viewport().scrollTop).toBe(-17);
  expect(getPersistedChatScrollState(MEMORY)).toEqual(saved);
  expect(prepared).toEqual([]);
  await act(async () => {
    viewport().dispatchEvent(new WheelEvent("wheel", { deltaY: 1000, bubbles: true }));
    viewport().scrollTop += 1000;
  });
  expect(row("row-40"), "continued wheel stays inside the committed mounted picture").not.toBeNull();
  expect(row("row-41")).toBeNull();
  expect(offset(row("row-40")!) - viewport().scrollTop).toBe(-17);
  await open(handover);
  expect(prepared).toEqual(["row-40"]);
  expect(getPersistedChatScrollState(MEMORY)?.anchor?.id).toBe("row-40");
  expect(getPersistedChatScrollState(MEMORY)?.anchor?.offset).toBe(-17);
  expect(offset(row("row-40")!) - viewport().scrollTop).toBe(-17);
});
it("keeps a short stationary touch pinned when content grows before handover", async () => {
  page = makePage("touch-owner", 0, 80); await open(); await frame();
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  const top = viewport().scrollTop;
  await act(async () => { viewport().dispatchEvent(new Event("touchstart", { bubbles: true })); });
  expect(nativeGesture.current).toBe(true);
  const tail = row("row-79")!.closest<HTMLElement>("[data-chat-window-row]")!;
  tail.dataset.height = "180";
  expect(viewport().scrollTop).toBe(top);
  expect(viewport().scrollHeight - viewport().scrollTop - HEIGHT).toBeGreaterThan(0);
  clock.mockReturnValue(1020);
  page = makePage("touch-owner-replaced", 0, 80);
  await act(async () => changed!({ payload: { tab_id: TAB, transcript_change: {
    epoch: page.epoch, revision: 1, upserts: [], removals: [], appends: [],
  } } }));
  await frame();
  expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("pinned");
  expect(requests).toEqual([]);
  expect(viewport().scrollTop).toBe(viewport().scrollHeight - HEIGHT);
});
it("keeps one reading row through stopped-to-live Around and the later same-epoch live-gap reread", async () => {
  page = makePage("stopped-sequence", 0, 200); await open(); await frame(); visibility = [];
  await act(async () => {
    viewport().dispatchEvent(new WheelEvent("wheel", { deltaY: -100000, bubbles: true }));
    viewport().scrollTop = 0;
    viewport().dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await frame();
  const witness = Array.from(host.querySelectorAll<HTMLElement>("[data-message-id]")).find(element => {
    const top = offset(element) - viewport().scrollTop; return top >= 0 && top < HEIGHT;
  });
  expect(witness, "the one real wheel exposes a canonical row before either read").toBeDefined();
  const id = witness!.dataset.messageId!, before = offset(witness!) - viewport().scrollTop;
  const index = Number(id.slice(4));
  await beginOwnerHandover("live-sequence");
  await act(async () => finishStart!());
  expect(requests[0]).toEqual({ epoch: "live-sequence", target: { kind: "around", id } });
  const firstAround = makePage("live-sequence", Math.max(0, index - 5), index + 50);
  await act(async () => answer!({ transcript: { kind: "page", page: firstAround } }));
  await frame();
  expect(offset(row(id)!) - viewport().scrollTop).toBe(before);
  page = makePage("live-sequence", 120, 200); page.revision = 3;
  await act(async () => changed!({ payload: { tab_id: TAB, transcript_change: {
    epoch: "live-sequence", revision: 3, upserts: [], removals: [], appends: [],
  } } }));
  expect(sessionView.attachmentState).toBe("attaching");
  await act(async () => finishStart!());
  expect(requests[1]).toEqual({ epoch: "live-sequence", target: { kind: "around", id } });
  const secondAround = { ...firstAround, revision: 3 };
  await act(async () => answer!({ transcript: { kind: "page", page: secondAround } }));
  await frame();
  expect(offset(row(id)!) - viewport().scrollTop).toBe(before);
  expect(getPersistedChatScrollState(MEMORY)?.mode).toBe("detached");
  expect(requests).toHaveLength(2);
  expect(visibility.every(Boolean)).toBe(true);
});

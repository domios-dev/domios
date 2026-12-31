import { act, useMemo, useRef, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostTranscriptReader, type HostTranscriptPage, type HostTranscriptRow } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { frontendSignals } from "../../lib/frontendUpdate/appState";
import { DraftPersistenceContext } from "../../lib/usePersistentDraft";
import { clearChatReveal, currentChatReveal, requestChatMessageReveal, useChatReveal } from "../../lib/chatMessageReveal";
import { needsYouNotificationItems } from "../../lib/notificationDeepLink";
import type { Notification, Tab, Workspace } from "../../lib/types";
import { NeedsYouNotificationRow } from "../Notifications/NeedsYouNotificationRow";
import { composerReplyStore, replyInComposer, replyMarker, withReplyMarker, type ComposerReply } from "./composerReply";
import { useComposerReply } from "./useComposerReply";
import { useChatMessageReveal } from "./useChatMessageReveal";
import { useChatScroll } from "./useChatScroll";
import { clearPersistedChatScrollState } from "./chatViewport";
import { createHostChatPort } from "./hostChatPort";
import { hostPage, hostRow } from "./hostTranscript.testSupport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const TAB = "saved-quote-restart", TARGET = "unique-provider-row", SESSION = "unchanged-source-session";
const scope = `tab-session-chat-reply:${TAB}`;
const tab = { id: TAB, title: "Worker", workspace_id: "workspace", team_id: null, agent_type: "claude", tab_type: "Terminal", pty_id: null } as Tab;
const tabs = { [TAB]: tab }, workspaces = [{ id: "workspace", tabs: [TAB] }] as Workspace[];
let root: Root, host: HTMLDivElement, reader: HostTranscriptReader, page: HostTranscriptPage;
let restored: ComposerReply | null;
let disk: Map<string, string>, persistence: DraftPersistence;
let reads: Array<{ epoch: unknown; target: unknown; signal: AbortSignal }>;
let resolvePage: (value: unknown) => void;
let record: Notification;
let notificationDisk: string;
let frames: Map<number, FrameRequestCallback>;
const target = hostRow(TARGET, 10, "the original row", { sourceSessionId: SESSION });
function storedPersistence() {
  return new DraftPersistence({ read: async () => new Map(disk), write: async (key, value) => {
    if (value == null) disk.delete(key); else disk.set(key, value);
  } });
}
function viewport(): HTMLDivElement { return host.querySelector('[data-testid="saved-viewport"]')!; }
function position(el: HTMLElement): number { return Number(el.dataset.top ?? 0); }
function Composer() {
  const draft = useComposerReply(TAB, message => { throw new Error(message); }, () => {}, true);
  restored = draft.reply;
  return draft.reply ? <MessageBubble showTimestamp={false} message={{ id: "sent-quoted-reply", type: "user",
    content: withReplyMarker(replyMarker(draft.reply, "/saved-quote.txt"), "reply body") }}
    onJumpToMessage={id => requestChatMessageReveal(TAB, id)} /> : null;
}
function NotificationLink() {
  const reveal = useChatReveal();
  const [item] = needsYouNotificationItems([record], tabs, workspaces, { workspaceId: "workspace" }, reveal);
  return item ? <ul><NeedsYouNotificationRow item={item} tabs={tabs} onSelectTab={() => {}} /></ul> : null;
}
function Harness() {
  const state = useSyncExternalStore(reader.subscribe, reader.snapshot, reader.snapshot);
  const ref = useRef<HTMLDivElement>(null);
  const content = useMemo(() => ({ rows: state.rows, epoch: state.epoch }), [state.rows, state.epoch]);
  const scroll = useChatScroll({ scrollRef: ref, sessionKey: `${TAB}:${state.epoch}`, active: true,
    loading: state.phase !== "attached", messageCount: state.rows.length, contentVersion: content, prependVersion: state.rows[0]?.id });
  useChatMessageReveal({ tabId: TAB, epoch: state.epoch, ready: state.phase === "attached", contentVersion: content,
    revealMessage: scroll.revealMessage, prepareMessage: async (id, epoch, signal) => {
      if (!epoch) return false;
      return await reader.locate({ epoch, id }, signal) === "found";
    } });
  return <DraftPersistenceContext.Provider value={persistence}><Composer /><NotificationLink />
    <div data-testid="saved-viewport" ref={el => {
      ref.current = el;
      if (!el || Object.prototype.hasOwnProperty.call(el, "scrollTop")) return;
      let top = 0;
      Object.defineProperties(el, {
        clientHeight: { configurable: true, get: () => 200 }, scrollHeight: { configurable: true, get: () => 1200 },
        scrollTop: { configurable: true, get: () => top, set: value => { top = Math.max(0, Math.min(1000, value)); } },
      });
    }} onScroll={scroll.handleScroll}>{state.rows.map((row, i) => <div key={row.id} data-message-id={row.id}
      data-source-message-id={row.id} data-source-message-ordinal="0" data-top={i * 100} style={{ height: 100 }}>{row.content}</div>)}</div>
  </DraftPersistenceContext.Provider>;
}
async function mount() { await act(async () => root.render(<Harness />)); }
async function frame() { await act(async () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(0)); }); }
async function activate(caller: "quote" | "notification") {
  const selector = caller === "quote" ? '[data-testid="reply-quote"] button' : '[data-testid="needs-you-notification-link"]';
  const button = host.querySelector<HTMLElement>(selector);
  expect(button).not.toBeNull();
  await act(async () => button!.click());
}
function sourceRows(includeTarget: boolean): HostTranscriptRow[] {
  return [hostRow("before", 1), ...(includeTarget ? [target] : []),
    hostRow("same-seq-wrong-id", 11, "a different row"), ...Array.from({ length: 10 }, (_, i) => hostRow(`tail-${i}`, 100 + i))];
}

beforeEach(async () => {
  // These are the daemon-persisted notification fields supplied to the public notification row.
  notificationDisk = JSON.stringify({ id: "saved-notification", tab_id: TAB, workspace_id: "workspace", target_tab_id: TAB,
    chat_message_id: TARGET, title: "Saved question", body: null, severity: "Info", level: "action_needed", timestamp: 1, read: false } satisfies Notification);
  record = JSON.parse(notificationDisk);
  disk = new Map(); persistence = storedPersistence(); reads = []; frames = new Map(); restored = null;
  frontendSignals.hydrate({ activeWorkspaceId: null, activeTabId: null, drafts: {}, scroll: {} });
  composerReplyStore.clear(); clearChatReveal(); setEventStreamId("before-carrier");
  page = hostPage(sourceRows(true), { epoch: "before-daemon-restart", revision: 1 });
  __setListenForTest(async () => () => {});
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "chat_start") return { transcript: { kind: "page", page }, subscription_id: args.subscriptionId };
    if (command === "chat_page") {
      reads.push({ epoch: args.epoch, target: args.target, signal: args.signal as AbortSignal });
      return new Promise(resolve => { resolvePage = resolve; });
    }
    return [];
  }) as never);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  let next = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.set(++next, callback); return next; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function(this: HTMLElement) { return position(this); });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function(this: HTMLElement) { return Number.parseFloat(this.style.height) || 100; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    const top = this === viewport() ? 0 : position(this) - (viewport()?.scrollTop ?? 0), height = this === viewport() ? 200 : 100;
    return { top, bottom: top + height, height, x: 0, y: top, left: 0, right: 390, width: 390, toJSON: () => ({}) };
  });
  reader = new HostTranscriptReader(createHostChatPort(TAB)); await reader.attach(); await mount();
  await act(async () => replyInComposer(TAB, { ref: TARGET, label: "Original", excerpt: "the original row", content: "the original row" }));
  await persistence.flush();
  expect(JSON.parse(disk.get(scope)!).ref).toBe(TARGET);
});
afterEach(async () => {
  await act(async () => root.unmount()); reader.close(); host.remove(); composerReplyStore.clear(); clearChatReveal(); vi.restoreAllMocks();
  __setInvokeForTest(null); __setListenForTest(null); setEventStreamId(null);
  for (const epoch of ["before-daemon-restart", "after-daemon-restart", "third-daemon-epoch"]) clearPersistedChatScrollState(`${TAB}:${epoch}`);
  frontendSignals.hydrate({ activeWorkspaceId: null, activeTabId: null, drafts: {}, scroll: {} });
});
for (const caller of ["quote", "notification"] as const) {
  for (const outcome of ["loaded", "older", "gone"] as const) {
    it(`activates a persisted ${caller} after restart: ${outcome}`, async () => {
      await act(async () => root.render(null)); reader.close();
      frontendSignals.hydrate({ activeWorkspaceId: null, activeTabId: null, drafts: {}, scroll: {} });
      persistence = storedPersistence(); await persistence.initialize(); record = JSON.parse(notificationDisk);
      page = hostPage(sourceRows(outcome === "loaded"), { epoch: "after-daemon-restart", revision: 1, older: "available" });
      setEventStreamId("after-carrier"); reader = new HostTranscriptReader(createHostChatPort(TAB)); await reader.attach();
      await mount(); expect(restored?.ref).toBe(TARGET);
      // Establish a real detached reading position before invoking the saved caller.
      await act(async () => { viewport().scrollTop = 350; viewport().dispatchEvent(new Event("scroll", { bubbles: true })); });
      await frame(); const before = viewport().scrollTop;
      await activate(caller);
      if (outcome !== "loaded") {
        expect(reads.map(({ epoch, target }) => ({ epoch, target }))).toEqual([
          { epoch: "after-daemon-restart", target: { kind: "around", id: TARGET } },
        ]);
        expect(currentChatReveal()?.outcome).toBe("pending");
        expect(viewport().scrollTop).toBe(before);
        await act(async () => resolvePage(outcome === "gone" ? { transcript: { kind: "unavailable", reason: "not_found" } }
          : { transcript: { kind: "page", page: hostPage(sourceRows(true), { epoch: "after-daemon-restart", revision: 2 }) } }));
      } else expect(reads).toEqual([]);
      await frame();
      expect(currentChatReveal()?.outcome).toBe(outcome === "gone" ? "missing" : "revealed");
      if (outcome === "gone") {
        expect(viewport().scrollTop).toBe(before);
        expect(host.querySelector(`[data-message-id="${TARGET}"]`)).toBeNull();
        if (caller === "notification") expect(host.querySelector('[data-testid="needs-you-notification-unavailable"]')).not.toBeNull();
      } else {
        const exact = host.querySelector<HTMLElement>(`[data-message-id="${TARGET}"]`)!;
        expect(position(exact) - viewport().scrollTop).toBe(0);
        expect(exact.textContent).toBe(target.content);
        expect(reader.latest().index.has(TARGET)).toBe(true);
      }
    });
  }
}
it("does not land a persisted quote's in-flight old-epoch Around after another restart", async () => {
  await act(async () => root.render(null)); reader.close();
  page = hostPage(sourceRows(false), { epoch: "after-daemon-restart", older: "available" });
  reader = new HostTranscriptReader(createHostChatPort(TAB)); await reader.attach(); await mount();
  await activate("quote"); expect(reads).toHaveLength(1);
  const late = resolvePage, signal = reads[0].signal;
  page = hostPage(sourceRows(false), { epoch: "third-daemon-epoch", older: "available" });
  await act(async () => reader.attach());
  expect(signal.aborted).toBe(true);
  const before = viewport().scrollTop;
  await act(async () => late({ transcript: { kind: "page", page: hostPage([target], { epoch: "after-daemon-restart" }) } }));
  await frame();
  expect(currentChatReveal()?.outcome).not.toBe("revealed");
  expect(host.querySelector(`[data-message-id="${TARGET}"]`)).toBeNull();
  expect(viewport().scrollTop).toBe(before);
});

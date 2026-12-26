import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createTranscriptState, reduceTranscript, type NormalizedChatMessage } from "@codeterm/chat-core";
import { HistoryGapProvider, TimelineMarkerRow } from "@codeterm/chat-ui";
import { clearTranscriptWindows, transcriptWindowKey, useTranscriptWindow } from "./transcriptStore";
import { useChatWindowView, useOlderRowsReveal } from "./useChatWindowView";
import { __resetWebEventsForTest } from "../../lib/webEvents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const authority = { sourceSessionId: "paging", sessionBindingNonce: "nonce" };
const rows = (start: number, end: number): NormalizedChatMessage[] => Array.from({ length: end - start }, (_, index) => ({
  id: `m-${start + index}`, type: "assistant", content: `opaque-${start + index}`,
}));
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  clearTranscriptWindows();
  __resetWebEventsForTest();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function mount(start: number, end: number, loadedRows = rows(start, end),
  loadHistoryPage?: (message: NormalizedChatMessage) => Promise<NormalizedChatMessage[] | null>, sparse: boolean | number = false,
  dropFirstPage = false) {
  let view!: ReturnType<typeof useChatWindowView>;
  let requests = 0;
  const host = document.createElement("main");
  document.body.append(host);
  function Harness() {
    const [transcript, setTranscript] = useState(() => reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority, range: { start, end, unit: "items" }, rows: loadedRows,
    }).state);
    const followTailRef = useRef(true);
    const { anchorKey } = useTranscriptWindow("paging:session");
    view = useChatWindowView({ tabId: "paging", windowKey: "paging:session", transcript, anchorKey, followTailRef,
      loadHistoryPage,
      loadOlderPage: async cursor => {
        requests++;
        if (dropFirstPage && requests === 1) return null;
        if (sparse && requests <= (typeof sparse === "number" ? sparse : 8)) {
          setTranscript(current => reduceTranscript(current, { kind: "backfill", authority,
            range: { start: cursor - 1, end: cursor, unit: "items" }, rows: [] }).state);
          return { cursor: cursor - 1, consumedBytes: 1024 * 1024, rows: 0 };
        }
        const from = Math.max(0, cursor - 150);
        const messages = rows(from, cursor);
        setTranscript(current => reduceTranscript(current, { kind: "backfill", authority,
          range: { start: from, end: cursor, unit: "items" }, rows: messages }).state);
        return { cursor: from, consumedBytes: 0, rows: messages.length, messages };
      },
    });
    useOlderRowsReveal(view, false);
    return <><button onClick={() => void view.loadOlder()}>{view.olderMessageLabel}</button>
      <output>{view.enrichedMessages.map(entry => entry.msg.id).join(",")}</output></>;
  }
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  return { host, view: () => view, requests: () => requests };
}

it("opens at 100, reveals labelled 100s, clamps the final step and has no hidden remainder", async () => {
  const mounted = await mount(0, 303);
  expect(mounted.view().enrichedMessages).toHaveLength(100);
  for (const count of [200, 300, 300]) {
    const previous = mounted.view().enrichedMessages.map(entry => entry.msg.id);
    const label = mounted.host.querySelector("button")!.textContent;
    expect(label).toContain(String(Math.min(100, 303 - previous.length)));
    await act(async () => mounted.host.querySelector("button")!.click());
    expect(mounted.view().enrichedMessages).toHaveLength(count);
    expect(mounted.view().enrichedMessages.map(entry => entry.msg.id).filter(id => previous.includes(id)).slice(0, 1)).toEqual(previous.slice(0, 1));
  }
  expect(mounted.view().hiddenMessageCount).toBe(0);
  expect(mounted.view().canBackfillOlder).toBe(false);
  expect(mounted.requests()).toBe(0);
});

it("fills an initially short raw snapshot in visible units, then reveals only one page", async () => {
  const mounted = await mount(300, 305);
  expect(mounted.requests()).toBe(1);
  expect(mounted.view().enrichedMessages).toHaveLength(100);
  expect(mounted.view().enrichedMessages[0].msg.id).toBe("m-205");
  await act(async () => mounted.host.querySelector("button")!.click());
  expect(mounted.requests()).toBe(2);
  expect(mounted.view().enrichedMessages).toHaveLength(200);
  expect(mounted.view().enrichedMessages[0].msg.id).toBe("m-105");
});

it("offers retry after a refused older page and continues to the beginning", async () => {
  const mounted = await mount(100, 200, rows(100, 200), undefined, false, true);
  const button = mounted.host.querySelector("button")!;
  await act(async () => button.click());
  expect(mounted.requests()).toBe(1);
  expect(mounted.view().backfillLoading).toBe(false);
  expect(mounted.view().olderResting).toBe(true);
  expect(button.textContent).toContain("Try again");
  await act(async () => button.click());
  expect(mounted.requests()).toBe(2);
  expect(mounted.view().backfillNotice).toBe("exhausted");
  expect(mounted.view().enrichedMessages[0].msg.id).toBe("m-0");
});

it("continues an inline visit gap after returning to the same harness in one tab", async () => {
  const observers = new Map<Element, () => void>();
  vi.stubGlobal("IntersectionObserver", class {
    private target?: Element;
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.target = target;
      observers.set(target, () => this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    disconnect() {
      if (this.target) observers.delete(this.target);
    }
  });
  const visitGap = (session_id: string, before_offset: number): NormalizedChatMessage => ({
    id: `history-gap:${session_id}:${before_offset}`, type: "system", content: "Earlier history is not loaded.",
    timelineMarker: { kind: "history_gap", source: "provider_session", session_id, before_offset },
  });
  const gap = visitGap("visit:a-first:session-a", 500);
  const next = visitGap("visit:a-first:session-a", 275);
  let resolveStale!: (messages: NormalizedChatMessage[]) => void;
  const stalePage = new Promise<NormalizedChatMessage[]>(resolve => { resolveStale = resolve; });
  const requests: string[] = [];
  let staleSignal: AbortSignal | undefined;
  let failNext = true;
  const contexts = [
    { sourceSessionId: "session-a", sessionBindingNonce: "a-first", rows: rows(999, 1000) },
    { sourceSessionId: "session-b", sessionBindingNonce: "b-first", rows: [...rows(800, 801), gap, ...rows(801, 802)] },
    { sourceSessionId: "session-a", sessionBindingNonce: "a-return", rows: [...rows(1000, 1001), gap, ...rows(1001, 1002)] },
  ];
  const host = document.createElement("main");
  document.body.append(host);
  function Harness({ visit, ready }: { visit: number; ready: boolean }) {
    const { rows: snapshot, ...binding } = contexts[visit];
    const transcript = reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority: binding, range: { start: 0, end: snapshot.length, unit: "items" }, rows: snapshot,
    }).state;
    const followTailRef = useRef(true);
    const windowKey = transcriptWindowKey("paging-switch", binding.sourceSessionId);
    const { anchorKey } = useTranscriptWindow(windowKey);
    const view = useChatWindowView({
      tabId: "paging-switch", windowKey, transcript, anchorKey, followTailRef, attachmentGeneration: visit, historyReady: ready,
      loadOlderPage: async () => { throw new Error("An inline gap must read its own visit cursor"); },
      loadHistoryPage: async (message, signal) => {
        requests.push(`${binding.sessionBindingNonce}:${message.id}`);
        if (binding.sessionBindingNonce === "b-first" && message.id === gap.id) {
          staleSignal = signal;
          return stalePage;
        }
        if (message.id === gap.id) return [next, ...rows(20, 245), ...rows(1001, 1002)];
        if (message.id === next.id) {
          if (failNext) {
            failNext = false;
            throw new Error("synthetic read failure");
          }
          return rows(0, 21);
        }
        throw new Error(`Unexpected cursor ${message.id}`);
      },
    });
    return <HistoryGapProvider label={view.historyGapLabel} scope={view.historyGapScope} onLoad={view.historyGapScope ? view.loadHistoryGap : undefined}>
      <ol>{view.enrichedMessages.map(({ msg }) => <li key={msg.id} data-row-id={msg.id}>
        {msg.timelineMarker ? <TimelineMarkerRow message={msg} /> : msg.content}
      </li>)}</ol>
    </HistoryGapProvider>;
  }
  root = createRoot(host);
  const switchTo = (visit: number, ready = true) => act(async () => root!.render(<Harness visit={visit} ready={ready} />));
  const ids = () => [...host.querySelectorAll("li")].map(li => li.dataset.rowId);
  const divider = () => host.querySelector('[role="group"][aria-label="Earlier history not loaded"]');
  const button = () => divider()?.querySelector("button");
  const approach = () => act(async () => {
    const notify = observers.get(divider()!);
    expect(notify).toBeDefined();
    notify!();
  });
  const expectPage = (start: number, hasGap: boolean) => {
    expect(ids()).toEqual(["m-1000", ...(hasGap ? [gap.id] : []),
      ...rows(start, 245).map(row => row.id), "m-1001"]);
  };

  await switchTo(0);
  expect(ids()).toEqual(["m-999"]);
  await switchTo(1);
  const firstRequests = [`b-first:${gap.id}`];
  const returnRequests = [...firstRequests, `a-return:${gap.id}`];
  expect(requests).toEqual([]);
  expect(button()).not.toBeNull();
  await approach();
  expect(requests).toEqual(firstRequests);
  expect(button()?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => button()!.click());
  expect(requests).toEqual(firstRequests);
  await switchTo(2, false);
  expect(staleSignal?.aborted).toBe(true);
  expectPage(245, true);
  expect(button()).toBeNull();
  expect(observers.size).toBe(0);
  expect(requests).toEqual(firstRequests);
  await switchTo(2);
  await approach();
  expectPage(145, true);
  await act(async () => resolveStale(rows(700, 701)));
  expectPage(145, true);
  expect(observers.size).toBe(0);
  expect(requests).toEqual(returnRequests);

  expect(button()?.textContent).toBe("Load previous 100 messages");
  await act(async () => button()!.click());
  expectPage(45, true);
  expect(requests).toEqual(returnRequests);

  await act(async () => button()!.click());
  expectPage(45, true);
  expect(button()?.textContent).toBe("Retry");
  await act(async () => button()!.click());
  expectPage(0, false);
  expect(divider()).toBeNull();
  expect(requests).toEqual([...returnRequests, `a-return:${next.id}`, `a-return:${next.id}`]);
});


it("a leading archive gap uses only the top paging control and disappears when exhausted", async () => {
  const gap: NormalizedChatMessage = { id: "top-gap", type: "system", content: "opaque-gap",
    timelineMarker: { kind: "history_gap", source: "provider_session", session_id: "archive", before_offset: 100 } };
  let loads = 0;
  const mounted = await mount(0, 101, [gap, ...rows(300, 400)], async () => { loads++; return rows(0, 125); });
  expect(mounted.view().enrichedMessages).toHaveLength(100);
  expect(mounted.view().enrichedMessages.some(entry => entry.msg.id === gap.id)).toBe(false);
  await act(async () => mounted.host.querySelector("button")!.click());
  expect(loads).toBe(1);
  expect(mounted.view().enrichedMessages).toHaveLength(200);
  await act(async () => mounted.host.querySelector("button")!.click());
  expect(loads).toBe(1);
  expect(mounted.view().enrichedMessages).toHaveLength(225);
  expect(mounted.view().canBackfillOlder).toBe(false);
  expect(mounted.view().hiddenMessageCount).toBe(0);
});


it("a scan-limited initial window reveals exactly one batch without filling unused capacity", async () => {
  const mounted = await mount(300, 312, rows(300, 312), undefined, true);
  expect(mounted.view().enrichedMessages).toHaveLength(12);
  expect(mounted.view().backfillNotice).toBe("limit");
  const previous = mounted.view().enrichedMessages.map(entry => entry.msg.id);
  await act(async () => mounted.host.querySelector("button")!.click());
  expect(mounted.view().enrichedMessages).toHaveLength(112);
  expect(mounted.view().enrichedMessages.map(entry => entry.msg.id).slice(-12)).toEqual(previous);
});


it("a top paging action crosses multiple byte-bounded scans until an older visible page is filled", async () => {
  const mounted = await mount(300, 312, rows(300, 312), undefined, 12);
  expect(mounted.view().backfillNotice).toBe("limit");
  await act(async () => mounted.host.querySelector("button")!.click());
  expect(mounted.requests()).toBe(13);
  expect(mounted.view().enrichedMessages).toHaveLength(112);
  expect(mounted.view().backfillNotice).toBeNull();
});

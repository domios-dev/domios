import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { createTranscriptState, reduceTranscript, type NormalizedChatMessage } from "@codeterm/chat-core";
import { clearTranscriptWindows, useTranscriptWindow } from "./transcriptStore";
import { useChatWindowView, useOlderRowsReveal } from "./useChatWindowView";
import { __resetWebEventsForTest } from "../../lib/webEvents";
import { addChatSend, readChatSends, ensureChatSendTabHydrated, __setChatSendRepositoryForTest, forgetChatSendsInMemory } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const authority = { sourceSessionId: "backend-log", sessionBindingNonce: "nonce" };

it("a failed send matched by an archived row does not republish forever from the real window layout effect", async () => {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  try {
    await ensureChatSendTabHydrated("backend-log");
    addChatSend("backend-log", { id: "failed-archive", correlationId: "failed-archive-token", content: "opaque failed", sentAtMs: Date.now(), requestFailed: true,
      matchedRow: { ordinal: 1, source: { source_session_id: "backend-log", record: { kind: "structured", thread_id: "backend-log", item_id: "archived-user" } } } });
    const { host } = await mountTab(gap(), rows(300, 400), byKey({ "backend:head": [
      { id: "archived-user", type: "user", sourceSessionId: "backend-log", content: "opaque failed" }, ...rows(250, 300),
    ] }));
    await act(async () => buttonByName(host, /Load previous/).click());
    const stored = readChatSends("backend-log");
    expect(stored.find(send => send.id === "failed-archive")?.requestFailed).toBe(true);
    expect(stored.find(send => send.id === "failed-archive")?.echo).toBeUndefined();
  } finally {
    await act(async () => root?.unmount()); root = undefined;
    forgetChatSendsInMemory(); __setChatSendRepositoryForTest(null);
  }
});
const rows = (start: number, end: number): NormalizedChatMessage[] => Array.from({ length: end - start }, (_, index) => ({
  id: `m-${start + index}`, type: "assistant", content: `opaque-${start + index}`,
}));
const gap = (cursor?: string): NormalizedChatMessage => ({
  id: `gap-${cursor ?? "head"}`, type: "system", content: "opaque-gap",
  timelineMarker: { kind: "history_gap", source: "backend_log", session_id: "s1", before_offset: 0, ...(cursor ? { cursor } : {}) },
});
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  clearTranscriptWindows();
  __resetWebEventsForTest();
  document.body.replaceChildren();
});

function buttonByName(host: HTMLElement, name: RegExp): HTMLButtonElement {
  const match = [...host.querySelectorAll("button")].find(button => name.test(button.textContent ?? ""));
  if (!match) throw new Error(`no button named ${name}`);
  return match;
}

function listedIds(host: HTMLElement): string[] {
  return [...host.querySelectorAll('[role="listitem"]')].map(item => item.textContent ?? "");
}

const hostGap = (beforeOffset: number): NormalizedChatMessage => ({
  id: `host-gap-${beforeOffset}`, type: "system", content: "opaque-gap",
  timelineMarker: { kind: "history_gap", source: "chat_backend", session_id: "s1", before_offset: beforeOffset },
});

type Loader = (key: string) => NormalizedChatMessage[];

/** Live rows led by `leading`; `load` answers each gap by `host:<offset>` or `backend:<cursor|head>`. */
async function mountTab(leading: NormalizedChatMessage, live: NormalizedChatMessage[], load: Loader) {
  const requests: string[] = [];
  const host = document.createElement("main");
  document.body.append(host);
  function Harness() {
    const [transcript] = useState(() => reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority, range: { start: 0, end: live.length + 1, unit: "items" }, rows: [leading, ...live],
    }).state);
    const followTailRef = useRef(true);
    const { anchorKey } = useTranscriptWindow("backend-log:s1");
    const view = useChatWindowView({ tabId: "backend-log", windowKey: "backend-log:s1", transcript, anchorKey, followTailRef,
      loadHistoryPage: async message => {
        const marker = message.timelineMarker;
        if (marker?.kind !== "history_gap") return null;
        const key = marker.source === "backend_log" ? `backend:${marker.cursor ?? "head"}` : `host:${marker.before_offset}`;
        requests.push(key);
        return load(key);
      },
      loadOlderPage: async () => { throw new Error("gap paging never reads host byte ranges"); },
    });
    useOlderRowsReveal(view, false);
    return <>
      <button disabled={!view.canBackfillOlder && view.hiddenMessageCount === 0} onClick={() => void view.loadOlder()}>{view.olderMessageLabel}</button>
      <ol>{view.enrichedMessages.map(entry => <li role="listitem" key={entry.msg.id}>{entry.msg.id}</li>)}</ol>
    </>;
  }
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  return { host, requests };
}

const byKey = (pages: Record<string, NormalizedChatMessage[]>): Loader => key => {
  const page = pages[key];
  if (!page) throw new Error(`unexpected request ${key}`);
  return page;
};

it("reaching the top pages one backend-log page above the reader without duplicates", async () => {
  // Each page resends a row the reader already has.
  const { host, requests } = await mountTab(gap(), rows(300, 400), byKey({
    "backend:head": [gap("before-250"), ...rows(250, 302)],
    "backend:before-250": [gap("before-200"), ...rows(200, 251)],
    "backend:before-200": rows(150, 201),
  }));
  expect(listedIds(host)).toEqual(rows(300, 400).map(row => row.id));
  expect(requests).toEqual([]);

  const before = listedIds(host);
  await act(async () => buttonByName(host, /Load previous/).click());
  const afterFirst = listedIds(host);
  expect(requests).toEqual(["backend:head"]);
  expect(new Set(afterFirst).size).toBe(afterFirst.length);
  expect(afterFirst.slice(-before.length)).toEqual(before);
  expect(afterFirst[0]).toBe("m-250");

  await act(async () => buttonByName(host, /Load previous/).click());
  await act(async () => buttonByName(host, /Load previous/).click());
  const afterThird = listedIds(host);
  expect(requests).toEqual(["backend:head", "backend:before-250", "backend:before-200"]);
  expect(afterThird).toEqual(rows(150, 400).map(row => row.id));
  expect(afterThird.some(id => id.startsWith("gap-"))).toBe(false);
});

it("a host-log page that reaches its start continues into at most one backend-log page", async () => {
  const { host, requests } = await mountTab(hostGap(1000), rows(300, 400), byKey({
    "host:1000": [hostGap(500), ...rows(270, 300)],
    "host:500": [gap(), ...rows(240, 270)],
    "backend:head": [gap("before-210"), ...rows(210, 240)],
    "backend:before-210": rows(180, 210),
  }));
  await act(async () => buttonByName(host, /Load previous/).click());
  expect(requests).toEqual(["host:1000", "host:500", "backend:head"]);
  expect(listedIds(host)[0]).toBe("m-210");

  await act(async () => buttonByName(host, /Load previous/).click());
  expect(requests.slice(3)).toEqual(["backend:before-210"]);
  expect(listedIds(host)).toEqual(rows(180, 400).map(row => row.id));
});

it("a later request failing keeps the pages this load already fetched", async () => {
  let failures = 1;
  const pages = byKey({
    "host:1000": [hostGap(500), ...rows(270, 300)],
    "host:500": rows(240, 270),
  });
  const { host, requests } = await mountTab(hostGap(1000), rows(300, 400), key => {
    if (key === "host:500" && failures-- > 0) throw new Error("opaque-failure");
    return pages(key);
  });
  await act(async () => buttonByName(host, /Load previous/).click());
  expect(requests).toEqual(["host:1000", "host:500"]);
  expect(listedIds(host)).toEqual(rows(270, 400).map(row => row.id));

  await act(async () => buttonByName(host, /Load previous/).click());
  expect(requests.slice(2)).toEqual(["host:500"]);
  expect(listedIds(host)).toEqual(rows(240, 400).map(row => row.id));
});

it("a short backend-log transcript asks the plugin for nothing until the reader reaches the top", async () => {
  const { host, requests } = await mountTab(gap(), rows(390, 400), byKey({ "backend:head": rows(380, 390) }));
  expect(requests).toEqual([]);
  await act(async () => buttonByName(host, /Load previous/).click());
  expect(requests).toEqual(["backend:head"]);
  expect(listedIds(host)).toEqual(rows(380, 400).map(row => row.id));
});

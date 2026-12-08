import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { createTranscriptState, reduceTranscript, type NormalizedChatMessage } from "@codeterm/chat-core";
import { clearTranscriptWindows, useTranscriptWindow } from "./transcriptStore";
import { useChatWindowView } from "./useChatWindowView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const authority = { sourceSessionId: "backend-log", sessionBindingNonce: "nonce" };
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

/** A backend log older than the live rows m-300..m-399; each page resends a row the reader already has. */
async function mountBackendLogTab() {
  const requests: (string | undefined)[] = [];
  const pages: Record<string, NormalizedChatMessage[]> = {
    head: [gap("before-250"), ...rows(250, 302)],
    "before-250": [gap("before-200"), ...rows(200, 251)],
    "before-200": rows(150, 201),
  };
  const host = document.createElement("main");
  document.body.append(host);
  function Harness() {
    const [transcript] = useState(() => reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority, range: { start: 0, end: 101, unit: "items" }, rows: [gap(), ...rows(300, 400)],
    }).state);
    const followTailRef = useRef(true);
    const { anchorKey } = useTranscriptWindow("backend-log:s1");
    const view = useChatWindowView({ tabId: "backend-log", windowKey: "backend-log:s1", transcript, anchorKey, followTailRef,
      loadHistoryPage: async message => {
        const marker = message.timelineMarker;
        if (marker?.kind !== "history_gap" || marker.source !== "backend_log") return null;
        requests.push(marker.cursor);
        return pages[marker.cursor ?? "head"];
      },
      loadOlderPage: async () => { throw new Error("a backend log never reads host byte ranges"); },
    });
    return <>
      <button disabled={!view.canBackfillOlder && view.hiddenMessageCount === 0} onClick={() => void view.loadOlder()}>{view.olderMessageLabel}</button>
      <ol>{view.enrichedMessages.map(entry => <li role="listitem" key={entry.msg.id}>{entry.msg.id}</li>)}</ol>
    </>;
  }
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  return { host, requests };
}

it("reaching the top pages older backend-log rows above the reader without duplicates", async () => {
  const { host, requests } = await mountBackendLogTab();
  expect(listedIds(host)).toEqual(rows(300, 400).map(row => row.id));
  expect(requests).toEqual([]);

  const before = listedIds(host);
  await act(async () => buttonByName(host, /Load previous/).click());
  const afterFirst = listedIds(host);
  expect(requests).toEqual([undefined, "before-250"]);
  expect(new Set(afterFirst).size).toBe(afterFirst.length);
  expect(afterFirst.slice(-before.length)).toEqual(before);
  expect(afterFirst[0]).toBe("m-200");

  await act(async () => buttonByName(host, /Load previous/).click());
  const afterSecond = listedIds(host);
  expect(requests).toEqual([undefined, "before-250", "before-200"]);
  expect(afterSecond).toEqual(rows(150, 400).map(row => row.id));
  expect(afterSecond.some(id => id.startsWith("gap-"))).toBe(false);
});

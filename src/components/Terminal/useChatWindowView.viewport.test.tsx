import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { createTranscriptState, reduceTranscript } from "@codeterm/chat-core";
import { useChatWindowView } from "./useChatWindowView";
import { clearTranscriptWindows, useTranscriptWindow } from "./transcriptStore";
import type { MountedEnrichRange } from "./chatViewportEnrichment";

const authority = { sourceSessionId: "session", sessionBindingNonce: "nonce" };

test("a viewport move onto rows the projection deferred enriches them, and a move within enriched rows keeps the projection", () => {
  const browser = new Window();
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: browser }, document: { configurable: true, value: browser.document },
    navigator: { configurable: true, value: browser.navigator }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  const windowKey = "viewport:session";
  const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: { start: 0, end: 120, unit: "items" },
    rows: Array.from({ length: 120 }, (_, i) => ({ id: `row-${i}`, type: "user" as const, content: `opaque-${i}` })) }).state;
  let view: ReturnType<typeof useChatWindowView> | undefined;
  let rerender!: () => void;
  let mounted!: { current: MountedEnrichRange | null };
  function Harness() {
    const [, setTick] = useState(0);
    rerender = () => setTick((tick) => tick + 1);
    const followTailRef = useRef(true);
    mounted = useRef<MountedEnrichRange | null>(null);
    const { anchorKey } = useTranscriptWindow(windowKey);
    view = useChatWindowView({ tabId: "viewport", windowKey, transcript, anchorKey, followTailRef, mountedRangeKeysRef: mounted,
      loadOlderPage: async () => null });
    return null;
  }
  const pending = (id: string) => view!.enrichedMessages.find((entry) => (entry.msg.sourceMessageId ?? entry.msg.id) === id)?.msg.parsePending === true;
  const root = createRoot(document.createElement("main"));
  try {
    act(() => root.render(createElement(Harness)));
    assert.equal(pending("row-30"), true, "rows above the tail start deferred");
    assert.equal(pending("row-110"), false, "the tail is enriched at once");

    const tailProjection = view!.enrichedMessages;
    mounted.current = { key: windowKey, startKey: "row-100", endKey: "row-119", atTail: true };
    act(() => rerender());
    assert.equal(view!.enrichedMessages, tailProjection, "a move within enriched rows reuses the projection");

    mounted.current = { key: windowKey, startKey: "row-30", endKey: "row-40", atTail: false };
    act(() => rerender());
    assert.equal(pending("row-30"), false, "the newly mounted deferred rows are enriched");
    assert.equal(pending("row-39"), false);
  } finally {
    act(() => root.unmount());
    clearTranscriptWindows();
    void browser.happyDOM.abort();
  }
});

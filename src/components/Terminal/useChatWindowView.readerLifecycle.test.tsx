import { act, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { HostTranscriptPage } from "@codeterm/chat-core";
import { __setListenForTest } from "../../lib/bridge";
import { clearHostChatPictures, hostChatScope } from "./hostChatPictures";
import { HostChatSessionReader } from "./useHostChatReader";
import { useHostChatWindowView } from "./useHostChatWindowView";
import { __setChatSendRepositoryForTest, forgetChatSendsInMemory } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(ready => { resolve = ready; });
  return { promise, resolve };
}
afterEach(() => {
  __setListenForTest(null); __setChatSendRepositoryForTest(null); forgetChatSendsInMemory(); clearHostChatPictures();
});

it.each(["older", "newer"] as const)("releases an abandoned %s guard across close/reopen without letting its late completion release a newer read", async direction => {
  __setListenForTest(async () => () => {});
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  let revision = 0, reads = 0;
  const pages = [deferred<HostTranscriptPage>(), deferred<HostTranscriptPage>()];
  const pending: { signal: AbortSignal; start: number; end: number; revision: number }[] = [];
  const page = (start: number, end: number, cut = revision, content = "opaque"): HostTranscriptPage => ({
    epoch: "reader-lifecycle", revision: cut, start, end, older: start === 0 ? "complete" : "available",
    rows: Array.from({ length: end - start }, (_, index) => ({ id: `row-${start + index}`, seq: start + index, type: "assistant", content })),
  });
  const gated = (start: number, end: number, signal: AbortSignal) => {
    pending.push({ signal, start, end, revision });
    return pages[reads++].promise;
  };
  const scope = hostChatScope("reader-lifecycle", "session", "binding");
  const session = new HostChatSessionReader(scope, "reader-lifecycle", {
    async subscribe() { return () => {}; },
    async page() { revision++; return { kind: "page", page: page(1220, 2000) }; },
    async backfill(before, _epoch, signal) {
      return direction === "newer" ? page(before - 220, before) : gated(before - 220, before, signal);
    },
    async newer(id, _epoch, signal) {
      const start = Number(id.slice("row-".length)) + 1;
      return gated(start, start + 200, signal);
    },
    async around() { return { kind: "unavailable", reason: "not_found" }; },
  });
  let view!: ReturnType<typeof useHostChatWindowView>;
  const commits: string[][] = [];
  function Harness({ active }: { active: boolean }) {
    const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
    const followTail = useRef(true);
    useEffect(() => { if (active) session.open(); else session.close(); return () => session.close(); }, [active]);
    view = useHostChatWindowView({ tabId: "reader-lifecycle", scope, state, session, followTailRef: followTail });
    useLayoutEffect(() => { commits.push(view.allMessages.map(row => row.content)); });
    return null;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const startRead = () => direction === "older" ? view.loadOlder(false) : view.revealNewer();
  try {
    await act(async () => root.render(<Harness active />));
    if (direction === "newer") await act(async () => { view.loadOlder(false); });
    await act(async () => { startRead(); });
    expect(reads).toBe(1); expect(view.backfillLoading).toBe(true);
    await act(async () => root.render(<Harness active={false} />));
    expect(pending[0].signal.aborted).toBe(true);
    await act(async () => root.render(<Harness active />));
    if (direction === "newer") await act(async () => { view.loadOlder(false); });
    expect(view.backfillLoading).toBe(false);
    await act(async () => { startRead(); });
    expect(reads).toBe(2); expect(view.backfillLoading).toBe(true);
    await act(async () => {
      const old = pending[0]; pages[0].resolve(page(old.start, old.end, old.revision, "obsolete")); await pages[0].promise;
    });
    expect(view.backfillLoading).toBe(true, "the abandoned token cannot release the current read");
    await act(async () => {
      const current = pending[1]; pages[1].resolve(page(current.start, current.end, current.revision, "fresh")); await pages[1].promise;
    });
    expect(view.backfillLoading).toBe(false);
    expect(view.allMessages.some(row => row.content === "fresh")).toBe(true);
    expect(commits.some(contents => contents.includes("obsolete"))).toBe(false);
  } finally {
    pages.forEach(reply => reply.resolve(page(0, 0))); await act(async () => root.unmount()); session.close(); host.remove();
  }
});

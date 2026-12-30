import { act, useState, useSyncExternalStore } from "react";
import { HostTranscriptReader, type HostTranscriptChange, type HostTranscriptPage } from "@codeterm/chat-core";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { clearChatReveal, currentChatReveal, requestChatMessageReveal } from "../../lib/chatMessageReveal";
import type { ChatRevealObserver } from "../../lib/chatMessageReveal";
import { useChatMessageReveal } from "./useChatMessageReveal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("waits for the requested loaded turn's window before settling its reveal", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const seen: string[] = [];
  function Harness() {
    const [prepared, setPrepared] = useState(false);
    useChatMessageReveal({ tabId: "tab", ready: true, contentVersion: prepared,
      revealMessage: (id, _alignment, observer) => { if (prepared) { seen.push(id); observer?.onSettled?.(true); } return prepared; },
      prepareMessage: () => { setPrepared(true); return true; } });
    return null;
  }
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => { requestChatMessageReveal("tab", "source-turn"); });
    expect(seen).toEqual(["source-turn"]);
    expect(currentChatReveal()?.outcome).toBe("revealed");
  } finally { await act(async () => root.unmount()); host.remove(); clearChatReveal(); }
});

it("keeps a new inactive-target notification jump pending until deferred selection gives this view ownership", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), seen: string[] = [];
  let select!: () => void;
  const selection = new Promise<void>(ready => { select = ready; });
  function Harness({ active }: { active: boolean }) {
    useChatMessageReveal({ tabId: "target", epoch: "visit", active, ready: active, contentVersion: active,
      revealMessage: (id, _alignment, observer) => { seen.push(id); observer?.onSettled?.(true); return true; } });
    return null;
  }
  try {
    await act(async () => root.render(<Harness active={false} />));
    await act(async () => { requestChatMessageReveal("target", "notification-row"); });
    const selecting = selection.then(() => root.render(<Harness active />));
    expect(currentChatReveal()?.outcome).toBe("pending"); expect(seen).toEqual([]);
    await act(async () => { select(); await selecting; });
    expect(seen).toEqual(["notification-row"]); expect(currentChatReveal()?.outcome).toBe("revealed");
  } finally { select(); await act(async () => root.unmount()); host.remove(); clearChatReveal(); }
});

it("cleans up a replaced request and ignores its late acknowledgement", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const pending = new Map<string, { observer: ChatRevealObserver; cancelled: boolean }>();
  const revealMessage = (id: string, _alignment?: "start" | "center", observer?: ChatRevealObserver) => {
    const entry = { observer: observer!, cancelled: false };
    pending.set(id, entry);
    observer?.onPending?.(() => { entry.cancelled = true; observer.onCancelled?.("cleanup"); });
    return true;
  };
  function Harness({ version }: { version: number }) {
    useChatMessageReveal({ tabId: "tab", ready: true, contentVersion: version, revealMessage });
    return null;
  }
  try {
    await act(async () => root.render(<Harness version={0} />));
    await act(async () => { requestChatMessageReveal("tab", "first"); });
    const first = pending.get("first")!;
    await act(async () => { requestChatMessageReveal("tab", "second"); });
    expect(first.cancelled).toBe(true);
    await act(async () => first.observer.onSettled?.(true));
    expect(currentChatReveal()?.messageId).toBe("second");
    expect(currentChatReveal()?.outcome).toBe("pending");
    await act(async () => pending.get("second")!.observer.onCancelled?.("gesture"));
    expect(currentChatReveal()?.outcome).toBe("cancelled");
    await act(async () => root.render(<Harness version={1} />));
    expect(currentChatReveal()?.outcome).toBe("cancelled");
    expect(pending.size).toBe(2);
  } finally { await act(async () => root.unmount()); host.remove(); clearChatReveal(); }
});

it("keeps an asynchronous host jump in its original epoch and ignores its late answer after replacement", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let resolve!: (available: boolean) => void;
  const response = new Promise<boolean>(ready => { resolve = ready; });
  const requested: (string | null | undefined)[] = [], painted: string[] = [];
  let lifetime: AbortSignal | undefined;
  const prepareMessage = (_id: string, epoch?: string | null, signal?: AbortSignal) => { requested.push(epoch); lifetime = signal; return response; };
  function Harness({ epoch }: { epoch: string }) {
    useChatMessageReveal({ tabId: "tab", epoch, ready: true, contentVersion: epoch, prepareMessage,
      revealMessage: (id, _alignment, observer) => {
        if (epoch !== "new-visit") return false;
        painted.push(id); observer?.onSettled?.(true); return true;
      } });
    return null;
  }
  try {
    await act(async () => root.render(<Harness epoch="old-visit" />));
    await act(async () => { requestChatMessageReveal("tab", "same-id"); });
    expect(currentChatReveal()?.outcome).toBe("pending");
    expect(requested).toEqual(["old-visit"]);
    await act(async () => root.render(<Harness epoch="new-visit" />));
    expect(lifetime?.aborted).toBe(true);
    await act(async () => { resolve(true); await response; });
    expect(currentChatReveal()?.outcome).toBe("missing");
    expect(painted).toEqual([]);
  } finally { resolve(false); await act(async () => root.unmount()); host.remove(); clearChatReveal(); }
});

it.each(["placement", "gesture", "inactive"] as const)("keeps one real-reader history request through streamed commits, then %s owns its result", async outcome => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const tail = { id: "stream", seq: 100, type: "assistant" as const, content: "first piece" };
  const page: HostTranscriptPage = { epoch: "live-visit", revision: 1, rows: [tail], start: 100, end: 101, older: "available" };
  let changed!: (change: HostTranscriptChange) => void, resolve!: (page: HostTranscriptPage) => void;
  const response = new Promise<HostTranscriptPage>(ready => { resolve = ready; });
  const reads: AbortSignal[] = [];
  const reader = new HostTranscriptReader({
    async subscribe(receive) { changed = receive; return () => {}; },
    async page() { return { kind: "page", page }; },
    async backfill() { return page; }, async newer() { return page; },
    async around(_id, _epoch, signal) { reads.push(signal); return { kind: "page", page: await response }; },
  });
  function Harness({ gestureOwned = false, active = true }: { gestureOwned?: boolean; active?: boolean }) {
    const state = useSyncExternalStore(reader.subscribe, reader.snapshot, reader.snapshot);
    useChatMessageReveal({ tabId: "tab", epoch: state.epoch, active, gestureOwned, ready: state.phase === "attached", contentVersion: state.rows,
      prepareMessage: async (id, epoch, signal) => epoch != null && await reader.locate({ epoch, id }, signal) === "found",
      revealMessage: (id, _alignment, observer) => {
        const found = state.index.has(id);
        if (found) observer?.onSettled?.(true);
        return found;
      } });
    return <div>{state.rows.map(row => <span key={row.id} data-message-id={row.id}>{row.content}</span>)}</div>;
  }
  try {
    await reader.attach();
    await act(async () => root.render(<Harness />));
    await act(async () => { requestChatMessageReveal("tab", "older-target"); });
    for (let revision = 2; revision <= 4; revision++) await act(async () => {
      changed({ epoch: page.epoch, revision, upserts: [{ ...tail, content: `piece ${revision}` }], removals: [], appends: [] });
    });
    expect(reads).toHaveLength(1); expect(reads[0].aborted).toBe(false);
    expect(currentChatReveal()?.outcome).toBe("pending");
    if (outcome !== "placement") {
      await act(async () => root.render(<Harness gestureOwned={outcome === "gesture"} active={outcome !== "inactive"} />));
      expect(reads[0].aborted).toBe(true);
      expect(currentChatReveal()?.outcome).toBe("cancelled");
    }
    await act(async () => { resolve({ ...page, start: 40, rows: [{ ...tail, id: "older-target", seq: 50, content: "target" }, tail] }); await response; });
    expect(currentChatReveal()?.outcome).toBe(outcome === "placement" ? "revealed" : "cancelled");
    expect(host.querySelectorAll('[data-message-id="older-target"]')).toHaveLength(outcome === "placement" ? 1 : 0);
    if (outcome === "inactive") {
      await act(async () => root.render(<Harness />));
      expect(currentChatReveal()?.outcome).toBe("cancelled");
      expect(host.querySelectorAll('[data-message-id="older-target"]')).toHaveLength(0);
    }
    await act(async () => changed({ epoch: page.epoch, revision: 5, upserts: [{ ...tail, content: "still streaming" }], removals: [], appends: [] }));
    expect(reads).toHaveLength(1);
    expect(host.textContent).toContain("still streaming");
  } finally { resolve(page); await act(async () => root.unmount()); reader.close(); host.remove(); clearChatReveal(); }
});

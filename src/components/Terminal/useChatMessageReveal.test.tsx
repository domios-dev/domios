import { act, useState } from "react";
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
  const prepareMessage = (_id: string, epoch?: string | null) => { requested.push(epoch); return response; };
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
    await act(async () => { resolve(true); await response; });
    expect(currentChatReveal()?.outcome).toBe("missing");
    expect(painted).toEqual([]);
  } finally { resolve(false); await act(async () => root.unmount()); host.remove(); clearChatReveal(); }
});

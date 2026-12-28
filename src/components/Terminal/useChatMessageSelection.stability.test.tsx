import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { ChatBlockHostProvider } from "@codeterm/chat-ui";
import { ChatCardMenu } from "../../../packages/chat-ui/src/ChatCardMenu";
import { renderChatCardMenu } from "./ChatCardMenu";
import { ChatMessageRow } from "./ChatMessageRow";
import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import type { MessageRowHandlers } from "./ChatMessageRow";
import { useChatMessageSelection, type SelectableRow } from "./useChatMessageSelection";

function row(id: string, content: string, timestamp?: string): SelectableRow {
  const msg = { id, type: "assistant", content, timestamp } as NormalizedChatMessage;
  return { msg, item: { kind: "message", message: msg } as TimelineItem };
}

describe("message selection row handlers", () => {
  it.each([false, true])("keeps a small mounted window lazy with a card owner=%s", async cardOwner => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let offscreenReads = 0;
    let actionClipReads = 0;
    const history = Array.from({ length: 1000 }, (_, index) => {
      const entry = row(`old-${index}`, "");
      Object.defineProperty(entry.msg, "content", { get: () => { offscreenReads++; return "Offscreen prose.\n\nSecond part."; } });
      Object.defineProperty(entry.msg, "timestamp", { get: () => { offscreenReads++; return "2026-04-10T10:00:00.000Z"; } });
      return entry;
    });
    const visible = [row("visible-one", "First part.\n\nSecond part."), row("visible-two", "Another first part.\n\nAnother second part.")];
    function Window({ chunk }: { chunk: number }) {
      const surfaceRef = useRef<HTMLDivElement>(null);
      const selection = useChatMessageSelection({ tabId: "lazy-marker", rows: [...history, ...visible, row("tail", `Chunk ${chunk}`)], agent: "Agent", surfaceRef, streamingMessageId: "tail" });
      const handlers: MessageRowHandlers = { ...selection.rowHandlers, clipFor: id => { actionClipReads++; return selection.rowHandlers.clipFor(id); } };
      return <ChatBlockHostProvider value={{ renderMenu: renderChatCardMenu }}><div ref={surfaceRef}>{visible.map(({ msg }) => <ChatMessageRow
        key={msg.id} msg={msg} selected={false} joinNext={false} selecting={false} cursor={false} handlers={handlers}>
        {cardOwner ? <ChatCardMenu joinRow fallback label="Visible card actions" items={[{ label: "Details", onSelect() {} }]} /> : <p>{msg.content}</p>}
      </ChatMessageRow>)}</div></ChatBlockHostProvider>;
    }
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    try {
      for (let chunk = 0; chunk < 5; chunk++) await act(async () => root.render(<Window chunk={chunk} />));
      expect(actionClipReads).toBe(0);
      expect(offscreenReads).toBe(0);
      const trigger = host.querySelector<HTMLButtonElement>(cardOwner ? "[data-message-menu-trigger]" : ".ct-msg-dot__button")!;
      await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })));
      expect(actionClipReads).toBeGreaterThan(0);
      expect(offscreenReads).toBe(0);
      expect(document.querySelector('[role="menuitem"][aria-label="Reply"]') ?? [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === "Reply")).toBeTruthy();
    } finally { await act(async () => root.unmount()); host.remove(); }
  });

  it("keep their identity while streamed rows change and still read the latest parts", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const seen: MessageRowHandlers[] = [];
    function Harness({ rows }: { rows: SelectableRow[] }) {
      const surfaceRef = useRef<HTMLDivElement>(null);
      seen.push(useChatMessageSelection({ tabId: "tab", rows, agent: "Agent", surfaceRef }).rowHandlers);
      return <div ref={surfaceRef} />;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<Harness rows={[row("a", "one")]} />));
    await act(async () => root.render(<Harness rows={[row("a", "one, then more"), row("b", "two")]} />));
    const [first, last] = [seen[0], seen[seen.length - 1]];
    expect(last).toBe(first);
    expect(last.partsFor("b").length).toBeGreaterThan(0);
    await act(async () => root.unmount());
  });

  it("does not build clips or format timestamps for untouched rows on every streamed chunk", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let untouchedTimestampReads = 0;
    let handlers!: MessageRowHandlers;
    function Harness({ rows, streamingId }: { rows: SelectableRow[]; streamingId: string }) {
      const surfaceRef = useRef<HTMLDivElement>(null);
      handlers = useChatMessageSelection({ tabId: "tab", rows, agent: "Agent", surfaceRef, streamingMessageId: streamingId }).rowHandlers;
      return <div ref={surfaceRef} />;
    }
    const baseMs = Date.parse("2026-04-10T10:00:00.000Z");
    const stableRows = Array.from({ length: 100 }, (_, i) => {
      const iso = new Date(baseMs + i * 1000).toISOString();
      const entry = row(`r-${i}`, `Assistant reply ${i}`);
      Object.defineProperty(entry.msg, "timestamp", {
        enumerable: true,
        get() {
          untouchedTimestampReads++;
          return iso;
        },
      });
      return entry;
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(<Harness rows={stableRows} streamingId="stream-tail" />));
      untouchedTimestampReads = 0;
      for (let chunk = 0; chunk < 10; chunk++) {
        const nextRows = [...stableRows, row("stream-tail", `streaming chunk ${chunk}`, new Date(baseMs + 200_000).toISOString())];
        await act(async () => root.render(<Harness rows={nextRows} streamingId="stream-tail" />));
        // Only the streaming tail row queries its own parts/clip during render.
        expect(handlers.partsFor("stream-tail").length).toBe(1);
        expect(handlers.clipFor("stream-tail")?.source).toBe(`streaming chunk ${chunk}`);
      }
      expect(untouchedTimestampReads).toBe(0);
      // On-demand lookup for an older row still returns its full clip and parts.
      expect(handlers.clipFor("r-0")?.source).toBe("Assistant reply 0");
      expect(handlers.partsFor("r-0").length).toBe(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

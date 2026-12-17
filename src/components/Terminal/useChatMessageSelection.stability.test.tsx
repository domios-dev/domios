import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import type { MessageRowHandlers } from "./ChatMessageRow";
import { useChatMessageSelection, type SelectableRow } from "./useChatMessageSelection";

function row(id: string, content: string, timestamp?: string): SelectableRow {
  const msg = { id, type: "assistant", content, timestamp } as NormalizedChatMessage;
  return { msg, item: { kind: "message", message: msg } as TimelineItem };
}

describe("message selection row handlers", () => {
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

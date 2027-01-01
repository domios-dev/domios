import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useChatMessageSelection, type SelectableRow } from "./useChatMessageSelection";
import { useChatScroll } from "./useChatScroll";
import { clearPersistedChatScrollState } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("routes repeated focused-row arrows through the reading writer before moving focus without a reveal jump", async () => {
  const sessionKey = "arrow-reading-wiring";
  const rows: SelectableRow[] = ["long", "short", "last"].map(id => {
    const msg = { id, type: "user" as const, content: id };
    return { msg, item: { kind: "message", message: msg } };
  });
  let top = 200;
  const writes: number[] = [];
  const reveal = vi.fn();
  const initialPosition = { mode: "detached" as const, scrollTop: top, anchor: null };
  const positions = [[0, 600], [600, 660], [660, 1200]];
  const rect = (start: number, end: number) => ({
    top: start, bottom: end, height: end - start, left: 0, right: 500, width: 500, x: 0, y: start, toJSON: () => ({}),
  });

  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const scroll = useChatScroll({
      scrollRef, sessionKey, initialPosition, active: true, loading: false,
      messageCount: rows.length, contentVersion: rows, prependVersion: rows[0],
    });
    const selection = useChatMessageSelection({
      tabId: sessionKey, rows, agent: "Reader", surfaceRef: scrollRef,
      scrollReading: scroll.scrollReading, revealElement: reveal,
    });
    return <div ref={element => {
      scrollRef.current = element;
      if (!element || Object.hasOwn(element, "scrollHeight")) return;
      Object.defineProperties(element, {
        clientHeight: { configurable: true, value: 200 },
        scrollHeight: { configurable: true, value: 1200 },
        onscrollend: { configurable: true, value: null },
        scrollTop: {
          configurable: true, get: () => top,
          set: (value: number) => { top = Math.max(0, Math.min(1000, value)); writes.push(top); },
        },
      });
      element.getBoundingClientRect = () => rect(0, 200);
    }} role="log" data-cursor={selection.cursor} onKeyDown={selection.onKeyDown} onScroll={scroll.handleScroll}>
      {rows.map(({ msg }, index) => <div key={msg.id} data-message-id={msg.id} tabIndex={0} ref={element => {
        if (element) element.getBoundingClientRect = () => rect(positions[index][0] - top, positions[index][1] - top);
      }}><input aria-label={msg.id} /></div>)}
    </div>;
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const row = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
  const key = async (target: HTMLElement, code: string, repeat = false) => {
    const event = new KeyboardEvent("keydown", { code, repeat, bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event;
  };
  clearPersistedChatScrollState(sessionKey);
  try {
    await act(async () => root.render(<Harness />));
    writes.length = 0;
    await act(async () => row("long").focus());
    for (let press = 0; press < 5; press++) {
      expect((await key(row("long"), "ArrowDown", press > 0)).defaultPrevented).toBe(true);
      expect(top).toBe(240 + press * 40);
      expect(document.activeElement).toBe(row("long"));
      expect(host.querySelector("[role=log]")?.getAttribute("data-cursor")).toBe("long");
    }
    await key(row("long"), "ArrowDown", true);
    expect(top).toBe(440);
    expect(document.activeElement).toBe(row("short"));
    await key(row("short"), "ArrowUp", true);
    expect(top).toBe(400);
    expect(document.activeElement).toBe(row("long"));
    expect(writes).toEqual([240, 280, 320, 360, 400, 440, 400]);
    expect(reveal).not.toHaveBeenCalled();
    for (const code of ["PageUp", "PageDown"]) expect((await key(row("long"), code)).defaultPrevented).toBe(false);
    expect((await key(row("long").querySelector("input")!, "ArrowDown")).defaultPrevented).toBe(false);
    expect(writes).toHaveLength(7);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearPersistedChatScrollState(sessionKey);
  }
});

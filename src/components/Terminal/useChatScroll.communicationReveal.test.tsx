import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommunicationRow } from "../../../packages/chat-ui/src/codeterm/CommunicationRow";
import { clearChatReveal, currentChatReveal, requestChatMessageReveal } from "../../lib/chatMessageReveal";
import { useChatMessageReveal } from "./useChatMessageReveal";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { clearPersistedChatScrollState } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ROW_TOP = 1000;
const CLOSED_HEIGHT = 32;
const OPEN_HEIGHT = 600;
const VIEW_HEIGHT = 200;
const VERSION = {};
let host: HTMLDivElement;
let root: Root;
let scroll: HTMLDivElement;
let api: UseChatScrollResult;
let measuringReveal = false;
let measuredHeights: number[];
let beforeCommit: { body: boolean; outcome?: string } | undefined;

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, left: 0, right: 800, width: 800, height, x: 0, y: top, toJSON: () => ({}) };
}

function attachGeometry(element: HTMLDivElement) {
  if (Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
  let top = 0;
  const rowHeight = () => element.querySelector("[data-open-body]") ? OPEN_HEIGHT : CLOSED_HEIGHT;
  Object.defineProperties(element, {
    clientHeight: { configurable: true, get: () => VIEW_HEIGHT },
    scrollHeight: { configurable: true, get: () => ROW_TOP + rowHeight() },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, ROW_TOP + rowHeight() - VIEW_HEIGHT)); } },
  });
  element.getBoundingClientRect = () => rect(0, VIEW_HEIGHT);
}

function Harness({ kind = "closed" }: { kind?: "closed" | "open" | "plain" }) {
  api = useChatScroll({ sessionKey: "communication-reveal", active: true, loading: false, messageCount: 2,
    contentVersion: VERSION, prependVersion: VERSION });
  useChatMessageReveal({ tabId: "reveal-tab", ready: true, contentVersion: VERSION, revealMessage: api.revealMessage });
  useLayoutEffect(() => {
    if (currentChatReveal()?.outcome === "pending") beforeCommit = { body: Boolean(scroll.querySelector("[data-open-body]")), outcome: currentChatReveal()?.outcome };
  });
  return <div ref={(element) => { api.scrollRef.current = element; if (element) { scroll = element; attachGeometry(element); } }}>
    <div style={{ height: ROW_TOP }} />
    <article data-message-id="last-report" ref={(element) => {
      if (!element) return;
      element.getBoundingClientRect = () => {
        const height = element.querySelector("[data-open-body]") ? OPEN_HEIGHT : CLOSED_HEIGHT;
        if (measuringReveal) measuredHeights.push(height);
        return rect(ROW_TOP - scroll.scrollTop, height);
      };
    }}>
      {kind === "plain" ? <div data-open-body>Opaque body</div> : <CommunicationRow name="Opaque agent" label="Opaque report" preview="Opaque preview" expanded={kind === "open"} onToggle={() => {}}>
        <div data-open-body style={{ height: OPEN_HEIGHT }}>Opaque long report</div>
      </CommunicationRow>}
    </article>
  </div>;
}

beforeEach(() => {
  clearChatReveal();
  clearPersistedChatScrollState("communication-reveal");
  measuringReveal = false;
  measuredHeights = [];
  beforeCommit = undefined;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearChatReveal();
  clearPersistedChatScrollState("communication-reveal");
  vi.unstubAllGlobals();
});

it.each(["start", "center"] as const)("go-to with %s alignment measures and settles after the long last report commits", async (alignment) => {
  await act(async () => root.render(<Harness />));
  expect(host.querySelector("[data-open-body]")).toBeNull();
  await act(async () => {
    measuringReveal = true;
    requestChatMessageReveal("reveal-tab", "last-report", null, alignment);
  });
  expect(beforeCommit).toEqual({ body: false, outcome: "pending" });
  expect(measuredHeights.length).toBeGreaterThan(0);
  expect(measuredHeights.every(height => height === OPEN_HEIGHT)).toBe(true);
  expect(scroll.scrollTop).toBe(alignment === "start" ? ROW_TOP : ROW_TOP + (OPEN_HEIGHT - VIEW_HEIGHT) / 2);
  expect(host.querySelector('summary[aria-expanded="true"]')).not.toBeNull();
  expect(currentChatReveal()?.outcome).toBe("revealed");
});

it("nearest keyboard navigation leaves the report closed", async () => {
  await act(async () => root.render(<Harness />));
  await act(async () => { api.revealElement(host.querySelector<HTMLElement>('[data-message-id="last-report"]')!, "nearest"); });
  expect(host.querySelector("[data-open-body]")).toBeNull();
  expect(host.querySelector("details")?.open).toBe(false);
  expect(host.querySelector('summary[aria-expanded="false"]')).not.toBeNull();
});

it.each(["plain", "open"] as const)("an already ready %s row reveals immediately without waiting for a signal", async (kind) => {
  await act(async () => root.render(<Harness kind={kind} />));
  let acknowledged = false;
  await act(async () => {
    expect(api.revealMessage("last-report", "start", { onSettled: available => { acknowledged = available; } })).toBe(true);
    expect(acknowledged).toBe(true);
    expect(scroll.scrollTop).toBe(ROW_TOP);
  });
});

it("a replacement cancels the pending placement before the opened report commits", async () => {
  await act(async () => root.render(<Harness />));
  const settled = vi.fn();
  const cancelled = vi.fn();
  await act(async () => {
    measuringReveal = true;
    api.revealMessage("last-report", "start", { onSettled: settled, onCancelled: cancelled });
    expect(host.querySelector("[data-open-body]")).toBeNull();
    api.revealElement(scroll.firstElementChild as HTMLElement, "nearest");
    measuringReveal = false;
  });
  expect(cancelled).toHaveBeenCalledExactlyOnceWith("replaced");
  expect(settled).not.toHaveBeenCalled();
  expect(measuredHeights).toEqual([]);
});

it("a user scroll cancels pending placement and cannot be undone by the body commit", async () => {
  await act(async () => root.render(<Harness />));
  const settled = vi.fn();
  const cancelled = vi.fn();
  let ownedTop = 0;
  await act(async () => {
    api.revealMessage("last-report", "start", { onSettled: settled, onCancelled: cancelled });
    expect(host.querySelector("[data-open-body]")).toBeNull();
    scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
    ownedTop = scroll.scrollTop;
    measuringReveal = true;
  });
  expect(cancelled).toHaveBeenCalledExactlyOnceWith("gesture");
  expect(settled).not.toHaveBeenCalled();
  expect(measuredHeights).toEqual([]);
  expect(scroll.scrollTop).toBe(ownedTop);
});

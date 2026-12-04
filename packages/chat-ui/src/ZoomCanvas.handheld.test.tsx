import { measureCanvas } from "./canvasStage.testdata";
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { ZoomCanvas } from "./ZoomCanvas";

const window = new Window();
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "MouseEvent", "ResizeObserver"] as const) {
  Object.defineProperty(globalThis, key, { value: key === "window" ? window : (window as unknown as Record<string, unknown>)[key], configurable: true });
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(window, "matchMedia", { configurable: true, value: (query: string) => ({ matches: query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }) });

test("a handheld board keeps the user's camera across resize, re-render, new content and remount, and a pinch zooms it", async () => {
  const measure = measureCanvas();
  const host = document.createElement("div"); document.body.append(host);
  let root = createRoot(host);
  const board = (width: number) => <ZoomCanvas memoryKey="message-1" panGestures tool="hand" bounds={{ x: 0, y: 0, width, height: 300 }}><span>World</span></ZoomCanvas>;
  const region = () => host.querySelector<HTMLElement>('[aria-label="Zoomable canvas"]')!;
  const camera = () => (region().firstElementChild as HTMLElement).style.transform;
  const scale = () => Number(/scale\(([\d.e-]+)\)/.exec(camera())![1]);
  try {
    await act(async () => root.render(board(2000)));
    const fitted = camera();
    await act(async () => root.render(board(4000)));
    assert.notEqual(camera(), fitted, "new content re-fits an untouched camera");
    const refitted = camera();
    const before = scale();

    const send = (type: string, init: Record<string, unknown>) => {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      for (const [key, value] of Object.entries(init)) Object.defineProperty(event, key, { value });
      region().dispatchEvent(event as unknown as Event);
      return event;
    };
    const finger = (type: string, pointerId: number, clientX: number) => send(type, { pointerType: "touch", pointerId, isPrimary: pointerId === 1, button: 0, clientX, clientY: 100 });
    const touches = (type: string, ...xs: number[]) => send(type, { touches: xs.map(clientX => ({ clientX, clientY: 100 })), changedTouches: [] });
    await act(async () => { finger("pointerdown", 1, 300); touches("touchstart", 300); });
    let second!: ReturnType<typeof send>;
    await act(async () => { finger("pointerdown", 2, 400); second = touches("touchstart", 300, 400); });
    await act(async () => { touches("touchmove", 200, 500); });
    assert(second.defaultPrevented, "the page does not get the pinch");
    assert.notEqual(camera(), refitted);
    assert(scale() > before * 2.9);
    const pinched = camera();
    await act(async () => { finger("pointermove", 1, 200); });
    assert.equal(camera(), pinched, "the first finger's pan let go of the pinch");
    await act(async () => { touches("touchend"); });

    await measure.resize();
    await act(async () => root.render(board(6000)));
    assert.equal(camera(), pinched, "resize and new content keep a moved camera");
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(board(6000)));
    assert.equal(camera(), pinched, "remount restores it");
  } finally {
    await act(async () => root.unmount()); host.remove(); measure.restore();
  }
});

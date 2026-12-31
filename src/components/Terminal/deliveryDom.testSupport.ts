import { Window } from "happy-dom";
import { setEventStreamId } from "../../lib/eventStreamReady";

export function setupDeliveryDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window({ url: "http://localhost/" });
  Object.defineProperty(window.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 900 });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  for (const name of ["document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLTextAreaElement", "SVGElement",
    "Element", "Node", "Event", "CustomEvent", "KeyboardEvent", "InputEvent"] as const) {
    Object.defineProperty(globalThis, name, { value: window[name], configurable: true });
  }
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true, value: (callback: FrameRequestCallback) => { callback(0); return 0; },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { observe() {} unobserve() {} disconnect() {} } });
  setEventStreamId("fixture-stream");
  return window;
}

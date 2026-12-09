import { vi } from "vitest";

/** A ResizeObserver the test drives: each `resize()` reports a new size for every observed target, as the engine would. */
export function stubResizeObserver() {
  const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
  let size = 0;
  vi.stubGlobal("ResizeObserver", class {
    private readonly targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) { observers.push({ callback, targets: this.targets }); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  });
  return {
    resize: () => {
      size += 1;
      for (const { callback, targets } of [...observers]) {
        if (!targets.size) continue;
        callback([...targets].map((target) => ({ target, contentRect: new DOMRectReadOnly(0, 0, size, size) }) as ResizeObserverEntry), {} as ResizeObserver);
      }
    },
  };
}

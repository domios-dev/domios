import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeBitmapCache } from "./nodeBitmapCache";
import { DotMatrixCanvas } from "../../brand/DotMatrixCanvas";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mockCanvas2d() {
  const ctx = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    fillStyle: "",
    globalAlpha: 1,
  };
  return vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ctx as never);
}

beforeEach(() => {
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

afterEach(() => {
  if (activeRoot) {
    act(() => { activeRoot!.unmount(); });
    activeRoot = null;
  }
  activeHost?.remove();
  activeHost = null;
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  vi.restoreAllMocks();
});

describe("GPU surface release and bounds", () => {
  it("enforces NodeBitmapCache pixel budget and zeroes evicted, pruned, and cleared canvas backing stores", () => {
    mockCanvas2d();
    // 100x100 @ dpr=2 = 40,000 pixels per card; budget 100,000 holds at most 2 cards.
    const cache = new NodeBitmapCache(100_000);
    const created: HTMLCanvasElement[] = [];
    for (let i = 0; i < 5; i++) {
      const entry = cache.ensure(`n-${i}`, `sig-${i}`, 100, 100, 2, () => []);
      created.push(entry.canvas);
    }

    expect(cache.totalPixels()).toBeLessThanOrEqual(100_000);
    expect(cache.size).toBe(2);
    // Evicted canvases (0, 1, 2) must have zeroed backing stores immediately.
    for (let i = 0; i < 3; i++) {
      expect(created[i].width).toBe(0);
      expect(created[i].height).toBe(0);
    }
    // Surviving canvases (3, 4) still hold their 200x200 backing stores.
    expect(created[3].width).toBe(200);
    expect(created[4].width).toBe(200);

    // clear() zeroes all remaining canvases.
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.totalPixels()).toBe(0);
    expect(created[3].width).toBe(0);
    expect(created[4].width).toBe(0);
  });

  it("releases DotMatrixCanvas GPU backing store while hidden and on unmount, and restores on visibility return", () => {
    mockCanvas2d();
    class ImmediateRO {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        this.cb([{ target, contentRect: { width: 400, height: 300 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ImmediateRO);

    activeHost = document.createElement("div");
    activeHost.getBoundingClientRect = () => ({ width: 400, height: 300, left: 0, top: 0, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}) });
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    act(() => {
      activeRoot!.render(<DotMatrixCanvas mode="loading" reducedMotion={false} />);
    });
    const canvas = activeHost.querySelector("canvas")!;
    expect(canvas.width).toBeGreaterThan(0);
    expect(canvas.height).toBeGreaterThan(0);

    // Hide document: backing store zeroes immediately and stays zero across resize while hidden.
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("resize"));
    });
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);

    // Return to visible: backing store restores synchronously.
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(canvas.width).toBeGreaterThan(0);
    expect(canvas.height).toBeGreaterThan(0);

    // Unmount: backing store zeroes cleanly.
    act(() => { activeRoot!.unmount(); activeRoot = null; });
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it("drops will-change and backdrop-filter inside hidden layers and only promotes sidebar drawer while sliding", () => {
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
    const globalsCss = readFileSync(resolve(process.cwd(), "src/styles/globals.css"), "utf8");

    expect(tokensCss).toContain("will-change: auto !important;");
    expect(tokensCss).toContain("backdrop-filter: none !important;");

    const drawerBlock = globalsCss.match(/\.ct-sidebar-drawer\s*\{[^}]*\}/)?.[0] ?? "";
    const slidingBlock = globalsCss.match(/\.ct-sidebar-drawer\[data-sliding\]\s*\{[^}]*\}/)?.[0] ?? "";
    expect(drawerBlock).not.toContain("will-change");
    expect(slidingBlock).toContain("will-change: transform");
  });
});

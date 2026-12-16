import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ScreenshotOverlay } from "./ScreenshotOverlay";
import type { MonitorDescriptor, WindowCandidate } from "../../lib/screenshot/captureModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const monitor: MonitorDescriptor = {
  id: "mon-1",
  name: "Primary",
  x: 0,
  y: 0,
  width: 3840,
  height: 2160,
  scaleFactor: 1.5,
  isPrimary: true,
};

const windows: WindowCandidate[] = [
  { id: "w1", title: "Notes — Release Checklist", x: 150, y: 120, width: 1200, height: 900, isDomios: false },
];

function mockStageBounds(el: Element, width = 2560, height = 1440) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height,
    toJSON: () => ({}),
  });
}

describe("ScreenshotOverlay", () => {
  it("cancels silently on Escape and confirms full physical monitor on Enter with no on-screen chrome", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    try {
      await act(async () => {
        root.render(
          <ScreenshotOverlay
            imageUrl="blob:frozen"
            imageSize={{ width: 3840, height: 2160 }}
            monitor={monitor}
            windows={windows}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />,
        );
      });

      // No bottom bar, no magnifier, no window title pill, no hints.
      expect(host.querySelector('[data-testid="screenshot-control-pill"]')).toBeNull();
      expect(host.querySelector('[data-testid="screenshot-loupe"]')).toBeNull();
      expect(host.querySelector('[data-testid="screenshot-window-tag"]')).toBeNull();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
      });
      expect(onConfirm).toHaveBeenCalledWith({ x: 0, y: 0, width: 3840, height: 2160 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("highlights hovered window without title pill, drags with exact 150% DPI physical crop, and finishes on release", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    try {
      await act(async () => {
        root.render(
          <ScreenshotOverlay
            imageUrl="blob:frozen"
            imageSize={{ width: 3840, height: 2160 }}
            monitor={monitor}
            windows={windows}
            hideDomios={false}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />,
        );
      });

      const stage = host.querySelector('[data-testid="screenshot-stage"]')!;
      mockStageBounds(stage, 2560, 1440);

      // Hover over window at CSS (200, 160) -> phys (300, 240) inside w1 (150..1350, 120..1020).
      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointermove", { clientX: 200, clientY: 160, bubbles: true }));
      });
      expect(host.querySelector('[data-testid="screenshot-window-highlight"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="screenshot-window-tag"]')).toBeNull();
      expect(host.querySelector('[data-testid="screenshot-loupe"]')).toBeNull();

      // Drag CSS (100, 120) -> (500, 420) => 400x300 CSS => 600x450 physical at 150% DPI.
      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 120, bubbles: true }));
        stage.dispatchEvent(new PointerEvent("pointermove", { button: 0, pointerId: 1, clientX: 500, clientY: 420, bubbles: true }));
      });
      expect(host.querySelector('[data-testid="screenshot-selection-box"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="screenshot-size-pill"]')?.textContent).toBe("600 × 450");
      expect(host.querySelector('[data-testid="screenshot-loupe"]')).toBeNull();

      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointerup", { button: 0, pointerId: 1, clientX: 500, clientY: 420, bubbles: true }));
      });
      expect(onConfirm).toHaveBeenCalledWith({ x: 150, y: 180, width: 600, height: 450 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("clicks a snapped window to capture its exact physical bounds immediately", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onConfirm = vi.fn();

    try {
      await act(async () => {
        root.render(
          <ScreenshotOverlay
            imageUrl="blob:frozen"
            imageSize={{ width: 3840, height: 2160 }}
            monitor={monitor}
            windows={windows}
            onConfirm={onConfirm}
            onCancel={() => {}}
          />,
        );
      });

      const stage = host.querySelector('[data-testid="screenshot-stage"]')!;
      mockStageBounds(stage, 2560, 1440);
      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 1, clientX: 200, clientY: 160, bubbles: true }));
        stage.dispatchEvent(new PointerEvent("pointerup", { button: 0, pointerId: 1, clientX: 201, clientY: 160, bubbles: true }));
      });
      expect(onConfirm).toHaveBeenCalledWith({ x: 150, y: 120, width: 1200, height: 900 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("stays hidden until revealed and notifies onFramePainted after raw RGBA canvas commit", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onFramePainted = vi.fn();
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    try {
      const rawFrame = { data: new Uint8ClampedArray(4 * 4 * 4), width: 4, height: 4 };
      await act(async () => {
        root.render(
          <ScreenshotOverlay
            rawFrame={rawFrame}
            imageSize={{ width: 4, height: 4 }}
            monitor={{ ...monitor, width: 4, height: 4, scaleFactor: 1 }}
            revealed={false}
            onFramePainted={onFramePainted}
            onConfirm={() => {}}
            onCancel={() => {}}
          />,
        );
      });

      expect(host.querySelector('[data-testid="screenshot-overlay"]')?.getAttribute("data-revealed")).toBe("false");
      expect(host.querySelector('[data-testid="screenshot-canvas"]')).not.toBeNull();
      expect(onFramePainted).not.toHaveBeenCalled();

      // Two compositor frames must elapse before signaling paint readiness.
      await act(async () => {
        rafQueue.shift()?.(16);
      });
      expect(onFramePainted).not.toHaveBeenCalled();
      await act(async () => {
        rafQueue.shift()?.(32);
      });
      expect(onFramePainted).toHaveBeenCalledTimes(1);
    } finally {
      rafSpy.mockRestore();
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

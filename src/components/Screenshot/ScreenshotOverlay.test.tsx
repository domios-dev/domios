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
  width: 1920,
  height: 1080,
  scaleFactor: 1,
  isPrimary: true,
};

const windows: WindowCandidate[] = [
  { id: "w1", title: "Notes — Release Checklist", x: 100, y: 80, width: 800, height: 600, isDomios: false },
];

function mockStageBounds(el: Element) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, width: 1920, height: 1080, right: 1920, bottom: 1080,
    toJSON: () => ({}),
  });
}

describe("ScreenshotOverlay", () => {
  it("cancels on Escape without confirming, and confirms full screen on Enter", async () => {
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
            imageSize={{ width: 1920, height: 1080 }}
            monitor={monitor}
            windows={windows}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />,
        );
      });

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
      });
      expect(onConfirm).toHaveBeenCalledWith({ x: 0, y: 0, width: 1920, height: 1080 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("hides loupe on casual window hover, shows loupe during drag, and toggles Hide Domios without capturing", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onToggleHideDomios = vi.fn();

    try {
      await act(async () => {
        root.render(
          <ScreenshotOverlay
            imageUrl="blob:frozen"
            imageSize={{ width: 1920, height: 1080 }}
            monitor={monitor}
            windows={windows}
            hideDomios={false}
            onToggleHideDomios={onToggleHideDomios}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />,
        );
      });

      const stage = host.querySelector('[data-testid="screenshot-stage"]')!;
      mockStageBounds(stage);

      // Hover over window -> window highlight + tag appear, loupe stays hidden.
      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointermove", { clientX: 250, clientY: 200, bubbles: true }));
      });
      expect(host.querySelector('[data-testid="screenshot-window-highlight"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="screenshot-window-tag"]')?.textContent).toContain("Notes — Release Checklist");
      expect(host.querySelector('[data-testid="screenshot-loupe"]')).toBeNull();

      // Toggle Hide Domios switch -> calls toggle, does not capture.
      const toggle = host.querySelector<HTMLButtonElement>('[data-testid="screenshot-hide-domios"]')!;
      await act(async () => {
        toggle.click();
      });
      expect(onToggleHideDomios).toHaveBeenCalledWith(true);
      expect(onConfirm).not.toHaveBeenCalled();

      // Drag area -> selection box + size pill + loupe appear, releasing confirms exact rect.
      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 120, bubbles: true }));
        stage.dispatchEvent(new PointerEvent("pointermove", { button: 0, pointerId: 1, clientX: 500, clientY: 420, bubbles: true }));
      });
      expect(host.querySelector('[data-testid="screenshot-selection-box"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="screenshot-size-pill"]')?.textContent).toBe("400 × 300");
      expect(host.querySelector('[data-testid="screenshot-loupe"]')).not.toBeNull();

      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointerup", { button: 0, pointerId: 1, clientX: 500, clientY: 420, bubbles: true }));
      });
      expect(onConfirm).toHaveBeenCalledWith({ x: 100, y: 120, width: 400, height: 300 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("clicks a snapped window to capture its exact bounds", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onConfirm = vi.fn();

    try {
      await act(async () => {
        root.render(
          <ScreenshotOverlay
            imageUrl="blob:frozen"
            imageSize={{ width: 1920, height: 1080 }}
            monitor={monitor}
            windows={windows}
            onConfirm={onConfirm}
            onCancel={() => {}}
          />,
        );
      });

      const stage = host.querySelector('[data-testid="screenshot-stage"]')!;
      mockStageBounds(stage);
      await act(async () => {
        stage.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 1, clientX: 250, clientY: 200, bubbles: true }));
        stage.dispatchEvent(new PointerEvent("pointerup", { button: 0, pointerId: 1, clientX: 251, clientY: 200, bubbles: true }));
      });
      expect(onConfirm).toHaveBeenCalledWith({ x: 100, y: 80, width: 800, height: 600 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

import { describe, expect, it } from "vitest";
import {
  computeCropPixels,
  computeSizePillPosition,
  formatDimensionsLabel,
  fullMonitorCrop,
  hitTestWindow,
  isDragSelection,
  normalizeDragRect,
  readHideDomiosPreference,
  resolveTargetChatTabId,
  writeHideDomiosPreference,
  type MonitorDescriptor,
  type WindowCandidate,
} from "./captureModel";

describe("screenshot captureModel", () => {
  const highDpiMonitor: MonitorDescriptor = {
    id: "mon-1",
    name: "Primary",
    x: 0,
    y: 0,
    width: 3840,
    height: 2160,
    scaleFactor: 1.5,
    isPrimary: true,
  };

  const secondaryMonitor: MonitorDescriptor = {
    id: "mon-2",
    name: "Side",
    x: 3840,
    y: 240,
    width: 1920,
    height: 1080,
    scaleFactor: 1.0,
    isPrimary: false,
  };

  it("maps CSS drag rects accurately across 100%, 125%, 150%, and 200% DPI scaling", () => {
    // 100% DPI: 1920x1080 physical -> 1920x1080 CSS
    expect(
      computeCropPixels(
        { x: 10, y: 20, width: 200, height: 100 },
        { width: 1920, height: 1080 },
        { width: 1920, height: 1080 },
      ),
    ).toEqual({ x: 10, y: 20, width: 200, height: 100 });

    // 125% DPI: 2560x1440 physical -> 2048x1152 CSS
    expect(
      computeCropPixels(
        { x: 100, y: 80, width: 400, height: 240 },
        { width: 2048, height: 1152 },
        { width: 2560, height: 1440 },
      ),
    ).toEqual({ x: 125, y: 100, width: 500, height: 300 });

    // 150% DPI: 3840x2160 physical -> 2560x1440 CSS
    expect(
      computeCropPixels(
        { x: 100, y: 200, width: 400, height: 300 },
        { width: 2560, height: 1440 },
        { width: 3840, height: 2160 },
      ),
    ).toEqual({ x: 150, y: 300, width: 600, height: 450 });

    // 150% DPI with fractional CSS viewport: 2560x1440 physical -> 1706.6667x960 CSS
    expect(
      computeCropPixels(
        { x: 0, y: 0, width: 2560 / 1.5, height: 960 },
        { width: 2560 / 1.5, height: 960 },
        { width: 2560, height: 1440 },
      ),
    ).toEqual({ x: 0, y: 0, width: 2560, height: 1440 });

    // 200% DPI: 3840x2160 physical -> 1920x1080 CSS
    expect(
      computeCropPixels(
        { x: 120, y: 60, width: 320, height: 180 },
        { width: 1920, height: 1080 },
        { width: 3840, height: 2160 },
      ),
    ).toEqual({ x: 240, y: 120, width: 640, height: 360 });

    expect(
      computeCropPixels(
        { x: 0, y: 0, width: 0, height: 10 },
        { width: 100, height: 100 },
        { width: 100, height: 100 },
      ),
    ).toBeNull();
  });

  it("hit-tests Z-ordered windows across two mixed-DPI monitors including negative coordinates and Hide Domios", () => {
    const leftMonitor125: MonitorDescriptor = {
      id: "mon-left",
      name: "Left",
      x: -2560,
      y: 0,
      width: 2560,
      height: 1440,
      scaleFactor: 1.25,
      isPrimary: false,
    };

    const windows: WindowCandidate[] = [
      { id: "domios", title: "Domios", x: 100, y: 100, width: 1200, height: 800, isDomios: true },
      { id: "notes", title: "Notes", x: 50, y: 50, width: 1600, height: 1000, isDomios: false },
      { id: "side-app", title: "Blender", x: 3740, y: 340, width: 1200, height: 800, isDomios: false },
      { id: "left-app", title: "Unreal", x: -2060, y: 200, width: 1000, height: 600, isDomios: false },
    ];

    // Monitor 1 (150%): CSS (200, 200) -> phys (300, 300). With Hide Domios OFF, Domios wins.
    const hitWithDomios = hitTestWindow({ x: 200, y: 200 }, { width: 2560, height: 1440 }, highDpiMonitor, windows, false);
    expect(hitWithDomios?.window.id).toBe("domios");
    expect(hitWithDomios?.crop).toEqual({ x: 100, y: 100, width: 1200, height: 800 });
    expect(hitWithDomios?.overlay).toEqual({ x: 100 / 1.5, y: 100 / 1.5, width: 800, height: 800 / 1.5 });

    // With Hide Domios ON, Domios is skipped and Notes underneath is hit.
    const hitWithoutDomios = hitTestWindow({ x: 200, y: 200 }, { width: 2560, height: 1440 }, highDpiMonitor, windows, true);
    expect(hitWithoutDomios?.window.id).toBe("notes");

    // Monitor 2 (100%): cross-monitor window is clamped to monitor 2's bounds (x >= 3840 -> local x = 0).
    const sideHit = hitTestWindow({ x: 100, y: 200 }, { width: 1920, height: 1080 }, secondaryMonitor, windows, false);
    expect(sideHit?.window.id).toBe("side-app");
    expect(sideHit?.crop).toEqual({ x: 0, y: 100, width: 1100, height: 800 });
    expect(sideHit?.overlay).toEqual({ x: 0, y: 100, width: 1100, height: 800 });

    // Negative-origin left monitor (125% -> 2048x1152 CSS): CSS (600, 240) -> local phys (750, 300) -> global (-1810, 300).
    const leftHit = hitTestWindow({ x: 600, y: 240 }, { width: 2048, height: 1152 }, leftMonitor125, windows, false);
    expect(leftHit?.window.id).toBe("left-app");
    expect(leftHit?.crop).toEqual({ x: 500, y: 200, width: 1000, height: 600 });
    expect(leftHit?.overlay).toEqual({ x: 400, y: 160, width: 800, height: 480 });
  });

  it("flips the size pill cleanly near bottom-right monitor edges", () => {
    const bottomPill = computeSizePillPosition({ x: 1800, y: 980, width: 110, height: 95 }, { width: 1920, height: 1080 });
    expect(bottomPill.y).toBeLessThan(1075);
  });

  it("distinguishes click vs drag, normalizes reverse drags, and formats dimensions", () => {
    expect(isDragSelection({ x: 10, y: 10 }, { x: 12, y: 11 })).toBe(false);
    expect(isDragSelection({ x: 10, y: 10 }, { x: 20, y: 10 })).toBe(true);
    expect(normalizeDragRect({ x: 200, y: 300 }, { x: 50, y: 100 }, { width: 1000, height: 1000 }))
      .toEqual({ x: 50, y: 100, width: 150, height: 200 });
    expect(fullMonitorCrop({ width: 2560, height: 1440 })).toEqual({ x: 0, y: 0, width: 2560, height: 1440 });
    expect(formatDimensionsLabel({ width: 842.4, height: 515.6 })).toBe("842 × 516");
  });

  it("remembers Hide Domios preference defaulting to false", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    expect(readHideDomiosPreference(storage)).toBe(false);
    writeHideDomiosPreference(true, storage);
    expect(readHideDomiosPreference(storage)).toBe(true);
    writeHideDomiosPreference(false, storage);
    expect(readHideDomiosPreference(storage)).toBe(false);
  });

  it("routes global hotkey captures to the last active chat tab", () => {
    const tabs = [
      { id: "shell-1", chatCapable: false },
      { id: "chat-1", chatCapable: true },
      { id: "chat-2", chatCapable: true },
    ];
    expect(resolveTargetChatTabId(null, "chat-2", "shell-1", tabs)).toBe("chat-2");
    expect(resolveTargetChatTabId("chat-1", "chat-2", "shell-1", tabs)).toBe("chat-1");
    expect(resolveTargetChatTabId(null, "deleted", "shell-1", tabs)).toBe("chat-1");
  });
});

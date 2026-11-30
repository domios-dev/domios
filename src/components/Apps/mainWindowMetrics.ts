import { nativeBridge } from "../../lib/nativeBridge";
import type { ScreenRect, SnapPointer, WindowScreenMetrics } from "./workspaceAppEdgeSnapModel";

let cachedMaximized = false;
let initialized = false;
let unsubscribeState: (() => void) | null = null;
let metricsOverrideForTest: (() => WindowScreenMetrics) | null = null;

export function __setMainWindowMetricsOverrideForTest(
  override: (() => WindowScreenMetrics) | null,
): void {
  metricsOverrideForTest = override;
}

export function ensureMainWindowMetricsSubscribed(): void {
  if (initialized) return;
  const appWindow = nativeBridge.window;
  if (!appWindow) return;
  initialized = true;

  if (typeof appWindow.isMaximized === "function") {
    void appWindow
      .isMaximized()
      .then((value) => {
        cachedMaximized = Boolean(value);
      })
      .catch(() => {});
  }

  if (typeof appWindow.onWindowStateChange === "function") {
    void appWindow
      .onWindowStateChange((state) => {
        cachedMaximized = Boolean(state.maximized);
      })
      .then((unsub) => {
        unsubscribeState = unsub;
      })
      .catch(() => {});
  }
}

export function resetMainWindowMetricsForTest(): void {
  unsubscribeState?.();
  unsubscribeState = null;
  initialized = false;
  cachedMaximized = false;
  metricsOverrideForTest = null;
}

function readDomScreenRect(): ScreenRect | null {
  if (typeof window === "undefined" || !window.screen) return null;
  const scr = window.screen as Screen & { availLeft?: number; availTop?: number };
  const width = scr.availWidth || scr.width || 0;
  const height = scr.availHeight || scr.height || 0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const left = typeof scr.availLeft === "number" && Number.isFinite(scr.availLeft) ? scr.availLeft : 0;
  const top = typeof scr.availTop === "number" && Number.isFinite(scr.availTop) ? scr.availTop : 0;
  return { left, top, width, height };
}

function readDomWindowRect(): ScreenRect | null {
  if (typeof window === "undefined") return null;
  const width = window.outerWidth || 0;
  const height = window.outerHeight || 0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const left = Number.isFinite(window.screenX) ? window.screenX : 0;
  const top = Number.isFinite(window.screenY) ? window.screenY : 0;
  return { left, top, width, height };
}

export function readMainWindowScreenMetrics(): WindowScreenMetrics {
  if (metricsOverrideForTest) return metricsOverrideForTest();
  ensureMainWindowMetricsSubscribed();
  return {
    windowRect: readDomWindowRect(),
    screenRect: readDomScreenRect(),
    maximized: cachedMaximized,
  };
}

export function pointerScreenPoint(ev: {
  clientX: number;
  clientY: number;
  screenX?: number;
  screenY?: number;
}): SnapPointer {
  const hasScreen =
    typeof ev.screenX === "number" &&
    typeof ev.screenY === "number" &&
    Number.isFinite(ev.screenX) &&
    Number.isFinite(ev.screenY) &&
    (ev.screenX !== 0 || ev.screenY !== 0);
  if (hasScreen) {
    return { x: ev.screenX!, y: ev.screenY! };
  }
  const baseX = typeof window !== "undefined" && Number.isFinite(window.screenX) ? window.screenX : 0;
  const baseY = typeof window !== "undefined" && Number.isFinite(window.screenY) ? window.screenY : 0;
  return { x: baseX + ev.clientX, y: baseY + ev.clientY };
}

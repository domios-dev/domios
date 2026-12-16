export interface ScreenPoint {
  x: number;
  y: number;
}

export interface ScreenSize {
  width: number;
  height: number;
}

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Monitor bounds in virtual-desktop physical pixels plus its native scale factor. */
export interface MonitorDescriptor {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

/** Visible desktop window in virtual-desktop physical pixels, ordered front-to-back in Z-order. */
export interface WindowCandidate {
  id: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isDomios: boolean;
}

export interface WindowHit {
  window: WindowCandidate;
  /** Crop rectangle in monitor-local physical pixels (for exact image cropping). */
  crop: ScreenRect;
  /** Highlight rectangle in monitor-local CSS pixels (for crisp overlay rendering). */
  overlay: ScreenRect;
}

export const DRAG_THRESHOLD_PX = 4;
export const LOUPE_SIZE_PX = 92;
export const LOUPE_OFFSET_PX = 22;
export const LOUPE_ZOOM = 6;
export const HIDE_DOMIOS_STORAGE_KEY = "domios.screenshot.hideDomios";
export const MAC_PERMISSION_EXPLAINED_KEY = "domios.screenshot.macPermissionExplained";

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function isDragSelection(
  start: ScreenPoint,
  end: ScreenPoint,
  thresholdPx: number = DRAG_THRESHOLD_PX,
): boolean {
  return Math.hypot(end.x - start.x, end.y - start.y) >= thresholdPx;
}

export function normalizeDragRect(
  start: ScreenPoint,
  end: ScreenPoint,
  bounds: ScreenSize,
): ScreenRect {
  const x1 = clamp(start.x, 0, bounds.width);
  const y1 = clamp(start.y, 0, bounds.height);
  const x2 = clamp(end.x, 0, bounds.width);
  const y2 = clamp(end.y, 0, bounds.height);
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  return {
    x: left,
    y: top,
    width: Math.max(0, Math.max(x1, x2) - left),
    height: Math.max(0, Math.max(y1, y2) - top),
  };
}

/** Converts a CSS-pixel rect inside a monitor overlay into clamped physical image pixels. */
export function computeCropPixels(
  cssRect: ScreenRect,
  viewport: ScreenSize,
  image: ScreenSize,
): ScreenRect | null {
  if (viewport.width <= 0 || viewport.height <= 0 || image.width <= 0 || image.height <= 0) {
    return null;
  }
  const sx = image.width / viewport.width;
  const sy = image.height / viewport.height;
  const left = Math.round(clamp(cssRect.x * sx, 0, image.width));
  const top = Math.round(clamp(cssRect.y * sy, 0, image.height));
  const right = Math.round(clamp((cssRect.x + cssRect.width) * sx, 0, image.width));
  const bottom = Math.round(clamp((cssRect.y + cssRect.height) * sy, 0, image.height));
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1) return null;
  return { x: left, y: top, width, height };
}

export function fullMonitorCrop(image: ScreenSize): ScreenRect | null {
  const width = Math.round(image.width);
  const height = Math.round(image.height);
  if (width < 1 || height < 1) return null;
  return { x: 0, y: 0, width, height };
}

/** Finds the topmost visible window under a monitor-local CSS point, clamped to this monitor. */
export function hitTestWindow(
  cssPoint: ScreenPoint,
  viewport: ScreenSize,
  monitor: MonitorDescriptor,
  windows: readonly WindowCandidate[],
  hideDomios: boolean,
): WindowHit | null {
  if (viewport.width <= 0 || viewport.height <= 0 || monitor.width <= 0 || monitor.height <= 0) {
    return null;
  }
  const sx = monitor.width / viewport.width;
  const sy = monitor.height / viewport.height;
  const physX = monitor.x + cssPoint.x * sx;
  const physY = monitor.y + cssPoint.y * sy;

  for (const win of windows) {
    if (hideDomios && win.isDomios) continue;
    if (win.width <= 0 || win.height <= 0) continue;
    if (physX < win.x || physX > win.x + win.width || physY < win.y || physY > win.y + win.height) {
      continue;
    }
    const left = Math.max(monitor.x, win.x);
    const top = Math.max(monitor.y, win.y);
    const right = Math.min(monitor.x + monitor.width, win.x + win.width);
    const bottom = Math.min(monitor.y + monitor.height, win.y + win.height);
    if (right - left < 2 || bottom - top < 2) continue;
    const crop: ScreenRect = {
      x: Math.round(left - monitor.x),
      y: Math.round(top - monitor.y),
      width: Math.round(right - left),
      height: Math.round(bottom - top),
    };
    const overlay: ScreenRect = {
      x: crop.x / sx,
      y: crop.y / sy,
      width: crop.width / sx,
      height: crop.height / sy,
    };
    return { window: win, crop, overlay };
  }
  return null;
}

/** Anchors the 92px circular loupe 22px down-right of the cursor, flipping cleanly near monitor edges. */
export function computeLoupePosition(
  cursor: ScreenPoint,
  viewport: ScreenSize,
  size: number = LOUPE_SIZE_PX,
  offset: number = LOUPE_OFFSET_PX,
): ScreenPoint {
  const badgeExtra = 20;
  const preferRight = cursor.x + offset + size <= viewport.width - 8;
  const preferBelow = cursor.y + offset + size + badgeExtra <= viewport.height - 8;
  const x = preferRight ? cursor.x + offset : cursor.x - offset - size;
  const y = preferBelow ? cursor.y + offset : cursor.y - offset - size;
  return {
    x: clamp(x, 8, Math.max(8, viewport.width - size - 8)),
    y: clamp(y, 8, Math.max(8, viewport.height - size - badgeExtra - 8)),
  };
}

/** Places the mono size pill 10px below bottom-right of the selection, flipping inside near edges. */
export function computeSizePillPosition(
  selection: ScreenRect,
  viewport: ScreenSize,
  pillWidth: number = 88,
  pillHeight: number = 24,
): ScreenPoint {
  const belowY = selection.y + selection.height + 10;
  const fitsBelow = belowY + pillHeight <= viewport.height - 8;
  const y = fitsBelow
    ? belowY
    : Math.max(8, selection.y + selection.height - pillHeight - 8);
  const rawX = selection.x + selection.width - pillWidth;
  const x = clamp(rawX, 8, Math.max(8, viewport.width - pillWidth - 8));
  return { x, y };
}

export function formatDimensionsLabel(rect: Pick<ScreenRect, "width" | "height">): string {
  return `${Math.max(1, Math.round(rect.width))} × ${Math.max(1, Math.round(rect.height))}`;
}

export function readHideDomiosPreference(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return store?.getItem(HIDE_DOMIOS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeHideDomiosPreference(hide: boolean, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(HIDE_DOMIOS_STORAGE_KEY, hide ? "true" : "false");
  } catch {
    // Storage can be restricted in sandboxed web views.
  }
}

export function hasExplainedMacScreenRecording(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return store?.getItem(MAC_PERMISSION_EXPLAINED_KEY) === "true";
  } catch {
    return false;
  }
}

export function markExplainedMacScreenRecording(storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(MAC_PERMISSION_EXPLAINED_KEY, "true");
  } catch {
    // Storage can be restricted in sandboxed web views.
  }
}

export interface TargetChatCandidate {
  id: string;
  chatCapable: boolean;
}

/** Resolves the composer destination for a screenshot: explicit tab, else last active chat, else focused/any chat. */
export function resolveTargetChatTabId(
  requestedTabId: string | null | undefined,
  lastActiveChatTabId: string | null | undefined,
  focusedTabId: string | null | undefined,
  tabs: readonly TargetChatCandidate[],
): string | null {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  for (const candidate of [requestedTabId, lastActiveChatTabId, focusedTabId]) {
    if (!candidate) continue;
    const found = byId.get(candidate);
    if (found?.chatCapable) return found.id;
  }
  return tabs.find((tab) => tab.chatCapable)?.id ?? null;
}

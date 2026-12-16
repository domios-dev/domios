import { IS_WEB } from "../webApi";

export const DICTATION_TOGGLE_EVENT = "codeterm-toggle-dictation";
export const SCREENSHOT_REQUEST_EVENT = "codeterm-screenshot-request";
export const SCREENSHOT_ATTACH_EVENT = "codeterm-screenshot-attach";

export interface DictationToggleDetail {
  tabId: string;
  handled: boolean;
}

export interface ScreenshotRequestDetail {
  tabId?: string | null;
  source: "mention" | "shortcut" | "global_hotkey";
}

export interface ScreenshotAttachDetail {
  tabId: string;
  path?: string;
  blob?: Blob;
  filename?: string;
}

interface RoutedScreenshotAttachDetail extends ScreenshotAttachDetail {
  accepted: boolean;
}

const pendingDeliveriesByTab = new Map<string, ScreenshotAttachDetail[]>();

/** Desktop always has native capture; web/phone exposes Screenshot only where getDisplayMedia exists. */
export function isScreenshotAvailable(
  isWeb: boolean = IS_WEB,
  mediaDevices: Pick<MediaDevices, "getDisplayMedia"> | undefined =
    typeof navigator !== "undefined" ? navigator.mediaDevices : undefined,
): boolean {
  if (!isWeb) return true;
  return typeof mediaDevices?.getDisplayMedia === "function";
}

export function requestScreenshotCapture(detail: ScreenshotRequestDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ScreenshotRequestDetail>(SCREENSHOT_REQUEST_EVENT, { detail }));
}

/**
 * Delivers a captured screenshot to a mounted composer immediately, or buffers it per `tabId`
 * when the destination tab is unmounted / idle-unloaded so nothing is ever lost on tab switch.
 */
export function deliverScreenshotToComposer(detail: ScreenshotAttachDetail): void {
  const routed: RoutedScreenshotAttachDetail = { ...detail, accepted: false };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<RoutedScreenshotAttachDetail>(SCREENSHOT_ATTACH_EVENT, { detail: routed }));
  }
  if (!routed.accepted) {
    const queue = pendingDeliveriesByTab.get(detail.tabId) ?? [];
    queue.push(detail);
    pendingDeliveriesByTab.set(detail.tabId, queue);
  }
}

export function takePendingScreenshots(tabId: string): ScreenshotAttachDetail[] {
  const queued = pendingDeliveriesByTab.get(tabId);
  if (!queued || queued.length === 0) return [];
  pendingDeliveriesByTab.delete(tabId);
  return queued;
}

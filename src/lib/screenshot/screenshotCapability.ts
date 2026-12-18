import { nativeBridge } from "../nativeBridge";

export const DICTATION_TOGGLE_EVENT = "codeterm-toggle-dictation";
export const SCREENSHOT_REQUEST_EVENT = "codeterm-screenshot-request";
export const SCREENSHOT_ATTACH_EVENT = "codeterm-screenshot-attach";
export const SCREEN_RECORDING_TOGGLE_EVENT = "codeterm-screen-recording-toggle";
export const COMPOSER_NOTICE_EVENT = "codeterm-composer-notice";

export interface ComposerNoticeDetail {
  tabId: string;
  message: string;
}

export interface ScreenRecordingToggleDetail {
  tabId?: string | null;
}

/** Screen recording is native only: a browser cannot record without its own picker. */
export function isScreenRecordingAvailable(native: boolean = Boolean(nativeBridge.screenRecording)): boolean {
  return native;
}

export function requestScreenRecordingToggle(detail: ScreenRecordingToggleDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ScreenRecordingToggleDetail>(SCREEN_RECORDING_TOGGLE_EVENT, { detail }));
}

export function notifyComposer(detail: ComposerNoticeDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ComposerNoticeDetail>(COMPOSER_NOTICE_EVENT, { detail }));
}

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
export function isScreenshotAvailable(options?: {
  native?: boolean;
  mediaDevices?: Pick<MediaDevices, "getDisplayMedia"> | undefined;
}): boolean {
  const hasNative = options?.native ?? Boolean(nativeBridge.screenshot);
  if (hasNative) return true;
  const devices = options && "mediaDevices" in options
    ? options.mediaDevices
    : typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  return typeof devices?.getDisplayMedia === "function";
}

/** Dispatches in-app dictation toggle to a tab's composer and returns whether a composer handled it. */
export function dispatchDictationToggle(tabId: string | null): boolean {
  if (!tabId || typeof window === "undefined") return false;
  const detail: DictationToggleDetail = { tabId, handled: false };
  window.dispatchEvent(new CustomEvent<DictationToggleDetail>(DICTATION_TOGGLE_EVENT, { detail }));
  return detail.handled;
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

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

export function deliverScreenshotToComposer(detail: ScreenshotAttachDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ScreenshotAttachDetail>(SCREENSHOT_ATTACH_EVENT, { detail }));
}

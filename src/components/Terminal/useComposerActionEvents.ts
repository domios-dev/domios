import { useEffect, useMemo, useRef } from "react";
import type { AppShortcutBindings } from "../../lib/appShortcuts";
import type { ComposerActionOptions } from "../../lib/mentionSources/actions";
import { useGlobalHotkeyState, useRecordingHotkeyState, type GlobalHotkeyKind } from "../../lib/screenshot/globalHotkeyStatus";
import {
  COMPOSER_NOTICE_EVENT,
  DICTATION_TOGGLE_EVENT,
  isScreenRecordingAvailable,
  isScreenshotAvailable,
  SCREENSHOT_ATTACH_EVENT,
  takePendingScreenshots,
  type ComposerNoticeDetail,
  type DictationToggleDetail,
  type ScreenshotAttachDetail,
} from "../../lib/screenshot/screenshotCapability";

const hotkeyFailed = (status: GlobalHotkeyKind) => status === "conflict" || status === "error";

export function useComposerMentionActionOptions(bindings: AppShortcutBindings | undefined): ComposerActionOptions {
  const screenshotAvailable = isScreenshotAvailable();
  const screenshotHotkeyInactive = hotkeyFailed(useGlobalHotkeyState().status);
  const screenRecordingAvailable = isScreenRecordingAvailable();
  const screenRecordingHotkeyInactive = hotkeyFailed(useRecordingHotkeyState().status);
  return useMemo<ComposerActionOptions>(
    () => ({ bindings, screenshotAvailable, screenshotHotkeyInactive, screenRecordingAvailable, screenRecordingHotkeyInactive }),
    [bindings, screenshotAvailable, screenshotHotkeyInactive, screenRecordingAvailable, screenRecordingHotkeyInactive],
  );
}

export interface ComposerActionEventsParams {
  tabId: string;
  isActive: boolean;
  replacement: boolean;
  liveLocked: boolean;
  dictationActive: () => boolean;
  startDictation: () => Promise<unknown> | void;
  stopDictation: () => Promise<unknown> | void;
  dictationUnavailable: string | null;
  flagError: (message: string) => void;
  onAttachBlob: (blob: Blob, filename: string) => void;
  onAttachPath: (path: string) => Promise<unknown> | void;
  onRefocus: () => void;
}

export function useComposerActionEvents({
  tabId,
  isActive,
  replacement,
  liveLocked,
  dictationActive,
  startDictation,
  stopDictation,
  dictationUnavailable,
  flagError,
  onAttachBlob,
  onAttachPath,
  onRefocus,
}: ComposerActionEventsParams): void {
  const latest = useRef({
    dictationActive,
    startDictation,
    stopDictation,
    dictationUnavailable,
    flagError,
    onAttachBlob,
    onAttachPath,
    onRefocus,
    liveLocked,
  });
  latest.current = {
    dictationActive,
    startDictation,
    stopDictation,
    dictationUnavailable,
    flagError,
    onAttachBlob,
    onAttachPath,
    onRefocus,
    liveLocked,
  };
  const pendingScreenshotsRef = useRef<ScreenshotAttachDetail[]>([]);

  const deliverNow = (detail: ScreenshotAttachDetail) => {
    const current = latest.current;
    if (detail.blob) {
      current.onAttachBlob(detail.blob, detail.filename ?? `screenshot-${Date.now()}.png`);
      current.onRefocus();
    } else if (detail.path) {
      void Promise.resolve(current.onAttachPath(detail.path)).then(() => current.onRefocus());
    }
  };

  useEffect(() => {
    if (!isActive || replacement || liveLocked) return;
    const onToggleDictation = (event: Event) => {
      const detail = (event as CustomEvent<DictationToggleDetail>).detail;
      if (detail?.tabId && detail.tabId !== tabId) return;
      if (detail) detail.handled = true;
      const current = latest.current;
      if (current.dictationActive()) {
        void current.stopDictation();
        return;
      }
      if (current.dictationUnavailable) {
        current.flagError(current.dictationUnavailable);
        return;
      }
      void current.startDictation();
    };
    window.addEventListener(DICTATION_TOGGLE_EVENT, onToggleDictation);
    return () => window.removeEventListener(DICTATION_TOGGLE_EVENT, onToggleDictation);
  }, [tabId, isActive, replacement, liveLocked]);

  useEffect(() => {
    const onNotice = (event: Event) => {
      const detail = (event as CustomEvent<ComposerNoticeDetail>).detail;
      if (detail?.tabId === tabId) latest.current.flagError(detail.message);
    };
    window.addEventListener(COMPOSER_NOTICE_EVENT, onNotice);
    return () => window.removeEventListener(COMPOSER_NOTICE_EVENT, onNotice);
  }, [tabId]);

  useEffect(() => {
    if (replacement) return;
    const buffered = takePendingScreenshots(tabId);
    for (const detail of buffered) {
      if (latest.current.liveLocked) {
        pendingScreenshotsRef.current.push(detail);
      } else {
        deliverNow(detail);
      }
    }
    const onAttachScreenshot = (event: Event) => {
      const detail = (event as CustomEvent<ScreenshotAttachDetail & { accepted?: boolean }>).detail;
      if (!detail || detail.tabId !== tabId) return;
      detail.accepted = true;
      if (latest.current.liveLocked) {
        pendingScreenshotsRef.current.push(detail);
        return;
      }
      deliverNow(detail);
    };
    window.addEventListener(SCREENSHOT_ATTACH_EVENT, onAttachScreenshot);
    return () => window.removeEventListener(SCREENSHOT_ATTACH_EVENT, onAttachScreenshot);
  }, [tabId, replacement]);

  useEffect(() => {
    if (replacement || liveLocked || pendingScreenshotsRef.current.length === 0) return;
    const queued = pendingScreenshotsRef.current.splice(0);
    for (const detail of queued) {
      if (detail.tabId === tabId) deliverNow(detail);
    }
  }, [tabId, replacement, liveLocked]);
}

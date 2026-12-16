import { useEffect, useMemo } from "react";
import type { AppShortcutBindings } from "../../lib/appShortcuts";
import type { ComposerActionOptions } from "../../lib/mentionSources/actions";
import { useGlobalHotkeyState } from "../../lib/screenshot/globalHotkeyStatus";
import {
  DICTATION_TOGGLE_EVENT,
  isScreenshotAvailable,
  SCREENSHOT_ATTACH_EVENT,
  type ScreenshotAttachDetail,
} from "../../lib/screenshot/screenshotCapability";

export function useComposerMentionActionOptions(bindings: AppShortcutBindings | undefined): ComposerActionOptions {
  const screenshotAvailable = isScreenshotAvailable();
  const globalHotkeyState = useGlobalHotkeyState();
  const screenshotHotkeyInactive = globalHotkeyState.status === "conflict" || globalHotkeyState.status === "error";
  return useMemo<ComposerActionOptions>(
    () => ({ bindings, screenshotAvailable, screenshotHotkeyInactive }),
    [bindings, screenshotAvailable, screenshotHotkeyInactive],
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
  useEffect(() => {
    if (!isActive || replacement || liveLocked) return;
    const onToggleDictation = (event: Event) => {
      const targetTabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId;
      if (targetTabId && targetTabId !== tabId) return;
      if (dictationActive()) {
        void stopDictation();
        return;
      }
      if (dictationUnavailable) {
        flagError(dictationUnavailable);
        return;
      }
      void startDictation();
    };
    window.addEventListener(DICTATION_TOGGLE_EVENT, onToggleDictation);
    return () => window.removeEventListener(DICTATION_TOGGLE_EVENT, onToggleDictation);
  }, [tabId, isActive, replacement, liveLocked, dictationActive, startDictation, stopDictation, dictationUnavailable, flagError]);

  useEffect(() => {
    if (replacement) return;
    const onAttachScreenshot = (event: Event) => {
      const detail = (event as CustomEvent<ScreenshotAttachDetail>).detail;
      if (!detail || detail.tabId !== tabId) return;
      if (detail.blob) {
        onAttachBlob(detail.blob, detail.filename ?? `screenshot-${Date.now()}.png`);
        onRefocus();
      } else if (detail.path) {
        void Promise.resolve(onAttachPath(detail.path)).then(() => onRefocus());
      }
    };
    window.addEventListener(SCREENSHOT_ATTACH_EVENT, onAttachScreenshot);
    return () => window.removeEventListener(SCREENSHOT_ATTACH_EVENT, onAttachScreenshot);
  }, [tabId, replacement, onAttachBlob, onAttachPath, onRefocus]);
}

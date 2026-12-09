import { useLayoutEffect, useRef, type RefObject } from "react";
import type { MuxStateStore } from "../../store/multiplexer/selectorStore";
import {
  activeFocusTabId,
  classifyActiveElement,
  decideComposerAutoFocus,
  hasOpenExternalModalDialog,
  isBackgroundSelectionActivation,
  isCoarseOrNoHoverPointer,
  isComposerTextareaFocusable,
  isWindowFocused,
} from "./composerAutoFocus";

export interface UseComposerAutoFocusOptions {
  tabId: string;
  isActive: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  hasPendingSecureInputRef: RefObject<boolean>;
  isPhoneDevice: boolean;
  muxStore: MuxStateStore;
}

export function useComposerAutoFocus({
  tabId,
  isActive,
  textareaRef,
  hasPendingSecureInputRef,
  isPhoneDevice,
  muxStore,
}: UseComposerAutoFocusOptions): void {
  const prevActivationRef = useRef<{ tabId: string; isActive: boolean } | null>(null);
  const lastSeenSelectionSeqRef = useRef<number | null>(null);
  const isPhoneDeviceRef = useRef(isPhoneDevice);
  isPhoneDeviceRef.current = isPhoneDevice;

  useLayoutEffect(() => {
    const prev = prevActivationRef.current;
    prevActivationRef.current = { tabId, isActive };

    const muxState = muxStore.getState();
    const { selectionOrigin, selectionSeq } = muxState;
    const justActivated = isActive && (prev === null || !prev.isActive || prev.tabId !== tabId);
    const userInitiated = !isBackgroundSelectionActivation(
      selectionOrigin,
      selectionSeq,
      lastSeenSelectionSeqRef.current,
    );
    lastSeenSelectionSeqRef.current = selectionSeq ?? null;

    if (!justActivated) return;
    if (activeFocusTabId(muxState) !== tabId) return;

    const tryFocus = (): boolean => {
      const textarea = textareaRef.current;
      const doc = textarea?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
      if (!doc) return true;
      const win = doc.defaultView ?? (typeof window !== "undefined" ? window : null);
      const decision = decideComposerAutoFocus({
        isActive,
        justActivated: true,
        userInitiated,
        windowFocused: isWindowFocused(doc),
        coarsePointer: isPhoneDeviceRef.current || isCoarseOrNoHoverPointer(win),
        hasPendingSecureInput: hasPendingSecureInputRef.current,
        composerFocusable: isComposerTextareaFocusable(textarea),
        activeElementKind: classifyActiveElement(doc.activeElement, textarea),
        modalDialogOpen: hasOpenExternalModalDialog(doc, textarea),
      });
      if (!decision.shouldFocus || !textarea) return true;
      textarea.focus({ preventScroll: true });
      return doc.activeElement === textarea;
    };

    if (tryFocus()) return;
    if (typeof requestAnimationFrame !== "function") return;
    // WebKit can defer visibility/inert style commits until the next frame before accepting focus.
    const frame = requestAnimationFrame(() => { tryFocus(); });
    return () => cancelAnimationFrame(frame);
  }, [isActive, tabId, muxStore, textareaRef, hasPendingSecureInputRef]);
}

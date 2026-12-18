import { useCallback, useEffect, useRef } from "react";
import { appShortcutBinding, type AppShortcutBindings } from "../../lib/appShortcuts";
import { nativeBridge } from "../../lib/nativeBridge";
import { readHideDomiosPreference } from "../../lib/screenshot/captureModel";
import { setRecordingHotkeyState } from "../../lib/screenshot/globalHotkeyStatus";
import {
  IDLE_RECORDING,
  recordingTransition,
  type RecordingEvent,
  type RecordingState,
} from "../../lib/screenshot/recordingModel";
import {
  deliverScreenshotToComposer,
  notifyComposer,
  SCREEN_RECORDING_TOGGLE_EVENT,
  type ScreenRecordingToggleDetail,
} from "../../lib/screenshot/screenshotCapability";

export interface ScreenRecordingHostDeps {
  bindings: AppShortcutBindings;
  resolveDestination: (tabId?: string | null) => string | null;
  activateTargetTab: (tabId: string) => void;
  onPermissionRequired: (settingsUrl: string) => void;
}

/** Drives the recording state machine from the shortcut, the menu row and the native recorder. */
export function useScreenRecording(deps: ScreenRecordingHostDeps): void {
  const latest = useRef(deps);
  latest.current = deps;
  const stateRef = useRef<RecordingState>(IDLE_RECORDING);
  const fromHotkeyRef = useRef(false);

  const dispatch = useCallback((event: RecordingEvent) => {
    const { state, effect } = recordingTransition(stateRef.current, event);
    stateRef.current = state;
    const api = nativeBridge.screenRecording;
    const capture = nativeBridge.screenshot;
    if (!effect || !api || !capture) return;
    const { resolveDestination, activateTargetTab, onPermissionRequired } = latest.current;
    const notify = (message: string) => {
      const requested = event.type === "toggle" ? event.tabId : event.type === "native" ? event.update.tabId : null;
      const tabId = resolveDestination(requested);
      if (tabId) notifyComposer({ tabId, message });
    };
    const fail = (error: unknown) => {
      dispatch({ type: "aborted" });
      notify(error instanceof Error ? error.message : String(error));
    };
    if (effect.type === "select") {
      void capture.begin({
        tabId: effect.tabId,
        hideDomios: readHideDomiosPreference(),
        fromGlobalHotkey: fromHotkeyRef.current,
        record: true,
      }).then((result) => {
        if (result.kind === "overlay") return;
        dispatch({ type: "aborted" });
        if (result.kind === "permission_required") onPermissionRequired(result.settingsUrl);
        else if (result.kind === "error") notify(result.message);
      }, fail);
    } else if (effect.type === "stop") {
      void api.stop({ discard: false }).catch(fail);
    } else if (effect.type === "attach") {
      const tabId = resolveDestination(effect.tabId);
      if (!tabId) return;
      activateTargetTab(tabId);
      deliverScreenshotToComposer({ tabId, path: effect.path });
    } else {
      notify(effect.message);
    }
  }, []);

  const toggle = useCallback((requestedTabId: string | null | undefined, fromHotkey: boolean) => {
    fromHotkeyRef.current = fromHotkey;
    dispatch({ type: "toggle", tabId: latest.current.resolveDestination(requestedTabId) });
  }, [dispatch]);

  const binding = appShortcutBinding("screen_recording", deps.bindings);

  useEffect(() => {
    const api = nativeBridge.screenRecording;
    const disabled = { status: "disabled", shortcut: binding, message: null } as const;
    if (!api) {
      setRecordingHotkeyState(disabled);
      return;
    }
    let cancelled = false;
    void api.setGlobalHotkey(binding)
      .then((result) => { if (!cancelled && result) setRecordingHotkeyState(result); })
      .catch(() => { if (!cancelled) setRecordingHotkeyState(disabled); });
    return () => { cancelled = true; };
  }, [binding]);

  useEffect(() => {
    const onToggle = (event: Event) => {
      toggle((event as CustomEvent<ScreenRecordingToggleDetail>).detail?.tabId, false);
    };
    window.addEventListener(SCREEN_RECORDING_TOGGLE_EVENT, onToggle);
    return () => window.removeEventListener(SCREEN_RECORDING_TOGGLE_EVENT, onToggle);
  }, [toggle]);

  useEffect(() => {
    const api = nativeBridge.screenRecording;
    if (!api) return;
    let disposed = false;
    const unsubs: Array<() => void> = [];
    const keep = (unsub: () => void) => {
      if (disposed) unsub();
      else unsubs.push(unsub);
    };
    void api.onGlobalHotkey(() => { if (!disposed) toggle(null, true); }).then(keep);
    void api.onState((update) => { if (!disposed) dispatch({ type: "native", update }); }).then(keep);
    return () => {
      disposed = true;
      for (const unsub of unsubs) unsub();
    };
  }, [dispatch, toggle]);
}

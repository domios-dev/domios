import { useCallback, useEffect, useRef, useState } from "react";
import { appShortcutBinding, type AppShortcutBindings } from "../../lib/appShortcuts";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  hasExplainedMacScreenRecording,
  markExplainedMacScreenRecording,
  readHideDomiosPreference,
  resolveTargetChatTabId,
  type MonitorDescriptor,
  type ScreenRect,
} from "../../lib/screenshot/captureModel";
import { setGlobalHotkeyState } from "../../lib/screenshot/globalHotkeyStatus";
import {
  deliverScreenshotToComposer,
  SCREENSHOT_REQUEST_EVENT,
  type ScreenshotRequestDetail,
} from "../../lib/screenshot/screenshotCapability";
import {
  captureWebDisplayFrame,
  cropCanvasToPngBlob,
  type CapturedDisplayFrame,
} from "../../lib/screenshot/webDisplayCapture";
import { tabChatCapable } from "../../lib/chatUiMode";
import type { Tab, Workspace } from "../../lib/types";
import { ScreenshotOverlay } from "./ScreenshotOverlay";
import { MacScreenRecordingDialog } from "./MacScreenRecordingDialog";
import { useScreenRecording } from "./useScreenRecording";

export interface ScreenshotHostProps {
  bindings: AppShortcutBindings;
  tabs: Record<string, Tab>;
  workspaces: Workspace[];
  focusedTabId: string | null;
  onActivateTab: (workspaceId: string, tabId: string) => void;
  onNotice?: (message: string) => void;
}

export function ScreenshotHost({
  bindings,
  tabs,
  workspaces,
  focusedTabId,
  onActivateTab,
  onNotice,
}: ScreenshotHostProps) {
  const lastActiveChatTabRef = useRef<string | null>(null);
  const stateRef = useRef({ tabs, workspaces, focusedTabId, onActivateTab, onNotice });
  stateRef.current = { tabs, workspaces, focusedTabId, onActivateTab, onNotice };

  const [webCapture, setWebCapture] = useState<{
    tabId: string;
    frame: CapturedDisplayFrame;
  } | null>(null);
  const [macPermission, setMacPermission] = useState<{ settingsUrl: string } | null>(null);

  useEffect(() => {
    if (!focusedTabId) return;
    const tab = tabs[focusedTabId];
    if (tab && tabChatCapable(tab)) {
      lastActiveChatTabRef.current = focusedTabId;
    }
  }, [focusedTabId, tabs]);

  const effectiveScreenshotBinding = appShortcutBinding("screenshot", bindings);

  useEffect(() => {
    const api = nativeBridge.screenshot;
    if (!api) {
      setGlobalHotkeyState({ status: "disabled", shortcut: effectiveScreenshotBinding, message: null });
      return;
    }
    let cancelled = false;
    void api.setGlobalHotkey(effectiveScreenshotBinding)
      .then((result) => {
        if (!cancelled && result) setGlobalHotkeyState(result);
      })
      .catch(() => {
        if (!cancelled) {
          setGlobalHotkeyState({ status: "disabled", shortcut: effectiveScreenshotBinding, message: null });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveScreenshotBinding]);

  const resolveDestination = useCallback((requestedTabId?: string | null): string | null => {
    const { tabs: liveTabs, focusedTabId: liveFocused } = stateRef.current;
    const candidates = Object.values(liveTabs).map((tab) => ({
      id: tab.id,
      chatCapable: tabChatCapable(tab),
    }));
    return resolveTargetChatTabId(requestedTabId, lastActiveChatTabRef.current, liveFocused, candidates);
  }, []);

  const activateTargetTab = useCallback((tabId: string) => {
    const { workspaces: liveWorkspaces, onActivateTab: activate } = stateRef.current;
    const owner = liveWorkspaces.find((ws) => ws.tabs.includes(tabId));
    if (owner) activate(owner.id, tabId);
  }, []);

  const showMacPermission = useCallback((settingsUrl: string) => {
    if (!hasExplainedMacScreenRecording()) markExplainedMacScreenRecording();
    setMacPermission({ settingsUrl });
  }, []);

  useScreenRecording({ bindings, resolveDestination, activateTargetTab, onPermissionRequired: showMacPermission });

  const startCapture = useCallback(async (detail: ScreenshotRequestDetail) => {
    const targetTabId = resolveDestination(detail.tabId);
    if (!targetTabId) {
      stateRef.current.onNotice?.("Open a chat tab to attach a screenshot.");
      return;
    }

    const api = nativeBridge.screenshot;
    if (!api) {
      try {
        const frame = await captureWebDisplayFrame();
        if (!frame) return;
        setWebCapture((prev) => {
          prev?.frame.dispose();
          return { tabId: targetTabId, frame };
        });
      } catch (error) {
        stateRef.current.onNotice?.(error instanceof Error ? error.message : String(error));
      }
      return;
    }

    try {
      const result = await api.begin({
        tabId: targetTabId,
        hideDomios: readHideDomiosPreference(),
        fromGlobalHotkey: detail.source === "global_hotkey",
      });
      if (result.kind === "captured") {
        activateTargetTab(targetTabId);
        deliverScreenshotToComposer({ tabId: targetTabId, path: result.path });
      } else if (result.kind === "permission_required") {
        showMacPermission(result.settingsUrl);
      } else if (result.kind === "error") {
        stateRef.current.onNotice?.(result.message);
      }
    } catch (error) {
      stateRef.current.onNotice?.(error instanceof Error ? error.message : String(error));
    }
  }, [activateTargetTab, resolveDestination, showMacPermission]);

  useEffect(() => {
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<ScreenshotRequestDetail>).detail;
      if (!detail) return;
      void startCapture(detail);
    };
    window.addEventListener(SCREENSHOT_REQUEST_EVENT, onRequest);
    return () => window.removeEventListener(SCREENSHOT_REQUEST_EVENT, onRequest);
  }, [startCapture]);

  useEffect(() => {
    const api = nativeBridge.screenshot;
    if (!api) return;
    let disposed = false;
    const unsubs: Array<() => void> = [];
    void api.onGlobalHotkey(() => {
      if (!disposed) void startCapture({ source: "global_hotkey" });
    }).then((unsub) => {
      if (disposed) unsub();
      else unsubs.push(unsub);
    });
    void api.onCaptured((payload) => {
      if (disposed || !payload?.path) return;
      const targetTabId = resolveDestination(payload.tabId);
      if (!targetTabId) return;
      activateTargetTab(targetTabId);
      deliverScreenshotToComposer({ tabId: targetTabId, path: payload.path });
    }).then((unsub) => {
      if (disposed) unsub();
      else unsubs.push(unsub);
    });
    return () => {
      disposed = true;
      for (const unsub of unsubs) unsub();
    };
  }, [activateTargetTab, resolveDestination, startCapture]);

  useEffect(() => () => {
    webCapture?.frame.dispose();
  }, [webCapture]);

  const handleWebConfirm = useCallback((crop: ScreenRect) => {
    if (!webCapture) return;
    const { tabId, frame } = webCapture;
    setWebCapture(null);
    void cropCanvasToPngBlob(frame.canvas, crop)
      .then((blob) => {
        activateTargetTab(tabId);
        deliverScreenshotToComposer({
          tabId,
          blob,
          filename: `screenshot-${Date.now()}.png`,
        });
      })
      .catch((error) => {
        stateRef.current.onNotice?.(error instanceof Error ? error.message : String(error));
      })
      .finally(() => frame.dispose());
  }, [activateTargetTab, webCapture]);

  const handleWebCancel = useCallback(() => {
    setWebCapture((prev) => {
      prev?.frame.dispose();
      return null;
    });
  }, []);

  const handleOpenMacSettings = useCallback(() => {
    const url = macPermission?.settingsUrl;
    setMacPermission(null);
    void nativeBridge.screenshot?.requestPermission().catch(() => {});
    if (url) void nativeBridge.openUrl(url);
  }, [macPermission]);

  const webMonitor: MonitorDescriptor | null = webCapture
    ? {
        id: "web",
        name: "Screen",
        x: 0,
        y: 0,
        width: webCapture.frame.width,
        height: webCapture.frame.height,
        scaleFactor: 1,
        isPrimary: true,
      }
    : null;

  return (
    <>
      {webCapture && webMonitor && (
        <ScreenshotOverlay
          imageUrl={webCapture.frame.imageUrl}
          imageSize={{ width: webCapture.frame.width, height: webCapture.frame.height }}
          monitor={webMonitor}
          onConfirm={handleWebConfirm}
          onCancel={handleWebCancel}
        />
      )}
      {macPermission && (
        <MacScreenRecordingDialog
          onOpenSettings={handleOpenMacSettings}
          onCancel={() => setMacPermission(null)}
        />
      )}
    </>
  );
}

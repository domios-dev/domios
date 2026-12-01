import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";
import { peerEventRail } from "../../lib/peerEventRail";
import {
  normalizeAppPeerId,
  setWorkspaceAppState,
  type ActiveAppInstance,
  type WorkspaceAppMessageEvent,
} from "../../lib/workspaceApps";
import {
  dispatchLiveTranscriptAction,
  isLiveTranscriptApp,
  notifyLiveTranscriptReady,
} from "../Terminal/liveTranscriptBridge";
import {
  appTargetOrigin,
  buildDomiosInitMessage,
  buildDomiosPayloadMessage,
  buildDomiosThemeMessage,
  buildDomiosThemeSyncMessage,
  formatAppOutboundMessage,
  isAcceptedInboundProtocol,
} from "./workspaceAppBridgeModel";

const STATE_DEBOUNCE_MS = 250;
const STATUS_NOTICE_MS = 3200;

export interface BridgeNotice {
  kind: "info" | "warn";
  text: string;
}

export interface WorkspaceAppBridgeOptions {
  peerId?: string | null;
  pendingIframeRef?: RefObject<HTMLIFrameElement | null>;
  onPendingReady?: () => void;
  onActiveReady?: () => void;
}

export function useWorkspaceAppBridge(
  app: ActiveAppInstance,
  controllerLabel: string | null,
  options?: WorkspaceAppBridgeOptions,
) {
  const explicitPeerId = normalizeAppPeerId(options?.peerId);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const appRef = useRef(app);
  appRef.current = app;
  const peerIdRef = useRef(explicitPeerId);
  peerIdRef.current = explicitPeerId;
  const controllerLabelRef = useRef(controllerLabel);
  controllerLabelRef.current = controllerLabel;
  const pendingIframeRef = options?.pendingIframeRef;
  const onPendingReadyRef = useRef(options?.onPendingReady);
  onPendingReadyRef.current = options?.onPendingReady;
  const onActiveReadyRef = useRef(options?.onActiveReady);
  onActiveReadyRef.current = options?.onActiveReady;
  const readySeenRef = useRef(false);
  const messageListenerReadyRef = useRef(false);

  const [notice, setNotice] = useState<BridgeNotice | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showNotice = useCallback((next: BridgeNotice) => {
    setNotice(next);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, STATUS_NOTICE_MS);
  }, []);

  const postToIframe = useCallback((message: unknown) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(message, appTargetOrigin(appRef.current.serve_url));
  }, []);

  const sendInit = useCallback(() => {
    postToIframe(buildDomiosInitMessage(appRef.current));
  }, [postToIframe]);

  const sendTheme = useCallback(() => {
    postToIframe(buildDomiosThemeSyncMessage());
    postToIframe(buildDomiosThemeMessage());
    postToIframe(buildDomiosInitMessage(appRef.current));
  }, [postToIframe]);

  const handleIframeLoad = useCallback(() => {
    postToIframe(buildDomiosThemeSyncMessage());
    postToIframe(buildDomiosInitMessage(appRef.current));
  }, [postToIframe]);

  const openHandlesKey = Array.isArray(app.open_handles) ? app.open_handles.join(",") : "";

  useEffect(() => {
    sendInit();
  }, [app.app_id, app.title, app.controller_tab_id, openHandlesKey, sendInit]);

  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      sendTheme();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "data-ct-theme", "class"],
    });
    return () => observer.disconnect();
  }, [sendTheme]);

  useEffect(() => {
    let alive = true;
    let unlisten: UnlistenFn | undefined;
    const appId = app.app_id;
    messageListenerReadyRef.current = false;
    const deliverMessage = (payload: WorkspaceAppMessageEvent) => {
      if (!alive || payload?.app_id !== appId) return;
      postToIframe(
        buildDomiosPayloadMessage(payload.payload, {
          handle: payload.handle ?? null,
          sender_tab_id: payload.sender_tab_id ?? null,
          sender_tab_title: payload.sender_tab_title ?? null,
        }),
      );
    };
    if (explicitPeerId) {
      unlisten = peerEventRail.observe(explicitPeerId, (event) => {
        if (event.type === "workspace-app-message") {
          deliverMessage(event.data);
        }
      });
      messageListenerReadyRef.current = true;
      if (readySeenRef.current && isLiveTranscriptApp(appRef.current)) {
        notifyLiveTranscriptReady(appRef.current.app_id);
      }
      return () => {
        alive = false;
        messageListenerReadyRef.current = false;
        unlisten?.();
      };
    }
    listen<WorkspaceAppMessageEvent>("workspace-app-message", (event) => {
      deliverMessage(event.payload);
    })
      .then((release) => {
        if (!alive) {
          release();
          return;
        }
        unlisten = release;
        messageListenerReadyRef.current = true;
        if (readySeenRef.current && isLiveTranscriptApp(appRef.current)) {
          notifyLiveTranscriptReady(appRef.current.app_id);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      messageListenerReadyRef.current = false;
      unlisten?.();
    };
  }, [app.app_id, explicitPeerId, postToIframe]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!event.data || typeof event.data !== "object") return;
      const data = event.data as Record<string, unknown>;
      if (!isAcceptedInboundProtocol(data.protocol)) return;
      const type = data.type;
      if (typeof type !== "string") return;

      const pendingWindow = pendingIframeRef?.current?.contentWindow;
      if (pendingWindow && event.source === pendingWindow) {
        if (type === "domios:ready") {
          readySeenRef.current = true;
          onPendingReadyRef.current?.();
          pendingWindow.postMessage(
            buildDomiosInitMessage(appRef.current),
            appTargetOrigin(appRef.current.serve_url),
          );
          if (isLiveTranscriptApp(appRef.current)) {
            notifyLiveTranscriptReady(appRef.current.app_id);
          }
        }
        return;
      }

      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;

      if (type === "domios:ready") {
        readySeenRef.current = true;
        onActiveReadyRef.current?.();
        sendInit();
        if (isLiveTranscriptApp(appRef.current) && messageListenerReadyRef.current) {
          notifyLiveTranscriptReady(appRef.current.app_id);
        }
        return;
      }

      if (type === "domios:state") {
        const nextState = data.state;
        const appId = appRef.current.app_id;
        const targetPeer = peerIdRef.current;
        if (stateTimerRef.current) clearTimeout(stateTimerRef.current);
        stateTimerRef.current = setTimeout(() => {
          stateTimerRef.current = null;
          void setWorkspaceAppState(appId, nextState, targetPeer).catch(() => undefined);
        }, STATE_DEBOUNCE_MS);
        return;
      }

      if (type === "domios:send" || type === "domios:action") {
        const current = appRef.current;
        if (isLiveTranscriptApp(current)) {
          if (type === "domios:action" && typeof data.action === "string") {
            dispatchLiveTranscriptAction(current.app_id, data.action, data.payload);
          }
          return;
        }
        const text = formatAppOutboundMessage(current, data);
        if (!text) return;
        if (!current.controller_tab_id) {
          showNotice({ kind: "warn", text: "Bind an agent to send actions" });
          return;
        }
        const rawTabId = current.controller_tab_id;
        const targetPeer = peerIdRef.current;
        const tabId = targetPeer && !rawTabId.startsWith("mesh:") ? `mesh:${targetPeer}/${rawTabId}` : rawTabId;
        const label = controllerLabelRef.current ?? "agent";
        void invoke("chat_send_text", { tabId, text })
          .then(() => {
            showNotice({ kind: "info", text: `Sent to ${label}` });
          })
          .catch(() => {
            showNotice({ kind: "warn", text: `Could not reach ${label}` });
          });
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [pendingIframeRef, sendInit, showNotice]);

  useEffect(() => {
    return () => {
      if (stateTimerRef.current) clearTimeout(stateTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  return {
    iframeRef,
    handleIframeLoad,
    notice,
  };
}

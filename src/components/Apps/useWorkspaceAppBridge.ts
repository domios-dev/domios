import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";
import { daemonRelay } from "../../lib/daemonRelay";
import { nativeBridge } from "../../lib/nativeBridge";
import { t } from "../../i18n";
import { peerEventRail, type PeerEvent } from "../../lib/peerEventRail";
import { relayTarget } from "../../lib/webApi";
import {
  dropWorkspaceAppFiles,
  normalizeAppPeerId,
  resolveAppPeerKey,
  revealWorkspaceAppPath,
  setWorkspaceAppState,
  submitWorkspaceAppInspectResult,
  updateWorkspaceAppInspectFrame,
  type ActiveAppInstance,
  type WorkspaceAppDropProgressEvent,
  type WorkspaceAppMessageEvent,
} from "../../lib/workspaceApps";
import {
  buildLinkPayloadFromRequest,
  drainPendingAppLinkMessages,
  enqueuePendingAppLinkMessage,
  hasDeliveredAppMessage,
  markAppMessageDelivered,
  openWorkspaceAppLink,
  subscribePendingAppLinkMessages,
} from "../../lib/workspaceAppsDeepLink";
import {
  dispatchLiveTranscriptAction,
  isLiveTranscriptApp,
  notifyLiveTranscriptReady,
} from "../Terminal/liveTranscriptBridge";
import {
  appTargetOrigin,
  buildDomiosInitMessage,
  buildDomiosPayloadMessage,
  buildDomiosRevealResultMessage,
  buildDomiosThemeMessage,
  buildDomiosThemeSyncMessage,
  createAppRevealGate,
  formatAppOutboundMessage,
  isAppMessageOrigin,
  isAuthorizedOpaqueBridgeHandshake,
  handleAppRevealRequest,
  isAcceptedInboundProtocol,
  type AppRevealIntent,
} from "./workspaceAppBridgeModel";
import {
  applyOpenAppPlacementAndFocus,
  buildDomiosOpenAppResultMessage,
  handleAppOpenAppRequest,
} from "./workspaceAppBridgeOpenApp";
import { registerAppDropTarget } from "./workspaceAppDropRegistry";
import {
  buildDomiosFilesMessage,
  buildDomiosFilesProgressMessage,
} from "./workspaceAppFileDropModel";
import {
  APP_ASK_INSPECT_TIMEOUT_MS,
  type AppInspectSnapshot,
} from "./workspaceAppAskModel";
import {
  createHostInspectRelay,
  type InspectClientKind,
  type WorkspaceAppInspectRequestEvent,
} from "./workspaceAppInspectModel";
import { claimEarlyAppEvents, releaseEarlyAppEventSubscription } from "./appEarlyEventCapture";
import { pushBoundedQueue } from "./appEventReplayModel";
import { nativeSurfaceKey } from "./nativeSurface/nativeSurfaceModel";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

const STATE_DEBOUNCE_MS = 250;
const STATUS_NOTICE_MS = 3200;
const MAX_QUEUED_OPAQUE_OUTBOUND = 32;
let nextInspectFrameSeq = 0;

export interface BridgeNotice {
  kind: "info" | "warn";
  text: string;
}

export interface WorkspaceAppBridgeOptions {
  enabled?: boolean;
  peerId?: string | null;
  mode?: WorkspaceAppWindowMode;
  surfaceVisible?: boolean;
  surfaceZIndex?: number;
  windowFocused?: boolean;
  pendingIframeRef?: RefObject<HTMLIFrameElement | null>;
  /** Per-frame secret nonce for opaque `/app-frames/<ticket>/...` frames; null/omitted on desktop & local. */
  remoteFrameNonce?: string | null;
  /** Fires when a verified `domios:bridge-port` handshake connects (or promotes) for the active frame. */
  onRemoteBridgeConnected?: () => void;
  onPendingReady?: () => void;
  onActiveReady?: () => void;
  onAskShortcut?: () => void;
  /** Places and focuses an app this one opened; an embedded child page forwards it to the host. */
  onOpenAppPlacement?: (instance: ActiveAppInstance, peerId: string | null) => void;
}

export function useWorkspaceAppBridge(
  app: ActiveAppInstance,
  controllerLabel: string | null,
  options?: WorkspaceAppBridgeOptions,
) {
  const enabled = options?.enabled !== false;
  const explicitPeerId = normalizeAppPeerId(options?.peerId);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const appRef = useRef(app);
  appRef.current = app;
  const peerIdRef = useRef(explicitPeerId);
  peerIdRef.current = explicitPeerId;
  const modeRef = useRef<WorkspaceAppWindowMode>(options?.mode ?? "full");
  modeRef.current = options?.mode ?? "full";
  const surfaceVisibleRef = useRef(options?.surfaceVisible ?? true);
  surfaceVisibleRef.current = options?.surfaceVisible ?? true;
  const surfaceZIndexRef = useRef(options?.surfaceZIndex ?? (modeRef.current === "floating" ? 45 : 26));
  surfaceZIndexRef.current = options?.surfaceZIndex ?? (modeRef.current === "floating" ? 45 : 26);
  const windowFocusedRef = useRef<boolean | undefined>(options?.windowFocused);
  windowFocusedRef.current = options?.windowFocused;
  const controllerLabelRef = useRef(controllerLabel);
  controllerLabelRef.current = controllerLabel;
  const pendingIframeRef = options?.pendingIframeRef;
  const remoteFrameNonce = options?.remoteFrameNonce ?? null;
  const remoteFrameNonceRef = useRef<string | null>(remoteFrameNonce);
  remoteFrameNonceRef.current = remoteFrameNonce;
  const activePortRef = useRef<{ port: MessagePort; window: Window } | null>(null);
  const pendingPortRef = useRef<{ port: MessagePort; window: Window } | null>(null);
  const queuedOpaqueOutboundRef = useRef<unknown[]>([]);
  const onRemoteBridgeConnectedRef = useRef(options?.onRemoteBridgeConnected);
  onRemoteBridgeConnectedRef.current = options?.onRemoteBridgeConnected;
  const onPendingReadyRef = useRef(options?.onPendingReady);
  onPendingReadyRef.current = options?.onPendingReady;
  const onActiveReadyRef = useRef(options?.onActiveReady);
  onActiveReadyRef.current = options?.onActiveReady;
  const onAskShortcutRef = useRef(options?.onAskShortcut);
  onAskShortcutRef.current = options?.onAskShortcut;
  const onOpenAppPlacementRef = useRef(options?.onOpenAppPlacement);
  onOpenAppPlacementRef.current = options?.onOpenAppPlacement;
  const readySeenRef = useRef(false);
  const frameReadyForMessagesRef = useRef(false);
  const messageListenerReadyRef = useRef(false);
  const pendingMessagesRef = useRef<WorkspaceAppMessageEvent[]>([]);
  const frameGenerationRef = useRef(0);
  const revealGateRef = useRef(createAppRevealGate());
  const openAppGateRef = useRef(createAppRevealGate());
  const dropSeqRef = useRef(0);
  const inspectSeqRef = useRef(0);
  const pendingInspectsRef = useRef(
    new Map<
      string,
      {
        resolve: (snapshot: AppInspectSnapshot | null) => void;
        timer: ReturnType<typeof setTimeout>;
        generation: number;
      }
    >(),
  );

  const settleAllPendingInspects = useCallback(() => {
    for (const entry of pendingInspectsRef.current.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    pendingInspectsRef.current.clear();
  }, []);
  const inspectFrameIdRef = useRef<string>("");
  if (!inspectFrameIdRef.current) {
    nextInspectFrameSeq += 1;
    inspectFrameIdRef.current = `frame_${nextInspectFrameSeq}_${Math.random().toString(36).slice(2, 8)}`;
  }
  const inspectLastActiveRef = useRef<number>(Date.now());
  const inspectRelayRef = useRef<ReturnType<typeof createHostInspectRelay> | null>(null);

  const isRemoteMeshNow = useCallback(
    () => Boolean(peerIdRef.current ?? relayTarget()?.id),
    [],
  );

  const [notice, setNotice] = useState<BridgeNotice | null>(null);
  // Lease declared by the app (domios.keepAliveWhenHidden): while held, hiding keeps it running.
  const [keepAliveWhenHidden, setKeepAliveWhenHidden] = useState(false);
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

  const closeOpaquePorts = useCallback(() => {
    if (activePortRef.current) {
      try { activePortRef.current.port.onmessage = null; activePortRef.current.port.close(); } catch { /* noop */ }
      activePortRef.current = null;
    }
    if (pendingPortRef.current) {
      try { pendingPortRef.current.port.onmessage = null; pendingPortRef.current.port.close(); } catch { /* noop */ }
      pendingPortRef.current = null;
    }
    queuedOpaqueOutboundRef.current = [];
  }, []);

  const promotePendingPortIfMatches = useCallback((targetWindow: Window | null): boolean => {
    const pending = pendingPortRef.current;
    if (!pending || !targetWindow || pending.window !== targetWindow) return false;
    if (activePortRef.current && activePortRef.current.port !== pending.port) {
      try { activePortRef.current.port.onmessage = null; activePortRef.current.port.close(); } catch { /* noop */ }
    }
    activePortRef.current = pending;
    pendingPortRef.current = null;
    const queued = queuedOpaqueOutboundRef.current.splice(0);
    for (const message of queued) pending.port.postMessage(message);
    onRemoteBridgeConnectedRef.current?.();
    return true;
  }, []);

  const postToIframe = useCallback((message: unknown): boolean => {
    if (remoteFrameNonceRef.current) {
      const active = activePortRef.current;
      if (active) {
        active.port.postMessage(message);
        return true;
      }
      if (iframeRef.current?.contentWindow) {
        if (queuedOpaqueOutboundRef.current.length >= MAX_QUEUED_OPAQUE_OUTBOUND) {
          queuedOpaqueOutboundRef.current.shift();
        }
        queuedOpaqueOutboundRef.current.push(message);
      }
      return false;
    }
    const win = iframeRef.current?.contentWindow;
    const origin = appTargetOrigin(appRef.current.frame_url);
    if (!win || !origin) return false;
    win.postMessage(message, origin);
    return true;
  }, []);

  const postToVerifiedFrameWindow = useCallback((frameWindow: Window, message: unknown): boolean => {
    if (remoteFrameNonceRef.current) {
      if (iframeRef.current?.contentWindow !== frameWindow || !activePortRef.current) return false;
      activePortRef.current.port.postMessage(message);
      return true;
    }
    const targetOrigin = appTargetOrigin(appRef.current.frame_url);
    if (!targetOrigin) return false;
    frameWindow.postMessage(message, targetOrigin);
    return true;
  }, []);

  const sendInit = useCallback(() => {
    postToIframe(buildDomiosInitMessage(appRef.current, { isRemoteMesh: isRemoteMeshNow() }));
  }, [isRemoteMeshNow, postToIframe]);

  const sendTheme = useCallback(() => {
    postToIframe(buildDomiosThemeSyncMessage());
    postToIframe(buildDomiosThemeMessage());
    postToIframe(buildDomiosInitMessage(appRef.current, { isRemoteMesh: isRemoteMeshNow() }));
  }, [isRemoteMeshNow, postToIframe]);

  const flushPendingLinkMessages = useCallback(() => {
    if (!frameReadyForMessagesRef.current || !iframeRef.current?.contentWindow) return;
    const queued = drainPendingAppLinkMessages(peerIdRef.current, appRef.current.app_id);
    for (const payload of queued) {
      postToIframe(
        buildDomiosPayloadMessage(payload.payload, {
          handle: payload.handle ?? null,
          sender_tab_id: payload.sender_tab_id ?? null,
          sender_tab_title: payload.sender_tab_title ?? null,
        }),
      );
    }
    const pending = pendingMessagesRef.current.splice(0);
    for (const payload of pending) {
      if (payload.app_id !== appRef.current.app_id) continue;
      if (payload.delivery_id) {
        if (hasDeliveredAppMessage(peerIdRef.current, payload.app_id, payload.delivery_id)) continue;
        markAppMessageDelivered(peerIdRef.current, payload.app_id, payload.delivery_id);
      }
      postToIframe(
        buildDomiosPayloadMessage(payload.payload, {
          handle: payload.handle ?? null,
          sender_tab_id: payload.sender_tab_id ?? null,
          sender_tab_title: payload.sender_tab_title ?? null,
        }),
      );
    }
  }, [postToIframe]);

  const handleIframeLoad = useCallback(() => {
    frameGenerationRef.current += 1;
    // A new document starts without a lease; the bridge restates one after the init below.
    setKeepAliveWhenHidden(false);
    frameReadyForMessagesRef.current = true;
    settleAllPendingInspects();
    promotePendingPortIfMatches(iframeRef.current?.contentWindow ?? null);
    postToIframe(buildDomiosThemeSyncMessage());
    postToIframe(buildDomiosInitMessage(appRef.current, { isRemoteMesh: isRemoteMeshNow() }));
    flushPendingLinkMessages();
  }, [flushPendingLinkMessages, isRemoteMeshNow, postToIframe, promotePendingPortIfMatches, settleAllPendingInspects]);

  const requestInspectSnapshot = useCallback(
    (timeoutMs = APP_ASK_INSPECT_TIMEOUT_MS): Promise<AppInspectSnapshot | null> => {
      const frameWindow = iframeRef.current?.contentWindow;
      const isOpaque = Boolean(remoteFrameNonceRef.current);
      const inspectOrigin = isOpaque ? null : appTargetOrigin(appRef.current.frame_url);
      if (!frameWindow || (!isOpaque && !inspectOrigin) || (isOpaque && !activePortRef.current)) {
        return Promise.resolve(null);
      }
      inspectSeqRef.current += 1;
      const requestId = `ask_${inspectSeqRef.current}`;
      const generation = frameGenerationRef.current;
      return new Promise<AppInspectSnapshot | null>((resolve) => {
        const timer = setTimeout(() => {
          const entry = pendingInspectsRef.current.get(requestId);
          if (!entry) return;
          pendingInspectsRef.current.delete(requestId);
          entry.resolve(null);
        }, timeoutMs);
        pendingInspectsRef.current.set(requestId, { resolve, timer, generation });
        const inspectPayload = {
          protocol: "domios.app/1",
          type: "domios:inspect",
          requestId,
          within: null,
          depth: 6,
          maxLines: 120,
          appTarget: appRef.current.app_id,
        };
        if (isOpaque) {
          activePortRef.current?.port.postMessage(inspectPayload);
        } else if (inspectOrigin) {
          frameWindow.postMessage(inspectPayload, inspectOrigin);
        }
      });
    },
    [],
  );

  const openHandlesKey = Array.isArray(app.open_handles) ? app.open_handles.join(",") : "";

  useEffect(() => {
    if (!enabled) return;
    sendInit();
  }, [enabled, app.app_id, app.title, app.controller_tab_id, openHandlesKey, sendInit]);

  useEffect(() => {
    if (!enabled || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      sendTheme();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "data-ct-theme", "class"],
    });
    return () => observer.disconnect();
  }, [enabled, sendTheme]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let unlisten: UnlistenFn | undefined;
    const appId = app.app_id;
    messageListenerReadyRef.current = false;
    const deliverMessage = (payload: WorkspaceAppMessageEvent) => {
      if (!alive || payload?.app_id !== appId) return;
      const deliveryId = payload.delivery_id ?? null;
      if (deliveryId && hasDeliveredAppMessage(peerIdRef.current, appId, deliveryId)) {
        return;
      }
      if (!frameReadyForMessagesRef.current || !iframeRef.current?.contentWindow) {
        if (
          deliveryId &&
          pendingMessagesRef.current.some((existing) => existing.delivery_id === deliveryId)
        ) {
          return;
        }
        pushBoundedQueue(pendingMessagesRef.current, payload);
        return;
      }
      if (deliveryId) {
        markAppMessageDelivered(peerIdRef.current, appId, deliveryId);
      }
      postToIframe(
        buildDomiosPayloadMessage(payload.payload, {
          handle: payload.handle ?? null,
          sender_tab_id: payload.sender_tab_id ?? null,
          sender_tab_title: payload.sender_tab_title ?? null,
        }),
      );
    };
    if (explicitPeerId) {
      const onPeerEvent = (event: PeerEvent) => {
        if (event.type === "workspace-app-message") {
          deliverMessage(event.data);
        }
      };
      const relay = daemonRelay();
      unlisten = relay ? relay.observePeer(explicitPeerId, onPeerEvent) : peerEventRail.observe(explicitPeerId, onPeerEvent);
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
    let unlistenDropProgress: UnlistenFn | undefined;
    const directHost = !daemonRelay();
    const captureKey = nativeSurfaceKey(appId, null);
    let claimedMessages = false;
    const listeningMessages = listen<WorkspaceAppMessageEvent>("workspace-app-message", (event) => {
      deliverMessage(event.payload);
    });
    if (directHost) {
      claimedMessages = true;
      for (const buffered of claimEarlyAppEvents(captureKey, "workspace-app-message")) {
        deliverMessage(buffered as WorkspaceAppMessageEvent);
      }
    }
    listeningMessages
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
      .catch(() => {
        if (claimedMessages) {
          claimedMessages = false;
          releaseEarlyAppEventSubscription(captureKey, "workspace-app-message");
        }
      });
    listen<WorkspaceAppDropProgressEvent>("workspace-app-drop-progress", (event) => {
      const payload = event.payload;
      if (!alive || payload?.app_id !== appId) return;
      postToIframe(buildDomiosFilesProgressMessage(payload));
    })
      .then((release) => {
        if (!alive) {
          release();
          return;
        }
        unlistenDropProgress = release;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      messageListenerReadyRef.current = false;
      if (claimedMessages) {
        claimedMessages = false;
        releaseEarlyAppEventSubscription(captureKey, "workspace-app-message");
      }
      unlisten?.();
      unlistenDropProgress?.();
    };
  }, [enabled, app.app_id, explicitPeerId, postToIframe]);

  useEffect(() => {
    if (!enabled) return;

    const dispatchPendingMessage = (
      data: Record<string, unknown>,
      pendingWindow: Window,
      pendingPort: MessagePort | null,
    ) => {
      if (!isAcceptedInboundProtocol(data.protocol)) return;
      const type = data.type;
      if (typeof type !== "string") return;
      // The incoming document replaces the shown one, so its lease is the one that counts.
      if (type === "domios:keepalive") {
        setKeepAliveWhenHidden(data.active === true);
        return;
      }
      if (type === "domios:ready") {
        readySeenRef.current = true;
        if (pendingPort) {
          if (activePortRef.current && activePortRef.current.port !== pendingPort) {
            try { activePortRef.current.port.onmessage = null; activePortRef.current.port.close(); } catch { /* noop */ }
          }
          activePortRef.current = { port: pendingPort, window: pendingWindow };
          if (pendingPortRef.current?.port === pendingPort) pendingPortRef.current = null;
          onRemoteBridgeConnectedRef.current?.();
        }
        onPendingReadyRef.current?.();
        const initMessage = buildDomiosInitMessage(appRef.current, { isRemoteMesh: isRemoteMeshNow() });
        if (pendingPort) {
          pendingPort.postMessage(initMessage);
        } else {
          const pendingOrigin = appTargetOrigin(appRef.current.frame_url);
          if (pendingOrigin) pendingWindow.postMessage(initMessage, pendingOrigin);
        }
        if (isLiveTranscriptApp(appRef.current)) {
          notifyLiveTranscriptReady(appRef.current.app_id);
        }
      }
    };

    const dispatchActiveMessage = (
      data: Record<string, unknown>,
      frameEl: HTMLIFrameElement,
      frameWindow: Window,
    ) => {
      if (!isAcceptedInboundProtocol(data.protocol)) return;
      const type = data.type;
      if (typeof type !== "string") return;

      if (type === "domios:ask-shortcut") {
        onAskShortcutRef.current?.();
        return;
      }

      if (type === "domios:keepalive") {
        setKeepAliveWhenHidden(data.active === true);
        return;
      }

      if (type === "domios:inspect-result") {
        const requestId = typeof data.requestId === "string" ? data.requestId : "";
        const pending = requestId ? pendingInspectsRef.current.get(requestId) : undefined;
        if (pending) {
          pendingInspectsRef.current.delete(requestId);
          clearTimeout(pending.timer);
          const valid =
            pending.generation === frameGenerationRef.current &&
            data.ok === true &&
            data.snapshot &&
            typeof data.snapshot === "object";
          pending.resolve(valid ? (data.snapshot as AppInspectSnapshot) : null);
        }
        inspectRelayRef.current?.handleFrameResult(data);
        return;
      }

      if (type === "domios:reveal") {
        const requestId = typeof data.id === "number" && Number.isSafeInteger(data.id) ? data.id : null;
        if (requestId === null) return;
        const generation = frameGenerationRef.current;
        const currentAppId = appRef.current.app_id;
        if (!remoteFrameNonceRef.current && !appTargetOrigin(appRef.current.frame_url)) return;
        const intent: AppRevealIntent = {
          shown: surfaceVisibleRef.current && Boolean(frameEl?.isConnected),
          frameFocused: frameEl !== null && document.activeElement === frameEl,
          activated: globalThis.navigator?.userActivation?.isActive === true,
        };
        const isCurrent = () =>
          frameGenerationRef.current === generation &&
          appRef.current.app_id === currentAppId &&
          iframeRef.current?.contentWindow === frameWindow &&
          surfaceVisibleRef.current;
        const revealNative = nativeBridge.window
          ? (resolvedPath: string) => nativeBridge.revealFile(resolvedPath)
          : null;
        void handleAppRevealRequest({
          appId: currentAppId,
          rawPath: data.path,
          isRemoteMesh: isRemoteMeshNow(),
          intent,
          gate: revealGateRef.current,
          isCurrent,
          admitPath: (id, path) => revealWorkspaceAppPath(id, path, peerIdRef.current),
          revealNative,
        }).then((outcome) => {
          if (isCurrent()) {
            postToVerifiedFrameWindow(frameWindow, buildDomiosRevealResultMessage(requestId, outcome));
          }
        });
        return;
      }

      if (type === "domios:open-app") {
        const requestId = typeof data.id === "number" && Number.isSafeInteger(data.id) ? data.id : null;
        if (requestId === null) return;
        const generation = frameGenerationRef.current;
        const currentAppId = appRef.current.app_id;
        if (!remoteFrameNonceRef.current && !appTargetOrigin(appRef.current.frame_url)) return;
        const targetPeer = peerIdRef.current;
        const intent: AppRevealIntent = {
          shown: surfaceVisibleRef.current && Boolean(frameEl?.isConnected),
          frameFocused: frameEl !== null && document.activeElement === frameEl,
          activated: globalThis.navigator?.userActivation?.isActive === true,
        };
        const isFrameAlive = () =>
          frameGenerationRef.current === generation &&
          appRef.current.app_id === currentAppId &&
          iframeRef.current?.contentWindow === frameWindow;
        const isCurrent = () => isFrameAlive() && surfaceVisibleRef.current;
        void handleAppOpenAppRequest({
          callerAppId: currentAppId,
          rawSlug: data.slug,
          rawObject: data.object,
          rawHandle: data.handle,
          payload: data.payload,
          intent,
          gate: openAppGateRef.current,
          isCurrent,
          openLink: (req) => openWorkspaceAppLink(req, targetPeer),
          onOpened: (opened) => {
            enqueuePendingAppLinkMessage(targetPeer, {
              delivery_id: opened.delivery_id,
              app_id: opened.app_id,
              workspace_id: opened.instance.workspace_id,
              handle: opened.handle,
              sender_tab_id: null,
              sender_tab_title: null,
              payload: buildLinkPayloadFromRequest(opened.object, data.payload),
            });
            if (modeRef.current !== "detached") {
              const place = onOpenAppPlacementRef.current ?? applyOpenAppPlacementAndFocus;
              place(opened.instance, targetPeer);
            }
          },
        }).then((outcome) => {
          if (isFrameAlive()) {
            postToVerifiedFrameWindow(frameWindow, buildDomiosOpenAppResultMessage(requestId, outcome));
          }
        });
        return;
      }

      if (type === "domios:ready") {
        readySeenRef.current = true;
        frameReadyForMessagesRef.current = true;
        onActiveReadyRef.current?.();
        sendInit();
        flushPendingLinkMessages();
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
          showNotice({ kind: "warn", text: t("Bind an agent to send actions") });
          return;
        }
        const rawTabId = current.controller_tab_id;
        const targetPeer = peerIdRef.current;
        const tabId = targetPeer && !rawTabId.startsWith("mesh:") ? `mesh:${targetPeer}/${rawTabId}` : rawTabId;
        const label = controllerLabelRef.current ?? t("agent");
        void invoke("chat_send_text", { tabId, text })
          .then(() => {
            showNotice({ kind: "info", text: t("Sent to {label}", { label }) });
          })
          .catch(() => {
            showNotice({ kind: "warn", text: t("Could not reach {label}", { label }) });
          });
      }
    };

    const bindOpaquePort = (role: "active" | "pending", port: MessagePort, sourceWindow: Window) => {
      if (role === "pending") {
        if (pendingPortRef.current && pendingPortRef.current.port !== port) {
          try { pendingPortRef.current.port.onmessage = null; pendingPortRef.current.port.close(); } catch { /* noop */ }
        }
        pendingPortRef.current = { port, window: sourceWindow };
      } else {
        if (activePortRef.current && activePortRef.current.port !== port) {
          try { activePortRef.current.port.onmessage = null; activePortRef.current.port.close(); } catch { /* noop */ }
        }
        activePortRef.current = { port, window: sourceWindow };
      }
      port.onmessage = (portEvent: MessageEvent) => {
        if (!portEvent.data || typeof portEvent.data !== "object") return;
        const payload = portEvent.data as Record<string, unknown>;
        if (pendingPortRef.current?.port === port) {
          const activeWin = iframeRef.current?.contentWindow ?? null;
          if (activeWin && pendingPortRef.current.window === activeWin) {
            promotePendingPortIfMatches(activeWin);
            const frameEl = iframeRef.current;
            if (frameEl) dispatchActiveMessage(payload, frameEl, activeWin);
            return;
          }
          const pendingWin = pendingIframeRef?.current?.contentWindow;
          if (pendingWin) dispatchPendingMessage(payload, pendingWin, port);
          return;
        }
        if (activePortRef.current?.port === port) {
          const frameEl = iframeRef.current;
          const frameWin = frameEl?.contentWindow;
          if (frameEl && frameWin) dispatchActiveMessage(payload, frameEl, frameWin);
        }
      };
      if (typeof port.start === "function") port.start();
      if (role === "active") {
        onRemoteBridgeConnectedRef.current?.();
        const queued = queuedOpaqueOutboundRef.current.splice(0);
        for (const message of queued) port.postMessage(message);
        if (queued.length === 0) {
          port.postMessage(buildDomiosThemeSyncMessage());
          port.postMessage(buildDomiosInitMessage(appRef.current, { isRemoteMesh: isRemoteMeshNow() }));
        }
        if (frameReadyForMessagesRef.current) flushPendingLinkMessages();
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (!event.data || typeof event.data !== "object") return;
      const data = event.data as Record<string, unknown>;
      if (!isAcceptedInboundProtocol(data.protocol)) return;
      const type = data.type;
      if (typeof type !== "string") return;

      const expectedNonce = remoteFrameNonceRef.current;
      if (expectedNonce) {
        if (type !== "domios:bridge-port") return;
        const pendingWindow = pendingIframeRef?.current?.contentWindow ?? null;
        const frameWindow = iframeRef.current?.contentWindow ?? null;
        const matchesPending = pendingWindow !== null && event.source === pendingWindow;
        const matchesActive = frameWindow !== null && event.source === frameWindow;
        if (!matchesPending && !matchesActive) return;
        if (
          !isAuthorizedOpaqueBridgeHandshake(event.origin, data.frameNonce, expectedNonce) ||
          event.ports.length !== 1
        ) {
          for (const port of event.ports) {
            try { port.close(); } catch { /* noop */ }
          }
          return;
        }
        const matchedWindow = matchesPending ? pendingWindow! : frameWindow!;
        bindOpaquePort(matchesPending ? "pending" : "active", event.ports[0], matchedWindow);
        return;
      }

      if (!isAppMessageOrigin(event.origin, appRef.current.frame_url)) return;

      const pendingWindow = pendingIframeRef?.current?.contentWindow;
      if (pendingWindow && event.source === pendingWindow) {
        dispatchPendingMessage(data, pendingWindow, null);
        return;
      }

      const frameEl = iframeRef.current;
      const frameWindow = frameEl?.contentWindow;
      if (!frameEl || !frameWindow || event.source !== frameWindow) return;
      dispatchActiveMessage(data, frameEl, frameWindow);
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [
    enabled,
    flushPendingLinkMessages,
    isRemoteMeshNow,
    pendingIframeRef,
    postToVerifiedFrameWindow,
    promotePendingPortIfMatches,
    sendInit,
    showNotice,
  ]);

  useEffect(() => {
    if (!enabled) return;
    const expectedPeerKey = resolveAppPeerKey(explicitPeerId);
    const appId = app.app_id;
    flushPendingLinkMessages();
    return subscribePendingAppLinkMessages((peerKey, targetAppId) => {
      if (peerKey === expectedPeerKey && targetAppId === appId) {
        flushPendingLinkMessages();
      }
    });
  }, [enabled, app.app_id, explicitPeerId, flushPendingLinkMessages]);

  useEffect(() => {
    if (!enabled) return;
    const appId = app.app_id;
    return registerAppDropTarget({
      appId,
      getIframe: () => iframeRef.current,
      getMode: () => modeRef.current,
      getZIndex: () => surfaceZIndexRef.current,
      isVisible: () => surfaceVisibleRef.current,
      onDrag: (message) => {
        postToIframe(message);
      },
      onDrop: (paths, point) => {
        if (paths.length === 0) return;
        const targetPeer = peerIdRef.current ?? relayTarget()?.id ?? null;
        if (targetPeer) {
          postToIframe(
            buildDomiosFilesMessage(
              {
                ok: false,
                error: "drop_local_only",
                // i18n-ignore: programmatic bridge API error payload returned to app iframe
                message: "OS file drops onto remote mesh apps are not supported",
              },
              point,
            ),
          );
          return;
        }
        dropSeqRef.current += 1;
        const dropId = `drop_${appId}_${dropSeqRef.current}_${Date.now()}`;
        const generation = frameGenerationRef.current;
        const frameWindow = iframeRef.current?.contentWindow;
        if (!frameWindow || (!remoteFrameNonceRef.current && !appTargetOrigin(appRef.current.frame_url))) return;
        void dropWorkspaceAppFiles(appId, paths, { dropId }).then((result) => {
          if (
            frameGenerationRef.current === generation &&
            appRef.current.app_id === appId &&
            iframeRef.current?.contentWindow === frameWindow &&
            frameWindow
          ) {
            postToVerifiedFrameWindow(frameWindow, buildDomiosFilesMessage(result, point));
          }
        });
      },
    });
  }, [enabled, app.app_id, postToIframe, postToVerifiedFrameWindow]);

  useEffect(() => {
    if (!enabled) {
      inspectRelayRef.current?.clear();
      inspectRelayRef.current = null;
      return;
    }
    const appId = app.app_id;
    const isRemote = Boolean(explicitPeerId ?? relayTarget()?.id);
    if (isRemote) {
      inspectRelayRef.current?.clear();
      inspectRelayRef.current = null;
      return;
    }

    const frameId = inspectFrameIdRef.current;
    const clientKind: InspectClientKind = nativeBridge.window ? "desktop" : "web";
    const relay = createHostInspectRelay({
      appId,
      frameId,
      getGeneration: () => frameGenerationRef.current,
      postToFrame: (message) => postToIframe(message),
      submitResult: (payload) => submitWorkspaceAppInspectResult(appId, payload),
    });
    inspectRelayRef.current = relay;

    const computeFocused = (): boolean => {
      if (!surfaceVisibleRef.current) return false;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
      if (typeof windowFocusedRef.current === "boolean") return windowFocusedRef.current;
      return typeof document !== "undefined" && typeof document.hasFocus === "function"
        ? document.hasFocus()
        : false;
    };

    const publishPresence = (touchActivity: boolean) => {
      const focused = computeFocused();
      if (touchActivity || focused) {
        inspectLastActiveRef.current = Date.now();
      }
      void updateWorkspaceAppInspectFrame(appId, {
        frame_id: frameId,
        action: "upsert",
        client_kind: clientKind,
        focused,
        last_active_at: inspectLastActiveRef.current,
      }).catch(() => undefined);
    };

    publishPresence(true);

    let alive = true;
    let unlistenInspect: UnlistenFn | undefined;
    const directHost = !daemonRelay();
    const captureKey = nativeSurfaceKey(appId, null);
    let claimedInspect = false;
    const listeningInspect = listen<WorkspaceAppInspectRequestEvent>("workspace-app-inspect-request", (event) => {
      if (!alive || !event.payload) return;
      relay.handleRequest(event.payload);
    });
    if (directHost) {
      claimedInspect = true;
      for (const buffered of claimEarlyAppEvents(captureKey, "workspace-app-inspect-request")) {
        if (buffered) relay.handleRequest(buffered as WorkspaceAppInspectRequestEvent);
      }
    }
    listeningInspect
      .then((release) => {
        if (!alive) {
          release();
          return;
        }
        unlistenInspect = release;
        // Registered again once requests can arrive: a relayed listen is live only from here.
        publishPresence(true);
      })
      .catch(() => {
        if (claimedInspect) {
          claimedInspect = false;
          releaseEarlyAppEventSubscription(captureKey, "workspace-app-inspect-request");
        }
      });

    const onFocus = () => publishPresence(true);
    const onBlur = () => publishPresence(false);
    const onVisibility = () => publishPresence(document.visibilityState === "visible");
    const onPageHide = () => {
      void updateWorkspaceAppInspectFrame(appId, {
        frame_id: frameId,
        action: "remove",
      }).catch(() => undefined);
    };

    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      if (claimedInspect) {
        claimedInspect = false;
        releaseEarlyAppEventSubscription(captureKey, "workspace-app-inspect-request");
      }
      unlistenInspect?.();
      relay.clear();
      if (inspectRelayRef.current === relay) {
        inspectRelayRef.current = null;
      }
      void updateWorkspaceAppInspectFrame(appId, {
        frame_id: frameId,
        action: "remove",
      }).catch(() => undefined);
    };
  }, [enabled, app.app_id, explicitPeerId, postToIframe]);

  const inspectPrevVisibilityRef = useRef<{
    appId: string;
    surfaceVisible: boolean | undefined;
    windowFocused: boolean | undefined;
  }>({
    appId: app.app_id,
    surfaceVisible: options?.surfaceVisible,
    windowFocused: options?.windowFocused,
  });

  useEffect(() => {
    if (!enabled) return;
    const prev = inspectPrevVisibilityRef.current;
    const changed =
      prev.appId === app.app_id &&
      (prev.surfaceVisible !== options?.surfaceVisible ||
        prev.windowFocused !== options?.windowFocused);
    inspectPrevVisibilityRef.current = {
      appId: app.app_id,
      surfaceVisible: options?.surfaceVisible,
      windowFocused: options?.windowFocused,
    };
    if (!changed) return;
    const isRemote = Boolean(explicitPeerId ?? relayTarget()?.id);
    if (isRemote) return;
    const focused =
      (options?.surfaceVisible ?? true) &&
      (typeof options?.windowFocused === "boolean"
        ? options.windowFocused
        : typeof document !== "undefined" && typeof document.hasFocus === "function"
          ? document.hasFocus()
          : false);
    if (focused || options?.surfaceVisible) {
      inspectLastActiveRef.current = Date.now();
    }
    const clientKind: InspectClientKind = nativeBridge.window ? "desktop" : "web";
    void updateWorkspaceAppInspectFrame(app.app_id, {
      frame_id: inspectFrameIdRef.current,
      action: "upsert",
      client_kind: clientKind,
      focused,
      last_active_at: inspectLastActiveRef.current,
    }).catch(() => undefined);
  }, [enabled, app.app_id, explicitPeerId, options?.surfaceVisible, options?.windowFocused]);

  const prevAppIdRef = useRef(app.app_id);
  useEffect(() => {
    if (prevAppIdRef.current === app.app_id) return;
    prevAppIdRef.current = app.app_id;
    frameGenerationRef.current += 1;
    frameReadyForMessagesRef.current = false;
    pendingMessagesRef.current = [];
    closeOpaquePorts();
    setKeepAliveWhenHidden(false);
    settleAllPendingInspects();
  }, [app.app_id, closeOpaquePorts, settleAllPendingInspects]);

  const prevNonceRef = useRef<string | null>(remoteFrameNonce);
  useEffect(() => {
    if (prevNonceRef.current === remoteFrameNonce) return;
    prevNonceRef.current = remoteFrameNonce;
    closeOpaquePorts();
  }, [remoteFrameNonce, closeOpaquePorts]);

  useEffect(() => {
    return () => {
      frameGenerationRef.current += 1;
      closeOpaquePorts();
      settleAllPendingInspects();
      if (stateTimerRef.current) clearTimeout(stateTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, [closeOpaquePorts, settleAllPendingInspects]);

  return {
    iframeRef,
    handleIframeLoad,
    requestInspectSnapshot,
    notice,
    keepAliveWhenHidden,
  };
}

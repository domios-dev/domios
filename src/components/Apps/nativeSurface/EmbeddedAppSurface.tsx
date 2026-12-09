import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { APP_FRAME_ALLOW, APP_FRAME_SANDBOX, hiddenFrameStyle } from "../appSurfaceHost";
import { useSeamlessAppFrame } from "../useSeamlessAppFrame";
import { useWorkspaceAppBridge } from "../useWorkspaceAppBridge";
import { sendToHost, subscribeHostMessages } from "./nativeSurfaceIpc";
import { shouldForwardShortcut, type EmbeddedSurfaceState, type HostToChildMessage } from "./nativeSurfaceProtocol";

function applyHostTheme(state: EmbeddedSurfaceState): void {
  const root = document.documentElement;
  for (const [name, value] of Object.entries(state.themeVars)) {
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
  }
  if (state.colorScheme) root.style.colorScheme = state.colorScheme;
  if (state.fontSize) root.style.fontSize = state.fontSize;
}

function send(message: Parameters<typeof sendToHost>[0]): void {
  void sendToHost(message).catch(() => undefined);
}

/**
 * The page inside one native child webview: it hosts the app in an iframe and runs the
 * unchanged app bridge, so the app's identity checks are exactly the iframe backend's.
 */
export function EmbeddedAppSurface() {
  const [state, setState] = useState<EmbeddedSurfaceState | null>(null);
  const bridgeRef = useRef<ReturnType<typeof useWorkspaceAppBridge> | null>(null);
  const pendingIframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingReadyRef = useRef<() => void>(() => {});
  const activeReadyRef = useRef<() => void>(() => {});

  useEffect(() => {
    let disposed = false;
    let release: (() => void) | undefined;
    const onMessage = (message: HostToChildMessage) => {
      switch (message.kind) {
        case "state":
          applyHostTheme(message.state);
          setState(message.state);
          return;
        case "ping":
          send({ kind: "alive", seq: message.seq });
          return;
        case "inspect": {
          const bridge = bridgeRef.current;
          const request = bridge ? bridge.requestInspectSnapshot(message.timeoutMs) : Promise.resolve(null);
          void request
            .catch(() => null)
            .then((snapshot) => send({ kind: "inspect-result", requestId: message.requestId, snapshot }));
          return;
        }
        case "focus-app":
          bridgeRef.current?.iframeRef.current?.focus({ preventScroll: true });
          return;
      }
    };
    // A webview first sized for a still lays the page out again; a still taken before is stale.
    const onResize = () => send({ kind: "content-ready" });
    window.addEventListener("resize", onResize);
    void subscribeHostMessages(onMessage).then((unlisten) => {
      if (disposed) {
        unlisten();
        return;
      }
      release = unlisten;
      send({ kind: "ready" });
    });
    return () => {
      disposed = true;
      window.removeEventListener("resize", onResize);
      release?.();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        send({ kind: "release-focus" });
        return;
      }
      if (!shouldForwardShortcut(event)) return;
      event.preventDefault();
      const { code, key, ctrlKey, metaKey, altKey, shiftKey } = event;
      send({ kind: "shortcut", shortcut: { code, key, ctrlKey, metaKey, altKey, shiftKey } });
    };
    // Focus entering this webview (its document or the app frame) activates the surface in the host.
    const onFocus = () => send({ kind: "focused" });
    const onBlur = () => {
      if (document.activeElement instanceof HTMLIFrameElement) send({ kind: "focused" });
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  return state ? (
    <EmbeddedAppFrames
      state={state}
      bridgeRef={bridgeRef}
      pendingIframeRef={pendingIframeRef}
      pendingReadyRef={pendingReadyRef}
      activeReadyRef={activeReadyRef}
    />
  ) : null;
}

function EmbeddedAppFrames({
  state,
  bridgeRef,
  pendingIframeRef,
  pendingReadyRef,
  activeReadyRef,
}: {
  state: EmbeddedSurfaceState;
  bridgeRef: React.MutableRefObject<ReturnType<typeof useWorkspaceAppBridge> | null>;
  pendingIframeRef: React.MutableRefObject<HTMLIFrameElement | null>;
  pendingReadyRef: React.MutableRefObject<() => void>;
  activeReadyRef: React.MutableRefObject<() => void>;
}) {
  const bridge = useWorkspaceAppBridge(state.app, state.controllerLabel, {
    enabled: true,
    peerId: state.peerId,
    mode: state.mode,
    surfaceVisible: state.visible,
    surfaceZIndex: state.zIndex,
    windowFocused: state.windowFocused,
    pendingIframeRef,
    onPendingReady: () => pendingReadyRef.current(),
    onActiveReady: () => activeReadyRef.current(),
    onAskShortcut: () => send({ kind: "ask-shortcut" }),
    onOpenAppPlacement: (instance, peerId) =>
      send({ kind: "open-app-placement", appId: instance.app_id, peerId }),
  });
  bridgeRef.current = bridge;

  const target = useMemo(
    () => ({ identityKey: state.identityKey, frameKey: state.frameKey, src: state.iframeUrl }),
    [state.identityKey, state.frameKey, state.iframeUrl],
  );
  const {
    frames,
    hairline,
    failedReload,
    reducedMotionActive,
    bindFrameRef,
    handleFrameLoad,
    handleFrameError,
    handlePendingReady,
    handleActiveReady,
    handleExitingTransitionEnd,
    handleHairlineTransitionEnd,
    bindHairlineRef,
  } = useSeamlessAppFrame({
    target,
    activeIframeRef: bridge.iframeRef,
    pendingIframeRef,
    onFrameReady: bridge.handleIframeLoad,
  });
  pendingReadyRef.current = handlePendingReady;
  activeReadyRef.current = handleActiveReady;

  const framesHidden = !state.visible;
  const exitingFrameKey = frames.find((frame) => frame.role === "exiting")?.key;
  useEffect(() => {
    if (framesHidden && exitingFrameKey) handleExitingTransitionEnd(exitingFrameKey, "opacity");
  }, [framesHidden, exitingFrameKey, handleExitingTransitionEnd]);

  const notice = bridge.notice;
  useEffect(() => {
    send({ kind: "notice", notice });
  }, [notice]);
  const failureDetail = failedReload?.detail ?? null;
  useEffect(() => {
    send({ kind: "frame-health", failedReload: failureDetail === null ? null : { detail: failureDetail } });
  }, [failureDetail]);

  useLayoutEffect(() => {
    document.title = state.app.title;
  }, [state.app.title]);

  return (
    <div className="workspace-app-iframe-wrap" style={{ position: "fixed", inset: 0 }}>
      {hairline !== "hidden" && (
        <div
          ref={bindHairlineRef}
          data-testid="workspace-app-reload-hairline"
          data-state={hairline}
          className={`app-frame-hairline${hairline === "leaving" ? " is-leaving" : ""}${reducedMotionActive ? " is-reduced-motion" : ""}`}
          aria-hidden="true"
          onTransitionEnd={(event) => handleHairlineTransitionEnd(event.propertyName)}
        >
          <span className="app-frame-hairline-bar" />
        </div>
      )}
      {frames.map((frame) => {
        const isPending = frame.role === "pending";
        const isExiting = frame.role === "exiting";
        return (
          <iframe
            key={frame.key}
            ref={bindFrameRef(frame.role, frame.key)}
            src={frame.src}
            title={state.app.title}
            data-frame-role={frame.role}
            aria-hidden={isPending || isExiting ? true : undefined}
            tabIndex={isPending || isExiting ? -1 : undefined}
            className={`workspace-app-iframe is-layered is-${frame.role}`}
            style={framesHidden ? hiddenFrameStyle(bridge.keepAliveWhenHidden) : undefined}
            sandbox={APP_FRAME_SANDBOX}
            allow={APP_FRAME_ALLOW}
            onLoad={() => {
              handleFrameLoad(frame.role, frame.key);
              if (frame.role === "active") send({ kind: "content-ready" });
            }}
            onError={() => handleFrameError(frame.role, frame.key)}
            onTransitionEnd={
              isExiting
                ? (event) => {
                    if (event.target === event.currentTarget) {
                      handleExitingTransitionEnd(frame.key, event.propertyName);
                    }
                  }
                : undefined
            }
          />
        );
      })}
    </div>
  );
}

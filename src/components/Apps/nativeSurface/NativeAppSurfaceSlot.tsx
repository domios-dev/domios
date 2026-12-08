import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ActiveAppInstance } from "../../../lib/workspaceApps";
import { readCachedTheme } from "../../../lib/themeCss";
import type { WorkspaceAppWindowMode } from "../workspaceAppWindowModel";
import { nativeSurfaceCoordinator, type CoverPhase } from "./nativeSurfaceCoordinator";
import {
  focusNativeSurface,
  postToNativeSurface,
  reportNativeSurfaceStopped,
  snapshotNativeSurface,
  subscribeNativeSurfaceMessages,
  type MountNativeSurfaceParams,
} from "./nativeSurfaceIpc";
import { livenessAnswered, livenessTick, startLiveness, type LivenessConfig } from "./nativeSurfaceModel";
import type { EmbeddedSurfaceState } from "./nativeSurfaceProtocol";

/** Liveness bounds a hung or crashed child page; it never gates rendering. */
const LIVENESS: LivenessConfig = { intervalMs: 5_000, missLimit: 3 };

export interface NativeAppSurfaceSlotProps {
  surfaceKey: string;
  /** The app as the bridge sees it, frame_url already resolved for the owning peer. */
  app: ActiveAppInstance;
  bridgePeerId: string | null;
  frame: { identityKey: string; frameKey: string; src: string } | null;
  controllerLabel: string | null;
  mode: WorkspaceAppWindowMode;
  visible: boolean;
  windowFocused: boolean | undefined;
  zIndex: number;
  /** Host content drawn over the whole slot on purpose (area ask). */
  hostCover: boolean;
  /** The view shows "stopped · Reload" for this load; the webview steps aside for it. */
  stopped: boolean;
  reloadNonce: number;
  chromeRef: RefObject<HTMLElement | null>;
}

function hostThemeSnapshot(): Pick<EmbeddedSurfaceState, "themeVars" | "colorScheme" | "fontSize"> {
  const root = document.documentElement;
  const themeVars: Record<string, string> = {};
  for (let index = 0; index < root.style.length; index += 1) {
    const name = root.style.item(index);
    if (name.startsWith("--")) themeVars[name] = root.style.getPropertyValue(name);
  }
  return { themeVars, colorScheme: root.style.colorScheme, fontSize: root.style.fontSize };
}

function surfaceBackground(): string | null {
  return readCachedTheme()?.background ?? null;
}

export function NativeAppSurfaceSlot({
  surfaceKey,
  app,
  bridgePeerId,
  frame,
  controllerLabel,
  mode,
  visible,
  windowFocused,
  zIndex,
  hostCover,
  stopped,
  reloadNonce,
  chromeRef,
}: NativeAppSurfaceSlotProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const [phase, setPhase] = useState<CoverPhase>("hidden");
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [childReady, setChildReady] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);
  const snapshotUrlRef = useRef<string | null>(null);
  const phaseRef = useRef<CoverPhase>("hidden");
  const livenessRef = useRef(startLiveness(0));

  const live = useRef({ visible, zIndex, hostCover, stopped });
  live.current = { visible, zIndex, hostCover, stopped };

  const mountParams = useCallback(
    (): MountNativeSurfaceParams => ({
      key: surfaceKey,
      appId: app.app_id,
      backgroundColor: surfaceBackground(),
    }),
    [surfaceKey, app.app_id],
  );

  const replaceSnapshot = useCallback((next: string | null) => {
    if (snapshotUrlRef.current) URL.revokeObjectURL(snapshotUrlRef.current);
    snapshotUrlRef.current = next;
    setSnapshotUrl(next);
  }, []);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    nativeSurfaceCoordinator.register(
      {
        key: surfaceKey,
        slot,
        getChrome: () => chromeRef.current,
        getZ: () => live.current.zIndex,
        isVisible: () => live.current.visible,
        hasHostCover: () => live.current.hostCover || live.current.stopped,
        captureSnapshot: async () => {
          const blob = await snapshotNativeSurface(surfaceKey);
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          const image = new Image();
          image.src = url;
          await image.decode().catch(() => undefined);
          // A still may arrive after the cover ended; a live surface no longer needs it.
          if (phaseRef.current === "live") {
            URL.revokeObjectURL(url);
            return;
          }
          replaceSnapshot(url);
        },
        dropSnapshot: () => replaceSnapshot(null),
        onPresentation: (_presentation, nextPhase) => {
          phaseRef.current = nextPhase;
          setPhase(nextPhase);
        },
        onLiveApplied: () => replaceSnapshot(null),
        onMountError: setMountError,
      },
      mountParams(),
    );
    return () => nativeSurfaceCoordinator.unregister(surfaceKey, slot);
  }, [surfaceKey, chromeRef, mountParams, replaceSnapshot]);

  useEffect(() => () => replaceSnapshot(null), [replaceSnapshot]);

  // Hiding cannot wait for the next frame: the host paints the view it switched to first.
  useLayoutEffect(() => {
    if (!visible) nativeSurfaceCoordinator.flushBeforePaint();
  }, [visible]);

  // Props that move or hide the surface re-run the frame pass; layout changes reach it through observers.
  useEffect(() => {
    nativeSurfaceCoordinator.invalidate();
  }, [visible, zIndex, hostCover, stopped, mode]);

  // Only the first page load of a webview announces itself; a second "ready" means its content
  // process died and the platform reloaded the page (WebKit on macOS does this by itself).
  const expectReadyRef = useRef(true);
  useEffect(() => {
    setChildReady(false);
    expectReadyRef.current = true;
    const unsubscribe = subscribeNativeSurfaceMessages(surfaceKey, (message) => {
      if (message.kind === "ready" || message.kind === "alive") {
        livenessRef.current = livenessAnswered(livenessRef.current, message.kind === "alive" ? message.seq : null);
        if (message.kind === "ready" && !expectReadyRef.current) {
          void reportNativeSurfaceStopped(surfaceKey).catch(() => undefined);
        }
        expectReadyRef.current = false;
        setChildReady(true);
      } else if (message.kind === "content-ready") {
        nativeSurfaceCoordinator.requestStill(surfaceKey);
      } else if (message.kind === "focused") {
        // Focus inside the child brings a floating surface forward, like a click in the host would.
        slotRef.current?.focus({ preventScroll: true });
      }
    });
    // A slot remounted over a webview that already loaded learns it is ready from this ping's answer.
    void postToNativeSurface(surfaceKey, { kind: "ping", seq: 0 }).catch(() => undefined);
    return unsubscribe;
  }, [surfaceKey]);

  // A stopped surface comes back only through Reload, which recreates just this webview; a reload of
  // a healthy surface reaches the child as a new frame key and swaps the frame seamlessly instead.
  const reloadSeenRef = useRef(reloadNonce);
  const stoppedBeforeRef = useRef(stopped);
  useEffect(() => {
    const wasStopped = stoppedBeforeRef.current;
    stoppedBeforeRef.current = stopped;
    if (reloadSeenRef.current === reloadNonce) return;
    reloadSeenRef.current = reloadNonce;
    if (!wasStopped) return;
    setChildReady(false);
    expectReadyRef.current = true;
    replaceSnapshot(null);
    nativeSurfaceCoordinator.recreate(mountParams());
  }, [reloadNonce, stopped, mountParams, replaceSnapshot]);

  useEffect(() => {
    if (!childReady || !frame) return;
    const state: EmbeddedSurfaceState = {
      app,
      peerId: bridgePeerId,
      iframeUrl: frame.src,
      identityKey: frame.identityKey,
      frameKey: frame.frameKey,
      controllerLabel,
      mode,
      visible: visible && !stopped,
      windowFocused,
      zIndex,
      ...hostThemeSnapshot(),
    };
    void postToNativeSurface(surfaceKey, { kind: "state", state }).catch(() => undefined);
  }, [childReady, frame, app, bridgePeerId, controllerLabel, mode, visible, stopped, windowFocused, zIndex, surfaceKey]);

  useEffect(() => {
    if (!childReady || !visible || stopped) return;
    livenessRef.current = startLiveness(Date.now(), livenessRef.current.lastSeq);
    const timer = setInterval(() => {
      const step = livenessTick(livenessRef.current, Date.now(), LIVENESS);
      livenessRef.current = step.state;
      if (step.action.kind === "hung") {
        // The shell broadcasts the shared crash event (the view turns it into "stopped · Reload")
        // and ends the hung content process, which would otherwise spin until Reload.
        void reportNativeSurfaceStopped(surfaceKey, true).catch(() => undefined);
        return;
      }
      void postToNativeSurface(surfaceKey, { kind: "ping", seq: step.action.seq }).catch(() => undefined);
    }, LIVENESS.intervalMs);
    return () => clearInterval(timer);
  }, [childReady, visible, stopped, surfaceKey]);

  const showSnapshot = snapshotUrl !== null && phase !== "hidden";
  return (
    <div
      ref={slotRef}
      tabIndex={-1}
      data-native-app-surface=""
      data-testid="workspace-app-native-slot"
      data-surface-key={surfaceKey}
      data-cover-phase={phase}
      data-surface-stopped={stopped ? "true" : undefined}
      // A native webview paints over host UI, so a floating one stops above the resize corner.
      className={mode === "floating" ? "absolute inset-x-0 top-0 bottom-[18px] outline-none" : "absolute inset-0 outline-none"}
      onFocus={(event) => {
        if (event.target === event.currentTarget) void focusNativeSurface(surfaceKey).catch(() => undefined);
      }}
    >
      {showSnapshot && (
        <img
          src={snapshotUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          // A slot resized while covered keeps the still undistorted, anchored where the app starts.
          className="pointer-events-none absolute inset-0 h-full w-full select-none object-cover object-left-top"
        />
      )}
      {mountError && (
        <div role="alert" className="workspace-app-notice is-warn">
          {mountError}
        </div>
      )}
    </div>
  );
}

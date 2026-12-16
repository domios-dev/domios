import { useCallback, useEffect, useRef, useState } from "react";
import { nativeBridge } from "../../lib/nativeBridge";
import type {
  MonitorDescriptor,
  ScreenRect,
  WindowCandidate,
} from "../../lib/screenshot/captureModel";
import { ScreenshotOverlay, type RawMonitorFrame } from "./ScreenshotOverlay";

interface ActiveOverlaySession {
  sessionId: string;
  monitor: MonitorDescriptor;
  windows: WindowCandidate[];
  hideDomios: boolean;
  paintVisibleWhileCloaked: boolean;
  rawFrame: RawMonitorFrame;
}

export function ScreenshotOverlayWindow({
  slot,
  initialSessionId,
  initialMonitorId,
}: {
  slot: number;
  initialSessionId: string;
  initialMonitorId: string;
}) {
  const [active, setActive] = useState<ActiveOverlaySession | null>(null);
  const [revealed, setRevealed] = useState(false);
  const loadSeqRef = useRef(0);
  const activeSessionIdRef = useRef<string | null>(null);
  const listenersReadyRef = useRef<Promise<void>>(Promise.resolve());

  const loadSession = useCallback(async (sessionId: string, monitorId: string) => {
    const api = nativeBridge.screenshot;
    if (!api || !sessionId || !monitorId) return;
    const seq = ++loadSeqRef.current;
    activeSessionIdRef.current = sessionId;
    setRevealed(false);

    try {
      const [sessionState, rawImage] = await Promise.all([
        api.sessionState({ sessionId, monitorId }),
        api.monitorImage({ sessionId, monitorId }),
      ]);
      if (loadSeqRef.current !== seq) return;
      const bytes = rawImage instanceof ArrayBuffer
        ? new Uint8ClampedArray(rawImage)
        : rawImage instanceof Uint8Array
          ? new Uint8ClampedArray(rawImage.buffer, rawImage.byteOffset, rawImage.byteLength)
          : new Uint8ClampedArray(rawImage);
      setActive({
        sessionId: sessionState.sessionId,
        monitor: sessionState.monitor,
        windows: sessionState.windows,
        hideDomios: sessionState.hideDomios,
        paintVisibleWhileCloaked: Boolean(sessionState.paintVisibleWhileCloaked),
        rawFrame: {
          data: bytes,
          width: sessionState.monitor.width,
          height: sessionState.monitor.height,
        },
      });
    } catch {
      if (loadSeqRef.current === seq) {
        setActive(null);
        setRevealed(false);
        void api.cancel({ sessionId }).catch(() => {});
      }
    }
  }, []);

  useEffect(() => {
    const api = nativeBridge.screenshot;
    if (!api) return;
    let disposed = false;
    const unsubs: Array<() => void> = [];

    const setup = Promise.all([
      api.onSessionStart((payload) => {
        if (disposed || !payload?.sessionId) return;
        const assignment = payload.assignments?.find((entry) => entry.slot === slot);
        if (!assignment) return;
        void loadSession(payload.sessionId, assignment.monitorId);
      }).then((unsub) => {
        if (disposed) unsub();
        else unsubs.push(unsub);
      }),
      api.onReveal((payload) => {
        if (disposed || !payload?.sessionId) return;
        if (activeSessionIdRef.current === payload.sessionId) {
          setRevealed(true);
        }
      }).then((unsub) => {
        if (disposed) unsub();
        else unsubs.push(unsub);
      }),
      api.onClear(() => {
        if (disposed) return;
        loadSeqRef.current += 1;
        activeSessionIdRef.current = null;
        setRevealed(false);
        setActive(null);
      }).then((unsub) => {
        if (disposed) unsub();
        else unsubs.push(unsub);
      }),
    ]).then(() => {});
    listenersReadyRef.current = setup;

    if (initialSessionId && initialMonitorId) {
      void loadSession(initialSessionId, initialMonitorId);
    }

    return () => {
      disposed = true;
      for (const unsub of unsubs) unsub();
    };
  }, [slot, initialSessionId, initialMonitorId, loadSession]);

  const handleFramePainted = useCallback(() => {
    const current = active;
    if (!current) return;
    const { sessionId, monitor } = current;
    void listenersReadyRef.current.then(() => {
      if (activeSessionIdRef.current !== sessionId) return;
      return nativeBridge.screenshot?.overlayReady({ sessionId, monitorId: monitor.id })
        .then((allReady) => {
          if (allReady && activeSessionIdRef.current === sessionId) {
            setRevealed(true);
          }
        })
        .catch(() => {});
    });
  }, [active]);

  const handleEnterMonitor = useCallback(() => {
    if (!active) return;
    void nativeBridge.screenshot?.focusMonitor({
      sessionId: active.sessionId,
      monitorId: active.monitor.id,
    }).catch(() => {});
  }, [active]);

  const handleConfirm = useCallback((crop: ScreenRect) => {
    if (!active) return;
    void nativeBridge.screenshot?.confirm({
      sessionId: active.sessionId,
      monitorId: active.monitor.id,
      x: Math.round(crop.x),
      y: Math.round(crop.y),
      width: Math.round(crop.width),
      height: Math.round(crop.height),
    }).catch(() => {});
  }, [active]);

  const handleCancel = useCallback(() => {
    if (!active) return;
    void nativeBridge.screenshot?.cancel({ sessionId: active.sessionId }).catch(() => {});
  }, [active]);

  if (!active) {
    return null;
  }

  return (
    <ScreenshotOverlay
      key={active.sessionId}
      rawFrame={active.rawFrame}
      imageSize={{ width: active.monitor.width, height: active.monitor.height }}
      monitor={active.monitor}
      windows={active.windows}
      hideDomios={active.hideDomios}
      revealed={revealed}
      paintVisibleWhileCloaked={active.paintVisibleWhileCloaked}
      onFramePainted={handleFramePainted}
      onPointerEnterMonitor={handleEnterMonitor}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
    />
  );
}

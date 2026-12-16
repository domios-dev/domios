import { useCallback, useEffect, useState } from "react";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  writeHideDomiosPreference,
  type MonitorDescriptor,
  type ScreenRect,
  type WindowCandidate,
} from "../../lib/screenshot/captureModel";
import { ScreenshotOverlay } from "./ScreenshotOverlay";

interface OverlaySessionState {
  sessionId: string;
  monitor: MonitorDescriptor;
  windows: WindowCandidate[];
  hideDomios: boolean;
  cursorActive: boolean;
  revision: number;
}

export function ScreenshotOverlayWindow({
  sessionId,
  monitorId,
}: {
  sessionId: string;
  monitorId: string;
}) {
  const [state, setState] = useState<OverlaySessionState | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [cursorActive, setCursorActive] = useState(false);

  const loadMonitor = useCallback(async () => {
    const api = nativeBridge.screenshot;
    if (!api) return;
    const [sessionState, rawImage] = await Promise.all([
      api.sessionState({ sessionId, monitorId }),
      api.monitorImage({ sessionId, monitorId }),
    ]);
    const bytes = rawImage instanceof ArrayBuffer
      ? new Uint8Array(rawImage)
      : rawImage instanceof Uint8Array
        ? rawImage
        : new Uint8Array(rawImage);
    const nextUrl = URL.createObjectURL(new Blob([bytes.slice()], { type: "image/png" }));
    setState(sessionState);
    setCursorActive(sessionState.cursorActive);
    setImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return nextUrl;
    });
  }, [sessionId, monitorId]);

  useEffect(() => {
    void loadMonitor().catch(() => {
      void nativeBridge.screenshot?.cancel({ sessionId }).catch(() => {});
    });
    return () => {
      setImageUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, [loadMonitor, sessionId]);

  useEffect(() => {
    const api = nativeBridge.screenshot;
    if (!api) return;
    let disposed = false;
    const unsubs: Array<() => void> = [];
    void api.onSessionUpdated((payload) => {
      if (disposed || payload?.sessionId !== sessionId) return;
      void loadMonitor();
    }).then((unsub) => {
      if (disposed) unsub();
      else unsubs.push(unsub);
    });
    void api.onActiveMonitor((payload) => {
      if (disposed || payload?.sessionId !== sessionId) return;
      setCursorActive(payload.monitorId === monitorId);
    }).then((unsub) => {
      if (disposed) unsub();
      else unsubs.push(unsub);
    });
    return () => {
      disposed = true;
      for (const unsub of unsubs) unsub();
    };
  }, [sessionId, monitorId, loadMonitor]);

  const handleEnterMonitor = useCallback(() => {
    setCursorActive(true);
    void nativeBridge.screenshot?.focusMonitor({ sessionId, monitorId }).catch(() => {});
  }, [sessionId, monitorId]);

  const handleToggleHideDomios = useCallback((next: boolean) => {
    writeHideDomiosPreference(next);
    void nativeBridge.screenshot?.setHideDomios({ sessionId, hideDomios: next }).catch(() => {});
  }, [sessionId]);

  const handleConfirm = useCallback((crop: ScreenRect) => {
    void nativeBridge.screenshot?.confirm({
      sessionId,
      monitorId,
      x: Math.round(crop.x),
      y: Math.round(crop.y),
      width: Math.round(crop.width),
      height: Math.round(crop.height),
    }).catch(() => {});
  }, [sessionId, monitorId]);

  const handleCancel = useCallback(() => {
    void nativeBridge.screenshot?.cancel({ sessionId }).catch(() => {});
  }, [sessionId]);

  if (!state || !imageUrl) {
    return <div className="ct-shot-overlay" data-testid="screenshot-overlay-loading" />;
  }

  return (
    <ScreenshotOverlay
      imageUrl={imageUrl}
      imageSize={{ width: state.monitor.width, height: state.monitor.height }}
      monitor={state.monitor}
      windows={state.windows}
      hideDomios={state.hideDomios}
      onToggleHideDomios={handleToggleHideDomios}
      cursorActive={cursorActive}
      onPointerEnterMonitor={handleEnterMonitor}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
    />
  );
}

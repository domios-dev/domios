import { useEffect, useState } from "react";
import { Square, X } from "lucide-react";

export function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The only control on screen while recording; its window is excluded from the capture. */
export function RecordingStopPill({ onStop, onDiscard }: { onStop: () => void; onDiscard: () => void }) {
  const [seconds, setSeconds] = useState(0);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    const startedAt = Date.now();
    const tick = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(tick);
  }, []);

  const end = (action: () => void) => {
    setStopping(true);
    action();
  };

  return (
    <div role="toolbar" aria-label="Screen recording" className="ct-rec-pill">
      <span className="ct-rec-pill__dot" aria-hidden="true" />
      <span role="timer" aria-label="Recording time" className="ct-rec-pill__time">{formatElapsed(seconds)}</span>
      <button type="button" className="ct-rec-pill__button" aria-label="Stop recording" title="Stop" disabled={stopping} onClick={() => end(onStop)}>
        <Square size={11} fill="currentColor" aria-hidden />
        Stop
      </button>
      <button type="button" className="ct-rec-pill__button ct-rec-pill__button--quiet" aria-label="Discard recording" title="Discard" disabled={stopping} onClick={() => end(onDiscard)}>
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}

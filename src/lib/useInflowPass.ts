import { useEffect, useRef, useState } from "react";
import { SURFACE_PULSE_MS, surfaceActivityStore, useSurfacePulse, type SurfaceActivityStore } from "./surfaceActivity";

export type InflowPass = "a" | "b";

/**
 * Turns an agent's calls into whole drop passes on a chip. A call that lands during a pass queues one more
 * pass instead of restarting it, so a burst reads as a steady flow rather than a flicker. The value alternates
 * between "a" and "b" per pass so the CSS animation restarts; it is undefined at rest.
 */
export function useInflowPass(key: string | null | undefined, store: SurfaceActivityStore = surfaceActivityStore, passMs = SURFACE_PULSE_MS): InflowPass | undefined {
  const pulse = useSurfacePulse(key, store);
  const [pass, setPass] = useState<InflowPass | undefined>(undefined);
  const running = useRef(false);
  const pending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nonce = pulse?.nonce;
  useEffect(() => {
    if (nonce === undefined) return;
    if (running.current) { pending.current = true; return; }
    const start = () => {
      running.current = true;
      setPass((current) => (current === "a" ? "b" : "a"));
      timer.current = setTimeout(() => {
        if (pending.current) { pending.current = false; start(); return; }
        running.current = false;
        timer.current = null;
        setPass(undefined);
      }, passMs);
    };
    start();
  }, [nonce, passMs]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return pass;
}

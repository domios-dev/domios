import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { invoke } from "../../lib/bridge";
import { machineLoadWarning, type MachineLoad } from "./machineLoadModel";

const WATCH_INTERVAL_MS = 30_000;

/** Reads the load only while this window is visible; the daemon never samples on its own. */
function useMachineLoad(peerId: string | null): MachineLoad | null {
  const [load, setLoad] = useState<MachineLoad | null>(null);
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      const next = await Promise.resolve(invoke<MachineLoad>("machine_load", { peerId })).catch(() => null);
      reading = false;
      if (active) setLoad(next ?? null);
    };
    const watch = () => {
      window.clearInterval(timer);
      if (document.visibilityState !== "visible") return;
      void read();
      timer = window.setInterval(() => void read(), WATCH_INTERVAL_MS);
    };
    watch();
    document.addEventListener("visibilitychange", watch);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", watch);
    };
  }, [peerId]);
  return load;
}

export function MachineLoadWarning({ peerId, machine }: { peerId: string | null; machine: string }) {
  const warning = machineLoadWarning(useMachineLoad(peerId), machine);
  if (!warning) return null;
  return (
    <span role="status" data-testid="machine-load-warning" title={warning.detail} aria-label={warning.detail}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[11px] text-[var(--ct-muted-fg)]">
      <AlertTriangle size={12} className="shrink-0 text-[var(--ct-yellow)]" aria-hidden="true" />
      <span className="hidden sm:inline">{warning.label}</span>
    </span>
  );
}

import { useEffect, useState } from "react";

export function usePlanSettingsClock(fixedNow?: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (fixedNow !== undefined) return;
    let clock: number | undefined;
    const stop = () => { if (clock !== undefined) { window.clearInterval(clock); clock = undefined; } };
    const sync = () => {
      stop();
      if (document.visibilityState === "hidden") return;
      clock = window.setInterval(() => setNow(Date.now()), 30_000);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") stop();
      else { setNow(Date.now()); sync(); }
    };
    sync();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fixedNow]);
  return fixedNow ?? now;
}

import { useEffect, useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import { restartCooldownSeconds } from "./recovery/restartRecovery";

export function useRestartTab(tabId: string | undefined) {
  const inFlight = useRef(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryInSeconds, setRetryInSeconds] = useState<number | null>(null);
  useEffect(() => {
    if (retryInSeconds === null) return;
    const timer = setTimeout(() => setRetryInSeconds(retryInSeconds > 1 ? retryInSeconds - 1 : null), 1000);
    return () => clearTimeout(timer);
  }, [retryInSeconds]);
  async function restart() {
    if (!tabId || inFlight.current || retryInSeconds !== null) return;
    inFlight.current = true;
    setRestarting(true);
    setError(null);
    try {
      await invoke("restart_agent_tab", { tabId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cooldown = restartCooldownSeconds(message);
      if (cooldown === null) setError(message);
      else setRetryInSeconds(cooldown);
    } finally {
      inFlight.current = false;
      setRestarting(false);
    }
  }
  return { restart, restarting, error, retryInSeconds };
}

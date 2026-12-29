import { useEffect, useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import { TransportError } from "../../lib/transportClient";
import { restartCooldownSeconds } from "./recovery/restartRecovery";
import { describeError, isRestartConversationMissing } from "../../lib/describeError";

export function fullRestartError(error: unknown): string {
  if (isRestartConversationMissing(error)) {
    const description = describeError(error);
    return JSON.stringify({ code: "restart_conversation_missing", message: description.title, cause: description.cause });
  }
  if (error instanceof TransportError) return `${error.path} → HTTP ${error.status}: ${error.body}`;
  return error instanceof Error ? error.message : String(error);
}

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
  async function restart(options?: { fresh?: boolean }): Promise<boolean> {
    if (!tabId || inFlight.current || retryInSeconds !== null) return false;
    inFlight.current = true;
    setRestarting(true);
    setError(null);
    try {
      await invoke("restart_agent_tab", options?.fresh ? { tabId, fresh: true } : { tabId });
      return true;
    } catch (error) {
      const message = fullRestartError(error);
      const cooldown = restartCooldownSeconds(message);
      if (cooldown === null) setError(message);
      else setRetryInSeconds(cooldown);
      return false;
    } finally {
      inFlight.current = false;
      setRestarting(false);
    }
  }
  return { restart, restarting, error, retryInSeconds };
}

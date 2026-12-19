import { useCallback, useEffect, useRef, useState } from "react";
import type { AdviceOutcome } from "../../src/plugin";
import { adviceRuns, onHostNotice, startAdviceRound } from "./bridge";

export interface AdviceData {
  outcome: AdviceOutcome | null;
  starting: boolean;
  /** Why the last "Run advice round" did not start, if it did not. */
  startError: string | null;
  refresh: () => void;
  start: () => void;
}

/** Runs of the plugin's own advisor schedule; a newer answer replaces an older one, never the reverse. */
export function useAdvice(enabled: boolean): AdviceData {
  const [outcome, setOutcome] = useState<AdviceOutcome | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const sequence = useRef(0);

  const refresh = useCallback(() => {
    const id = ++sequence.current;
    void adviceRuns().then((next) => {
      if (id === sequence.current) setOutcome(next);
    });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    refresh();
    return onHostNotice((notice) => {
      if (notice !== "hidden") refresh();
    });
  }, [enabled, refresh]);

  const start = useCallback(() => {
    setStarting(true);
    setStartError(null);
    void startAdviceRound().then((result) => {
      setStarting(false);
      if (result.kind === "started") refresh();
      else setStartError(result.kind === "refused" ? result.message : "The host didn't start the round.");
    });
  }, [refresh]);

  return { outcome, starting, startError, refresh, start };
}

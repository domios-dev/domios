import { describeError } from "../../../lib/describeError";
import type { useRestartTab } from "../useRestartTab";
import type { useStartNewSession } from "../useStartNewSession";
import type { RecoveryNoticeProps } from "./RecoveryNotice";

type Restart = Omit<ReturnType<typeof useRestartTab>, "restart"> & {
  restart: (options?: { fresh?: boolean }) => Promise<unknown>;
};
type Fresh = ReturnType<typeof useStartNewSession>;

/** A rate-limited restart is a wait, not a failure; the daemon names the seconds left. */
export function restartCooldownSeconds(error: string): number | null {
  const seconds = Number(error.match(/retry_after_secs\D{0,4}(\d+)/)?.[1]);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

export function freshSessionAction(fresh: Fresh) {
  return { label: "Start new session", ariaLabel: "Start new session", loading: fresh.startingNewSession, run: () => { void fresh.onStartNewSession(); } };
}

function restartFailureSummary(verb: "Restart" | "Resume", failure: string, startingFresh: boolean): string {
  const operation = startingFresh ? "starting a new session" : verb === "Resume" ? "resuming this session" : "restarting the agent";
  const described = describeError(failure, { operation });
  return described.cause || described.title;
}

/** The head of a card whose fix is restarting the same session: ready, in progress, or failed. Nothing is resent. */
export function restartRecovery(verb: "Restart" | "Resume", ready: { title: string; detail?: string | null; details?: string | null },
  restart: Restart, fresh: Fresh): Pick<RecoveryNoticeProps, "title" | "detail" | "details" | "primary" | "secondary" | "busy"> {
  const failure = fresh.actionError ?? restart.error;
  const cooling = restart.retryInSeconds ?? null;
  const running = restart.restarting || cooling !== null;
  return {
    title: cooling !== null ? `Retry in ${cooling} s` : running ? verb === "Resume" ? "Resuming the session…" : "Restarting the agent…"
      : fresh.actionError ? "A new session didn't start" : restart.error ? `${verb} didn't work` : ready.title,
    detail: cooling !== null ? "The tab just restarted. Nothing was resent."
      : failure && !running ? restartFailureSummary(verb, failure, Boolean(fresh.actionError)) : ready.detail,
    details: [failure, ready.details].filter(Boolean).join("\n\n"),
    busy: running || fresh.startingNewSession,
    primary: { label: failure ? "Try again" : verb, ariaLabel: verb === "Restart" ? "Restart the agent" : "Resume this session", loading: running, run: () => { void restart.restart(); } },
    secondary: freshSessionAction(fresh),
  };
}

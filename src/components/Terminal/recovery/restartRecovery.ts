import type { useRestartTab } from "../useRestartTab";
import type { useStartNewSession } from "../useStartNewSession";
import type { RecoveryNoticeProps } from "./RecoveryNotice";

type Restart = ReturnType<typeof useRestartTab>;
type Fresh = ReturnType<typeof useStartNewSession>;

export function freshSessionAction(fresh: Fresh) {
  return { label: "Start new session", ariaLabel: "Start new session", loading: fresh.startingNewSession, run: () => { void fresh.onStartNewSession(); } };
}

/** The head of a card whose fix is restarting the same session: ready, in progress, or failed. Nothing is resent. */
export function restartRecovery(verb: "Restart" | "Resume", ready: { title: string; detail?: string | null; details?: string | null },
  restart: Restart, fresh: Fresh): Pick<RecoveryNoticeProps, "title" | "detail" | "details" | "primary" | "secondary" | "busy"> {
  const failure = fresh.actionError ?? restart.error;
  const running = restart.restarting;
  return {
    title: running ? verb === "Resume" ? "Resuming the session…" : "Restarting the agent…"
      : fresh.actionError ? "A new session didn't start" : restart.error ? `${verb} didn't work` : ready.title,
    detail: failure && !running ? failure.split("\n")[0] : ready.detail,
    details: [failure, ready.details].filter(Boolean).join("\n\n"),
    busy: running || fresh.startingNewSession,
    primary: { label: failure ? "Try again" : verb, ariaLabel: verb === "Restart" ? "Restart the agent" : "Resume this session", loading: running, run: () => { void restart.restart(); } },
    secondary: freshSessionAction(fresh),
  };
}

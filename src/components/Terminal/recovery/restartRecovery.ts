import { describeError, isRestartConversationMissing } from "../../../lib/describeError";
import type { useRestartTab } from "../useRestartTab";
import type { useStartNewSession } from "../useStartNewSession";
import type { RecoveryNoticeProps } from "./RecoveryNotice";
import { t } from "../../../i18n";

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
  return { label: t("Start new session"), ariaLabel: t("Start new session"), loading: fresh.startingNewSession, run: () => { void fresh.onStartNewSession(); } };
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
  const missingConversation = failure && isRestartConversationMissing(failure) ? describeError(failure) : null;
  const cooling = restart.retryInSeconds ?? null;
  const running = restart.restarting || cooling !== null;
  return {
    title: cooling !== null ? t("Retry in {seconds} s", { seconds: cooling }) : running ? verb === "Resume" ? t("Resuming the session…") : t("Restarting the agent…")
      : missingConversation ? missingConversation.title : fresh.actionError ? t("A new session didn't start") : restart.error ? (verb === "Resume" ? t("Resume didn't work") : t("Restart didn't work")) : ready.title,
    detail: cooling !== null ? t("The tab just restarted. Nothing was resent.")
      : failure && !running ? restartFailureSummary(verb, failure, Boolean(fresh.actionError)) : ready.detail,
    details: [failure, ready.details].filter(Boolean)
      .map(detail => isRestartConversationMissing(detail) ? describeError(detail).raw : detail).join("\n\n"),
    busy: running || fresh.startingNewSession,
    primary: missingConversation ? undefined : { label: failure ? t("Try again") : t(verb), ariaLabel: verb === "Restart" ? t("Restart the agent") : t("Resume this session"), loading: running, run: () => { void restart.restart(); } },
    secondary: freshSessionAction(fresh),
  };
}

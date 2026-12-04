import { useRestartTab } from "../useRestartTab";
import { useStartNewSession } from "../useStartNewSession";
import { RecoveryNotice } from "./RecoveryNotice";
import { restartRecovery } from "./restartRecovery";

/** A sleeping or cached tab whose session would not come back. */
export function SessionResumeRecovery({ tabId, reason, readOnly }: { tabId: string; reason: string | null; readOnly: boolean }) {
  const restart = useRestartTab(tabId);
  const fresh = useStartNewSession(tabId);
  const view = restartRecovery("Resume", { title: "This session didn't resume", detail: "The tab was asleep and its runtime closed.", details: reason }, restart, fresh);
  return <RecoveryNotice cause="runtime" severity="red" rank={5} testId="session-resume-recovery" {...view}
    primary={readOnly ? undefined : view.primary} secondary={readOnly ? undefined : view.secondary} />;
}

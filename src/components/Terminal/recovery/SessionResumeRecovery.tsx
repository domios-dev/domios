import { useContext, useSyncExternalStore } from "react";
import { describeNeighborWakeRefusal, findMissingFolderFailure } from "../../../lib/describeError";
import { activeBootFailureReason, tabSessionBound } from "../../../lib/tabFailure";
import type { Tab, Workspace } from "../../../lib/types";
import { MuxStateStoreContext } from "../../../store/multiplexer/context";
import { openNeighborPage } from "../../Neighbors/neighborFocus";
import { FolderRecoveryNotice } from "../TabFailureNotice";
import { useRestartTab } from "../useRestartTab";
import { useStartNewSession } from "../useStartNewSession";
import { RecoveryNotice } from "./RecoveryNotice";
import { restartRecovery } from "./restartRecovery";
import { t } from "../../../i18n";

const NOOP_SUBSCRIBE = () => () => {};

/** A sleeping or cached tab whose session would not come back. */
export function SessionResumeRecovery({ tabId, reason, readOnly, tab: providedTab, workspaceId }: {
  tabId: string;
  reason: string | null;
  readOnly: boolean;
  tab?: Tab | null;
  workspaceId?: string | null;
}) {
  const store = useContext(MuxStateStoreContext);
  const storeTab = useSyncExternalStore(
    store?.subscribe ?? NOOP_SUBSCRIBE,
    () => store?.getState().tabs[tabId],
    () => undefined,
  );
  const tab = providedTab ?? storeTab;
  const resolvedWorkspaceId = workspaceId ?? tab?.workspace_id ?? null;
  const workspace: Workspace | undefined = useSyncExternalStore(
    store?.subscribe ?? NOOP_SUBSCRIBE,
    () => (resolvedWorkspaceId ? store?.getState().workspaces.find(candidate => candidate.id === resolvedWorkspaceId) : undefined),
    () => undefined,
  );
  const restart = useRestartTab(tabId);
  const fresh = useStartNewSession(tabId);
  const missingFolder = findMissingFolderFailure(
    [restart.error, fresh.actionError, reason, activeBootFailureReason(tab)],
    tab?.cwd ?? workspace?.cwd,
  );
  if (missingFolder) {
    const targetTab = tab ?? ({ id: tabId, title: "", tab_type: "Terminal", cwd: missingFolder.path, pty_id: null } as Tab);
    const startFresh = Boolean(tab?.backing?.kind === "chat_backend" && tab.agent_runtime_state && !tabSessionBound(tab));
    const tryAgain = {
      label: t("Try again"),
      ariaLabel: t("Try again"),
      loading: restart.restarting || restart.retryInSeconds !== null,
      run: () => { void restart.restart(startFresh ? { fresh: true } : undefined); },
    };
    const combinedDetail = [restart.error, fresh.actionError, reason, activeBootFailureReason(tab)].filter(Boolean).join("\n\n");
    return <FolderRecoveryNotice tab={targetTab} workspace={workspace} detail={combinedDetail || null}
      missingPath={missingFolder.path} rank={5} readOnly={readOnly} fresh={startFresh} restart={tryAgain} />;
  }
  const neighborDetail = [reason, activeBootFailureReason(tab)].find(item => describeNeighborWakeRefusal(item) !== null);
  const neighborRefusal = neighborDetail ? describeNeighborWakeRefusal(neighborDetail) : null;
  const view = restartRecovery("Resume", {
    title: neighborRefusal?.title ?? t("This session didn't resume"),
    detail: neighborRefusal?.cause ?? t("The tab was asleep and its runtime closed."),
    details: reason,
  }, restart, fresh);
  if (neighborRefusal && tab?.neighbor_authority) {
    const friendship = tab.neighbor_authority.friendship_id;
    return <RecoveryNotice needsAttention={!neighborRefusal.pending && !view.busy} cause="access" severity="yellow" rank={5} testId="session-resume-recovery"
      title={view.busy ? view.title : neighborRefusal.title}
      detail={view.busy ? view.detail : neighborRefusal.cause}
      details={view.details}
      busy={view.busy}
      primary={{ label: neighborRefusal.primaryLabel, ariaLabel: neighborRefusal.primaryAriaLabel, run: () => openNeighborPage(friendship, neighborRefusal.section) }}
      secondary={readOnly || !view.primary ? undefined : { ...view.primary, label: t("Try again"), ariaLabel: t("Try again") }} />;
  }
  return <RecoveryNotice needsAttention={!view.busy} cause="runtime" severity="red" rank={5} testId="session-resume-recovery" {...view}
    primary={readOnly ? undefined : view.primary} secondary={readOnly ? undefined : view.secondary} />;
}

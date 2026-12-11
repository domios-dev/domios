import type { Tab, Workspace } from "../../lib/types";
import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import { tabFailureDescription, type TabFailure } from "../../lib/tabFailure";
import { describeError } from "../../lib/describeError";
import { useMuxSelector } from "../../store/multiplexer/selectorStore";
import { paneStateModel } from "../shared/paneStateModel";
import { RemoteFolderPicker } from "../shared/RemoteFolderPicker";
import { useFolderRecovery } from "../shared/useFolderRecovery";
import { relocateTabFolder } from "./TabLaunchFailure";
import { useTabRecovery } from "./useTabRecovery";
import { RecoveryNotice, type RecoveryAction } from "./recovery/RecoveryNotice";
import { restartRecovery } from "./recovery/restartRecovery";

/** A launched session's recovery. */
export function TabFailureNotice({ tab, failure, detail, workspaceId }: {
  tab: Tab;
  failure: TabFailure;
  detail: string | null;
  workspaceId: string | null;
}) {
  const readOnly = isReadOnlyTab(tab);
  const { restart, fresh } = useTabRecovery(tab.id, readOnly ? null : failure.recovery);
  const workspace = useMuxSelector(state => state.workspaces.find(candidate => candidate.id === workspaceId));
  const description = tabFailureDescription(failure, detail);
  const view = restartRecovery("Restart", {
    title: (description?.cause.split(". ")[0] ?? describeError(detail, { operation: "resuming this session" }).title).replace(/\.$/, ""),
    detail: "Your conversation is saved.", details: detail,
  }, restart, fresh);
  const actions: { primary?: RecoveryAction; secondary?: RecoveryAction } = readOnly || !failure.recovery ? {}
    : failure.recovery === "restart" ? { primary: view.primary, secondary: view.secondary } : { primary: view.secondary };
  if (!readOnly && workspace && paneStateModel(detail).actions.includes("choose-folder")) {
    return <FolderRecoveryNotice tab={tab} workspace={workspace} detail={detail} restart={actions.primary} />;
  }
  return <RecoveryNotice cause="runtime" severity="red" rank={2} testId="runtime-chat-notice" {...view}
    primary={actions.primary} secondary={actions.secondary} />;
}

export function FolderRecoveryNotice({ tab, workspace, detail, restart }: {
  tab: Tab;
  workspace: Workspace;
  detail: string | null;
  restart?: RecoveryAction;
}) {
  const recovery = useFolderRecovery(workspace, path => relocateTabFolder(tab.id, path));
  return <>
    <RecoveryNotice cause="runtime" severity="red" rank={4} testId="folder-recovery-notice" title="This session's folder is missing"
      detail={recovery.error != null ? "That folder couldn't be used. Choose another." : tab.cwd}
      details={[detail, recovery.error != null ? String(recovery.error) : ""].filter(Boolean).join("\n\n")}
      primary={{ label: "Choose folder", disabled: recovery.busy, run: () => { void recovery.chooseFolder(); } }} secondary={restart} />
    {recovery.remotePicker && <RemoteFolderPicker title={`Choose folder for ${workspace.name}`} onCancel={recovery.cancel} onSelect={path => { void recovery.relocate(path); }} />}
  </>;
}

import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { Tab } from "../../lib/types";
import type { TabActivity } from "../../lib/tabActivity";
import type { ChatErrorIssue } from "./chatErrorNotice";
import { ModelUnavailableCard } from "./ModelUnavailableCard";
import { BindingRepair } from "./recovery/BindingRepair";
import { useRestartTab } from "./useRestartTab";
import { useStartNewSession } from "./useStartNewSession";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { restartRecovery } from "./recovery/restartRecovery";

/** The chat tab's problems that no other surface owns. */
export function ChatTabRecovery({ tabId, tab, activity, restartable, composerError, onDismissError, bindingSessionId, canRepair, heldElsewhere, lastMessage }: {
  tabId: string;
  tab: Tab | null | undefined;
  activity: TabActivity;
  restartable: boolean;
  composerError: ChatErrorIssue | null;
  onDismissError: () => void;
  bindingSessionId: string | null;
  canRepair: boolean;
  heldElsewhere: number;
  lastMessage?: NormalizedChatMessage;
}) {
  const refusedModel = lastMessage?.systemSubtype === "model_unavailable" ? lastMessage : null;
  const model = (refusedModel?.toolInput as { model?: unknown } | undefined)?.model;
  return <>
    {restartable && activity.failure?.recovery === "restart" && <StripFailureRecovery tabId={tabId} label={activity.failure.label} />}
    {canRepair && <BindingRepair tabId={tabId} sessionId={bindingSessionId} />}
    {refusedModel && <ModelUnavailableCard tab={tab ?? undefined} model={typeof model === "string" ? model : undefined} detail={refusedModel.content} />}
    {composerError && <RecoveryNotice key={composerError.raw} cause="composer" severity="grey" testId="chat-composer-error"
      title={composerError.title} detail={composerError.detail} details={composerError.raw} onDismiss={onDismissError} />}
    {heldElsewhere > 0 && <RecoveryNotice cause="held" severity="yellow" testId="chat-unowned-held"
      title={`${heldElsewhere} ${heldElsewhere === 1 ? "message" : "messages"} from another window held for this agent`} />}
  </>;
}

/** The lowest-ranked runtime card: shows only when no more specific surface describes the same failure. */
function StripFailureRecovery({ tabId, label }: { tabId: string; label: string }) {
  const restart = useRestartTab(tabId);
  const fresh = useStartNewSession(tabId);
  return <RecoveryNotice cause="runtime" severity="red" testId="agent-restart-recovery"
    {...restartRecovery("Restart", { title: label, detail: "Your conversation is saved." }, restart, fresh)} />;
}

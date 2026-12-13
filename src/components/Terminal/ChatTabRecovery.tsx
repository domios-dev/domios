import { memo, useState } from "react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { Tab } from "../../lib/types";
import type { TabActivity } from "../../lib/tabActivity";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import { Button } from "../shared/Button";
import type { ChatErrorIssue } from "./chatErrorNotice";
import { ModelUnavailableCard } from "./ModelUnavailableCard";
import { BindingRepair } from "./recovery/BindingRepair";
import { useRestartTab } from "./useRestartTab";
import { useStartNewSession } from "./useStartNewSession";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { redactSecrets } from "./recovery/recoveryQueue";
import { restartRecovery } from "./recovery/restartRecovery";
import { LostTurnRecovery } from "./recovery/LostTurnRecovery";
import { useRuntimeLogin } from "./useRuntimeLogin";

type AccountRecheck = { providerId: string; state: AgentRuntimeState };

/** The chat tab's problems that no other surface owns. */
export const ChatTabRecovery = memo(function ChatTabRecovery({ tabId, tab, activity, restartable, composerError, onDismissError, accountRecheck, bindingSessionId, canRepair, heldElsewhere, messages, providerName, onResend }: {
  tabId: string;
  tab: Tab | null | undefined;
  activity: TabActivity;
  restartable: boolean;
  composerError: ChatErrorIssue | null;
  onDismissError: () => void;
  accountRecheck?: AccountRecheck;
  bindingSessionId: string | null;
  canRepair: boolean;
  heldElsewhere: number;
  messages: readonly NormalizedChatMessage[];
  providerName: string;
  onResend?: (text: string) => void;
}) {
  const lastMessage: NormalizedChatMessage | undefined = messages[messages.length - 1];
  const refusedModel = lastMessage?.systemSubtype === "model_unavailable" ? lastMessage : null;
  const model = (refusedModel?.toolInput as { model?: unknown } | undefined)?.model;
  const rawTrimmed = composerError?.raw.trim() ?? "";
  const redactedRaw = rawTrimmed ? redactSecrets(rawTrimmed) : "";
  const composerRaw = redactedRaw
    && redactedRaw !== composerError?.title.trim()
    && redactedRaw !== composerError?.detail.trim()
    ? redactedRaw
    : "";
  return <>
    {restartable && activity.failure?.recovery === "restart" && <StripFailureRecovery tabId={tabId} label={activity.failure.label} />}
    <LostTurnRecovery tab={tab} messages={messages} working={activity.kind === "working"} providerName={providerName} onResend={onResend} />
    {canRepair && <BindingRepair tabId={tabId} sessionId={bindingSessionId} />}
    {refusedModel && <ModelUnavailableCard tab={tab ?? undefined} model={typeof model === "string" ? model : undefined} detail={refusedModel.content} />}
    {composerError && <ComposerRecoveryNotice
      key={`${tabId}\0${accountRecheck ? composerError.accountRecheckKey : ""}\0${composerError.raw}`}
      tabId={tabId} issue={composerError} raw={composerRaw} onDismiss={onDismissError} accountRecheck={accountRecheck}
    />}
    {heldElsewhere > 0 && <RecoveryNotice cause="held" severity="yellow" testId="chat-unowned-held"
      title={`${heldElsewhere} ${heldElsewhere === 1 ? "message" : "messages"} from another window held for this agent`} />}
  </>;
});

function ComposerRecoveryNotice({ tabId, issue, raw, onDismiss, accountRecheck }: {
  tabId: string;
  issue: ChatErrorIssue;
  raw: string;
  onDismiss: () => void;
  accountRecheck?: AccountRecheck;
}) {
  const { busy, error, operate } = useRuntimeLogin(tabId, accountRecheck?.providerId, accountRecheck?.state,
    reply => { if (reply.outcome === "completed") onDismiss(); });
  return <RecoveryNotice
    cause="composer"
    severity="grey"
    testId="chat-composer-error"
    title={accountRecheck ? "Account access needs a recheck" : issue.title}
    detail={error ?? issue.detail}
    details={issue.raw}
    primary={accountRecheck ? {
      label: "Recheck access",
      run: () => { void operate({ action: "recheck_send_access" }); },
      loading: busy,
      disabled: busy,
    } : undefined}
    busy={busy}
    bodyLabel={raw ? "Details" : undefined}
    body={raw ? <ComposerErrorDetails raw={raw} /> : undefined}
    onDismiss={onDismiss}
  />;
}

function ComposerErrorDetails({ raw }: { raw: string }) {
  const [copyState, setCopyState] = useState("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(raw); setCopyState("Copied"); }
    catch { setCopyState("Copy was unavailable. Select the details and copy them manually."); }
  };
  return (
    <div className="ct-recovery__details">
      <pre tabIndex={0} className="ct-recovery__raw">{raw}</pre>
      <div className="ct-recovery__details-foot">
        <Button size="compact" variant="ghost" onClick={() => { void copy(); }}>Copy</Button>
        {copyState && <p role="status" className="ct-recovery__copy-status">{copyState}</p>}
      </div>
    </div>
  );
}

/** The lowest-ranked runtime card: shows only when no more specific surface describes the same failure. */
function StripFailureRecovery({ tabId, label }: { tabId: string; label: string }) {
  const restart = useRestartTab(tabId);
  const fresh = useStartNewSession(tabId);
  return <RecoveryNotice cause="runtime" severity="red" testId="agent-restart-recovery"
    {...restartRecovery("Restart", { title: label, detail: "Your conversation is saved." }, restart, fresh)} />;
}

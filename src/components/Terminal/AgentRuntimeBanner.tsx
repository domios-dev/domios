import { useRef, useState } from "react";
import { runtimeStatusPresentation, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { describeRuntimeConnectionError, isMissingRuntimeConversation, isSessionStoreUnavailable } from "../../lib/describeError";
import { parseProviderNotInstalled } from "../../lib/providerNotInstalled";
import { ProviderNotInstalledNotice } from "./ProviderNotInstalledNotice";
import { runtimeSignInRequired } from "./RuntimeLoginActions";
import { useStartNewSession } from "./useStartNewSession";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { freshSessionAction } from "./recovery/restartRecovery";

export function AgentRuntimeBanner({ state, onRetry, tabId, startupOwned = false }: {
  tabId?: string;
  state: AgentRuntimeState | null;
  onRetry: () => void | Promise<void>;
  startupOwned?: boolean;
}) {
  const fresh = useStartNewSession(tabId ?? "");
  const [retrying, setRetrying] = useState(false);
  const presentation = runtimeStatusPresentation(state, startupOwned);
  const actionable = presentation?.severity === "action_needed" && !runtimeSignInRequired(state) ? presentation : null;
  const previous = useRef(actionable);
  const view = retrying ? previous.current : actionable;
  if (!view) return null;
  const retry = async () => {
    previous.current = view;
    setRetrying(true);
    try { await Promise.resolve(onRetry()); }
    finally { setRetrying(false); }
  };
  const notInstalled = parseProviderNotInstalled(view.details ?? view.reason);
  if (notInstalled) {
    return <ProviderNotInstalledNotice key={tabId} tabId={tabId} info={notInstalled} rawReason={view.details ?? view.reason} inline onRetry={retry} />;
  }
  const missing = Boolean(tabId && isMissingRuntimeConversation(view.details) && !isSessionStoreUnavailable(view.details));
  const sentence = missing ? "This conversation is no longer available"
    : view.label === "Agent runtime unavailable" ? describeRuntimeConnectionError(view.details).title : view.reason;

  return <RecoveryNotice cause="runtime" severity="red" rank={1} testId="runtime-chat-notice" busy={retrying || fresh.startingNewSession}
    title={retrying ? "Reconnecting to the agent…" : sentence.replace(/\.$/, "")}
    detail={fresh.actionError ? "A new session didn't start. Try again." : null}
    details={fresh.actionError ?? view.details ?? view.reason}
    primary={missing ? freshSessionAction(fresh) : { label: "Try again", loading: retrying, run: () => { void retry().catch(() => {}); } }}
    secondary={missing || !tabId ? undefined : freshSessionAction(fresh)} />;
}

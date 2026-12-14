import { useRef, useState } from "react";
import { effectiveRestoreState, formatStoreMismatchDetails, runtimeAuthBlockedAfterSignIn, runtimeStatusPresentation, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { describeRuntimeConnectionError, isMissingRuntimeConversation } from "../../lib/describeError";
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
  const restore = effectiveRestoreState(state);
  const accessBlocked = runtimeAuthBlockedAfterSignIn(state);
  const presentation = runtimeStatusPresentation(state, startupOwned);
  const actionable = presentation?.severity === "action_needed"
    && !runtimeSignInRequired(state)
    && !accessBlocked
    ? presentation
    : null;
  const previous = useRef(actionable);
  const view = retrying ? previous.current : actionable;

  const retry = async () => {
    previous.current = view;
    setRetrying(true);
    try { await Promise.resolve(onRetry()); }
    finally { setRetrying(false); }
  };

  if (restore) {
    if (restore.kind === "recovering") return null;
    if (restore.kind === "store_mismatch") {
      const title = restore.missingModel
        ? `Model ${restore.missingModel} unavailable in current store`
        : "Session store unavailable";
      return (
        <RecoveryNotice
          cause="runtime"
          severity="red"
          rank={4}
          testId="runtime-chat-notice"
          busy={retrying || fresh.startingNewSession}
          title={retrying ? "Retrying session restore…" : title}
          detail={fresh.actionError ? "A new session didn't start. Try again." : null}
          details={[fresh.actionError, formatStoreMismatchDetails(restore)].filter(Boolean).join("\n\n")}
          primary={{ label: "Retry", ariaLabel: "Retry session restore", loading: retrying, run: () => { void retry().catch(() => {}); } }}
          secondary={tabId ? freshSessionAction(fresh) : undefined}
        />
      );
    }
    if (restore.kind === "budget_exhausted") {
      if (accessBlocked) return null;
      return (
        <RecoveryNotice
          cause="runtime"
          severity="red"
          rank={4}
          testId="runtime-chat-notice"
          busy={retrying || fresh.startingNewSession}
          title={retrying ? "Retrying session restore…" : "Session recovery failed"}
          detail={fresh.actionError ? "A new session didn't start. Try again." : "Your chat is not lost. Retry to open it again."}
          details={[fresh.actionError, `Recovery stopped after ${restore.attempts} of ${restore.limit} attempts.`, restore.reason].filter(Boolean).join("\n\n")}
          primary={{ label: "Retry", ariaLabel: "Retry session restore", loading: retrying, run: () => { void retry().catch(() => {}); } }}
          secondary={tabId ? freshSessionAction(fresh) : undefined}
        />
      );
    }
    return (
      <RecoveryNotice
        cause="runtime"
        severity="red"
        rank={4}
        testId="runtime-chat-notice"
        busy={fresh.startingNewSession}
        title="This conversation is no longer available"
        detail={fresh.actionError ? "A new session didn't start. Try again." : null}
        details={[fresh.actionError, restore.reason].filter(Boolean).join("\n\n")}
        primary={tabId ? freshSessionAction(fresh) : undefined}
      />
    );
  }

  if (!view) return null;
  const notInstalled = parseProviderNotInstalled(view.details ?? view.reason);
  if (notInstalled) {
    return <ProviderNotInstalledNotice key={tabId} tabId={tabId} info={notInstalled} rawReason={view.details ?? view.reason} inline onRetry={retry} />;
  }
  const missing = Boolean(tabId && isMissingRuntimeConversation(view.details));
  const sentence = missing ? "This conversation is no longer available"
    : view.label === "Agent runtime unavailable" ? describeRuntimeConnectionError(view.details).title : view.reason;

  return <RecoveryNotice cause="runtime" severity="red" rank={1} testId="runtime-chat-notice" busy={retrying || fresh.startingNewSession}
    title={retrying ? "Reconnecting to the agent…" : sentence.replace(/\.$/, "")}
    detail={fresh.actionError ? "A new session didn't start. Try again." : null}
    details={fresh.actionError ?? view.details ?? view.reason}
    primary={missing ? freshSessionAction(fresh) : { label: "Try again", loading: retrying, run: () => { void retry().catch(() => {}); } }}
    secondary={missing || !tabId ? undefined : freshSessionAction(fresh)} />;
}

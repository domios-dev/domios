import { useRef, useState } from "react";
import { effectiveRestoreState, formatStoreMismatchDetails, runtimeAuthBlockedAfterSignIn, runtimeStatusPresentation, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { describeRuntimeConnectionError, isMissingRuntimeConversation } from "../../lib/describeError";
import { parseProviderNotInstalled } from "../../lib/providerNotInstalled";
import { ProviderNotInstalledNotice } from "./ProviderNotInstalledNotice";
import { runtimeSignInRequired } from "./RuntimeLoginActions";
import { useStartNewSession } from "./useStartNewSession";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { freshSessionAction } from "./recovery/restartRecovery";
import { t } from "../../i18n";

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
        ? t("Model {model} unavailable in current store", { model: restore.missingModel })
        : t("Session store unavailable");
      return (
        <RecoveryNotice needsAttention={!retrying && !fresh.startingNewSession}
          cause="runtime"
          severity="red"
          rank={4}
          testId="runtime-chat-notice"
          busy={retrying || fresh.startingNewSession}
          title={retrying ? t("Retrying session restore…") : title}
          detail={fresh.actionError ? t("A new session didn't start. Try again.") : null}
          details={[fresh.actionError, formatStoreMismatchDetails(restore)].filter(Boolean).join("\n\n")}
          primary={{ label: t("Retry"), ariaLabel: t("Retry session restore"), loading: retrying, run: () => { void retry().catch(() => {}); } }}
          secondary={tabId ? freshSessionAction(fresh) : undefined}
        />
      );
    }
    if (restore.kind === "budget_exhausted") {
      if (accessBlocked) return null;
      return (
        <RecoveryNotice needsAttention={!retrying && !fresh.startingNewSession}
          cause="runtime"
          severity="red"
          rank={4}
          testId="runtime-chat-notice"
          busy={retrying || fresh.startingNewSession}
          title={retrying ? t("Retrying session restore…") : t("Session recovery failed")}
          detail={fresh.actionError ? t("A new session didn't start. Try again.") : t("Your chat is not lost. Retry to open it again.")}
          details={[fresh.actionError, t("Recovery stopped after {attempts} of {limit} attempts.", { attempts: restore.attempts, limit: restore.limit }), restore.reason].filter(Boolean).join("\n\n")}
          primary={{ label: t("Retry"), ariaLabel: t("Retry session restore"), loading: retrying, run: () => { void retry().catch(() => {}); } }}
          secondary={tabId ? freshSessionAction(fresh) : undefined}
        />
      );
    }
    return (
      <RecoveryNotice needsAttention={!retrying && !fresh.startingNewSession}
        cause="runtime"
        severity="red"
        rank={4}
        testId="runtime-chat-notice"
        busy={fresh.startingNewSession}
        title={t("This conversation is no longer available")}
        detail={fresh.actionError ? t("A new session didn't start. Try again.") : null}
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
  const sentence = missing ? t("This conversation is no longer available")
    : view.kind === "unavailable" ? describeRuntimeConnectionError(view.details).title : view.reason;

  return <RecoveryNotice needsAttention={!retrying && !fresh.startingNewSession} cause="runtime" severity="red" rank={1} testId="runtime-chat-notice" busy={retrying || fresh.startingNewSession}
    title={retrying ? t("Reconnecting to the agent…") : sentence.replace(/\.$/, "")}
    detail={fresh.actionError ? t("A new session didn't start. Try again.") : null}
    details={fresh.actionError ?? view.details ?? view.reason}
    primary={missing ? freshSessionAction(fresh) : { label: t("Try again"), loading: retrying, run: () => { void retry().catch(() => {}); } }}
    secondary={missing || !tabId ? undefined : freshSessionAction(fresh)} />;
}

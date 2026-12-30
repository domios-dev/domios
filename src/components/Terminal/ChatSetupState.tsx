import { memo, useCallback } from "react";
import { RestoreStatePanel } from "./RestoreStatePanel";
import { restoreStageView, transcriptLoadingStageView, type RestoreStageView } from "../../lib/restoreStageView";
import { DeferredPresence } from "../shared/DeferredPresence";
import type { Tab, Workspace } from "../../lib/types";
import type { ChatBodyView } from "./chatBodyVisibility";
import type { ChatUnavailableReason } from "./chatSessionAuthority";
import type { LockedView } from "../billing/freeLimitModel";
import { LockedOverlay } from "../billing/LockBadge";
import { openLockedPlans } from "../billing/freeLimitGate";
import { useTabRecovery } from "./useTabRecovery";
import { describeError, describeRuntimeConnectionError, findMissingFolderFailure, isMissingRuntimeConversation, MISSING_CONVERSATION_TITLE } from "../../lib/describeError";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { freshSessionAction, restartRecovery } from "./recovery/restartRecovery";
import { FolderRecoveryNotice } from "./TabFailureNotice";
import { parseProviderNotInstalled } from "../../lib/providerNotInstalled";
import { ProviderNotInstalledNotice } from "./ProviderNotInstalledNotice";
import { paneStateModel } from "../shared/paneStateModel";
import { effectiveRestoreState, formatStoreMismatchDetails, runtimeSessionUnavailable } from "../../lib/agentRuntimeState";
import { activeBootFailureReason, tabFailure, tabLaunched } from "../../lib/tabFailure";
import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { chatLaunchFailureDescription } from "./chatSetupModel";
import { LaunchProviderQuestion } from "./LaunchProviderQuestion";
import { openNeighborPage } from "../Neighbors/neighborFocus";
import { t, tp, msg } from "../../i18n";
import { ModelUnavailableCard } from "./ModelUnavailableCard";
import {
  PtyStartupTimeoutCard,
  PtyStartupWaitingCard,
  type PtyChatActions,
} from "./PtyPromptCard";
import { usePtyStartupPromptState } from "../../lib/ptyStartupPromptStore";
import { usePtyPromptScreenSnapshot } from "./usePtyStartupPrompt";

export { chatSetupView } from "./chatSetupModel";

const UNAVAILABLE_COPY: Record<ChatUnavailableReason, string> = {
  no_transcript_source: msg("This agent has no readable chat transcript for the current session."),
  authority_mismatch: msg("The chat transcript does not belong to this tab's current session."),
  no_source: msg("This agent has no readable chat transcript for the current session."),
  missing: msg("This conversation is no longer available"),
  unreadable: msg("Earlier messages in this tab aren't available."),
  provider_removed: msg("Plugin removed"),
};

interface ChatSetupStateProps {
  visible?: boolean;
  frozenRestore?: RestoreStageView;
  waitingMessages?: number;
  workspace?: Workspace;
  tab: Tab | null | undefined;
  view: ChatBodyView;
  providerName: string;
  providerIconSvg?: string | null;
  providerIconColor?: string | null;
  providerIconHint?: string | null;
  onEscape?: () => void;
  onRetry?: () => void;
  onOpenTerminal?: () => void;
  ptyActions?: PtyChatActions;
  binaryName?: string | null;
  lock?: LockedView;
  /** Kept rows share the log with this state, so a launch failure takes a row instead of the whole body. */
  inLog?: boolean;
}

export const ChatSetupState = memo(function ChatSetupState({
  visible = true,
  frozenRestore,
  waitingMessages = 0,
  workspace,
  tab,
  view,
  providerName,
  onEscape,
  onRetry,
  onOpenTerminal,
  ptyActions,
  binaryName,
  lock,
  inLog = false,
}: ChatSetupStateProps) {
  const descriptor = useAgentDescriptor(tab?.agent_type);
  const runtimeDeclared = descriptor ? Boolean(descriptor.agent_runtime) : undefined;
  const legacyChat = tab?.backing?.kind === "chat_backend" && (runtimeDeclared === false || (runtimeDeclared === undefined && !tab.agent_runtime_state));
  const ptyPrompt = usePtyStartupPromptState(tab?.id);
  const terminalPrompt = view.kind === "terminal_prompt";
  const needsPtyScreen = Boolean(
    visible && tab && (terminalPrompt || ptyPrompt.phase === "startup_waiting" || ptyPrompt.phase === "startup_timeout"),
  );
  const ptyScreen = usePtyPromptScreenSnapshot(
    tab?.id,
    needsPtyScreen,
    `${ptyPrompt.phase}:${ptyPrompt.lastScreenRevision}`,
  );
  const { restart: recovery, fresh } = useTabRecovery(tab?.id,
    view.kind === "launch_failed" && !isReadOnlyTab(tab) ? tabFailure({
      bootStage: tab?.boot_stage, runtime: tab?.agent_runtime_state, launched: tabLaunched(tab), chatBacked: tab?.backing?.kind === "chat_backend", runtimeDeclared,
    }).recovery : null);
  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    onEscape?.();
  }, [onEscape]);

  if (view.kind === "locked") {
    return lock ? <LockedOverlay view={lock} onActivate={() => openLockedPlans(lock)} /> : null;
  }
  const restore = effectiveRestoreState(tab?.agent_runtime_state);
  if (restore?.kind === "recovering") return null;
  if (restore?.kind === "store_mismatch" && !legacyChat) {
    const title = restore.missingModel
      ? t("Model {missingModel} unavailable in current store", { missingModel: restore.missingModel })
      : t("Session store unavailable");
    const readOnly = isReadOnlyTab(tab);
    return (
      <RecoveryNotice needsAttention={!recovery.restarting && !fresh.startingNewSession}
        cause="runtime"
        severity="red"
        rank={4}
        testId="chat-launch-failed"
        busy={recovery.restarting || fresh.startingNewSession}
        title={recovery.restarting ? t("Retrying session restore…") : title}
        detail={fresh.actionError ? t("A new session didn't start. Try again.") : recovery.error ? t("Retry didn't work") : null}
        details={[fresh.actionError, recovery.error, formatStoreMismatchDetails(restore)].filter(Boolean).join("\n\n")}
        primary={readOnly ? undefined : { label: t("Retry"), ariaLabel: t("Retry session restore"), loading: recovery.restarting, run: () => { void recovery.restart(); } }}
        secondary={readOnly ? undefined : freshSessionAction(fresh)}
      />
    );
  }
  if (restore?.kind === "budget_exhausted" && !legacyChat) {
    const readOnly = isReadOnlyTab(tab);
    return (
      <RecoveryNotice needsAttention={!recovery.restarting && !fresh.startingNewSession}
        cause="runtime"
        severity="red"
        rank={4}
        testId="chat-launch-failed"
        busy={recovery.restarting || fresh.startingNewSession}
        title={recovery.restarting ? t("Retrying session restore…") : t("Session recovery failed")}
        detail={fresh.actionError ? t("A new session didn't start. Try again.") : recovery.error ? t("Retry didn't work") : null}
        details={[fresh.actionError, recovery.error, `Recovery stopped after ${restore.attempts} of ${restore.limit} attempts.`, restore.reason].filter(Boolean).join("\n\n")}
        primary={readOnly ? undefined : { label: t("Retry"), ariaLabel: t("Retry session restore"), loading: recovery.restarting, run: () => { void recovery.restart(); } }}
        secondary={readOnly ? undefined : freshSessionAction(fresh)}
      />
    );
  }
  if (view.kind === "exited") {
    const unavailable = isReadOnlyTab(tab) || legacyChat;
    const exited = restartRecovery("Restart", { title: t("The agent exited"), detail: unavailable ? t("Same-session recovery is unavailable for this chat backend.") : t("Restart to continue this session.") }, recovery, fresh);
    return <RecoveryNotice needsAttention={!exited.busy} cause="runtime" severity="red" rank={3} testId="chat-agent-exited" {...exited}
      primary={unavailable ? undefined : exited.primary} secondary={unavailable ? undefined : exited.secondary} />;
  }
  if (tab && visible && !terminalPrompt && ptyPrompt.phase === "startup_timeout" && tab.boot_stage !== "spawn_failed") {
    const openTerminal = ptyActions?.onOpenTerminalView ?? onOpenTerminal;
    const elapsedMs = ptyPrompt.timedOutAtMs != null && ptyPrompt.launchStartedAtMs != null
      ? Math.max(0, ptyPrompt.timedOutAtMs - ptyPrompt.launchStartedAtMs)
      : 90_000;
    return <PtyStartupTimeoutCard
      tab={tab}
      providerName={providerName}
      binaryName={binaryName}
      screen={ptyScreen}
      elapsedMs={elapsedMs}
      onOpenTerminal={tab.backing?.kind === "chat_backend" ? undefined : openTerminal}
      onRetry={isReadOnlyTab(tab) ? undefined : ptyActions?.onRetryAgent}
      onUseAnotherProvider={isReadOnlyTab(tab) ? undefined : ptyActions?.onUseAnotherProvider}
    />;
  }
  if (tab && visible && (terminalPrompt || ptyPrompt.phase === "startup_waiting") && tab.boot_stage !== "spawn_failed") {
    const openTerminal = ptyActions?.onOpenTerminalView ?? onOpenTerminal;
    return (
      <div className={inLog ? "my-3" : "absolute inset-0 z-20 flex items-center justify-center overflow-auto bg-[var(--ct-bg)] px-4"}>
        <PtyStartupWaitingCard
          key={`${tab.pty_id}:${tab.session_binding_nonce}:${JSON.stringify(tab.pending_prompt ?? null)}`}
          tab={tab}
          providerName={providerName}
          prompt={tab.pending_prompt ?? null}
          knownPrompt={terminalPrompt ? Boolean(tab.pending_prompt?.options.length && !tab.pending_prompt.multi_select) : ptyPrompt.knownPrompt}
          screen={ptyScreen}
          readOnly={isReadOnlyTab(tab)}
          onOpenTerminal={tab.backing?.kind === "chat_backend" ? undefined : openTerminal}
        />
      </div>
    );
  }
  if (view.kind === "terminal_prompt") {
    return visible ? <section role="status" className="mx-auto my-2 flex w-full max-w-2xl items-center justify-between gap-4 p-3">
      <p>The agent is waiting for input in the terminal.</p>
      {onOpenTerminal && <button type="button" data-terminal-fallback-toggle="true" onClick={onOpenTerminal}>Open terminal</button>}
    </section> : null;
  }
  if (tab?.boot_stage === "awaiting_owner_prompt" && tab.pending_prompt_kind === "provider" && tab.pending_prompt) {
    return visible ? <LaunchProviderQuestion key={JSON.stringify(tab.pending_prompt)} tabId={tab.id}
      prompt={tab.pending_prompt} readOnly={isReadOnlyTab(tab)} onOpenTerminal={onOpenTerminal} /> : null;
  }
  if (tab?.agent_runtime_state?.failureCode === "model_unavailable") {
    return <ModelUnavailableCard tab={tab}
      model={tab.agent_requested_model ?? tab.agent_provider_resolved_model ?? undefined}
      detail={tab.agent_runtime_state.reason} />;
  }
  const accessReason = [
    tab?.boot_stage === "spawn_failed" ? activeBootFailureReason(tab) : null,
    view.kind === "attach_failed" || view.kind === "launch_failed" ? view.reason : null,
  ].find(reason => reason?.startsWith("neighbor_restore_grant_required:"));
  const runtimeAccessRequired = tab?.agent_runtime_state?.state === "degraded"
    && tab.agent_runtime_state.accessFailure === "neighbor_restore_grant_required";
  if (tab?.neighbor_authority && (accessReason || runtimeAccessRequired)) {
    const friendship = tab.neighbor_authority.friendship_id;
    return <RecoveryNotice needsAttention cause="access" severity="yellow" testId="chat-neighbor-access-required"
      title={t("Review this concierge's access to continue")} detail={t("Domios can't confirm what it's allowed to do.")}
      details={accessReason ?? tab.agent_runtime_state?.reason}
      primary={{ label: t("Review access"), ariaLabel: t("Review concierge access"), run: () => openNeighborPage(friendship, "permissions") }} />;
  }
  const startUnbound = tab?.agent_runtime_state?.state === "degraded"
    && tab.agent_runtime_state.failureCode === "runtime_start_unbound";
  // The attach can report a missing conversation before the runtime state names it; both are the same one notice.
  const attachConversationMissing = view.kind === "attach_failed" && isMissingRuntimeConversation(view.reason);
  if (!legacyChat && (runtimeSessionUnavailable(tab?.agent_runtime_state) || startUnbound || attachConversationMissing)) {
    const detail = (attachConversationMissing ? view.reason : restore?.kind === "gone" ? restore.reason : tab?.agent_runtime_state?.reason) ?? "";
    const conversationMissing = attachConversationMissing || restore?.kind === "gone" || tab?.agent_runtime_state?.failureCode === "thread_not_found";
    const title = startUnbound ? t("The agent could not start a session") : conversationMissing ? t(MISSING_CONVERSATION_TITLE) : t("The agent no longer has this session");
    // A failed start is the same problem, so it folds into this card: pressing the action again is the retry.
    return <RecoveryNotice needsAttention={!fresh.startingNewSession} cause="runtime" severity="red" rank={4} testId="chat-launch-failed" busy={fresh.startingNewSession}
      title={title.replace(/\.$/, "")} detail={fresh.actionError ? t("A new session didn't start. Try again.") : null}
      details={[fresh.actionError, detail].filter(Boolean).join("\n\n")}
      primary={isReadOnlyTab(tab) ? undefined : freshSessionAction(fresh)} />;
  }
  if (view.kind === "attach_failed") {
    const missingFolder = findMissingFolderFailure(
      [recovery.error, fresh.actionError, view.reason, activeBootFailureReason(tab), tab?.agent_runtime_state?.reason],
      tab?.cwd ?? workspace?.cwd,
    );
    if (tab && missingFolder) {
      const failureKind = tabFailure({
        bootStage: tab.boot_stage, runtime: tab.agent_runtime_state, launched: tabLaunched(tab),
        chatBacked: tab.backing?.kind === "chat_backend", runtimeDeclared,
      }).recovery;
      const startFresh = failureKind === "start_new_session";
      const tryAgain = {
        label: t("Try again"),
        ariaLabel: t("Try again"),
        loading: recovery.restarting || recovery.retryInSeconds !== null,
        run: () => {
          void recovery.restart(startFresh ? { fresh: true } : undefined).then((ok) => {
            if (ok) onRetry?.();
          });
        },
      };
      const combinedDetail = [recovery.error, fresh.actionError, activeBootFailureReason(tab), view.reason].filter(Boolean).join("\n\n");
      return <FolderRecoveryNotice tab={tab} workspace={workspace} detail={combinedDetail || null}
        missingPath={missingFolder.path} rank={5} readOnly={isReadOnlyTab(tab)} fresh={startFresh}
        onAfterRelocate={onRetry} restart={tryAgain} />;
    }
    const failure = describeRuntimeConnectionError(view.reason);
    return <RecoveryNotice needsAttention cause="runtime" severity="red" testId="chat-recovery-error" title={t("Chat didn't connect")} detail={failure.title}
      details={failure.raw} primary={onRetry ? { label: t("Try again"), testId: "chat-retry", run: onRetry } : undefined} />;
  }
  if (view.kind === "launch_failed") {
    const waiting = waitingMessages > 0 ? tp("{count} message is waiting for this tab to start.", "{count} messages are waiting for this tab to start.", waitingMessages) : null;
    const notInstalled = parseProviderNotInstalled(view.reason);
    if (notInstalled) return <ProviderNotInstalledNotice key={tab?.id} tabId={tab?.id} info={notInstalled} rawReason={view.reason ?? ""} inline
      onRetry={isReadOnlyTab(tab) || legacyChat ? undefined : () => { void recovery.restart(); }} />;
    const description = chatLaunchFailureDescription(tab, view.reason) ?? describeError(view.reason, { operation: "starting this tab", cwd: tab?.cwd });
    const awaitsTerminal = description.actions.includes("open-terminal");
    const launch = restartRecovery("Restart", { title: description.title.replace(/\.$/, ""), detail: awaitsTerminal ? (description.cause || waiting) : (waiting ?? description.cause), details: view.reason }, recovery, fresh);
    const kind = isReadOnlyTab(tab) ? null : tabFailure({ bootStage: tab?.boot_stage, runtime: tab?.agent_runtime_state, launched: tabLaunched(tab), chatBacked: tab?.backing?.kind === "chat_backend", runtimeDeclared }).recovery;
    const recoveryAction = kind === "restart" ? launch.primary : kind === "start_new_session" ? launch.secondary : undefined;
    const missingFolder = findMissingFolderFailure(
      [recovery.error, fresh.actionError, view.reason, activeBootFailureReason(tab), tab?.agent_runtime_state?.reason],
      tab?.cwd ?? workspace?.cwd,
    ) ?? (paneStateModel(view.reason).actions.includes("choose-folder") ? { path: tab?.cwd ?? workspace?.cwd ?? null } : null);
    if (tab && missingFolder) {
      const startFresh = kind === "start_new_session";
      const combinedDetail = [recovery.error, fresh.actionError, view.reason, activeBootFailureReason(tab)].filter(Boolean).join("\n\n");
      return <FolderRecoveryNotice tab={tab} workspace={workspace} detail={combinedDetail || null}
        missingPath={missingFolder.path} rank={5} readOnly={isReadOnlyTab(tab)} fresh={startFresh}
        onAfterRelocate={onRetry} restart={recoveryAction} />;
    }
    const terminal = onOpenTerminal && tab?.backing?.kind !== "chat_backend" ? { label: t("Open terminal"), ariaLabel: t("Open terminal"), run: onOpenTerminal } : undefined;
    const openTerminalFirst = Boolean(terminal && !launch.busy && awaitsTerminal);
    const primary = openTerminalFirst ? terminal : recoveryAction;
    const secondary = openTerminalFirst ? recoveryAction : (terminal ?? (kind === "restart" ? launch.secondary : undefined));
    return <RecoveryNotice needsAttention={!launch.busy} cause="runtime" severity="red" rank={3} testId="chat-launch-failed" {...launch}
      primary={primary} secondary={secondary} />;
  }
  if (view.kind === "failed") {
    return <RecoveryNotice needsAttention cause="transcript" severity="red" testId="chat-transcript-unavailable" title={t("Chat transcript unavailable")} detail={t(UNAVAILABLE_COPY[view.reason])} details={view.detail} primary={onRetry ? { label: t("Try again"), testId: "chat-retry", run: onRetry } : undefined} />;
  }

  return (
    <DeferredPresence present={visible && view.kind === "starting"} className="chat-launch-overlay">
    <div className="h-full" data-testid="chat-setup-state" onKeyDown={handleKeyDown}>
      <RestoreStatePanel deferred view={frozenRestore ?? (view.kind === "starting" ? transcriptLoadingStageView(tab ?? {}) : restoreStageView(tab ?? {}))} />
      {tab?.boot_stage === "launch_binding_unconfirmed" && !tab.agent_booting && <RecoveryNotice needsAttention cause="runtime" severity="red" testId="chat-binding-unconfirmed"
        {...restartRecovery("Restart", { title: t("The agent hasn't connected yet"), detail: t("Restart it to continue."), details: activeBootFailureReason(tab) }, recovery, fresh)} />}
    </div>
    </DeferredPresence>
  );
});

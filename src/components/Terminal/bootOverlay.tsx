import { InlineErrorNotice, type ErrorNoticeAction } from "../shared/ErrorNotice";
import { TabLaunchFailure } from "./TabLaunchFailure";
import { tabStartingLabel } from "../Sidebar/tabAttention";
import { tabActivity, type TabActivity } from "../../lib/tabActivity";
import type { Tab, Workspace } from "../../lib/types";
import { activeBootFailureReason } from "../../lib/tabFailure";
import { restoreFailurePresentation } from "../../lib/restoreFailurePresentation";
import { Loader } from "../shared/Loader";
import { t } from "../../i18n";

export type TabBootOverlayView =
  | { kind: "none" }
  | { kind: "starting"; label: string; activity: TabActivity }
  | {
      kind: "failed";
      reason: string | null;
      canRetry: boolean;
      canStartFreshAgent: boolean;
      canStartNewSession: boolean;
      canKeepShell: boolean;
    };

export function tabBootOverlayView(
  tab: Tab | null | undefined,
  keepShell = false,
): TabBootOverlayView {
  if (tab?.backing?.kind === "chat_backend") return { kind: "none" };
  if (tab?.boot_stage === "awaiting_owner_prompt" && tab.pending_prompt) return { kind: "none" };
  const failure = restoreFailurePresentation(
    {
      bootStage: tab?.boot_stage,
      agentType: tab?.agent_type,
      protectedTab: tab?.protected === true,
      failureCode: tab?.agent_runtime_state?.failureCode,
    },
    activeBootFailureReason(tab),
    keepShell,
  );
  if (failure.view === "launch_failure") {
    return {
      kind: "failed",
      reason: failure.reason,
      canRetry: failure.actions.retry,
      canStartFreshAgent: failure.actions.startFreshAgent,
      canStartNewSession: failure.actions.startNewSession,
      canKeepShell: failure.actions.keepShell,
    };
  }
  if (failure.view === "pending") {
    if (!tab) return { kind: "none" };
    const pendingTab = { ...tab, boot_stage: "launch_binding_unconfirmed" as const };
    return { kind: "starting", label: tabStartingLabel(pendingTab), activity: tabActivity(pendingTab) };
  }
  const activity = tabActivity(tab);
  return activity.launching
    ? { kind: "starting", label: tab ? tabStartingLabel(tab) : activity.label, activity }
    : { kind: "none" };
}

interface TabBootOverlayProps {
  tabId?: string;
  view: TabBootOverlayView;
  workspace?: Workspace;
  cwd?: string | null;
  shellReady: boolean;
  overlayVisible: boolean;
  onRetry: () => void;
  onStartFreshAgent: () => void;
  onStartNewSession: () => void;
  startingNewSession?: boolean;
  actionError?: string | null;
  onKeepShell: () => void;
}

export function TabBootOverlay({
  tabId,
  view,
  workspace,
  cwd,
  shellReady,
  overlayVisible,
  onRetry,
  onStartFreshAgent,
  onStartNewSession,
  startingNewSession = false,
  actionError,
  onKeepShell,
}: TabBootOverlayProps) {
  if (!overlayVisible && view.kind === "none") return null;

  return (
    <div
      className={`absolute inset-0 ${!shellReady && view.kind !== "failed" ? "terminal-loading-overlay" : ""}`}
      data-testid="terminal-loading-overlay"
      style={{
        background: "var(--ct-bg, #0d1117)",
        opacity: view.kind === "none" && shellReady ? 0 : 1,
        transition: "opacity 0.3s ease-out",
        zIndex: view.kind === "failed" ? 20 : undefined,
      }}
    >
      {view.kind === "failed" ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center overflow-auto" data-testid="tab-boot-failed">
          <TabLaunchFailure tabId={tabId} workspace={workspace} cwd={cwd} reason={view.reason} actions={bootActions(view, {
              onRetry, onStartFreshAgent, onStartNewSession, onKeepShell, startingNewSession,
            })} />
          {actionError && <InlineErrorNotice error={actionError} operation="starting a new session" blocking />}
        </div>
      ) : (
        (view.kind === "starting" || !shellReady && overlayVisible) && (
          <Loader variant="overlay" label={view.kind === "starting" ? view.label : t("Terminal starting")} />
        )
      )}
    </div>
  );
}

function bootActions(view: Extract<TabBootOverlayView, { kind: "failed" }>, props: Pick<TabBootOverlayProps, "onRetry" | "onStartFreshAgent" | "onStartNewSession" | "onKeepShell" | "startingNewSession">): ErrorNoticeAction[] {
  const actions: ErrorNoticeAction[] = [];
  if (view.canStartNewSession) actions.push({ label: props.startingNewSession ? t("Starting…") : t("Start new session"), ariaLabel: t("Start new session"), onClick: props.onStartNewSession, disabled: props.startingNewSession });
  if (view.canRetry) actions.push({ label: t("Retry"), ariaLabel: t("Retry agent launch"), onClick: props.onRetry });
  if (view.canStartFreshAgent) actions.push({ label: t("Start fresh agent"), ariaLabel: t("Start a fresh agent"), onClick: props.onStartFreshAgent });
  if (view.canKeepShell) actions.push({ label: t("Keep shell"), ariaLabel: t("Keep using this shell"), onClick: props.onKeepShell });
  return actions;
}

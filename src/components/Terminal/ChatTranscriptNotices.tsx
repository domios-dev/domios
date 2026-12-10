import { memo } from "react";
import type { Tab } from "../../lib/types";
import { effectiveRestoreState, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { activeBootFailureReason, type TabFailure } from "../../lib/tabFailure";
import { AgentRuntimeBanner } from "./AgentRuntimeBanner";
import { TabFailureNotice } from "./TabFailureNotice";
import { RemoteChatNotice } from "./TranscriptNotice";
import type { useRemoteChatNotice } from "./useRemoteChatNotice";

export const ChatTranscriptNotices = memo(function ChatTranscriptNotices({ tab, workspaceId, remote, retrySend, retryAttachment, attaching, runtime,
  launchedFailure, starting, showRuntime }: {
  tab: Tab | null | undefined;
  workspaceId: string | null;
  remote: ReturnType<typeof useRemoteChatNotice>;
  retrySend: (id: string) => Promise<void>;
  retryAttachment: () => void;
  attaching: boolean;
  runtime: { state: AgentRuntimeState | null; retry: () => Promise<void> };
  launchedFailure: TabFailure | null;
  starting: boolean;
  showRuntime: boolean;
}) {
  if (remote.state && remote.peerId) return <RemoteChatNotice
    state={remote.state} machine={remote.machine} peerId={remote.peerId} failure={remote.failure}
    canRetrySend={remote.canRetrySend} busy={remote.checking || attaching}
    onRetry={() => {
      if (remote.pendingSend) void remote.checkDelivery(retrySend);
      else retryAttachment();
    }}
    onOpenMesh={() => window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "mesh" } }))}
  />;
  const restore = effectiveRestoreState(runtime.state);
  if (restore?.kind === "recovering") return null;
  if (restore) return showRuntime ? <AgentRuntimeBanner tabId={tab?.id} state={runtime.state} onRetry={runtime.retry} startupOwned={starting} /> : null;
  if (tab && launchedFailure) return <TabFailureNotice tab={tab} failure={launchedFailure} workspaceId={workspaceId}
    detail={activeBootFailureReason(tab) ?? runtime.state?.reason ?? null} />;
  return showRuntime ? <AgentRuntimeBanner tabId={tab?.id} state={runtime.state} onRetry={runtime.retry} startupOwned={starting} /> : null;
});

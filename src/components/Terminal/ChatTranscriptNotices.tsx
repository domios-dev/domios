import { memo } from "react";
import type { Tab } from "../../lib/types";
import { effectiveRestoreState, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { activeBootFailureReason, type TabFailure } from "../../lib/tabFailure";
import { AgentRuntimeBanner } from "./AgentRuntimeBanner";
import { TabFailureNotice } from "./TabFailureNotice";
import { RemoteChatNotice } from "./TranscriptNotice";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import type { useRemoteChatNotice } from "./useRemoteChatNotice";
import { t } from "../../i18n";
import { ChatStatusContent } from "./ChatStatusScope";

export function isClosedChatReadOnly(tab: Partial<Tab> | null | undefined): boolean {
  const reason = activeBootFailureReason(tab);
  if (!reason || tab?.backing?.kind !== "chat_backend") return false;
  try {
    const failure: unknown = JSON.parse(reason.replace(/^tab_busy_refused:\s*/, ""));
    return typeof failure === "object" && failure !== null && "code" in failure
      && failure.code === "chat_backend_closed_context_unavailable";
  } catch {
    return false;
  }
}

interface ChatTranscriptNoticesProps {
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
  hasRows?: boolean;
}

export const ChatTranscriptNotices = memo(function ChatTranscriptNotices(props: ChatTranscriptNoticesProps) {
  return <>
    {props.remote.connectionState === "reconnecting" && !props.remote.state && <ChatStatusContent>
      <p className="m-0" role="status">{t("Reconnecting")}</p>
    </ChatStatusContent>}
    <TranscriptNoticeBody {...props} />
  </>;
});

function TranscriptNoticeBody({ tab, workspaceId, remote, retrySend, retryAttachment, attaching, runtime,
  launchedFailure, starting, showRuntime, hasRows }: ChatTranscriptNoticesProps) {
  if (remote.state && remote.peerId) return <RemoteChatNotice
    hasRows={hasRows} state={remote.state} machine={remote.machine} peerId={remote.peerId} failure={remote.failure}
    canRetrySend={remote.canRetrySend} busy={remote.checking || attaching}
    onRetry={() => {
      if (remote.pendingSend) void remote.checkDelivery(retrySend);
      else retryAttachment();
    }}
    onOpenMesh={() => window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "mesh" } }))}
  />;
  if (isClosedChatReadOnly(tab)) return <RecoveryNotice needsAttention cause="runtime" severity="red" rank={6}
    title={t("Recovered chat is read-only")} detail={t("Domios could not verify the conversation can resume. Open a new chat to send messages.")} />;
  const restore = effectiveRestoreState(runtime.state);
  if (restore?.kind === "recovering") return null;
  if (restore) return showRuntime ? <AgentRuntimeBanner tabId={tab?.id} state={runtime.state} onRetry={runtime.retry} startupOwned={starting} /> : null;
  if (tab && launchedFailure) return <TabFailureNotice tab={tab} failure={launchedFailure} workspaceId={workspaceId}
    detail={activeBootFailureReason(tab) ?? runtime.state?.reason ?? null} />;
  return showRuntime ? <AgentRuntimeBanner tabId={tab?.id} state={runtime.state} onRetry={runtime.retry} startupOwned={starting} /> : null;
}

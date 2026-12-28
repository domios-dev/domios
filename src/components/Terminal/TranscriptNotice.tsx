import { REMOTE_CHAT_COPY, type RemoteChatFailure, type RemoteChatState } from "../../lib/remoteChatState";
import { RecoveryNotice, type RecoveryAction } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";

export function RemoteChatNotice({ state, machine, peerId, failure, canRetrySend, busy, onRetry, onOpenMesh }: {
  state: RemoteChatState;
  machine: string;
  peerId: string;
  failure?: RemoteChatFailure;
  canRetrySend?: boolean;
  busy?: boolean;
  onRetry: () => void;
  onOpenMesh: () => void;
}) {
  const copy = REMOTE_CHAT_COPY[state];
  const details = [
    t("Machine: {machine} ({peerId})", { machine, peerId: peerId.slice(0, 8) }),
    t("Cause: {cause}", { cause: failure?.code ?? failure?.raw ?? t(copy.label) }),
    failure?.path && t("Request: {path}", { path: `${failure.path}${failure.status ? ` → ${failure.status}` : ""}` }),
    failure && t("Time: {time}", { time: new Date(failure.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }),
  ].filter(Boolean).join("\n");
  const action: RecoveryAction | undefined = canRetrySend || copy.action === "retry" ? { label: t("Try again"), run: onRetry, loading: busy }
    : copy.action === "mesh" ? { label: t("Open Mesh"), run: onOpenMesh } : undefined;
  return <RecoveryNotice needsAttention={state !== "offline" && state !== "unreachable"} cause="remote" severity="grey" testId="remote-chat-notice" title={copy.sentence(machine).replace(/\.$/, "")}
    details={details} primary={action} />;
}

import { useCallback, useState } from "react";
import { Button, MessageTimeFrame } from "@codeterm/chat-ui";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ShieldAlert } from "lucide-react";
import { approveDeniedAction } from "../../lib/runtimeDeclaredControls";
import { useMuxSelector } from "../../store/multiplexer/hooks";

interface DeniedAction {
  title: string;
  subject: string;
  folder?: string;
  reason?: string;
  approval?: unknown;
}

// An approval counts once, so the answer outlives the row when the chat scrolls it away.
const approvedReviews = new Set<string>();

export function deniedAction(message: NormalizedChatMessage): DeniedAction | null {
  if (message.systemSubtype !== "action_denied") return null;
  const raw = (message.toolInput ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  const title = text(raw.title);
  const subject = text(raw.subject);
  return title && subject ? { title, subject, folder: text(raw.folder), reason: text(raw.reason), approval: raw.approval } : null;
}

/** What the provider's automatic review blocked and why, with one way to allow it. */
export function DeniedActionNotice({ message, denied, tabId, canApprove }: {
  message: NormalizedChatMessage;
  denied: DeniedAction;
  tabId: string;
  canApprove: boolean;
}) {
  const tab = useMuxSelector(useCallback((state) => state.tabs[tabId], [tabId]));
  const key = `${tabId}:${message.id}`;
  const [approved, setApproved] = useState(() => approvedReviews.has(key));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const threadId = tab?.agent_session_id;
  const bindingNonce = tab?.session_binding_nonce;
  const epoch = tab?.agent_runtime_state?.epoch;
  const target = threadId && bindingNonce && epoch !== undefined ? { threadId, bindingNonce, epoch } : null;
  const approve = async () => {
    if (!target || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await approveDeniedAction(tabId, target, denied.approval);
      approvedReviews.add(key);
      setApproved(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const offered = Boolean(denied.approval) && canApprove && !approved;
  return (
    <MessageTimeFrame timestamp={message.timestamp} side="left">
      <div role="status" data-testid="chat-action-denied" className="ct-turn-stop">
        <span className="ct-turn-stop__mark" aria-hidden="true"><ShieldAlert size={14} strokeWidth={2} /></span>
        <div className="ct-turn-stop__body">
          <div className="ct-turn-stop__title">{denied.title}</div>
          <pre className="my-1 max-h-40 select-text overflow-auto whitespace-pre-wrap break-words font-mono text-xs" style={{ color: "var(--ct-fg)" }}>{denied.subject}</pre>
          {denied.folder && <div className="ct-turn-stop__hint">Folder: {denied.folder}</div>}
          {denied.reason && <div className="ct-turn-stop__hint whitespace-pre-wrap">Reason: {denied.reason}</div>}
          {approved && <div className="ct-turn-stop__hint" data-testid="chat-action-approved">You approved this once. If the agent has stopped, ask it to try again.</div>}
          {failed && <div role="alert" className="ct-turn-stop__hint" style={{ color: "var(--ct-red)" }}>Could not approve this. Try again, or tell the agent in a message that it may do this.</div>}
          {denied.reason && !denied.approval && <div className="ct-turn-stop__hint">If you want this, tell the agent in a message that it may do it.</div>}
        </div>
        {offered && <Button variant="outline" size="compact" className="ct-turn-stop__action" disabled={busy || !target}
          title="Allows only this action, one time" onClick={() => void approve()}>Approve anyway</Button>}
      </div>
    </MessageTimeFrame>
  );
}

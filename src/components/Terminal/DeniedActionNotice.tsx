import { useCallback, useState } from "react";
import { Button, MessageTimeFrame } from "@codeterm/chat-ui";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ShieldAlert } from "lucide-react";
import { approveDeniedAction } from "../../lib/runtimeDeclaredControls";
import { useTabActivity } from "../../lib/useTabActivity";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import { t } from "../../i18n";

interface DeniedAction {
  title: string;
  subject: string;
  folder?: string;
  reason?: string;
  approval?: unknown;
  approved: boolean;
  unconfirmed: boolean;
}

const RETRY_SUBJECT_LIMIT = 200;

function retryRequest(subject: string): string {
  const line = subject.replace(/\s+/g, " ").trim();
  const shown = line.length > RETRY_SUBJECT_LIMIT ? `${line.slice(0, RETRY_SUBJECT_LIMIT)}…` : line;
  return `Approved: ${shown}. Please try again.`;
}

export function deniedAction(message: NormalizedChatMessage): DeniedAction | null {
  if (message.systemSubtype !== "action_denied") return null;
  const raw = (message.toolInput ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  const title = text(raw.title);
  const subject = text(raw.subject);
  return title && subject ? { title, subject, folder: text(raw.folder), reason: text(raw.reason), approval: raw.approval, approved: raw.approved === true, unconfirmed: raw.unconfirmed === true } : null;
}

/** What the provider's automatic review blocked and why, with one way to allow it. */
export function DeniedActionNotice({ message, denied, tabId, canApprove, onSendText }: {
  message: NormalizedChatMessage;
  denied: DeniedAction;
  tabId: string;
  canApprove: boolean;
  /** Sends a message in the person's name; absent where they cannot write. */
  onSendText?: (text: string) => void;
}) {
  const tab = useMuxSelector(useCallback((state) => state.tabs[tabId], [tabId]));
  const turnRunning = useTabActivity(tabId).active;
  const [answered, setAnswered] = useState(false);
  const approved = answered || denied.approved;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const threadId = tab?.agent_session_id;
  const bindingNonce = tab?.session_binding_nonce;
  const epoch = tab?.agent_runtime_state?.epoch;
  const target = threadId && bindingNonce && epoch !== undefined ? { threadId, bindingNonce, epoch } : null;
  // A running turn can try again by itself; a finished one needs a message to start.
  const retries = !turnRunning && Boolean(onSendText);
  const approve = async () => {
    if (!target || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const { retry } = await approveDeniedAction(tabId, target, message.id);
      setAnswered(true);
      if (retry) onSendText?.(retryRequest(denied.subject));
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
          {denied.folder && <div className="ct-turn-stop__hint">{t("Folder: {folder}", { folder: denied.folder })}</div>}
          {denied.reason && <div className="ct-turn-stop__hint whitespace-pre-wrap">{t("Reason: {reason}", { reason: denied.reason })}</div>}
          {approved && <div className="ct-turn-stop__hint" data-testid="chat-action-approved">{denied.unconfirmed
            ? t("The agent did not confirm your approval. Tell it in a message that it may do this.") : t("You approved this once.")}</div>}
          {failed && !approved && <div role="alert" className="ct-turn-stop__hint" style={{ color: "var(--ct-red)" }}>Could not approve this. Try again, or tell the agent in a message that it may do this.</div>}
          {denied.reason && !denied.approval && <div className="ct-turn-stop__hint">If you want this, tell the agent in a message that it may do it.</div>}
        </div>
        {offered && <Button variant="outline" size="compact" className="ct-turn-stop__action" disabled={busy || !target}
          title="Allows only this action, one time" onClick={() => void approve()}>{retries ? t("Approve and try again") : t("Approve anyway")}</Button>}
      </div>
    </MessageTimeFrame>
  );
}

import { useContext, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Send } from "lucide-react";
import { RichMarkdown } from "@codeterm/chat-ui/MarkdownBody";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { Button } from "../components/shared/Button";
import { useTabLock } from "../components/billing/useTabLock";
import { deliveryState, deliveryError } from "../components/Terminal/chatDeliveryModel";
import { sendTrackedChatMessage } from "../components/Terminal/chatSendStatus";
import { useChatSendSnapshot } from "../components/Terminal/chatSendStore";
import { useChatSession } from "../components/Terminal/useChatSession";
import { useStartupSend } from "../components/Terminal/useStartupSend";
import { generalAgentTab } from "../lib/generalAgent";
import { chatSessionId } from "../lib/tabActivity";
import type { Tab } from "../lib/types";
import { MuxStateStoreContext } from "../store/multiplexer/context";
import { useMuxSelector } from "../store/multiplexer/hooks";
import type { ExtendedState } from "../store/multiplexer/tree";
import type { OpenGeneralChat } from "./AskButton";

interface ConversationProps {
  suggestion: string;
  contextPrompt: string;
  onOpenChat?: OpenGeneralChat;
}

interface GuideTurn {
  id: string;
  text: string;
}

function selectGeneral(state: ExtendedState): Tab | undefined {
  const target = generalAgentTab(state);
  const tab = target && state.tabs[target.tabId];
  return tab?.agent_type && !tab.remote_peer_id ? tab : undefined;
}

export function GuideConversation(props: ConversationProps) {
  const store = useContext(MuxStateStoreContext);
  return store ? <ConnectedConversation {...props} /> : <p role="status">General is unavailable.</p>;
}

function ConnectedConversation(props: ConversationProps) {
  const tab = useMuxSelector(selectGeneral);
  return tab ? <Conversation key={tab.id} tab={tab} {...props} /> : <p role="status">General is unavailable.</p>;
}

function replyRows(rows: readonly NormalizedChatMessage[], turns: readonly GuideTurn[]) {
  const replies = new Map(turns.map(({ id }) => [id, [] as NormalizedChatMessage[]]));
  let current: NormalizedChatMessage[] | undefined;
  for (const row of rows) {
    if (row.type === "user") current = row.correlationId ? replies.get(row.correlationId) : undefined;
    if (row.type === "assistant" && row.content.trim() && !row.isCompactSummary && !row.isVisibleInTranscriptOnly) {
      current?.push(row);
    }
  }
  return replies;
}

function Conversation({ tab, suggestion, contextPrompt, onOpenChat }: ConversationProps & { tab: Tab }) {
  const [draft, setDraft] = useState(suggestion);
  const [turns, setTurns] = useState<GuideTurn[]>([]);
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const chatBackend = tab.backing?.kind === "chat_backend";
  const workspaceId = tab.workspace_id;
  const lock = useTabLock(tab);
  const sendPolicy = useStartupSend(tab.id);
  const { sends } = useChatSendSnapshot(tab.id);
  const { addOptimistic, committedRows, error } = useChatSession({
    tabId: tab.id,
    cwd: tab.cwd,
    agentSessionId: chatSessionId(tab),
    sessionBindingNonce: tab.session_binding_nonce,
    allowUnboundAuthority: chatBackend,
    transcriptOrder: chatBackend ? "source" : "timestamp",
    pauseAttachment: lock.locked,
    history: tab.agent_runtime_state?.history,
  });
  const replies = useMemo(() => turns.length ? replyRows(committedRows, turns) : null, [committedRows, turns]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || submitting.current || lock.locked || !sendPolicy.allowed) return;
    const content = text === suggestion ? contextPrompt : text;
    submitting.current = true;
    setSending(true);
    const id = addOptimistic(content);
    setTurns(current => [...current, { id, text }]);
    setDraft("");
    try {
      await sendTrackedChatMessage(tab.id, id, content, { expectedRecipient: sendPolicy.recipient });
    } catch { /* The shared send ledger retains the outcome for both views. */ }
    finally {
      submitting.current = false;
      setSending(false);
    }
  };

  return <div className="space-y-3">
    {turns.length > 0 && <div role="log" aria-label="Conversation with General" className="max-h-80 space-y-3 overflow-y-auto overscroll-contain pr-1">
      {turns.map(turn => {
        const answer = replies?.get(turn.id) ?? [];
        const send = sends.find(row => row.correlationId === turn.id);
        const status = send && deliveryState(send);
        return <div key={turn.id} className="flex min-w-0 flex-col gap-2">
          <p className="ct-user-bubble self-end break-words text-sm">{turn.text}</p>
          {answer.map(row => <div key={row.id} className="min-w-0 break-words text-sm leading-relaxed text-[var(--ct-fg)]">
            <RichMarkdown text={row.content} sourceIdentity={row.id} localArtifacts={false} interactivePreviews={false} />
          </div>)}
          {answer.length === 0 && <p className="text-xs text-[var(--ct-muted-fg)]">
            {send && status === "failed" ? deliveryError(send) : status === "uncertain" ? "Delivery unconfirmed. Check the General chat."
              : status === "queued" ? "Queued" : status === "sending" ? "Sending…" : "Waiting for General…"}
          </p>}
        </div>;
      })}
    </div>}
    {error && <p role="status" className="text-xs text-[var(--ct-muted-fg)]">Could not load replies here. Open the General chat to continue.</p>}
    <form onSubmit={submit} className="flex items-end gap-2" aria-label="Ask General">
      <textarea
        aria-label="Your question"
        value={draft}
        onChange={event => setDraft(event.target.value)}
        placeholder="Ask a follow-up"
        rows={2}
        className="ct-input min-w-0 flex-1 resize-y text-sm"
      />
      <Button type="submit" variant="primary" size="sm" disabled={!draft.trim() || lock.locked || !sendPolicy.allowed} loading={sending} className="gap-1.5">
        <Send aria-hidden size={14} /> Send
      </Button>
    </form>
    {onOpenChat && workspaceId && <Button variant="ghost" size="compact" className="gap-1.5 text-xs" onClick={() => onOpenChat(tab.id, workspaceId)}>
      Open General chat <ArrowUpRight aria-hidden size={13} />
    </Button>}
  </div>;
}

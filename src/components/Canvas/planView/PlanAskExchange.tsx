import { useMemo } from "react";
import { MessageBubble } from "@codeterm/chat-ui";
import { useChatSession } from "../../Terminal/useChatSession";
import { planAskReplies, type PlanAskReadyOwner } from "./planAskModel";
import { t } from "../../../i18n";

interface PlanAskExchangeProps {
  owner: PlanAskReadyOwner;
  askId: string;
  clientToken: string;
}

/** Read-only projection of the owner's existing transcript, narrowed to one question and its replies. */
export function PlanAskExchange({ owner, askId, clientToken }: PlanAskExchangeProps) {
  const { committedRows } = useChatSession({
    tabId: owner.tabId,
    agentSessionId: owner.agentSessionId,
    sessionBindingNonce: owner.sessionBindingNonce,
    allowUnboundAuthority: owner.chatBackend,
  });
  const { asked, replies } = useMemo(() => planAskReplies(committedRows, askId, clientToken), [committedRows, askId, clientToken]);
  const waiting = replies.length === 0;

  return (
    <div data-testid="plan-ask-exchange" className="plan-ask-exchange" aria-live="polite" aria-busy={waiting}>
      {replies.map((message) => (
        <div key={message.id} data-testid="plan-ask-reply" className="plan-ask-reply">
          <MessageBubble message={message} />
        </div>
      ))}
      {waiting && (
        <p data-testid="plan-ask-waiting" className="plan-ask-note">
          {owner.busy
            ? t("{name} is busy. The reply appears here.", { name: owner.name })
            : asked
              ? t("Waiting for the reply")
              : t("Waiting for {name}", { name: owner.name })}
        </p>
      )}
    </div>
  );
}

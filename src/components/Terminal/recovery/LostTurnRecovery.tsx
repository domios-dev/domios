import { useRef, useState } from "react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { Tab } from "../../../lib/types";
import { dismissLostTurn, isLostTurnDismissed, lostMessage, lostTurnCard, type LostMessage } from "./lostTurn";
import { RecoveryNotice } from "./RecoveryNotice";

/** A turn the provider died on. Only the owner's Resend sends it again. */
export function LostTurnRecovery({ tab, messages, working, providerName, onResend }: {
  tab: Tab | null | undefined;
  messages: readonly NormalizedChatMessage[];
  working: boolean;
  providerName: string;
  onResend?: (text: string) => void;
}) {
  const lost = tab?.lost_turn;
  const held = useRef<LostMessage | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  if (lost) held.current = lostMessage(lost, messages) ?? held.current;
  const card = lostTurnCard({ lost, tab, messages, working, held: held.current,
    dismissed: Boolean(lost && (closed === lost.id || isLostTurnDismissed(lost.id))) });
  if (!lost || !card) return null;
  const close = () => { dismissLostTurn(lost.id); setClosed(lost.id); };
  const { resend } = card;
  const dismiss = { label: "Dismiss", run: close };
  return <RecoveryNotice cause="answer-lost" severity="yellow" testId="answer-lost-recovery"
    title={`${providerName} restarted while answering. Your last message was not answered.`}
    primary={resend !== null && onResend ? { label: "Resend", run: () => { close(); onResend(resend); } } : dismiss}
    secondary={resend !== null && onResend ? dismiss : undefined} />;
}

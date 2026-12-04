import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { Tab } from "../../../lib/types";
import { messageTimeMs } from "../outboundReportPlacement";

export type LostTurn = NonNullable<Tab["lost_turn"]>;

/** The unanswered message, kept from the dead session so a fresh one can still offer it. */
export interface LostMessage { turnId: string; text: string; resendable: boolean }

export function lostMessage(lost: LostTurn, messages: readonly NormalizedChatMessage[]): LostMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.type !== "user" || after(message, lost)) continue;
    if (message.sourceSessionId && message.sourceSessionId !== lost.session_id) return null;
    // A routed frame carries its sender's provenance, which the composer cannot reissue.
    return { turnId: lost.id, text: message.content, resendable: !message.routing && Boolean(message.content.trim()) };
  }
  return null;
}

export interface LostTurnInput {
  lost: LostTurn | undefined;
  tab: Pick<Tab, "agent_session_id" | "agent_booting" | "boot_stage"> | null | undefined;
  messages: readonly NormalizedChatMessage[];
  working: boolean;
  dismissed: boolean;
  held: LostMessage | null;
}

/** Null hides the card: not back yet, answered or continued by the provider, superseded or dismissed. */
export function lostTurnCard({ lost, tab, messages, working, dismissed, held }: LostTurnInput): { resend: string | null } | null {
  if (!lost || dismissed || working) return null;
  if (!tab?.agent_session_id || tab.agent_booting || tab.boot_stage !== "agent_ready") return null;
  if (messages.some(message => (message.type === "user" || message.type === "assistant" || message.type === "tool_call") && after(message, lost))) return null;
  const message = held?.turnId === lost.id ? held : null;
  // The same session must show the message before the card can call it unanswered.
  if (!message && tab.agent_session_id === lost.session_id) return null;
  return { resend: message?.resendable ? message.text : null };
}

function after(message: NormalizedChatMessage, lost: LostTurn): boolean {
  const at = messageTimeMs(message.timestamp);
  // An undated row is the optimistic bubble of a send made just now.
  return at === null ? message.type === "user" : at > lost.at_ms;
}

const DISMISSED_KEY = "ct.lostTurn.dismissed";
const DISMISSED_LIMIT = 50;

function dismissedIds(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function isLostTurnDismissed(id: string): boolean {
  return dismissedIds().includes(id);
}

export function dismissLostTurn(id: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissedIds().filter(held => held !== id), id].slice(-DISMISSED_LIMIT)));
  } catch { /* Storage refusal only means the card may return after reload. */ }
}

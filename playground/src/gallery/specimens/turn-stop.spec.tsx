import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import { defineSpecimen } from "../types";

const at = new Date(Date.now() - 90_000).toISOString();
const ask: NormalizedChatMessage = { id: "u1", type: "user", content: "Rebuild the cube grid and run the visual checks.", timestamp: at };
const partial: NormalizedChatMessage = { id: "a1", type: "assistant", content: "Rebuilding the cube grid first, then I'll run the visual checks against the", timestamp: at };
const stop = (id: string, content: string, stopReason?: string): NormalizedChatMessage =>
  ({ id, type: "system", systemSubtype: "turn_stop_reason", content, toolInput: stopReason ? { stopReason } : undefined });

const VIEWS: Record<string, NormalizedChatMessage[]> = {
  owner: [ask, partial, stop("s1", "Turn cancelled by owner.")],
  released: [ask, partial, { ...stop("s4", "Turn cancelled by owner."), toolInput: { sentQueued: 2 } },
    { id: "q1", type: "user", content: "Also export the stems.", timestamp: at },
    { id: "q2", type: "user", content: "And keep the master at -14 LUFS.", timestamp: at }],
  fault: [ask, partial, stop("s2", "Response interrupted")],
  budget: [ask, partial, stop("s3", "Error: token budget exhausted")],
};

function TurnStop({ view }: { view: keyof typeof VIEWS }) {
  return <div className="grid w-[640px] content-start">
    {VIEWS[view]!.map((message) => <MessageBubble key={message.id} message={message} showTimestamp={false} onContinueTurn={() => {}} />)}
  </div>;
}

export default defineSpecimen({
  id: "turn-stop",
  title: "Why a turn stopped",
  category: "Chat",
  where: "packages/chat-ui/src/MessageBubble.tsx",
  stage: "wide",
  Component: TurnStop,
  states: [
    { id: "owner", label: "You pressed Stop: a quiet note on your side", props: { view: "owner" } },
    { id: "released", label: "You pressed Stop with messages queued: they went on", props: { view: "released" } },
    { id: "fault", label: "Response broke off: callout with Continue", props: { view: "fault" } },
    { id: "budget", label: "Budget used up: callout with Continue", props: { view: "budget" } },
  ],
});

/**
 * What the reply to input joined into a running turn proves. `delivered` (the default): the agent
 * took the input in. `queued`: the write only, so the plugin sends evidence later. `turn`: the input
 * is a prompt that replaces the running one; only the last such reply ends the turn.
 */
export type RuntimeMidTurnReply = "delivered" | "queued" | "turn";

/** Written input the agent gave back, with proof that the model never read it. Only the person resends it. */
export interface RuntimeSendWithdrawn {
  kind:"sendWithdrawn";
  threadId:string;
  sendId:string;
  turnId:string;
}

/** The agent versions that read a prompt sent during a turn inside that turn. */
export interface RuntimeMidTurnPrompt {
  /** First release, as the agent reports itself at initialize, that behaves this way. */
  minVersion:string;
  /** Dotted `_meta` path whose presence on a usage update marks the end of one model reply. */
  replyBoundary:string;
}

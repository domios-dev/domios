import type { DelayedMessage } from "./delayedSend";
import { isSystemDelayedMessage } from "./systemHeartbeatProjection";

export function canSendDelayedMessage(message: DelayedMessage | undefined): boolean {
  return message !== undefined
    && !isSystemDelayedMessage(message)
    && (message.state === "stashed" || message.state === "queued" || message.state === "failed" || message.state === "unconfirmed");
}

export async function sendCurrentDelayedMessage(id: string, dependencies: {
  load: () => Promise<DelayedMessage[]>;
  send: (id: string) => Promise<void>;
}): Promise<void> {
  const current = (await dependencies.load()).find((message) => message.id === id);
  if (canSendDelayedMessage(current)) await dependencies.send(id);
}

/** A feed read that returns nothing keeps the empty list already held, so activating a tab renders no composer. */
export function keepHeldEmpty(next: DelayedMessage[]): (held: DelayedMessage[]) => DelayedMessage[] {
  return (held) => held.length === 0 && next.length === 0 ? held : next;
}

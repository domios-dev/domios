import { isSessionResetMessage } from "./sessionReset";
import type { NormalizedChatMessage } from "./types";

export const CONTEXT_EPOCH_BOUNDARY_TEXT =
  "Context cleared. The messages above stay here, but the agent no longer sees them.";

const epochMessageCache = new WeakMap<
  NormalizedChatMessage,
  { epoch: number; settled: boolean; message: NormalizedChatMessage }
>();
const syntheticBoundaryCache = new WeakMap<
  NormalizedChatMessage,
  { epoch: number; boundary: NormalizedChatMessage }
>();

function withContextEpoch(message: NormalizedChatMessage, epoch: number): NormalizedChatMessage {
  if (message.contextEpoch === epoch) return message;
  const cached = epochMessageCache.get(message);
  if (cached && cached.epoch === epoch && !cached.settled) return cached.message;
  const next = { ...message, contextEpoch: epoch };
  epochMessageCache.set(message, { epoch, settled: false, message: next });
  return next;
}

function syntheticBoundaryFor(message: NormalizedChatMessage, epoch: number): NormalizedChatMessage {
  const cached = syntheticBoundaryCache.get(message);
  if (cached && cached.epoch === epoch) return cached.boundary;
  const boundary: NormalizedChatMessage = {
    id: `${message.id}:context-epoch-${epoch}`,
    type: "system",
    content: CONTEXT_EPOCH_BOUNDARY_TEXT,
    systemSubtype: "context_epoch_boundary",
    contextEpoch: epoch,
    timestamp: message.timestamp,
    seq: message.seq == null ? undefined : message.seq + 0.5,
  };
  syntheticBoundaryCache.set(message, { epoch, boundary });
  return boundary;
}

export function projectContextEpochs<T extends NormalizedChatMessage>(
  messages: T[],
): NormalizedChatMessage[] {
  let hasBoundary = false;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.systemSubtype === "context_epoch_boundary" || isSessionResetMessage(message)) {
      hasBoundary = true;
      break;
    }
  }
  if (!hasBoundary) {
    let allZero = true;
    for (let index = 0; index < messages.length; index += 1) {
      if (messages[index].contextEpoch !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) return messages;
    const projected = new Array<NormalizedChatMessage>(messages.length);
    for (let index = 0; index < messages.length; index += 1) {
      projected[index] = withContextEpoch(messages[index], 0);
    }
    return projected;
  }
  let epoch = 0;
  const projected: NormalizedChatMessage[] = [];
  let awaitingPersistedBoundary = false;
  let boundaryJustPassed = false;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (isSessionResetMessage(message)) {
      // The new session records the command that opened it, right under the boundary it caused.
      if (boundaryJustPassed) {
        boundaryJustPassed = false;
        projected.push(withContextEpoch(message, epoch));
        continue;
      }
      epoch += 1;
      projected.push(withContextEpoch(message, epoch));
      awaitingPersistedBoundary = false;
      for (let candidate = index + 1; candidate < messages.length; candidate += 1) {
        const candidateMessage = messages[candidate];
        if (!candidateMessage) continue;
        if (candidateMessage.systemSubtype === "context_epoch_boundary") {
          awaitingPersistedBoundary = true;
          break;
        }
        if (isSessionResetMessage(candidateMessage)) break;
      }
      if (!awaitingPersistedBoundary) {
        projected.push(syntheticBoundaryFor(message, epoch));
      }
      continue;
    }
    if (message.systemSubtype === "context_epoch_boundary") {
      if (!awaitingPersistedBoundary) epoch += 1;
      awaitingPersistedBoundary = false;
      boundaryJustPassed = true;
    } else if (message.type !== "system") {
      boundaryJustPassed = false;
    }
    projected.push(withContextEpoch(message, epoch));
  }
  return epoch === 0 ? projected : projected.map(message => settleArchivedTool(message, epoch));
}

/** Nothing above a context reset is still running: the session that ran it has been replaced. */
function settleArchivedTool(message: NormalizedChatMessage, currentEpoch: number): NormalizedChatMessage {
  const epoch = message.contextEpoch ?? 0;
  if (message.toolStatus !== "running" || epoch >= currentEpoch) return message;
  const cached = epochMessageCache.get(message);
  if (cached && cached.epoch === epoch && cached.settled) return cached.message;
  const settled: NormalizedChatMessage = { ...message, toolStatus: "interrupted", toolInterrupted: true };
  epochMessageCache.set(message, { epoch, settled: true, message: settled });
  return settled;
}

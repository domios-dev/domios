import type { NormalizedChatMessage } from "./types";

export function runtimeCompactionStatus(message: NormalizedChatMessage): NormalizedChatMessage["contextCompaction"] {
  if (message.type !== "system" || message.systemSubtype !== "compaction_status") return undefined;
  const data = message.toolInput;
  const state = data?.state;
  if (!data || (state !== "running" && state !== "unknown" && state !== "completed")
    || typeof data.startedAt !== "number" || !Number.isSafeInteger(data.startedAt) || data.startedAt < 0) return undefined;
  return {
    state,
    startedAt: data.startedAt,
    ...(typeof data.endedAt === "number" && Number.isSafeInteger(data.endedAt) && data.endedAt >= data.startedAt ? { endedAt: data.endedAt } : {}),
    ...(data.state === "unknown" && data.waiting === true ? { waiting: true } : {}),
  };
}

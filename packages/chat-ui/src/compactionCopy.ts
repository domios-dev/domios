import { t, type NormalizedChatMessage } from "@codeterm/chat-core";

export function compactionCopy(compaction: NormalizedChatMessage["contextCompaction"], now: number) {
  const running = compaction?.state === "running";
  const unknown = compaction?.state === "unknown";
  const minutes = Math.max(0, Math.floor((now - (compaction?.startedAt ?? now)) / 60_000));
  return {
    label: running ? minutes > 0
      ? t("Compacting the conversation, {minutes} min", { minutes })
      : t("Compacting the conversation…")
      : unknown ? t("Not confirmed that the conversation was compacted")
      : compaction?.state === "interrupted" ? t("Compaction stopped")
      : compaction?.state === "failed" ? t("Context compaction failed") : t("Context compacted"),
  };
}

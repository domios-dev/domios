import { t, type NormalizedChatMessage } from "@codeterm/chat-core";

export function compactionCopy(compaction: NormalizedChatMessage["contextCompaction"], now: number) {
  const running = compaction?.state === "running";
  const unknown = compaction?.state === "unknown";
  const minutes = Math.max(0, Math.floor((now - (compaction?.startedAt ?? now)) / 60_000));
  return {
    label: running ? minutes > 0
      ? t("Compacting the conversation, {minutes} min", { minutes })
      : t("Compacting the conversation…")
      : unknown ? t("Compaction has not been confirmed")
      : compaction?.state === "failed" ? t("Context compaction failed") : t("Context compacted"),
    detail: unknown ? compaction?.waiting
      ? t("Messages are waiting for the running turn. You can press Stop to interrupt it and send them. The compaction request was not repeated.")
      : t("It may have finished, but Domios has no confirmation. The compaction request was not repeated.") : null,
  };
}

import type { ChildMetadata } from "../../lib/childTranscript";
import { t } from "../../i18n";

export function childTranscriptViewState({ loading, error, itemCount }: { loading: boolean; error: string | null; itemCount: number }): "loading" | "empty" | "error" | "ready" {
  if (itemCount > 0) return "ready";
  if (error) return "error";
  return loading ? "loading" : "empty";
}

export function childTranscriptTitle(child: ChildMetadata | null): string {
  return child ? t("Subagent {ordinal}", { ordinal: child.ordinal }) : t("Subagent");
}

export function subagentTone(status: string | undefined): string {
  return status === "running" || status === "started" ? "active" : "scheduled";
}

import type { ToolEvent } from "@codeterm/chat-core";
import { ToolOutputContent } from "../ToolOutputContent";
import { LinkifiedText } from "../MarkdownLink";
import { ToolCardFrame } from "./ToolCardFrame";
import { t } from "@codeterm/chat-core";

export function GenericToolCard({ event, expanded, onToggle }: { event: ToolEvent; expanded: boolean; onToggle: () => void }) {
  const title = event.kind === "read" ? t("read") : event.kind === "search" ? t("search") : event.kind === "task" ? t("task") : event.kind === "fetch" ? t("fetch") : event.kind === "codeterm" ? t("codeterm") : t("tool");
  return <ToolCardFrame event={event} expanded={expanded} onToggle={onToggle} title={title}>
    {event.detail && <div className="text-xs whitespace-pre-wrap break-words"><LinkifiedText text={event.detail} /></div>}
    {event.status === "pending" ? <div data-testid="toolcard-spinner" className="opacity-60">Running…</div> : event.result && <div data-testid="toolcard-result"><ToolOutputContent text={event.result} maxHeight="12rem" /></div>}
  </ToolCardFrame>;
}

import { t, toolCommandLabel, type ToolEvent } from "@codeterm/chat-core";
import type { ReactNode } from "react";
import { ToolOutputContent } from "../ToolOutputContent";
import { ToolCardFrame } from "./ToolCardFrame";
import { effectiveToolStatus } from "./ToolOutcomeFacts";
import { toolKindVisual } from "./toolKindVisual";
import { shellFileOperationPreview } from "./ShellFileOperations";
import { toolCommandShape } from "../codeterm/commandShape";
import { isLiveToolEvent } from "./LivePreview";

export function CommandOutputBody({ event, showSpinner = true }: { event: ToolEvent; showSpinner?: boolean }) {
  const status = effectiveToolStatus(event);
  const showBodySpinner = showSpinner && status === "pending" && !isLiveToolEvent(event);
  return (
    <>
      {showBodySpinner && (
        <div data-testid="toolcard-spinner" className="flex items-center gap-1.5 text-xs" style={{ color: "var(--ct-muted-fg)" }}>
          <span aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--ct-accent)" }} />
          <span>Running…</span>
        </div>
      )}
      {event.result && (
        <div data-testid="toolcard-result" className={showBodySpinner ? "mt-1.5" : undefined}>
          <ToolOutputContent text={event.result} maxHeight="12rem" focusTail={status === "error"} />
        </div>
      )}
    </>
  );
}

export function CommandCard({ event, expanded, onToggle, children, primaryContent }: { event: ToolEvent; expanded: boolean; onToggle: () => void; children?: ReactNode; primaryContent?: ReactNode }) {
  const status = effectiveToolStatus(event);
  const preview = shellFileOperationPreview(event);
  const expandable = status === "pending" || event.exitCode !== undefined || event.durationMs !== undefined || Boolean(event.result) || Boolean(event.fileDiffs?.length) || toolCommandShape(event).kind !== "single";
  // i18n-ignore: askAbout label sent to an agent and must stay English
  const askLabel = event.title || toolKindVisual[event.kind].label;
  return <ToolCardFrame event={event} expandable={expandable} minHeight={32} showPrimaryContentCollapsed={Boolean(preview || primaryContent)} primaryContent={preview ? <>{primaryContent}{preview}</> : primaryContent} expanded={expanded} onToggle={onToggle} title={event.title || t(toolKindVisual[event.kind].label)} askLabel={askLabel} summary={event.description || toolCommandLabel(event)} disclosureLabel={t("full command")}>
    {children ?? <CommandOutputBody event={event} />}
  </ToolCardFrame>;
}

import type { ToolEvent } from "@codeterm/chat-core";
import { toolCommandShape } from "../codeterm/commandShape";
import { isSend } from "../codeterm/templates";
import { ToolOutputContent } from "../ToolOutputContent";
import { RowMenuIsolate } from "../messageMenu";
import { CodetermActionDetail, type CodetermNavigationProps } from "./CodetermActionCard";
import { CommandOutputBody } from "./CommandCard";
import { CommandGroupDetail } from "./CommandGroupCard";
import { FileDiffCards } from "./FileDiffCards";
import { ReadDetail } from "./ReadCard";
import { SearchDetail } from "./SearchCard";
import { effectiveToolStatus } from "./ToolOutcomeFacts";

export function StreamedCommandDetail({ event, ...navigation }: CodetermNavigationProps & { event: ToolEvent }) {
  if (event.fileDiffs?.length) return <RowMenuIsolate><FileDiffCards event={event} initiallyExpanded /></RowMenuIsolate>;
  const shape = toolCommandShape(event);
  if (shape.kind === "group") return <CommandGroupDetail event={event} rows={shape.rows} {...navigation} />;
  if (shape.kind === "read") return <ReadDetail event={event} />;
  if (shape.kind === "search") return <SearchDetail event={event} />;
  if (shape.kind === "codeterm") {
    if (isSend(shape.invocation)) return null;
    const status = effectiveToolStatus(event);
    const result = event.result
      ? <div data-testid="toolcard-result"><ToolOutputContent text={event.result} maxHeight="12rem" focusTail={status === "error"} /></div>
      : undefined;
    return <CodetermActionDetail event={event} invocation={shape.invocation} fallback={result} {...navigation} />;
  }
  return <CommandOutputBody event={event} showSpinner={false} />;
}

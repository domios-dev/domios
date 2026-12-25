import { t, type ProposedPlan, type ToolEvent } from "@codeterm/chat-core";
import { RichMarkdown } from "../MarkdownBody";
import { ToolCardFrame } from "./ToolCardFrame";

/** Keeps the plan readable in the chat after it was answered. */
export function ProposedPlanCard({ event, plan, expanded, onToggle }: {
  event: ToolEvent;
  plan: ProposedPlan;
  expanded: boolean;
  onToggle: () => void;
}) {
  const refusal = event.status === "error" ? event.result?.trim() : undefined;
  return <ToolCardFrame event={event} title={t("Plan")} summary={plan.headline} expanded={expanded} expandable onToggle={onToggle}>
    <div data-testid="toolcard-proposed-plan" className="text-sm" style={{ color: "var(--ct-fg)" }}>
      <RichMarkdown text={plan.markdown} interactivePreviews={false} />
    </div>
    {refusal && <p className="mb-0 mt-2 whitespace-pre-wrap break-words text-xs" style={{ color: "var(--ct-muted-fg)" }}>{refusal}</p>}
  </ToolCardFrame>;
}

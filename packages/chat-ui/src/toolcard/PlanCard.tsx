import { msg, planProgress, t, type PlanStep, type ToolEvent } from "@codeterm/chat-core";
import { Circle, CircleCheck, CircleDot } from "lucide-react";
import { ToolCardFrame } from "./ToolCardFrame";

const MARK = {
  done: { glyph: CircleCheck, label: msg("Done"), color: "var(--ct-green)" },
  active: { glyph: CircleDot, label: msg("In progress"), color: "var(--ct-accent)" },
  open: { glyph: Circle, label: msg("Not started"), color: "var(--ct-muted-fg)" },
} as const;

/** An agent's own plan as a checklist. */
export function PlanCard({ event, steps, expanded, onToggle }: {
  event: ToolEvent;
  steps: readonly PlanStep[];
  expanded: boolean;
  onToggle: () => void;
}) {
  return <ToolCardFrame event={event} title={t("Plan")} summary={planProgress(steps)} expanded={expanded} expandable={steps.length > 0} onToggle={onToggle}>
    <ol data-testid="toolcard-plan" className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
      {steps.map((step, index) => {
        const mark = MARK[step.state];
        const Glyph = mark.glyph;
        return <li key={index} data-step-state={step.state} className="flex items-start gap-2">
          <Glyph role="img" aria-label={t(mark.label)} size={13} className="mt-0.5 shrink-0" style={{ color: mark.color }} />
          <span className={`min-w-0 whitespace-pre-wrap break-words${step.state === "active" ? " font-medium" : ""}`}
            style={{ color: step.state === "done" ? "var(--ct-muted-fg)" : "var(--ct-fg)" }}>{step.text}</span>
        </li>;
      })}
    </ol>
  </ToolCardFrame>;
}

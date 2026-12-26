import type { ToolEvent } from "./toolEvents";
import { t } from "./i18n";

export interface PlanStep {
  text: string;
  state: "done" | "active" | "open";
}

const STATES: Record<string, PlanStep["state"]> = {
  completed: "done", done: "done", in_progress: "active", inProgress: "active",
};

/** The steps of a runtime plan row, as any provider spells them; null for every other tool call. */
export function planSteps(event: ToolEvent): PlanStep[] | null {
  if (event.message.toolName !== "update_plan") return null;
  const input = event.message.toolInput;
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input.plan : undefined;
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((entry: unknown) => {
    const step = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    const text = [step.content, step.step].find((value) => typeof value === "string" && value.trim());
    return typeof text === "string" ? [{ text: text.trim(), state: STATES[String(step.status)] ?? "open" }] : [];
  });
}

export function planProgress(steps: readonly PlanStep[]): string {
  if (!steps.length) return "No steps left";
  const done = steps.filter((step) => step.state === "done").length;
  if (done === steps.length) return steps.length === 1 ? "The step is done" : `All ${steps.length} steps done`;
  const active = steps.find((step) => step.state === "active");
  return `${done} of ${steps.length} done${active ? ` · Now: ${active.text}` : ""}`;
}

export function planLabel(event: ToolEvent): string | undefined {
  const steps = planSteps(event);
  // i18n-ignore: raw ToolEvent summary read by clipboard, Ask, and Quote sent to agents
  return steps ? `Plan: ${planProgress(steps)}` : undefined;
}

export function planDisplayLabel(event: ToolEvent): string | undefined {
  const steps = planSteps(event);
  return steps ? t("Plan: {planProgress}", { planProgress: planProgress(steps) }) : undefined;
}

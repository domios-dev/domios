import type { ToolEvent } from "./toolEvents";

export interface ProposedPlan {
  markdown: string;
  headline: string;
}

/** The finished plan a tool call puts forward, recognised by the shape of its input. */
export function proposedPlan(event: ToolEvent): ProposedPlan | null {
  const input = event.message.toolInput;
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input.plan : undefined;
  const markdown = typeof raw === "string" ? raw.trim() : "";
  if (!markdown) return null;
  const first = markdown.split("\n", 1)[0].replace(/^#+\s*/, "").replace(/^Plan:\s*/i, "").trim();
  return { markdown, headline: first };
}

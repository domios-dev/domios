import { extractPlanRefs } from "@codeterm/chat-ui";

export interface VisiblePlanRef {
  planId: string;
  targetId?: string;
  targetKind: "plan" | "task" | "section";
}

interface PlanRefMessage {
  type: string;
  content?: string;
}

const SKIPPED_TYPES = new Set(["tool_result", "system", "local_command"]);

/**
 * The plan references the transcript shows, read in the same render as the rows. Each message is scanned once per
 * content, so a streamed chunk rescans only its own row, and an unchanged reference list keeps its identity.
 */
export function createVisiblePlanRefs(scan: (text: string) => readonly VisiblePlanRef[] = extractPlanRefs) {
  const scanned = new WeakMap<PlanRefMessage, { content: string; refs: readonly VisiblePlanRef[] }>();
  let previous: { key: string; refs: VisiblePlanRef[] } = { key: "", refs: [] };
  return (entries: readonly { msg: PlanRefMessage }[]): VisiblePlanRef[] => {
    const refs: VisiblePlanRef[] = [];
    for (const { msg } of entries) {
      if (SKIPPED_TYPES.has(msg.type)) continue;
      const content = msg.content ?? "";
      let entry = scanned.get(msg);
      if (entry?.content !== content) scanned.set(msg, entry = { content, refs: scan(content) });
      for (const ref of entry.refs) refs.push({ planId: ref.planId, targetId: ref.targetId, targetKind: ref.targetKind });
    }
    const key = refs.map((ref) => `${ref.targetKind}:${ref.planId}:${ref.targetId ?? ""}`).join("|");
    if (key !== previous.key) previous = { key, refs };
    return previous.refs;
  };
}

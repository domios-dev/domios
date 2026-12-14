import assert from "node:assert/strict";
import { test } from "node:test";
import { planProgress, planSteps } from "./planSteps";
import { materializeToolEvent, toolStreamLabel } from "./toolEvents";
import { toolCallSummaryLine } from "./toolRuns";

function event(toolInput: Record<string, unknown>, toolName = "update_plan") {
  return materializeToolEvent({ id: "p", type: "tool_call", content: "", toolName, toolInput, toolResult: JSON.stringify(toolInput) })!;
}

test("every provider's spelling of a plan reads as the same steps", () => {
  const codex = event({ plan: [{ step: "Look", status: "completed" }, { step: "Fix", status: "inProgress" }, { step: "Check", status: "pending" }] });
  const acp = event({ plan: [{ content: "Look", status: "completed" }, { content: "Fix", status: "in_progress" }, { content: "Check" }] });
  assert.deepEqual(planSteps(codex)?.map((step) => step.state), ["done", "active", "open"]);
  assert.deepEqual(planSteps(acp), planSteps(codex));
  for (const label of [toolStreamLabel(codex), toolCallSummaryLine(codex)]) {
    assert.ok(label?.includes("Fix"));
    assert.doesNotMatch(label!, /[{}"]|inProgress/);
  }
});

test("other calls and unreadable plans keep their own card; a cleared plan is not empty text", () => {
  assert.equal(planSteps(event({ plan: [] }, "other")), null);
  assert.equal(planSteps(event({ plan: "opaque" })), null);
  assert.ok(planProgress(planSteps(event({ plan: [] }))!));
});

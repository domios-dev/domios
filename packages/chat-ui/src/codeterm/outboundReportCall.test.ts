import assert from "node:assert/strict";
import { test } from "node:test";
import { reduceToolEvents, type NormalizedChatMessage, type ToolEvent } from "@codeterm/chat-core";
import { outboundReportCalls, outboundReportIds } from "./outboundReportCall";
import { isTaskReportEvent, reportVerdict } from "./reportOutcome";

const PAD_WRITE = "cat > \"$(domios pad path)/report.md\" <<'EOF'\n## Changes\nopaque body\nEOF\n";

function finishedCall(command: string, result: string, id = "call"): ToolEvent {
  const rows: NormalizedChatMessage[] = [
    { id, type: "tool_call", content: "", toolName: "Bash", toolKind: "command", toolId: `${id}-tool`, toolInput: { command } },
    { id: `${id}-result`, type: "tool_result", content: result, toolId: `${id}-tool` },
  ];
  const item = reduceToolEvents(rows).find((candidate) => candidate.kind === "tool");
  assert.ok(item?.kind === "tool", "the call and its result reduce to one tool event");
  return item.event;
}

const humanReceipt = (reportId: string, taskReport = '{"persisted":true,"plan_id":"pl_a","report_outcome":null,"task_id":"task_b"}') => [
  "  accepted        true",
  "  ok              true",
  `  report_id       ${reportId}`,
  "  report_outcome  (none)",
  "  state           recorded",
  "  target_tab_id   4c25e56b",
  `  task_report     ${taskReport}`,
  `CODETERM_RESOLVED_TEXT=${JSON.stringify("## Changes\nopaque body")}`,
].join("\n");

test("a pad-written report call yields its receipt, task and delivered body", () => {
  const event = finishedCall(`${PAD_WRITE}domios agent report --status in_review --sha abc1234 --from-pad report.md`, humanReceipt("r-1"));
  assert.deepEqual(outboundReportCalls(event), [{
    reportId: "r-1",
    targetTabId: "4c25e56b",
    task: "pl_a/task_b",
    status: "in_review",
    sha: "abc1234",
    message: "## Changes\nopaque body",
    taskOutcome: { persisted: true, transitionRejected: false, cause: null, reportOutcome: null },
  }]);
  assert.equal(outboundReportCalls(event), outboundReportCalls(event), "one tool event parses once");
});

test("a --json receipt and a rejected transition keep the daemon's verdict", () => {
  const json = JSON.stringify({ ok: true, report_id: "r-2", target_tab_id: "parent01", report_outcome: "transition_rejected",
    task_report: { persisted: false, plan_id: "pl_a", task_id: "task_b", transition_rejected: true, cause: "opaque cause",
      report_outcome: "transition_rejected" } });
  const [call] = outboundReportCalls(finishedCall("domios agent report --json --status done --text opaque", json));
  assert.equal(call.reportId, "r-2");
  assert.equal(call.message, "opaque");
  assert.deepEqual(call.taskOutcome, { persisted: false, transitionRejected: true, cause: "opaque cause", reportOutcome: "transition_rejected" });
});

test("only accepted report calls produce cards", () => {
  const refused = finishedCall("domios agent report --status in_review --from-pad report.md",
    "!!! REPORT NOT ACCEPTED — no task transition or delivery was recorded.\ncause: opaque");
  assert.deepEqual(outboundReportCalls(refused), []);
  const other = finishedCall("domios tab list", humanReceipt("r-3"));
  assert.deepEqual(outboundReportCalls(other), [], "another command printing a report id is not a report");
});

test("a growing run does not read a finished member's result again", () => {
  const member = finishedCall("domios agent report --from-pad report.md", humanReceipt("cached-member"));
  const result = member.result;
  let reads = 0;
  Object.defineProperty(member, "result", { get: () => { reads++; return result; } });
  const run = (members: ToolEvent[]): ToolEvent => ({ id: "run", phase: "call", status: "pending", kind: "command", summary: "",
    message: { id: "run", type: "tool_call", content: "" }, toolRun: { toolName: "Bash", kind: "command", members,
      entries: members.map(event => ({ kind: "action", event })), runningCount: 1, failedCount: 0, latestStatus: "pending", errors: [] } });
  const first = outboundReportCalls(run([member]));
  const parsedReads = reads;
  assert.ok(parsedReads > 0);
  const next = finishedCall("domios agent report --from-pad next.md", humanReceipt("next-member"), "next");
  const grown = outboundReportCalls(run([member, next]));
  assert.equal(reads, parsedReads, "extending the run reuses the finished result's parse");
  assert.equal(grown[0], first[0]);
  assert.deepEqual(grown.map(call => call.reportId), ["cached-member", "next-member"]);
});

test("report ids are read from raw printed output", () => {
  assert.deepEqual(outboundReportIds(humanReceipt("r-4")), ["r-4"]);
  assert.deepEqual(outboundReportIds("report_id r-5 inline"), []);
  assert.deepEqual(outboundReportIds(undefined), []);
});

test("generic transport acceptance stays neutral while task transitions remain truthful", () => {
  assert.equal(isTaskReportEvent(null, null), false);
  assert.equal(reportVerdict(null, null), "sent");
  assert.equal(isTaskReportEvent(null, { persisted: false, transitionRejected: false, cause: null, reportOutcome: null }), false);
  assert.equal(reportVerdict(null, { persisted: false, transitionRejected: false, cause: null, reportOutcome: null }), "sent");
  assert.equal(isTaskReportEvent("in_review", null, "dispatch_ready"), false);
  assert.equal(isTaskReportEvent(null, null, "task_report"), true);
  assert.equal(isTaskReportEvent("in_review", { persisted: true, transitionRejected: false, cause: null, reportOutcome: null }), true);
  assert.equal(reportVerdict("in_review", { persisted: true, transitionRejected: false, cause: null, reportOutcome: null }), "in_review");
  assert.equal(isTaskReportEvent("failed", null), true);
  assert.equal(reportVerdict("failed", null), "failed");
  assert.equal(isTaskReportEvent(null, { persisted: true, transitionRejected: false, cause: null, reportOutcome: null }), true);
  assert.equal(reportVerdict(null, { persisted: true, transitionRejected: false, cause: null, reportOutcome: null }), "reported");
  assert.equal(
    isTaskReportEvent(null, { persisted: false, transitionRejected: true, cause: "opaque", reportOutcome: "transition_rejected" }),
    true,
  );
  assert.equal(
    reportVerdict("in_review", { persisted: false, transitionRejected: true, cause: "opaque", reportOutcome: "transition_rejected" }),
    "transition rejected",
  );
});

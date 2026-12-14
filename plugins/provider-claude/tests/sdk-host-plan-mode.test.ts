import assert from "node:assert/strict";
import { createCanUseToolHandler, isQuerySettingChange, matchesReusablePermissionMode } from "../sdk-host/controls.mjs";
import { adoptMode, setSessionMode } from "../sdk-host/planMode.mjs";
import { handleSystemMessage } from "../sdk-host/stream.mjs";
import { runtimePlan, runtimeReduce } from "../src/runtime";
import { buildQuestionPromptEvent, buildRuntimeAnswerReply } from "../src/runtimePrompts";
import { SID, cleanup, liveTurn, tmpDir } from "./fixtures/live-turn";

const PLAN = "# Opaque plan\n\n1. First step";

function planning(before: string, rules: Record<string, unknown> = {}) {
  const session: any = { sessionId: "s", permissionMode: before, allowedTools: [], disallowedTools: [], ...rules };
  setSessionMode(session, "plan");
  const pendingControls = new Map<string, any>();
  const controller = new AbortController();
  const frames: any[] = [];
  const observed: any[] = [];
  let changes = 0;
  const canUseTool = createCanUseToolHandler({
    turnId: "t", controller, getSession: () => session, isClosed: () => false, pendingControls, secrets: [],
    controlTimeoutMs: 60_000, emit: (frame: any) => frames.push(frame),
    onModeChosen: (mode: string) => adoptMode(mode, session, { noteObservedState: (state: any) => observed.push(state) }, () => { changes += 1; }),
  } as any);
  const propose = async (reply: (frame: any) => unknown, input: Record<string, unknown> = { plan: PLAN }) => {
    const decision = canUseTool("ExitPlanMode", input, { toolUseID: "u" });
    const request = frames.at(-1);
    pendingControls.get(request.id).settleFromClient(reply(request), null);
    return decision as Promise<any>;
  };
  return { session, canUseTool, pendingControls, controller, frames, observed, propose, changes: () => changes };
}

/** Answers as the chat does: through the prompt the person sees and the provider's own reply. */
const answer = (text: string) => (frame: any) => buildRuntimeAnswerReply(frame.method, frame.params, {
  kind: "text", text: JSON.stringify({ action: "answer", answers: { [frame.params.questions[0].id]: text } }),
});
const options = (frame: any): string[] => frame.params.questions[0].options.map((option: any) => option.label);

// The person sees the plan itself, with choices, as a question rather than a permission.
{
  const run = planning("default");
  const pending = run.canUseTool("ExitPlanMode", { plan: PLAN }, { toolUseID: "u" });
  const frame = run.frames.at(-1);
  assert.equal(frame.method, "question/request");
  const [prompt] = buildQuestionPromptEvent("s", frame.id, frame.params, "t") as any[];
  assert.equal(prompt.elicitation.document.markdown, PLAN);
  assert.equal(prompt.elicitation.canSkip, undefined, "a plan left open stops the agent, so there is nothing to skip to");
  assert.equal(prompt.elicitation.questions[0].options.length, 3);
  assert.equal(prompt.permission, undefined);
  run.controller.abort();
  assert.equal(((await pending) as any).behavior, "deny", "Stop ends a waiting plan");
  assert.equal(run.session.permissionMode, "plan");
  assert.equal(run.pendingControls.size, 0);
}

// Going on returns to the mode before the plan, and the shown mode follows at once.
for (const before of ["default", "acceptEdits", "auto", "bypassPermissions"]) {
  const run = planning(before);
  const decision = await run.propose((frame) => answer(options(frame)[0])(frame));
  assert.equal(decision.behavior, "allow");
  assert.deepEqual(decision.updatedPermissions, [{ type: "setMode", mode: before, destination: "session" }]);
  assert.equal(run.session.permissionMode, before);
  assert.equal(run.session.allowDangerouslySkipPermissions, before === "bypassPermissions");
  assert.deepEqual(run.observed, [{ permissionMode: before }]);
  assert.equal(run.changes(), 1);
}
{
  const run = planning("default");
  const decision = await run.propose((frame) => answer(options(frame)[1])(frame));
  assert.equal(decision.updatedPermissions[0].mode, "acceptEdits");
  assert.equal(run.session.permissionMode, "acceptEdits");
}

// A remark, "keep planning" and a closed card all keep planning; the remark reaches the agent.
{
  const run = planning("default");
  const remark = await run.propose(answer("opaque remark 42"));
  assert.equal(remark.behavior, "deny");
  assert.match(remark.message, /opaque remark 42/);
  const keep = await run.propose((frame) => answer(options(frame).at(-1)!)(frame));
  assert.equal(keep.behavior, "deny");
  const closed = await run.propose(() => ({ action: "cancel" }));
  assert.equal(closed.behavior, "deny");
  assert.equal(run.session.permissionMode, "plan");
  assert.equal(run.changes(), 0);
}

// Nobody's rule approves a plan; a deny rule still wins without asking.
{
  const open = planning("bypassPermissions", { allowedTools: ["*"] });
  void open.canUseTool("ExitPlanMode", { plan: PLAN }, {});
  assert.equal(open.pendingControls.size, 1);
  open.controller.abort();
  const denied = planning("default", { disallowedTools: ["ExitPlanMode"] });
  assert.equal(((await denied.canUseTool("ExitPlanMode", { plan: PLAN }, {})) as any).behavior, "deny");
  assert.equal(denied.frames.length, 0);
}

// Without plan text the person still learns where it is.
{
  const run = planning("default");
  void run.canUseTool("ExitPlanMode", { planFilePath: "/opaque/plan.md" }, {});
  assert.match(run.frames.at(-1).params.document.markdown, /\/opaque\/plan\.md/);
  run.controller.abort();
}

// The CLI's own report of the mode keeps the mode before the plan.
{
  const run = planning("acceptEdits");
  const ctx: any = { emit: () => {}, session: run.session, secrets: [], setCommands: () => {}, onSessionUpdated: () => {} };
  handleSystemMessage(ctx, "s", "t", { type: "system", subtype: "init", permissionMode: "plan" });
  assert.equal(run.session.modeBeforePlan, "acceptEdits");
}

// Choosing Plan again after an approved plan is a real change for the same process.
assert.equal(matchesReusablePermissionMode("plan", false, "default", "plan", false), false);
assert.equal(matchesReusablePermissionMode("plan", false, "default", "default", false), true);
assert.equal(matchesReusablePermissionMode("default", false, "plan", "default", false), false);
// Full access survives planning without a new process.
assert.equal(isQuerySettingChange(
  { model: null, effort: null, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true },
  { matchesSettings: ({ allowDangerouslySkipPermissions }: any) => allowDangerouslySkipPermissions === true },
  { nextModel: null, nextEffort: null, nextSdkMode: "plan" },
), false);

// A restart while planning: what the app saved brings back the same way out of the plan.
{
  const first = await liveTurn();
  try {
    const ctx: any = {
      tabId: "tab", cwd: tmpDir, hostVersion: "1", epoch: 1, bindingNonce: "n", threadId: SID,
      settings: {}, claimedSends: [], activeTurns: [], threadParents: [],
    };
    const saved = () => {
      const { method, params } = first.events.filter((event: any) => event.method === "session/updated").at(-1);
      const [event] = runtimeReduce(ctx, null, [{ kind: "notification", method, params }] as any).events as any[];
      return event.settings;
    };
    await first.acceptUser();
    first.ownResult();
    await first.turn;
    await first.mgr.handle("session/setSettings", { threadId: SID, mode: "full-access" });
    await first.mgr.handle("session/setSettings", { threadId: SID, mode: "plan" });
    assert.equal(saved().planReturnMode, "full-access");

    const resume = runtimePlan({ ...ctx, threadId: undefined }, { kind: "resumeThread", threadId: SID, settings: saved(), instructions: "" } as any);
    await first.mgr.handle("session/resume", (resume.action as any).call.params);
    assert.equal(first.mgr.session.permissionMode, "plan");
    assert.equal(first.mgr.session.modeBeforePlan, "bypassPermissions");
    assert.equal(first.mgr.session.allowDangerouslySkipPermissions, true);
    assert.equal(saved().planReturnMode, "full-access", "a second restart knows it too");

    await first.mgr.handle("session/setSettings", { threadId: SID, mode: "approval-required" });
    assert.equal(saved().planReturnMode, undefined);
    await first.mgr.handle("session/close", {});
  } finally {
    cleanup();
  }
}
console.log("plan mode: passed");

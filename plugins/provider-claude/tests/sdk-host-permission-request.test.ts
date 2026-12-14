import assert from "node:assert/strict";
import { createCanUseToolHandler } from "../sdk-host/controls.mjs";
import { buildPermissionPromptEvent, buildRuntimeAnswerReply } from "../src/runtimePrompts";

const RULE = { type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash", ruleContent: "opaque run:*" }] };
const SESSION_MODE = { type: "setMode", mode: "acceptEdits", destination: "session" };

function ask(toolName: string, input: Record<string, unknown>, options: Record<string, unknown> = {}) {
  const session: any = {
    sessionId: "s", permissionMode: "default", allowedTools: [], disallowedTools: [],
    knownChildren: new Map([["child", { description: "opaque helper" }]]),
  };
  const pendingControls = new Map<string, any>();
  const frames: any[] = [];
  const modes: string[] = [];
  const decision = createCanUseToolHandler({
    turnId: "t", controller: new AbortController(), getSession: () => session, isClosed: () => false, pendingControls,
    secrets: ["opaque-secret"], controlTimeoutMs: null, emit: (frame: any) => frames.push(frame), onModeChosen: (mode: string) => modes.push(mode),
  } as any)(toolName, input, { toolUseID: "u", ...options } as any) as Promise<any>;
  const frame = frames[0];
  const [event] = buildPermissionPromptEvent("s", frame.id, frame.params, "t") as any[];
  const answer = async (value: string) => {
    const reply = buildRuntimeAnswerReply(frame.method, frame.params, { kind: "choice", values: [value] });
    pendingControls.get(frame.id).settleFromClient(reply, null);
    return decision;
  };
  const value = (wanted: string) => event.permission.options.find((option: any) => option.decision === wanted)?.value;
  return { event, question: event.prompt.question as string, answer, value, session, modes };
}

// Everything Claude says about the request reaches the person.
{
  const { question } = ask("Bash", { command: "opaque command", description: "opaque purpose" }, {
    title: "Opaque title", decisionReason: "opaque reason words", blockedPath: "/opaque/outside", agentID: "child",
  });
  assert.equal(question.split("\n")[0], "Opaque title");
  for (const part of ["opaque command", "opaque purpose", "opaque reason words", "/opaque/outside", "opaque helper"]) {
    assert.ok(question.includes(part), part);
  }
  const mcp = ask("mcp__opaque_server__opaque_tool", { first: "one", nested: { second: 2 } }, { mcpServer: { name: "opaque_server", source: "project" } });
  assert.ok(mcp.question.includes("opaque_server") && mcp.question.includes("opaque_tool"));
  assert.ok(!/[{}]/.test(mcp.question), "values are words, not JSON");
}

// Internal codes and secrets stay out; a shortened command says so.
{
  assert.ok(!ask("Bash", { command: "x" }, { decisionReason: "safetyCheck" }).question.includes("safetyCheck"));
  assert.ok(!ask("Bash", { command: "echo opaque-secret" }).question.includes("opaque-secret"));
  const long = ask("Bash", { command: "a".repeat(5000) }).question;
  assert.match(long, /3000 more characters/);
}

// A lasting permission is exactly what Claude proposed, named before it is given.
{
  const offered = ask("Bash", { command: "opaque run x" }, { suggestions: [RULE] });
  assert.ok(offered.question.includes("opaque run:*"));
  const decision = await offered.answer(offered.value("allow_always"));
  assert.deepEqual(decision.updatedPermissions, [RULE]);
  assert.deepEqual(offered.session.allowedTools, []);

  const mode = ask("Edit", { file_path: "a", old_string: "x", new_string: "y" }, { suggestions: [SESSION_MODE] });
  await mode.answer(mode.value("allow_always"));
  assert.deepEqual(mode.modes, ["acceptEdits"], "a mode accepted with the permission is shown");

  const once = ask("Bash", { command: "opaque run x" }, { suggestions: [RULE] });
  assert.equal((await once.answer(once.value("allow_once"))).updatedPermissions, undefined);
}

// No lasting choice when Claude forbids it, when there is none, or when it cannot be put in words.
for (const options of [
  { suggestions: [RULE], suppressAlwaysAllowRule: true },
  { suggestions: [RULE], autoModeUnchecked: true },
  { suggestions: [] },
  { suggestions: [{ type: "opaqueUpdate", destination: "session" }] },
]) {
  assert.equal(ask("Bash", { command: "x" }, options).value("allow_always"), undefined);
}

// Rejecting covers this one request and never bans the tool.
{
  const rejected = ask("Bash", { command: "x" });
  assert.deepEqual(rejected.event.permission.options.map((option: any) => option.decision), ["allow_once", "reject_once"]);
  assert.equal((await rejected.answer(rejected.value("reject_once"))).behavior, "deny");
  assert.deepEqual(rejected.session.disallowedTools, []);
}

// defaultToNo puts Reject first and marks the allowing choices as deliberate; they still work when clicked.
{
  const careful = ask("Bash", { command: "x" }, { defaultToNo: true, suggestions: [RULE] });
  assert.equal(careful.event.prompt.options[0].value, "reject_once");
  for (const decision of ["allow_once", "allow_always"]) assert.match(careful.value(decision), /:deliberate$/);
  assert.equal((await careful.answer(careful.value("allow_once"))).behavior, "allow");
}
console.log("permission requests: passed");

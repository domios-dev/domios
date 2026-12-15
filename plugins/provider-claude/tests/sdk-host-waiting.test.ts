import assert from "node:assert/strict";
import { createCanUseToolHandler } from "../sdk-host/controls.mjs";

function handler(controlTimeoutMs: number | null) {
  const pendingControls = new Map<string, any>();
  const controller = new AbortController();
  const canUseTool = createCanUseToolHandler({
    turnId: "t", controller, getSession: () => ({ sessionId: "s" }), isClosed: () => false,
    pendingControls, secrets: [], controlTimeoutMs, emit: () => {},
  } as any);
  return { canUseTool, pendingControls, controller };
}

const ask = { questions: [{ question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }] };

for (const [tool, input] of [["AskUserQuestion", ask], ["Bash", { command: "ls" }]] as const) {
  const attended = handler(null);
  const decision = attended.canUseTool(tool, input, { toolUseID: "u" });
  const pending = [...attended.pendingControls.values()];
  assert.equal(pending.length, 1, `${tool} waits for an answer`);
  assert.equal(pending[0].timer, undefined, `${tool} arms no limit while somebody can answer`);
  attended.controller.abort();
  assert.equal((await decision).behavior, "deny", `stopping the turn ends the waiting ${tool}`);
  assert.equal(attended.pendingControls.size, 0);

  const unattended = handler(1);
  const expired = await unattended.canUseTool(tool, input, { toolUseID: "u" });
  assert.equal(expired.behavior, "deny", `a run with nobody to ask still ends its ${tool}`);
  assert.equal(unattended.pendingControls.size, 0);
}
console.log("waiting controls: passed");

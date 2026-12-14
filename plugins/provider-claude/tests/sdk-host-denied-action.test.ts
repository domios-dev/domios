import assert from "node:assert/strict";
import { createCanUseToolHandler } from "../sdk-host/controls.mjs";
import { runtimeReduce } from "../src/runtime";
import { SID, cleanup, liveTurn } from "./fixtures/live-turn";

const flush = () => new Promise((resolve) => setImmediate(resolve));

try {
  const { mgr, events, live, acceptUser, ownResult, turn } = await liveTurn();
  await acceptUser();
  live.emit({
    type: "assistant", parent_tool_use_id: null,
    message: { id: "m", content: [{ type: "tool_use", id: "call", name: "Bash", input: { command: "opaque command" } }] },
  });
  const denied = { type: "system", subtype: "permission_denied", tool_name: "Bash", message: "opaque text for the model" };
  live.emit({ ...denied, tool_use_id: "call", decision_reason_type: "classifier", decision_reason: "opaque reason" });
  live.emit({ ...denied, tool_use_id: "unknown", decision_reason_type: "classifier" });
  live.emit({ ...denied, tool_use_id: "ruled", decision_reason_type: "rule", decision_reason: "opaque rule" });
  await flush();
  await flush();
  const frames = events.filter((event) => event.method === "action/denied");
  assert.deepEqual(frames.map((frame) => frame.params.itemId), ["call", "unknown"], "only Auto mode's own refusals get a row");

  const ctx: any = {
    tabId: "tab", cwd: "/work", hostVersion: "1", epoch: 1, bindingNonce: "n", threadId: SID,
    settings: {}, claimedSends: [], activeTurns: [], threadParents: [],
  };
  const reduced = runtimeReduce(ctx, null, frames.map((frame) => ({ kind: "notification", method: frame.method, params: frame.params })) as any);
  const rows = reduced.events.flatMap((event: any) => (event.kind === "chatItem" ? [event.item] : []));
  assert.deepEqual(rows.map((row: any) => row.systemSubtype), ["action_denied", "action_denied"]);
  assert.equal(rows[0].toolInput.subject, "opaque command");
  assert.equal(rows[0].toolInput.reason, "opaque reason");
  assert.ok(!rows[1].content.includes("opaque text for the model"));

  ownResult();
  assert.equal((await turn).error, null);
  await mgr.handle("session/close", {});

  // An action Auto mode could not check goes to the person, even when a rule allows the tool.
  const pendingControls = new Map<string, any>();
  const controller = new AbortController();
  const canUseTool = createCanUseToolHandler({
    turnId: "t", controller, getSession: () => ({ sessionId: "s", allowedTools: ["Bash"] }), isClosed: () => false,
    pendingControls, secrets: [], controlTimeoutMs: null, emit: () => {},
  } as any);
  assert.equal((await canUseTool("Bash", { command: "x" }, {})).behavior, "allow");
  const unchecked = canUseTool("Bash", { command: "x" }, { autoModeUnchecked: true });
  assert.equal(pendingControls.size, 1);
  controller.abort();
  assert.equal((await unchecked).behavior, "deny");
} finally {
  cleanup();
}
console.log("denied actions: passed");

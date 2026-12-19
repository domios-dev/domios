import assert from "node:assert/strict";
import { codexAccessNotice, codexEffectiveSettings } from "../src/runtimeSettings";

// Where Full access is forbidden the chat shows the access it really got, and the person is told.
const requested = { mode: "full-access" };
for (const [approvalPolicy, type, mode] of [
  ["never", "dangerFullAccess", "full-access"],
  ["on-request", "workspaceWrite", "auto-accept-edits"],
  ["on-request", "readOnly", "approval-required"],
] as const) {
  const loaded = codexEffectiveSettings(requested, { approvalPolicy, approvalsReviewer: "user", sandbox: { type } });
  assert.equal(loaded.mode, mode);
  assert.equal(codexAccessNotice("thread", requested, loaded).length, mode === "full-access" ? 0 : 1);
}
assert.equal(codexEffectiveSettings(requested, {}).mode, "full-access", "a reply that names no policy changes nothing");
assert.deepEqual(codexAccessNotice("thread", { mode: "auto" }, { mode: "approval-required" }), []);
console.log("forbidden Full access passed");

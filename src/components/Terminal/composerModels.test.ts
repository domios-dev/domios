import assert from "node:assert/strict";
import { test } from "node:test";
import { composerPickerState, createApprovalLatch, recallPrompt, approvalActions, approvalHotkey, rememberPrompt, swapStash } from "./composerModels";
import { modelSwitchLabel, supportsLiveModelSwitch } from "../../lib/modelSwitch";

test("approval docking orders allow, always allow, then reject, and its keys follow that order", () => {
  const prompt = { question: "opaque", options: [{ label: "C", value: "reject" }, { label: "A", value: "once" }, { label: "B", value: "always" }] };
  assert.deepEqual(approvalActions(prompt).map(({ value, hotkey }) => [value, hotkey]), [["once", 1], ["always", 2], ["reject", 3]]);
  assert.equal(approvalHotkey(prompt, 1, false), "once");
  assert.equal(approvalHotkey(prompt, 3, false), "reject");
  assert.equal(approvalHotkey(prompt, 9, false), undefined);
  assert.equal(approvalHotkey({ ...prompt, multi_select: true }, 1, false), undefined);
  assert.equal(approvalHotkey({ ...prompt, elicitation: { mode: "url", message: "opaque", url: "https://example.com", host: "example.com" } }, 1, false), undefined);
});

test("no key allows a request that must be allowed deliberately, and rejecting it keeps its number", () => {
  const prompt = { question: "opaque", options: [{ label: "Reject", value: "reject_once" }, { label: "Allow once", value: "allow_once:deliberate" }] };
  const keyed = approvalActions(prompt).map(({ hotkey }) => approvalHotkey(prompt, hotkey, true)).filter(Boolean);
  assert.deepEqual(keyed, ["reject_once"]);
});

test("a permission key works only for a button that is on screen", () => {
  const prompt = { question: "opaque", options: [{ label: "A", value: "once" }, { label: "Never", value: "reject_always" }] };
  assert.equal(approvalHotkey(prompt, 2, false), undefined);
  assert.equal(approvalHotkey(prompt, 2, true), "reject_always");
});

test("recall retains distinct submitted prompts within a bounded stack", () => {
  assert.deepEqual(rememberPrompt(["a"], "a"), ["a"]);
  assert.deepEqual(rememberPrompt(["a"], " "), ["a"]);
  assert.deepEqual(rememberPrompt(["a"], "b"), ["a", "b"]);
  assert.equal(rememberPrompt(Array.from({ length: 50 }, (_, i) => String(i)), "next").length, 50);
});

test("stash swaps without discarding an existing draft", () => {
  const first = swapStash("draft", "");
  assert.deepEqual(first, { draft: "", stashed: "draft" });
  assert.deepEqual(swapStash("new", first.stashed), { draft: "draft", stashed: "new" });
});

test("model switching remains unavailable without a declaration", () => {
  assert.equal(supportsLiveModelSwitch(undefined), false);
  assert.equal(modelSwitchLabel("next_turn"), "Next turn");
  assert.equal(modelSwitchLabel(undefined), "Unavailable");
});

test("recall traverses history and restores the draft on ArrowDown", () => {
  const first = recallPrompt(["a", "b"], null, "draft", -1);
  assert.equal(first.text, "b");
  const second = recallPrompt(["a", "b"], first.position, "b", -1);
  assert.equal(second.text, "a");
  const next = recallPrompt(["a", "b"], second.position, "a", 1);
  assert.equal(next.text, "b");
  assert.equal(recallPrompt(["a", "b"], next.position, "b", 1).text, "draft");
});

test("approval latch permits one response across competing UI actions", () => {
  const latch = createApprovalLatch();
  assert.equal(latch.claim(), true);
  assert.equal(latch.claim(), false);
  assert.equal(latch.claim(), false);
  assert.equal(createApprovalLatch().claim(), true);
});

test("picker gates unknown declarations and keeps unimplemented backend controls off", () => {
  assert.deepEqual(composerPickerState(undefined, undefined), { modelEnabled: false, fastEnabled: false, runtimeMode: "unavailable" });
  assert.deepEqual(composerPickerState("unsupported", true), { modelEnabled: false, fastEnabled: false, runtimeMode: "launch_flag" });
  for (const mode of ["live", "restart_resume", "next_turn"]) {
    assert.deepEqual(composerPickerState(mode, false), { modelEnabled: true, fastEnabled: false, runtimeMode: "unavailable" });
  }
  assert.equal(composerPickerState("unknown-protocol", false).modelEnabled, false);
});

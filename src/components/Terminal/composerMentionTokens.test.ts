import assert from "node:assert/strict";
import { referenceMarkerText } from "../../../packages/chat-ui/src/codeterm/referenceMarkers";
import { canonicalMentionSlice, MentionTokenModel, mentionArrowTarget, mentionDeletionRange, normalizePastedMentions, projectMentionDraft, snapMentionSelection } from "./composerMentionTokens";
import { formatAttachmentMarker } from "@codeterm/chat-core";

const marker = '<domios id="tab-1" type="tab" />';
let title = "Elgar";
const model = new MentionTokenModel(`Ask ${marker} now`, () => title);
assert.equal(model.current.text, "Ask @Elgar now");
assert.equal(model.current.canonical, `Ask ${marker} now`);
const tokens = model.current.tokens;
assert.deepEqual(snapMentionSelection(tokens, 5, 5), { start: 4, end: 4 });
assert.deepEqual(snapMentionSelection(tokens, 8, 8), { start: 10, end: 10 });
assert.deepEqual(snapMentionSelection(tokens, 6, 8), { start: 4, end: 10 });
assert.deepEqual(snapMentionSelection(tokens, 0, 7), { start: 0, end: 10 });
assert.equal(mentionArrowTarget(tokens, 4, "ArrowRight"), 10);
assert.equal(mentionArrowTarget(tokens, 10, "ArrowLeft"), 4);
assert.deepEqual(mentionDeletionRange(tokens, 10, 10, "Backspace"), { start: 4, end: 10 });
assert.deepEqual(mentionDeletionRange(tokens, 4, 4, "Delete"), { start: 4, end: 10 });
assert.deepEqual(mentionDeletionRange(tokens, 11, 11, "Backspace", model.current.text), { start: 4, end: 10 });
assert.equal(mentionDeletionRange(tokens, 14, 14, "Backspace", model.current.text), null);
assert.equal(canonicalMentionSlice(model.current, 4, 10), marker);
assert.equal(canonicalMentionSlice(model.current, 0, 14), `Ask ${marker} now`);

model.prepare(4, 10, "");
assert.equal(model.change("Ask  now").canonical, "Ask  now");
assert.equal(model.change("Ask @Elgar now", "historyUndo").canonical, `Ask ${marker} now`);
assert.equal(model.change("Ask  now", "historyRedo").canonical, "Ask  now");
model.change("Ask @Elgar now", "historyUndo");
assert.equal(model.change("Please ask @Elgar now").canonical, `Please ask ${marker} now`);
assert.equal(model.change("Please ask @Elgar later").canonical, `Please ask ${marker} later`);
title = "Renamed";
assert.equal(model.sync(model.current.canonical).text, "Please ask @Elgar later");
model.prepare(11, 17, "Anna");
assert.equal(model.change("Please ask Anna later").canonical, "Please ask Anna later");
assert.equal(model.change("Please ask @Elgar later", "historyUndo").canonical, `Please ask ${marker} later`);

const pasted = normalizePastedMentions("See @Old (tab tab-1) and (tab tab-2)");
assert.equal(pasted, `See ${referenceMarkerText("tab", "tab-1")} and ${referenceMarkerText("tab", "tab-2")}`);
assert.equal(projectMentionDraft(pasted, id => id === "tab-1" ? "Elgar" : "Iris").text, "See @Elgar and @Iris");
assert.equal(projectMentionDraft(`Example: \`${marker}\``, () => "Elgar").tokens.length, 0);

const sameNames = new MentionTokenModel("", () => "Twin");
sameNames.prepare(0, 0, referenceMarkerText("tab", "first")); sameNames.change("@Twin");
sameNames.prepare(0, 5, ""); sameNames.change("");
sameNames.prepare(0, 0, referenceMarkerText("tab", "second")); sameNames.change("@Twin");
sameNames.change("", "historyUndo");
assert.equal(sameNames.change("@Twin", "historyUndo").canonical, referenceMarkerText("tab", "first"));
sameNames.change("", "historyRedo");
assert.equal(sameNames.change("@Twin", "historyRedo").canonical, referenceMarkerText("tab", "second"));

let liveTitle = "Old";
const renamed = new MentionTokenModel(`${marker} `, () => liveTitle);
liveTitle = "New";
renamed.prepare(5, 5, `${marker} `, { id: "tab-1", title: "New" });
assert.equal(renamed.change("@Old @New ").text, "@Old @New ", "new insert freezes its own title independently");
renamed.prepare(5, 9, ""); renamed.change("@Old  ");
assert.equal(renamed.change("@Old @New ", "historyUndo").text, "@Old @New ");
console.log("Mention token projection, atomic ranges, clipboard slices, paste, rename and undo/redo identity checks passed");

const filePath = String.raw`C:\tmp\file.txt`;
const fileMarker = formatAttachmentMarker(filePath);
const fileModel = new MentionTokenModel(`See ${fileMarker} here`, () => "Tab");
assert.equal(fileModel.current.text, "See @file.txt here");
assert.equal(canonicalMentionSlice(fileModel.current, 4, 13), fileMarker);
assert.deepEqual(snapMentionSelection(fileModel.current.tokens, 6, 9), { start: 4, end: 13 });
assert.deepEqual(mentionDeletionRange(fileModel.current.tokens, 13, 13, "Backspace"), { start: 4, end: 13 });
fileModel.prepare(4, 13, "");
assert.equal(fileModel.change("See  here").canonical, "See  here");
assert.equal(fileModel.change("See @file.txt here", "historyUndo").canonical, `See ${fileMarker} here`);
assert.equal(normalizePastedMentions(`"${filePath}"`), fileMarker);
assert.equal(normalizePastedMentions(JSON.stringify(filePath)), fileMarker);
assert.equal(projectMentionDraft(`\`${fileMarker}\``, () => "Tab").tokens.length, 0);

const taskMarker = '<domios id="task_c3c9hm" plan="pl_7lsisa" type="task" />';
const taskModel = new MentionTokenModel(`Before ${taskMarker} after`, () => "COD-42 Fix drafts");
assert.equal(taskModel.current.text, "Before @COD-42 Fix drafts after");
assert.equal(canonicalMentionSlice(taskModel.current, 7, 25), taskMarker);
taskModel.prepare(7, 25, "replacement");
assert.equal(taskModel.change("Before replacement after").canonical, "Before replacement after");
assert.equal(taskModel.change("Before @COD-42 Fix drafts after", "historyUndo").canonical, `Before ${taskMarker} after`);
for (const raw of [
  `\`${taskMarker}\``,
  `~~~xml\n${taskMarker}\n~~~`,
  '<domios type="task" id="task_c3c9hm" plan="pl_7lsisa"',
  '<domios type="task" id="task_c3c9hm" path="/private" />',
  '<domios type="task" id="task_c3c9hm" onclick="run()" />',
]) {
  assert.equal(projectMentionDraft(raw, () => "Task").text, raw);
}

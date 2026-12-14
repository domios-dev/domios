import assert from "node:assert/strict";
import { runtimeAnswer, runtimeElicitation } from "../src/runtimePrompts";

const METHOD = "item/tool/requestUserInput";
const params = { threadId: "t", turnId: "u", questions: [
  { id: "a", header: "A", question: "Pick", isOther: false, isSecret: false, options: [{ label: "One", description: "First" }] },
  { id: "b", header: "B", question: "Key", isOther: false, isSecret: true, options: null },
] };

assert.deepEqual(runtimeElicitation(METHOD, params), { mode: "questions", message: "Pick\nKey", questions: [
  { id: "a", header: "A", question: "Pick", multiSelect: false, allowCustom: false, options: [{ label: "One", description: "First" }] },
  { id: "b", header: "B", question: "Key", multiSelect: false, secret: true, options: [] },
] });

const answer = (answers: Record<string, string>) =>
  runtimeAnswer(METHOD, params, "m", { kind: "text", text: JSON.stringify({ action: "answer", answers }) });
assert.deepEqual(answer({ a: "One", b: "own text" }), { answers: { a: { answers: ["One"] }, b: { answers: ["own text"] } } });
assert.throws(() => answer({ a: "Two", b: "own text" }), "a list without an own-text choice takes only its options");
assert.throws(() => answer({ a: "One" }), "every question needs its own answer");
assert.throws(() => answer({ a: "One", b: "x", c: "y" }), "an unknown question is refused");

const native = { questions: [{ id: "q", question: "Choose", options: [{ value: "native", label: "Display" }] }] };
const reply = (value: string) =>
  runtimeAnswer(METHOD, native, "n", { kind: "text", text: JSON.stringify({ action: "answer", answers: { q: value } }) });
assert.deepEqual(reply("Display"), { answers: { q: { answers: ["native"] } } });
assert.deepEqual(reply("My own words"), { answers: { q: { answers: ["My own words"] } } });
assert.throws(() => reply(" "));
console.log("codex blocking questions: passed");

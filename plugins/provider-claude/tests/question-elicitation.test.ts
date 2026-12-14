import assert from "node:assert/strict";
import fs from "node:fs";
import { buildQuestionPromptEvent } from "../src/runtimePrompts";

// The daemon's question_answers tests read this same file, so both sides agree on the real shape.
const { withoutIds: fixture } = JSON.parse(fs.readFileSync(new URL("../../../tests/fixtures/question-elicitation.json", import.meta.url), "utf8"));
const [event] = buildQuestionPromptEvent("thread", "request", fixture.params);
assert.ok(event?.kind === "prompt");
assert.deepEqual(event.elicitation, fixture.elicitation);
console.log("claude question elicitation: passed");

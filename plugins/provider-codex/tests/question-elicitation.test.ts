import assert from "node:assert/strict";
import fs from "node:fs";
import { runtimeElicitation } from "../src/runtimePrompts";

// The daemon's question_answers tests read this same file, so both sides agree on the real shape.
const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/question-elicitation.json", import.meta.url), "utf8"));
assert.deepEqual(runtimeElicitation("item/tool/requestUserInput", fixture.params), fixture.elicitation);
console.log("codex question elicitation: passed");

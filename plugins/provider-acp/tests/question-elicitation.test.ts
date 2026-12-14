import assert from "node:assert/strict";
import fs from "node:fs";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { runtimePrompt } from "../src/runtimePrompts";

// The daemon's question_answers tests read this same file, so both sides agree on the real shape.
const { formSchema: fixture } = JSON.parse(fs.readFileSync(new URL("../../../tests/fixtures/question-elicitation.json", import.meta.url), "utf8"));
const context = { threadId: fixture.params.sessionId } as RuntimeContext;
assert.deepEqual(runtimePrompt(context, "elicitation/create", fixture.params)?.elicitation, fixture.elicitation);
console.log("acp question elicitation: passed");

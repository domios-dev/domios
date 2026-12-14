import assert from "node:assert/strict";
import { test } from "node:test";
import { askedQuestionLabel, askedQuestions, sentAnswerText } from "./questionCalls";
import { toolCallSummaryLine } from "./toolRuns";
import type { ToolEvent } from "./toolEvents";

function call(toolInput: Record<string, unknown>, result?: string): ToolEvent {
  return {
    id: "q", phase: "call", status: result ? "success" : "pending", kind: "generic", summary: JSON.stringify(toolInput), result,
    message: { id: "q", type: "tool_call", content: "", toolName: "Ask", toolInput },
  };
}

const two = { questions: [{ question: "Which color?" }, { question: "Which size?" }] };

test("an open question reads as its own text, never as its input", () => {
  assert.deepEqual(askedQuestions(call(two)), [{ question: "Which color?" }, { question: "Which size?" }]);
  assert.equal(toolCallSummaryLine(call(two)), "Which color? · Which size?");
});

test("each answer is taken from beside its own question", () => {
  const result = 'Answered: "Which color?"="Red, "dark"", "Which size?"="Small". You can now continue.';
  assert.deepEqual(askedQuestions(call(two, result)), [
    { question: "Which color?", answer: 'Red, "dark"' }, { question: "Which size?", answer: "Small" },
  ]);
  assert.equal(askedQuestionLabel(call({ ...two, answers: { "Which color?": "Blue", "Which size?": ["S", "M"] } })),
    "Which color? → Blue · Which size? → S, M");
});

test("a secret answer never shows, whichever way the provider marks the question", () => {
  const input = { questions: [{ question: "Which key?", isSecret: true }, { question: "Which size?" }, { question: "Which token?", secret: true }] };
  const result = '"Which key?"="hunter2", "Which size?"="S", "Which token?"="t0ken". You can now continue.';
  const answers = { "Which key?": "hunter2", "Which size?": "S", "Which token?": "t0ken" };
  for (const event of [call(input, result), call({ ...input, answers })]) {
    assert.deepEqual(askedQuestions(event)?.map(({ answer }) => answer), ["Hidden answer", "S", "Hidden answer"]);
    assert.doesNotMatch(askedQuestionLabel(event)!, /hunter2|t0ken/);
  }
  assert.equal(askedQuestions(call(input))?.[0].answer, undefined);
});

test("an answer sent as a message reads in plain words, other JSON stays as written", () => {
  assert.equal(sentAnswerText('{"answers":[{"questionId":"q","text":"but darker","values":["Red"]}],"itemId":"i"}'), "Red, but darker");
  for (const other of ['{"answers":[]}', '{"answers":[{"questionId":"q","values":[]}],"itemId":"i"}', '{"answers":[1],"itemId":"i"}', "hello"]) {
    assert.equal(sentAnswerText(other), undefined);
  }
});

test("a refusal carries no answer and other tools are not questions", () => {
  assert.deepEqual(askedQuestions(call(two, "The question was cancelled.")), [{ question: "Which color?" }, { question: "Which size?" }]);
  assert.equal(askedQuestions(call({ questions: ["plain"] })), null);
  assert.equal(askedQuestions(call({ command: "ls" })), null);
});

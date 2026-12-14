import assert from "node:assert/strict";
import { test } from "node:test";
import type { PromptQuestionItem } from "../../lib/types";
import {
  answersOnClick, answerWithText, isTypedAnswer, optionDetail, questionAnswerPayload, toggleAnswer, type QuestionDrafts,
} from "./questionAnswerModel";

const color: PromptQuestionItem = { id: "color", header: "Color", question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] };
const sizes: PromptQuestionItem = { id: "sizes", header: "Sizes", question: "Which sizes?", options: [{ label: "S" }, { label: "M" }], multiSelect: true };
const payload = (answers: object) => JSON.stringify({ action: "answer", answers });

function typed(questions: PromptQuestionItem[], drafts: QuestionDrafts, text: string): QuestionDrafts {
  const result = answerWithText(questions, drafts, text);
  assert.ok("drafts" in result, "expected the text to be taken");
  return result.drafts;
}

test("only one single-choice question answers on click", () => {
  assert.equal(answersOnClick([color]), true);
  assert.equal(answersOnClick([sizes]), false);
  assert.equal(answersOnClick([color, sizes]), false);
});

test("typed text fills the first unanswered question, then the last one", () => {
  const first = typed([color, sizes], {}, " Green ");
  assert.equal(questionAnswerPayload([color, sizes], first), null);
  const both = typed([color, sizes], first, "XL");
  assert.equal(questionAnswerPayload([color, sizes], both), payload({ color: "Green", sizes: ["XL"] }));
  const skipped = typed([color, sizes], toggleAnswer({}, color, "Blue"), "m");
  assert.equal(questionAnswerPayload([color, sizes], skipped), payload({ color: "Blue", sizes: ["M"] }));
});

test("typed text adds to chosen options and never sends an option twice", () => {
  const chosen = toggleAnswer({}, sizes, "S");
  assert.equal(questionAnswerPayload([sizes], typed([sizes], chosen, "XL")), payload({ sizes: ["S", "XL"] }));
  assert.equal(questionAnswerPayload([sizes], typed([sizes], chosen, "s")), payload({ sizes: ["S"] }));
  assert.equal(questionAnswerPayload([sizes], toggleAnswer(chosen, sizes, "S")), null);
});

test("a closed list accepts only its own options", () => {
  const closed = { ...color, allowCustom: false };
  assert.ok("refusal" in answerWithText([closed], {}, "Green"));
  assert.equal(questionAnswerPayload([closed], typed([closed], {}, "blue")), payload({ color: "Blue" }));
});

test("composer text reaches a secret question only as a hidden answer, after the visible ones", () => {
  const secret: PromptQuestionItem = { id: "key", header: "Key", question: "Which key?", options: [], secret: true };
  assert.equal(answersOnClick([secret]), false);
  const color1 = typed([secret, color], {}, "Green");
  assert.equal(questionAnswerPayload([secret, color], color1), null);
  for (const [questions, drafts] of [[[secret], {}], [[secret, color], color1]] as const) {
    const result = answerWithText(questions, drafts, "hunter2");
    assert.ok("hidden" in result && result.hidden);
  }
  const both = typed([secret, color], color1, "hunter2");
  assert.equal(questionAnswerPayload([secret, color], typed([secret, color], both, "Blue")), payload({ key: "hunter2", color: "Blue" }));
});

test("files, quotes and commands are messages, a path is an answer", () => {
  const draft = { text: "Green", attachments: 0, quoted: false, hasCapsules: false };
  assert.equal(isTypedAnswer(draft), true);
  assert.equal(isTypedAnswer({ ...draft, text: "/tmp/out" }), true);
  assert.equal(isTypedAnswer({ ...draft, text: "/compact now" }), false);
  assert.equal(isTypedAnswer({ ...draft, attachments: 1 }), false);
  assert.equal(isTypedAnswer({ ...draft, quoted: true }), false);
  assert.equal(isTypedAnswer({ ...draft, hasCapsules: true }), false);
});

test("a description that repeats the label is dropped", () => {
  assert.equal(optionDetail({ label: "Use Red", description: "use red." }), null);
  assert.equal(optionDetail({ label: "Red", description: "Matches the logo" }), "Matches the logo");
});

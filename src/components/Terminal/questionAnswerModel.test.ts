import assert from "node:assert/strict";
import { test } from "node:test";
import type { PromptQuestionItem } from "../../lib/types";
import {
  answersOnClick, answerWithText, isTypedAnswer, namesCommand, numberedOption, optionDetail, questionAnswerPayload, questionPlaceholder, removeCustom,
  toggleAnswer, type QuestionDrafts,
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
  assert.equal(questionAnswerPayload([secret, color], both), payload({ key: "hunter2", color: "Green" }));
});

test("more text never replaces an answer that is already there", () => {
  const chosen = toggleAnswer(toggleAnswer({}, color, "Blue"), sizes, "S");
  const result = answerWithText([color, sizes], chosen, "Green");
  assert.ok("refusal" in result && result.refusal);
});

test("a lone number means the option with that number, when there is one", () => {
  assert.equal(questionAnswerPayload([color], typed([color], {}, "2")), payload({ color: "Blue" }));
  assert.equal(questionAnswerPayload([color], typed([color], {}, "3")), payload({ color: "3" }));
  assert.equal(questionAnswerPayload([sizes], typed([sizes], toggleAnswer({}, sizes, "S"), "2")), payload({ sizes: ["S", "M"] }));
  const counts: PromptQuestionItem = { id: "n", header: "N", question: "How many?", options: [{ label: "2" }, { label: "1" }] };
  assert.equal(questionAnswerPayload([counts], typed([counts], {}, "1")), payload({ n: "1" }));
  assert.equal(numberedOption(color, "0"), undefined);
});

test("where several choices are allowed every typed text is one more choice", () => {
  const both = typed([sizes], typed([sizes], toggleAnswer({}, sizes, "S"), "XL"), "XXL");
  assert.equal(questionAnswerPayload([sizes], both), payload({ sizes: ["S", "XL", "XXL"] }));
  assert.equal(questionAnswerPayload([sizes], removeCustom(both, sizes, "XL")), payload({ sizes: ["S", "XXL"] }));
});

test("the placeholder offers own words only where they are accepted", () => {
  assert.equal(questionPlaceholder([{ ...color, allowCustom: false }]), "Choose above");
  assert.equal(questionPlaceholder([{ ...color, allowCustom: false }, sizes]), "Choose above or type your answer");
});

test("only a command the agent has counts as one", () => {
  const commands = [{ name: "/compact" }, { name: "/review" }];
  assert.equal(namesCommand("/compact now", commands), true);
  for (const text of ["/README.md", "/tmp/out", "compact", "/unknown"]) assert.equal(namesCommand(text, commands), false);
});

test("files, quotes and commands are messages", () => {
  const draft = { text: "Green", attachments: 0, quoted: false, hasCapsules: false, command: false };
  assert.equal(isTypedAnswer(draft), true);
  assert.equal(isTypedAnswer({ ...draft, command: true }), false);
  assert.equal(isTypedAnswer({ ...draft, attachments: 1 }), false);
  assert.equal(isTypedAnswer({ ...draft, quoted: true }), false);
  assert.equal(isTypedAnswer({ ...draft, hasCapsules: true }), false);
});

test("a description that repeats the label is dropped", () => {
  assert.equal(optionDetail({ label: "Use Red", description: "use red." }), null);
  assert.equal(optionDetail({ label: "Red", description: "Matches the logo" }), "Matches the logo");
});

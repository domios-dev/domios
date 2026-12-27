import type { PromptQuestionItem } from "../../lib/types";
import { t } from "../../i18n";

export interface QuestionDraft {
  selected: readonly string[];
  /** The person's own words: one entry, or several where several choices are allowed. */
  custom: readonly string[];
}
export type QuestionDrafts = Readonly<Record<string, QuestionDraft>>;

/** What the composer may do with typed text while this exact question is open. */
export interface OpenQuestion {
  placeholder: string;
  /** "sent" and "kept" consumed the text, "hidden" as a secret; "closed" proves it was not an answer; "refused" leaves it to the person. */
  answerText: (text: string) => Promise<"sent" | "kept" | "hidden" | "closed" | "refused">;
  /** A secret is asked for: true when the draft stays in the composer, because sending it would show it. */
  keepsBack: (plainText: boolean) => boolean;
  /** Enter in an empty composer: sends the answers once every question has one. */
  submit: () => void;
  /** Something other than an answer was sent from the composer. */
  passedBy: () => void;
}

const EMPTY: QuestionDraft = { selected: [], custom: [] };

export function questionDraft(drafts: QuestionDrafts, id: string): QuestionDraft {
  return drafts[id] ?? EMPTY;
}

/** A click answers at once only when nothing else is left to say. */
export function answersOnClick(questions: readonly PromptQuestionItem[]): boolean {
  return questions.length === 1 && questions[0].multiSelect !== true && questions[0].secret !== true;
}

const toggled = (items: readonly string[], item: string) => items.includes(item) ? items.filter((other) => other !== item) : [...items, item];

export function toggleAnswer(drafts: QuestionDrafts, question: PromptQuestionItem, label: string): QuestionDrafts {
  const current = questionDraft(drafts, question.id);
  const selected = toggled(current.selected, label);
  const next = question.multiSelect ? { ...current, selected } : { selected: selected.slice(-1), custom: [] };
  return { ...drafts, [question.id]: next };
}

export function removeCustom(drafts: QuestionDrafts, question: PromptQuestionItem, text: string): QuestionDrafts {
  const current = questionDraft(drafts, question.id);
  return { ...drafts, [question.id]: { ...current, custom: current.custom.filter((item) => item !== text) } };
}

export function isAnswered(drafts: QuestionDrafts, question: PromptQuestionItem): boolean {
  const draft = questionDraft(drafts, question.id);
  return draft.selected.length > 0 || draft.custom.some((text) => text.length > 0);
}

/** Typed text and number keys go to the first question without an answer, a secret one last; an answer is never replaced, only a list grows. */
export function nextQuestion(questions: readonly PromptQuestionItem[], drafts: QuestionDrafts): PromptQuestionItem | undefined {
  const open = questions.filter((item) => !isAnswered(drafts, item));
  const grows = questions.length === 1 && questions[0].multiSelect ? questions[0] : undefined;
  return open.find((item) => !item.secret) ?? open[0] ?? grows;
}

/** The option a typed number or a digit key names, counted from 1 as in a terminal. */
export function numberedOption(question: PromptQuestionItem, text: string): string | undefined {
  return /^[1-9]\d?$/.test(text) ? question.options[Number(text) - 1]?.label : undefined;
}

export function answerWithText(
  questions: readonly PromptQuestionItem[],
  drafts: QuestionDrafts,
  text: string,
): { drafts: QuestionDrafts; hidden?: true } | { refusal: string } {
  const answer = text.trim();
  const question = nextQuestion(questions, drafts);
  if (!answer) return { refusal: "Type an answer first." };
  if (!question) return { refusal: "Every question has an answer. Press Answer to send them, or change one above." };
  if (question.secret) return { drafts: setSecret(drafts, question, text), hidden: true };
  const option = question.options.find((item) => item.label.toLowerCase() === answer.toLowerCase())?.label
    ?? numberedOption(question, answer);
  if (option === undefined && question.allowCustom === false) return { refusal: "This question takes only the answers above. Choose one of them." };
  const base = question.multiSelect ? questionDraft(drafts, question.id) : EMPTY;
  const add = (items: readonly string[], item: string) => items.includes(item) ? items : [...items, item];
  const next = option !== undefined
    ? { ...base, selected: add(base.selected, option) }
    : { ...base, custom: add(base.custom, answer) };
  return { drafts: { ...drafts, [question.id]: next } };
}

export function setSecret(drafts: QuestionDrafts, question: PromptQuestionItem, text: string): QuestionDrafts {
  return { ...drafts, [question.id]: { selected: [], custom: [text] } };
}

/** The wire answer, or null while a question still has none. */
export function questionAnswerPayload(questions: readonly PromptQuestionItem[], drafts: QuestionDrafts): string | null {
  const answers: Record<string, string | string[]> = {};
  for (const question of questions) {
    if (!isAnswered(drafts, question)) return null;
    const draft = questionDraft(drafts, question.id);
    const values = [...draft.selected, ...draft.custom];
    answers[question.id] = question.multiSelect ? values : values[0];
  }
  return JSON.stringify({ action: "answer", answers });
}

const comparable = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The description only when it adds something to the label. */
export function optionDetail(option: { label: string; description?: string }): string | null {
  const description = option.description?.trim() ?? "";
  const said = comparable(description);
  return said && !comparable(option.label).includes(said) ? description : null;
}

export function questionPlaceholder(questions: readonly PromptQuestionItem[]): string {
  if (questions.every((question) => question.secret)) return t("Type the secret answer in the hidden field above");
  if (questions.every((question) => question.secret || question.allowCustom === false)) return t("Choose above");
  return questions.some((question) => question.options.length > 0) ? t("Choose above or type your answer") : t("Type your answer");
}

/** Plain words only: files, quotes and the agent's own commands keep their ordinary route. */
export function isTypedAnswer(draft: {
  text: string;
  attachments: number;
  quoted: boolean;
  hasCapsules: boolean;
  command: boolean;
}): boolean {
  return Boolean(draft.text.trim()) && draft.attachments === 0 && !draft.quoted && !draft.hasCapsules && !draft.command;
}

/** Whether the text starts with a command this agent has; "/README.md" is only text. */
export function namesCommand(text: string, commands: readonly { name: string }[]): boolean {
  const first = text.trim().split(/\s/, 1)[0].toLowerCase();
  return first.startsWith("/") && commands.some((command) => command.name.toLowerCase() === first);
}

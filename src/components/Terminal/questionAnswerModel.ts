import type { PromptQuestionItem } from "../../lib/types";

export interface QuestionDraft {
  selected: readonly string[];
  custom: string;
}
export type QuestionDrafts = Readonly<Record<string, QuestionDraft>>;

/** What the composer may do with typed text while this exact question is open. */
export interface OpenQuestion {
  placeholder: string;
  /** "sent" and "kept" consumed the text, "hidden" as a secret; "closed" proves it was not an answer; "refused" leaves it to the person. */
  answerText: (text: string) => Promise<"sent" | "kept" | "hidden" | "closed" | "refused">;
}

const EMPTY: QuestionDraft = { selected: [], custom: "" };

export function questionDraft(drafts: QuestionDrafts, id: string): QuestionDraft {
  return drafts[id] ?? EMPTY;
}

/** A click answers at once only when nothing else is left to say. */
export function answersOnClick(questions: readonly PromptQuestionItem[]): boolean {
  return questions.length === 1 && questions[0].multiSelect !== true && questions[0].secret !== true;
}

export function toggleAnswer(drafts: QuestionDrafts, question: PromptQuestionItem, label: string): QuestionDrafts {
  const current = questionDraft(drafts, question.id);
  const chosen = current.selected.includes(label);
  const next = question.multiSelect
    ? { ...current, selected: chosen ? current.selected.filter((item) => item !== label) : [...current.selected, label] }
    : { selected: chosen ? [] : [label], custom: "" };
  return { ...drafts, [question.id]: next };
}

export function isAnswered(drafts: QuestionDrafts, question: PromptQuestionItem): boolean {
  const draft = questionDraft(drafts, question.id);
  return draft.selected.length > 0 || draft.custom.length > 0;
}

/** Typed text goes to the first question without an answer, or to the last one when all have an answer; a secret one comes last and stays hidden. */
export function answerWithText(
  questions: readonly PromptQuestionItem[],
  drafts: QuestionDrafts,
  text: string,
): { drafts: QuestionDrafts; hidden?: true } | { refusal: string } {
  const answer = text.trim();
  const open = questions.filter((item) => !isAnswered(drafts, item));
  const visible = questions.filter((item) => !item.secret);
  const question = open.find((item) => !item.secret) ?? open[0] ?? visible[visible.length - 1] ?? questions[questions.length - 1];
  if (!question || !answer) return { refusal: "Type an answer first." };
  if (question.secret) return { drafts: setSecret(drafts, question, text), hidden: true };
  const option = question.options.find((item) => item.label.toLowerCase() === answer.toLowerCase());
  if (!option && question.allowCustom === false) return { refusal: "This question takes only the answers above. Choose one of them." };
  const current = questionDraft(drafts, question.id);
  const base = question.multiSelect ? current : EMPTY;
  const next = option
    ? { ...base, selected: base.selected.includes(option.label) ? base.selected : [...base.selected, option.label] }
    : { ...base, custom: answer };
  return { drafts: { ...drafts, [question.id]: next } };
}

export function setSecret(drafts: QuestionDrafts, question: PromptQuestionItem, custom: string): QuestionDrafts {
  return { ...drafts, [question.id]: { selected: [], custom } };
}

/** The wire answer, or null while a question still has none. */
export function questionAnswerPayload(questions: readonly PromptQuestionItem[], drafts: QuestionDrafts): string | null {
  const answers: Record<string, string | string[]> = {};
  for (const question of questions) {
    if (!isAnswered(drafts, question)) return null;
    const draft = questionDraft(drafts, question.id);
    const values = [...draft.selected, ...(draft.custom ? [draft.custom] : [])];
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
  if (questions.every((question) => question.secret)) return "Type the secret answer in the hidden field above";
  return questions.some((question) => question.options.length > 0) ? "Choose above or type your answer" : "Type your answer";
}

/** Plain words only: files, quotes and slash commands keep their ordinary route. */
export function isTypedAnswer(draft: {
  text: string;
  attachments: number;
  quoted: boolean;
  hasCapsules: boolean;
}): boolean {
  if (!draft.text.trim() || draft.attachments > 0 || draft.quoted || draft.hasCapsules) return false;
  return !/^\/[\w:.-]+(?:\s|$)/.test(draft.text.trim());
}

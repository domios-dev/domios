import { useRef, useState } from "react";
import { Check, CornerDownLeft } from "lucide-react";
import { emptyQuestionSelection, questionOptionValue, selectQuestionOption, selectQuestionFreeText,
  questionAnswerSelection, questionAnswerText, t, type InteractiveQuestion as Question } from "@codeterm/chat-core";


export interface InteractiveAnswerHandler {
  (text: string, element: Question, selection: { values: string[]; text?: string }): void | Promise<void>;
}

export function InteractiveQuestion({
  question,
  onAnswer,
  answered,
  answerText,
}: {
  question: Question;
  onAnswer?: InteractiveAnswerHandler;
  /** Externally-driven answered state (kept across remounts via message id). */
  answered?: boolean;
  answerText?: string;
}) {
  const [selected, setSelected] = useState(emptyQuestionSelection);
  const [submitted, setSubmitted] = useState(false);
  const [sending, setSending] = useState(false);
  const pending = useRef(false);
  const isAnswered = answered || submitted;
  const toggle = (value: string) => {
    if (isAnswered || sending) return;
    setSelected((previous) => selectQuestionOption(question, previous, value));
  };
  const composedAnswer = questionAnswerText(question, selected);

  const canSubmit = !isAnswered && !sending && composedAnswer.length > 0 && !!onAnswer;

  const submit = async () => {
    if (!canSubmit || !onAnswer || pending.current) return;
    pending.current = true;
    setSending(true);
    try {
      await onAnswer(composedAnswer, question, questionAnswerSelection(question, selected));
      setSubmitted(true);
    } catch {
      setSubmitted(false);
    } finally { pending.current = false; setSending(false); }
  };

  const otherSelected = selected.freeText;
  const chosen = question.options.filter(option => selected.values.includes(questionOptionValue(option))).map(option => option.label);
  const shownAnswer = answerText ?? [...chosen, ...(otherSelected && selected.text.trim() ? [selected.text.trim()] : [])].join(", ");

  if (isAnswered) return <div data-testid="interactive-question" className="ct-question mb-3 flex w-full max-w-4xl min-w-0 flex-wrap gap-x-2 gap-y-1 text-xs">
    <span className="min-w-0 whitespace-pre-wrap break-words">{question.prompt}</span>
    {shownAnswer && <><span aria-hidden="true" style={{ color: "var(--ct-muted-fg)" }}>→</span><span className="min-w-0 whitespace-pre-wrap break-words font-medium">{shownAnswer}</span></>}
  </div>;

  return (
    <div data-testid="interactive-question" className="ct-question mb-3 w-full max-w-4xl min-w-0 mx-auto px-3 py-2">
      <div>
        <div className="ct-question__label mb-2"><span aria-hidden="true" />{t("Question for you")}</div>
        <div className="mb-2 flex min-w-0 items-start">
          <span className="min-w-0 flex-1 pt-0.5">
            {question.header && <span className="ct-question__hint block">{question.header}</span>}
            <span className="ct-question__prompt block">{question.prompt}</span>
          </span>
        </div>

        <div>
          <div role="group" aria-label="Options" className="ct-question__options flex-col">
            {question.options.map((opt) => {
              const value = questionOptionValue(opt);
              const checked = selected.values.includes(value);
              return (
                <button
                  key={value}
                  type="button"
                  disabled={sending}
                  aria-pressed={checked}
                  onClick={() => toggle(value)}
                  className="ct-question__option flex items-start gap-2.5 disabled:cursor-default"
                  data-selected={checked || undefined}
                >
                  <OptionMark checked={checked} multi={question.multiSelect} />
                  <span className="min-w-0">
                    <span className="block font-medium">{opt.label}</span>
                    {opt.description && <span className="ct-question__hint block">{opt.description}</span>}
                  </span>
                </button>
              );
            })}

            {question.allowFreeText !== false && <div className="ct-question__option flex items-center gap-2.5" data-selected={otherSelected || undefined}>
              <button
                type="button"
                disabled={sending}
                onClick={() => setSelected((previous) => otherSelected ? { ...previous, freeText: false } : selectQuestionFreeText(question, previous, previous.text))}
                aria-label="Other"
                aria-pressed={otherSelected}
                className="flex shrink-0 disabled:cursor-default"
              >
                <OptionMark checked={otherSelected} multi={question.multiSelect} />
              </button>
              <input
                type="text"
                disabled={sending}
                value={selected.text}
                onChange={(e) => {
                  setSelected((previous) => selectQuestionFreeText(question, previous, e.target.value));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void submit();
                  }
                }}
                placeholder="Other…"
                className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--ct-muted-fg)]"
                style={{ color: "var(--ct-fg)" }}
              />
            </div>}
          </div>

          <div className="mt-2.5 flex items-center justify-end">
            {sending ? (
              <span role="status" className="ct-question__hint">{t("Sending answer…")}</span>
            ) : (
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void submit()}
                className="ct-bar-pill ct-bar-pill--primary disabled:opacity-50"
              >
                <CornerDownLeft size={12} aria-hidden="true" />
                {t("Answer")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function OptionMark({ checked, multi }: { checked: boolean; multi?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center border ${multi ? "rounded-[4px]" : "rounded-full"}`}
      style={{
        borderColor: checked ? "var(--ct-accent)" : "color-mix(in srgb, var(--ct-muted-fg) 60%, transparent)",
        background: checked ? "var(--ct-accent)" : "transparent",
      }}
    >
      {checked && <Check size={10} strokeWidth={3} style={{ color: "var(--ct-bg)" }} />}
    </span>
  );
}

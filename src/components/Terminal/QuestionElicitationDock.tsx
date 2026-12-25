import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { isPromptClosed } from "../../lib/promptAnswers";
import type { PromptElicitation, PromptQuestionItem } from "../../lib/types";
import { useSecretDraft } from "../../lib/usePersistentDraft";
import { Button } from "../shared/Button";
import { cardDigit } from "./cardDigitKey";
import { OpenQuestionContext } from "./openQuestionContext";
import {
  answersOnClick, answerWithText, isAnswered, nextQuestion, numberedOption, optionDetail, questionAnswerPayload, questionDraft, questionPlaceholder,
  removeCustom, setSecret, toggleAnswer, type OpenQuestion, type QuestionDrafts,
} from "./questionAnswerModel";
import { t } from "../../i18n";

type QuestionsElicitation = Extract<PromptElicitation, { mode: "questions" }>;
export type RespondPrompt = (value: string, options?: { typed?: boolean }) => Promise<unknown>;

const STILL_OPEN = "Your message was sent. This question is still open.";

const USE_HIDDEN_FIELD = "This question asks for a secret. Type only the secret in the hidden field above; nothing was sent.";

/** Mounted once per request: the parent keys it by request id, so drafts never cross to another question. */
export function QuestionElicitationDock({ elicitation, tabId, active, onRespond }: {
  elicitation: QuestionsElicitation;
  tabId: string;
  active: boolean;
  onRespond: RespondPrompt;
}) {
  const { questions, canSkip } = elicitation;
  const [drafts, setDrafts] = useState<QuestionDrafts>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const phase = useRef<"open" | "sending" | "answered">("open");
  const setOpenQuestion = useContext(OpenQuestionContext);
  const oneClick = answersOnClick(questions);
  const ready = questions.every((question) => isAnswered(drafts, question));
  const secret = questions.some((question) => question.secret);
  useSecretDraft(tabId, secret);

  const send = async (payload: string | null, typed: boolean) => {
    if (payload === null || phase.current !== "open") return;
    phase.current = "sending";
    setBusy(true);
    setNotice(null);
    try {
      await onRespond(payload, { typed });
      phase.current = "answered";
    } catch (error) {
      phase.current = isPromptClosed(error) ? "answered" : "open";
      if (phase.current === "open") setBusy(false);
      throw error;
    }
  };
  // The chat reports a failed answer; the question stays answerable here.
  const sendChosen = (next: QuestionDrafts) => { void send(questionAnswerPayload(questions, next), false).catch(() => {}); };
  const skip = () => { void send(JSON.stringify({ action: "cancel" }), false).catch(() => {}); };

  const choose = (question: PromptQuestionItem, label: string) => {
    if (phase.current !== "open") return;
    if (oneClick) { sendChosen({ [question.id]: { selected: [label], custom: [] } }); return; }
    setNotice(null);
    setDrafts((previous) => toggleAnswer(previous, question, label));
  };

  const answerText = useLatestCallback<OpenQuestion["answerText"]>(async (text) => {
    if (phase.current === "answered") return "closed";
    if (phase.current === "sending") {
      setNotice("Your answer is being sent. Wait a moment, then send this text.");
      return "refused";
    }
    const answered = answerWithText(questions, drafts, text);
    if ("refusal" in answered) { setNotice(answered.refusal); return "refused"; }
    if (answered.hidden) {
      setDrafts(answered.drafts);
      setNotice("This answer is secret, so it moved to the hidden field. Press Answer to send it.");
      return "hidden";
    }
    if (!oneClick) {
      setNotice(null);
      setDrafts(answered.drafts);
      return "kept";
    }
    try {
      await send(questionAnswerPayload(questions, answered.drafts), true);
      return "sent";
    } catch (error) {
      return isPromptClosed(error) ? "closed" : "refused";
    }
  }, []);
  const submit = useLatestCallback(() => sendChosen(drafts), []);
  const passedBy = useLatestCallback(() => {
    if (phase.current === "open") setNotice(STILL_OPEN);
  }, []);
  const keepsBack = useLatestCallback((plainText: boolean) => {
    if (!secret || plainText || phase.current === "answered") return false;
    setNotice(USE_HIDDEN_FIELD);
    return true;
  }, []);
  const open = useMemo<OpenQuestion>(() => ({ placeholder: questionPlaceholder(questions), answerText, keepsBack, submit, passedBy }),
    [questions, answerText, keepsBack, submit, passedBy]);
  useLayoutEffect(() => {
    setOpenQuestion(open);
    return () => setOpenQuestion(null);
  }, [open, setOpenQuestion]);

  const numbered = nextQuestion(questions, drafts);
  const chooseByNumber = useLatestCallback((event: KeyboardEvent) => {
    const option = numbered && !numbered.secret ? numberedOption(numbered, String(cardDigit(event, tabId))) : undefined;
    if (!numbered || option === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    choose(numbered, option);
  }, []);
  useEffect(() => {
    if (!active) return;
    document.addEventListener("keydown", chooseByNumber, true);
    return () => document.removeEventListener("keydown", chooseByNumber, true);
  }, [active, chooseByNumber]);

  return (
    <section
      aria-label="Question"
      tabIndex={-1}
      data-approval-tab={tabId}
      data-dock-mode="elicitation-questions"
      className="mb-2 flex max-h-[50vh] flex-col gap-3 overflow-y-auto rounded-lg border px-3.5 py-3"
      style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)", color: "var(--ct-fg)" }}
    >
      {questions.map((question) => {
        const draft = questionDraft(drafts, question.id);
        return (
          <fieldset key={question.id} className="flex min-w-0 flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1.5 whitespace-pre-wrap break-words text-xs font-medium">
              {questions.length > 1 && question.header && question.header !== question.question && (
                <span className="block text-[11px] font-normal" style={{ color: "var(--ct-muted-fg)" }}>{question.header}</span>
              )}
              {question.question}
              {question.multiSelect && (
                <span className="ml-1.5 text-[11px] font-normal" style={{ color: "var(--ct-muted-fg)" }}>Choose one or more</span>
              )}
            </legend>
            <div className="flex flex-wrap gap-1.5">
              {question.options.map((option, index) => {
                const active = draft.selected.includes(option.label);
                const detail = optionDetail(option);
                return (
                  <button
                    key={option.label}
                    type="button"
                    aria-pressed={oneClick ? undefined : active}
                    disabled={busy}
                    onClick={() => choose(question, option.label)}
                    className="rounded border px-2.5 py-1 text-left text-xs transition-colors hover:border-[var(--ct-accent)] disabled:opacity-60"
                    style={{
                      borderColor: active ? "var(--ct-accent)" : "var(--ct-border)",
                      background: active ? "var(--ct-accent-soft, var(--ct-surface-2))" : "var(--ct-bg)",
                      color: "var(--ct-fg)",
                    }}
                  >
                    {question === numbered && index < 9 && (
                      <span aria-hidden="true" className="mr-1.5" style={{ color: "var(--ct-muted-fg)" }}>{index + 1}</span>
                    )}
                    <span className="font-medium">{option.label}</span>
                    {detail && <span className="block text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>{detail}</span>}
                  </button>
                );
              })}
              {question.secret && (
                <input
                  type="password"
                  autoComplete="off"
                  aria-label={question.question}
                  placeholder="Hidden answer"
                  disabled={busy}
                  value={draft.custom[0] ?? ""}
                  onChange={(event) => { const { value } = event.target; setDrafts((previous) => setSecret(previous, question, value)); }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    if (ready) sendChosen(drafts);
                  }}
                  className="min-w-0 flex-1 rounded border px-2.5 py-1 text-xs"
                  style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)", color: "var(--ct-fg)" }}
                />
              )}
              {!question.secret && draft.custom.map((text) => (
                <button
                  key={`own:${text}`}
                  type="button"
                  aria-label={t("Remove your answer: {text}", { text })}
                  disabled={busy}
                  onClick={() => setDrafts((previous) => removeCustom(previous, question, text))}
                  className="inline-flex max-w-full items-center gap-1.5 rounded border px-2.5 py-1 text-left text-xs"
                  style={{ borderColor: "var(--ct-accent)", background: "var(--ct-accent-soft, var(--ct-surface-2))", color: "var(--ct-fg)" }}
                >
                  <span className="min-w-0 break-words">{text}</span>
                  <X size={12} aria-hidden="true" className="shrink-0" />
                </button>
              ))}
            </div>
          </fieldset>
        );
      })}
      {notice === STILL_OPEN
        ? <p role="status" className="text-xs" style={{ color: "var(--ct-muted-fg)" }}>{notice}</p>
        : notice && <p role="alert" className="text-xs" style={{ color: "var(--ct-red)" }}>{notice}</p>}
      {(!oneClick || canSkip) && (
        <div className="flex items-center gap-2">
          {!oneClick && <Button type="button" variant="primary" size="sm" disabled={busy || !ready} onClick={() => sendChosen(drafts)}>Answer</Button>}
          {canSkip && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={skip}>Skip</Button>}
        </div>
      )}
    </section>
  );
}

import { askedQuestionLine, t, type AskedQuestion, type ToolEvent } from "@codeterm/chat-core";
import { ToolCardFrame } from "./ToolCardFrame";

/** What was asked and what was chosen; the provider's own wording appears only when no answer came. */
export function QuestionCard({ event, questions, expanded, onToggle }: {
  event: ToolEvent;
  questions: readonly AskedQuestion[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const answered = questions.some((item) => item.answer);
  const only = questions.length === 1 ? questions[0] : undefined;
  const summary = questions.length === 0
    ? t("Asking a question")
    : only
      ? askedQuestionLine(only)
      : questions.map((item) => item.answer ?? item.question).join(" · ");
  const note = !answered && event.status !== "pending" ? event.result?.trim() : undefined;
  const pending = !answered && event.status === "pending";
  return <ToolCardFrame event={event} title={pending ? t("Question for you") : t("Question")} summary={pending ? "" : summary} showHeaderFacts={false} expanded={expanded} expandable={questions.length > 0} onToggle={onToggle}>
    <dl data-testid="toolcard-question" className="m-0 flex flex-col gap-2 text-xs" style={{ color: "var(--ct-fg)" }}>
      {questions.map((item) => <div key={item.question}>
        <dt className="whitespace-pre-wrap break-words" style={{ color: "var(--ct-muted-fg)" }}>{item.question}</dt>
        {item.answer && <dd className="m-0 whitespace-pre-wrap break-words font-medium">{item.answer}</dd>}
      </div>)}
    </dl>
    {note && !/^[[{]/.test(note) && <p className="mb-0 mt-2 whitespace-pre-wrap break-words text-xs" style={{ color: "var(--ct-muted-fg)" }}>{note}</p>}
  </ToolCardFrame>;
}

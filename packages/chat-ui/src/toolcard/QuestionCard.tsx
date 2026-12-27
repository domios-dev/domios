import { askedQuestionLine, t, type AskedQuestion, type ToolEvent } from "@codeterm/chat-core";
import { CircleQuestionMark } from "lucide-react";
import { useChatBlockHost } from "../blocks/ChatBlockHost";
import { ToolCardFrame } from "./ToolCardFrame";

function questionOptions(event: ToolEvent, index: number): string[] {
  const raw = event.message.toolInput?.questions;
  if (!Array.isArray(raw)) return [];
  const question: unknown = raw[index];
  if (!question || typeof question !== "object" || !("options" in question) || !Array.isArray(question.options)) return [];
  return question.options.flatMap((option: unknown) => {
    if (typeof option === "string") return [option];
    return option && typeof option === "object" && "label" in option && typeof option.label === "string" ? [option.label] : [];
  });
}

/** What was asked and what was chosen; the provider's own wording appears only when no answer came. */
export function QuestionCard({ event, questions, expanded, onToggle }: {
  event: ToolEvent;
  questions: readonly AskedQuestion[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const host = useChatBlockHost();
  const answered = questions.some((item) => item.answer);
  const only = questions.length === 1 ? questions[0] : undefined;
  const summary = questions.length === 0
    ? t("Asking a question")
    : only
      ? askedQuestionLine(only)
      : questions.map((item) => item.answer ?? item.question).join(" · ");
  const note = !answered && event.status !== "pending" ? event.result?.trim() : undefined;
  const pending = !answered && event.status === "pending";
  const hasLiveQuestion = host.activeQuestionIds?.has(event.toolId ?? event.id) === true;
  return <ToolCardFrame event={event} waiting={pending}
    visualOverride={{ glyph: CircleQuestionMark, color: "var(--ct-yellow)", label: t("Question") }}
    statusSlot={pending ? <span role="status" className="shrink-0 whitespace-nowrap text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>{t("awaiting answer")}</span> : undefined}
    title={pending ? t("Question for you") : t("Question")} summary={pending && (expanded || hasLiveQuestion) ? "" : summary}
    showHeaderFacts={false} expanded={expanded} expandable={questions.length > 0} onToggle={onToggle}>
    <dl data-testid="toolcard-question" className="m-0 flex flex-col gap-2 text-xs" style={{ color: "var(--ct-fg)" }}>
      {questions.map((item, index) => <div key={item.question}>
        <dt className={`whitespace-pre-wrap break-words${pending ? " ct-question__prompt" : ""}`} style={{ color: pending ? "var(--ct-fg)" : "var(--ct-muted-fg)" }}>{item.question}</dt>
        {pending && <dd className="m-0"><ul className="m-0 mt-1 list-none space-y-1 p-0">{questionOptions(event, index).map((label, option) => <li key={option} className="text-[13px] leading-5" style={{ color: "var(--ct-muted-fg)" }}>{label}</li>)}</ul></dd>}
        {item.answer && <dd className="m-0 whitespace-pre-wrap break-words font-medium">{item.answer}</dd>}
      </div>)}
    </dl>
    {note && !/^[[{]/.test(note) && <p className="mb-0 mt-2 whitespace-pre-wrap break-words text-xs" style={{ color: "var(--ct-muted-fg)" }}>{note}</p>}
  </ToolCardFrame>;
}

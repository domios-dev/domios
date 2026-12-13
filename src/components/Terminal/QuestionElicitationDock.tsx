import { useEffect, useState } from "react";
import type { PromptElicitation, PromptQuestionItem } from "../../lib/types";
import { Button } from "../shared/Button";

type QuestionsElicitation = Extract<PromptElicitation, { mode: "questions" }>;

interface QuestionDraft {
  selected: string[];
  custom: string;
}

function initialDrafts(questions: readonly PromptQuestionItem[]): Record<string, QuestionDraft> {
  const drafts: Record<string, QuestionDraft> = {};
  for (const q of questions) {
    drafts[q.id] = { selected: [], custom: "" };
  }
  return drafts;
}

function buildQuestionPayload(
  questions: readonly PromptQuestionItem[],
  drafts: Record<string, QuestionDraft>,
): { ok: true; answers: Record<string, string | string[]> } | { ok: false; error: string } {
  const answers: Record<string, string | string[]> = {};
  for (const q of questions) {
    const draft = drafts[q.id] ?? { selected: [], custom: "" };
    const custom = draft.custom.trim();
    if (q.multiSelect) {
      const combined = [...draft.selected, ...(custom ? [custom] : [])];
      if (combined.length === 0) {
        return { ok: false, error: `${q.header} requires at least one answer.` };
      }
      answers[q.id] = combined;
    } else {
      const single = custom || draft.selected[0] || "";
      if (!single) {
        return { ok: false, error: `${q.header} requires an answer.` };
      }
      answers[q.id] = single;
    }
  }
  return { ok: true, answers };
}

export function QuestionElicitationDock({
  elicitation,
  tabId,
  busy,
  onAnswer,
}: {
  elicitation: QuestionsElicitation;
  tabId: string;
  busy: boolean;
  onAnswer: (value: string) => Promise<void>;
}) {
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>(() =>
    initialDrafts(elicitation.questions),
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDrafts(initialDrafts(elicitation.questions));
    setError(null);
  }, [elicitation]);

  const toggleOption = (q: PromptQuestionItem, label: string) => {
    setError(null);
    setDrafts((prev) => {
      const current = prev[q.id] ?? { selected: [], custom: "" };
      if (q.multiSelect) {
        const exists = current.selected.includes(label);
        const selected = exists
          ? current.selected.filter((item) => item !== label)
          : [...current.selected, label];
        return { ...prev, [q.id]: { ...current, selected } };
      }
      const selected = current.selected[0] === label ? [] : [label];
      return { ...prev, [q.id]: { selected, custom: "" } };
    });
  };

  const setCustom = (q: PromptQuestionItem, custom: string) => {
    setError(null);
    setDrafts((prev) => {
      const current = prev[q.id] ?? { selected: [], custom: "" };
      return {
        ...prev,
        [q.id]: q.multiSelect
          ? { ...current, custom }
          : { selected: custom.trim() ? [] : current.selected, custom },
      };
    });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const built = buildQuestionPayload(elicitation.questions, drafts);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setError(null);
    void onAnswer(JSON.stringify({ action: "answer", answers: built.answers }));
  };

  return (
    <section
      aria-label="Approval dock"
      data-approval-tab={tabId}
      data-dock-mode="elicitation-questions"
      className="mb-2 rounded-lg border px-3.5 py-3"
      style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)", color: "var(--ct-fg)" }}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        {elicitation.questions.map((q) => {
          const draft = drafts[q.id] ?? { selected: [], custom: "" };
          const inputId = `question-${tabId}-${q.id}`;
          return (
            <fieldset key={q.id} className="flex flex-col gap-1.5 border-0 p-0">
              <legend className="text-xs font-medium" style={{ color: "var(--ct-fg)" }}>
                <span>{q.header}</span>
                {q.multiSelect && (
                  <span className="ml-1.5 text-[11px] font-normal" style={{ color: "var(--ct-muted-fg)" }}>
                    (select one or more)
                  </span>
                )}
              </legend>
              <p className="text-xs" style={{ color: "var(--ct-muted-fg)" }}>
                {q.question}
              </p>
              {q.options.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {q.options.map((opt) => {
                    const active = draft.selected.includes(opt.label);
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        aria-pressed={active}
                        disabled={busy}
                        onClick={() => toggleOption(q, opt.label)}
                        className="rounded border px-2.5 py-1 text-left text-xs transition-colors"
                        style={{
                          borderColor: active ? "var(--ct-accent)" : "var(--ct-border)",
                          background: active ? "var(--ct-accent-soft, var(--ct-surface-2))" : "var(--ct-bg)",
                          color: "var(--ct-fg)",
                        }}
                      >
                        <span className="font-medium">{opt.label}</span>
                        {opt.description && (
                          <span className="ml-1 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
                            — {opt.description}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              <input
                id={inputId}
                type="text"
                aria-label={`${q.header} custom answer`}
                placeholder={q.options.length > 0 ? "Or type a custom answer…" : "Type your answer…"}
                disabled={busy}
                value={draft.custom}
                onChange={(e) => setCustom(q, e.target.value)}
                className="rounded border px-2 py-1 text-xs"
                style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)", color: "var(--ct-fg)" }}
              />
            </fieldset>
          );
        })}
        {error && (
          <p role="alert" className="text-xs" style={{ color: "var(--ct-red)" }}>
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" size="sm" disabled={busy}>
            Submit
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void onAnswer(JSON.stringify({ action: "cancel" }))}
          >
            Cancel
          </Button>
        </div>
      </form>
    </section>
  );
}

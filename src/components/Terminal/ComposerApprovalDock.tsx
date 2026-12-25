import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileDiffPreview } from "@codeterm/chat-ui/FileDiffCards";
import { ExternalLink } from "lucide-react";
import { invoke } from "../../lib/bridge";
import type { PendingPrompt, PromptElicitation, PromptElicitationField } from "../../lib/types";
import { useSecretDraft } from "../../lib/usePersistentDraft";
import { Button } from "../shared/Button";
import { useApprovalAnswer } from "./useApprovalAnswer";
import { approvalActions, approvalHotkey, permissionDetail, permissionHeaderTitle } from "./composerModels";
import { OpenQuestionContext } from "./openQuestionContext";
import { PromptDocumentView } from "./PromptDocumentView";
import { QuestionElicitationDock, type RespondPrompt } from "./QuestionElicitationDock";
import { t, tp } from "../../i18n";

function shortFileName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 1 ? parts.slice(-2).join("/") : path;
}

type FormValues = Record<string, string | boolean | readonly string[]>;

function initialFormValues(fields: readonly PromptElicitationField[]): FormValues {
  const values: FormValues = {};
  for (const field of fields) {
    if (field.type === "array") {
      values[field.name] = Array.isArray(field.default) ? field.default.map(String) : [];
    } else if (field.type === "boolean") {
      values[field.name] = typeof field.default === "boolean" ? field.default : false;
    } else if (field.default !== undefined && field.default !== null) {
      values[field.name] = String(field.default);
    } else if (field.type === "string" && field.enum?.length && field.required) {
      values[field.name] = field.enum[0];
    } else {
      values[field.name] = "";
    }
  }
  return values;
}

function validateFormValues(
  fields: readonly PromptElicitationField[],
  values: FormValues,
): { ok: true; content: Record<string, unknown> } | { ok: false; error: string } {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const label = field.title || field.name;
    const raw = values[field.name];
    if (field.type === "boolean") {
      content[field.name] = Boolean(raw);
      continue;
    }
    if (field.type === "array") {
      const chosen = Array.isArray(raw) ? raw : [];
      if (!chosen.length && !field.required) continue;
      const least = Math.max(field.minItems ?? 0, field.required ? 1 : 0);
      if (chosen.length < least) return { ok: false, error: `${label} needs at least ${least} ${least === 1 ? "choice" : "choices"}.` };
      if (field.maxItems !== undefined && chosen.length > field.maxItems) return { ok: false, error: `${label} allows at most ${field.maxItems} ${field.maxItems === 1 ? "choice" : "choices"}.` };
      content[field.name] = chosen;
      continue;
    }
    const text = typeof raw === "string" ? raw : "";
    if (!text.trim()) {
      if (field.required) return { ok: false, error: `${label} is required.` };
      continue;
    }
    if (field.type === "string") {
      if (field.minLength !== undefined && text.length < field.minLength) {
        return { ok: false, error: `${label} must be at least ${field.minLength} characters.` };
      }
      if (field.maxLength !== undefined && text.length > field.maxLength) {
        return { ok: false, error: `${label} must be at most ${field.maxLength} characters.` };
      }
      if (field.enum && !field.enum.includes(text)) {
        return { ok: false, error: `${label} must match an allowed option.` };
      }
      content[field.name] = text;
    } else {
      const parsed = Number(text);
      if (!Number.isFinite(parsed)) return { ok: false, error: `${label} must be a valid number.` };
      if (field.type === "integer" && !Number.isInteger(parsed)) {
        return { ok: false, error: `${label} must be a whole number.` };
      }
      if (field.minimum !== undefined && parsed < field.minimum) {
        return { ok: false, error: `${label} must be at least ${field.minimum}.` };
      }
      if (field.maximum !== undefined && parsed > field.maximum) {
        return { ok: false, error: `${label} must be at most ${field.maximum}.` };
      }
      content[field.name] = parsed;
    }
  }
  return { ok: true, content };
}

function FormElicitationDock({
  elicitation,
  tabId,
  busy,
  onAnswer,
}: {
  elicitation: Extract<PromptElicitation, { mode: "form" }>;
  tabId: string;
  busy: boolean;
  onAnswer: (value: string) => Promise<void>;
}) {
  const [values, setValues] = useState<FormValues>(() => initialFormValues(elicitation.fields));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setValues(initialFormValues(elicitation.fields));
    setError(null);
  }, [elicitation]);

  const secret = elicitation.fields.some((field) => field.type === "string" && field.format === "password");
  useSecretDraft(tabId, secret);
  const setOpenQuestion = useContext(OpenQuestionContext);
  useLayoutEffect(() => {
    if (!secret) return;
    setOpenQuestion({
      placeholder: t("Fill in the form above"),
      keepsBack: () => { setError("This form asks for a password. Type it in the form above; nothing was sent."); return true; },
      answerText: async () => "refused",
      submit: () => {},
      passedBy: () => {},
    });
    return () => setOpenQuestion(null);
  }, [secret, setOpenQuestion]);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const checked = validateFormValues(elicitation.fields, values);
    if (!checked.ok) {
      setError(checked.error);
      return;
    }
    setError(null);
    void onAnswer(JSON.stringify({ action: "accept", content: checked.content }));
  };

  return (
    <section
      aria-label="Approval dock"
      data-approval-tab={tabId}
      data-dock-mode="elicitation-form"
      className="mb-2 rounded-lg border px-3.5 py-3"
      style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)", color: "var(--ct-fg)" }}
    >
      <div className="mb-2.5 flex items-center gap-2 text-xs font-medium">
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--ct-accent)" }} />
        <span className="max-h-32 min-w-0 overflow-auto whitespace-pre-wrap break-words">{elicitation.message}</span>
      </div>
      <form onSubmit={handleSubmit} className="flex flex-col gap-2.5">
        {elicitation.fields.map((field) => {
          const inputId = `elicitation-${tabId}-${field.name}`;
          const label = field.title || field.name;
          const value = values[field.name];
          if (field.type === "array") {
            const chosen: readonly string[] = Array.isArray(value) ? value : [];
            return (
              <fieldset key={field.name} disabled={busy} className="flex min-w-0 flex-col gap-1">
                <legend className="text-[11px] font-medium" style={{ color: "var(--ct-fg)" }}>
                  {label}{field.required ? <span style={{ color: "var(--ct-red)" }}> *</span> : null}
                </legend>
                {field.enum?.map((option, index) => (
                  <label key={option} className="inline-flex cursor-pointer items-center gap-2 text-xs" style={{ color: "var(--ct-fg)" }}>
                    <input
                      type="checkbox"
                      checked={chosen.includes(option)}
                      onChange={(event) => setValues((prev) => ({
                        ...prev,
                        [field.name]: event.target.checked ? [...chosen, option] : chosen.filter((entry) => entry !== option),
                      }))}
                      className="h-3.5 w-3.5 rounded border"
                      style={{ accentColor: "var(--ct-accent)", borderColor: "var(--ct-border)" }}
                    />
                    <span>{field.enumNames?.[index] ?? option}</span>
                  </label>
                ))}
                {field.description && <p className="text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>{field.description}</p>}
              </fieldset>
            );
          }
          if (field.type === "boolean") {
            return (
              <div key={field.name} className="flex flex-col gap-1">
                <label htmlFor={inputId} className="inline-flex cursor-pointer items-center gap-2 text-xs" style={{ color: "var(--ct-fg)" }}>
                  <input
                    id={inputId}
                    type="checkbox"
                    disabled={busy}
                    checked={Boolean(value)}
                    onChange={(event) => setValues((prev) => ({ ...prev, [field.name]: event.target.checked }))}
                    className="h-3.5 w-3.5 rounded border"
                    style={{ accentColor: "var(--ct-accent)", borderColor: "var(--ct-border)" }}
                  />
                  <span>{label}</span>
                </label>
                {field.description && <p className="text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>{field.description}</p>}
              </div>
            );
          }
          return (
            <div key={field.name} className="flex flex-col gap-1">
              <label htmlFor={inputId} className="text-[11px] font-medium" style={{ color: "var(--ct-fg)" }}>
                {label}{field.required ? <span style={{ color: "var(--ct-red)" }}> *</span> : null}
              </label>
              {field.type === "string" && field.enum?.length ? (
                <select
                  id={inputId}
                  disabled={busy}
                  value={typeof value === "string" ? value : ""}
                  onChange={(event) => setValues((prev) => ({ ...prev, [field.name]: event.target.value }))}
                  className="rounded-md border px-2.5 py-1.5 text-xs outline-none focus-visible:border-[var(--ct-accent)]"
                  style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)", color: "var(--ct-fg)" }}
                >
                  {!field.required && <option value="">Select…</option>}
                  {field.enum.map((option, index) => (
                    <option key={option} value={option}>{field.enumNames?.[index] ?? option}</option>
                  ))}
                </select>
              ) : (
                <input
                  id={inputId}
                  disabled={busy}
                  type={field.type === "number" || field.type === "integer"
                    ? "number"
                    : field.format === "password"
                      ? "password"
                      : field.format === "email"
                        ? "email"
                        : field.format === "date"
                          ? "date"
                          : "text"}
                  step={field.type === "integer" ? 1 : field.type === "number" ? "any" : undefined}
                  min={field.minimum}
                  max={field.maximum}
                  minLength={field.minLength}
                  maxLength={field.maxLength}
                  value={typeof value === "string" ? value : ""}
                  onChange={(event) => setValues((prev) => ({ ...prev, [field.name]: event.target.value }))}
                  className="rounded-md border px-2.5 py-1.5 text-xs outline-none focus-visible:border-[var(--ct-accent)]"
                  style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)", color: "var(--ct-fg)" }}
                />
              )}
              {field.description && <p className="text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>{field.description}</p>}
            </div>
          );
        })}
        {error && (
          <p role="alert" className="text-xs" style={{ color: "var(--ct-red)" }}>
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button type="submit" variant="primary" size="sm" disabled={busy}>Submit</Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void onAnswer(JSON.stringify({ action: "decline" }))}>Decline</Button>
          <Button type="button" variant="danger" size="sm" disabled={busy} onClick={() => void onAnswer(JSON.stringify({ action: "cancel" }))}>Cancel</Button>
        </div>
      </form>
    </section>
  );
}

export function UrlElicitationDock({
  elicitation,
  tabId,
  busy,
  onAnswer,
}: {
  elicitation: Extract<PromptElicitation, { mode: "url" }>;
  tabId: string;
  busy: boolean;
  onAnswer: (value: string) => Promise<void>;
}) {
  const [openError, setOpenError] = useState<string | null>(null);

  const opening = useRef(false);

  const handleOpen = async () => {
    if (opening.current) return;
    opening.current = true;
    setOpenError(null);
    try {
      await invoke("open_url", { url: elicitation.url });
      await onAnswer("accept");
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error));
    } finally {
      opening.current = false;
    }
  };

  return (
    <section
      aria-label="Approval dock"
      data-approval-tab={tabId}
      data-dock-mode="elicitation-url"
      className="mb-2 rounded-lg border px-3.5 py-3"
      style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)", color: "var(--ct-fg)" }}
    >
      <div className="flex items-center gap-2 text-xs font-medium">
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--ct-accent)" }} />
        <span className="max-h-32 min-w-0 overflow-auto whitespace-pre-wrap break-words">{elicitation.message}</span>
      </div>
      <div className="my-2 flex items-center gap-2 text-xs" style={{ color: "var(--ct-muted-fg)" }}>
        <span>Target host</span>
        <code
          data-testid="elicitation-url-host"
          className="rounded px-1.5 py-0.5 font-mono text-[11px]"
          style={{ background: "var(--ct-bg)", color: "var(--ct-fg)" }}
        >
          {elicitation.host}
        </code>
      </div>
      {openError && (
        <p role="alert" className="mb-2 text-xs" style={{ color: "var(--ct-red)" }}>
          {openError}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => void handleOpen()}>
          <ExternalLink aria-hidden="true" size={12} />
          <span>Open link</span>
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void onAnswer("decline")}>
          Decline
        </Button>
      </div>
    </section>
  );
}

export function ComposerApprovalDock({ prompt, tabId, active, onRespond }: { prompt: PendingPrompt; tabId: string; active: boolean; onRespond: RespondPrompt }) {
  const [overflow, setOverflow] = useState(false);
  const { answer, busy } = useApprovalAnswer(prompt, tabId, active, overflow, onRespond);

  const actions = useMemo(() => approvalActions(prompt), [prompt]);
  const primary = actions.filter((option) => !option.rare);
  const extra = actions.filter((option) => option.rare);
  // The numbers work only while the card has the focus, so they show only then.
  const keyed = (option: (typeof actions)[number]) => (
    <>
      {approvalHotkey(prompt, option.hotkey, overflow) !== undefined && (
        <span aria-hidden="true" className="hidden opacity-70 group-focus-within/card:inline">{option.hotkey}</span>
      )}
      {option.label}
    </>
  );

  if (prompt.elicitation?.mode === "form") {
    return <FormElicitationDock elicitation={prompt.elicitation} tabId={tabId} busy={busy} onAnswer={answer} />;
  }
  if (prompt.elicitation?.mode === "url") {
    return <UrlElicitationDock elicitation={prompt.elicitation} tabId={tabId} busy={busy} onAnswer={answer} />;
  }
  if (prompt.elicitation?.mode === "questions") {
    return <>
      {prompt.elicitation.document && <PromptDocumentView document={prompt.elicitation.document} />}
      <QuestionElicitationDock elicitation={prompt.elicitation} tabId={tabId} active={active} onRespond={onRespond} />
    </>;
  }

  const diffs = prompt.file_diffs?.length ? prompt.file_diffs : undefined;
  const headerTitle = permissionHeaderTitle(prompt);
  const detail = permissionDetail(prompt);
  const totalAdditions = diffs ? diffs.reduce((sum, item) => sum + item.additions, 0) : 0;
  const totalDeletions = diffs ? diffs.reduce((sum, item) => sum + item.deletions, 0) : 0;

  return (
    <section
      aria-label="Approval dock"
      data-approval-tab={tabId}
      data-dock-mode={diffs ? "permission-diff" : "permission"}
      tabIndex={-1}
      className="group/card mb-2 rounded-lg border px-3.5 py-3"
      style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)", color: "var(--ct-fg)" }}
    >
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--ct-yellow, var(--ct-accent))" }} />
          <span data-testid="approval-dock-title" className="truncate font-medium" style={{ color: "var(--ct-fg)" }}>
            {headerTitle}
          </span>
          {diffs && (
            <span className="min-w-0 truncate font-mono text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
              {diffs.length === 1 ? shortFileName(diffs[0].path) : tp("{count} file", "{count} files", diffs.length)}
            </span>
          )}
        </div>
        {diffs && (
          <span data-testid="approval-dock-diff-stats" className="shrink-0 font-mono text-[11px]">
            <span style={{ color: "var(--ct-green)" }}>+{totalAdditions}</span>{" "}
            <span style={{ color: "var(--ct-red)" }}>-{totalDeletions}</span>
          </span>
        )}
      </div>

      {diffs && (
        <div className="my-2.5 flex flex-col gap-2">
          {diffs.map((item) => (
            <div key={item.path} className="flex flex-col gap-1">
              {diffs.length > 1 && (
                <div className="flex items-center justify-between gap-2 font-mono text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
                  <span className="truncate">{shortFileName(item.path)}</span>
                  <span className="shrink-0">
                    <span style={{ color: "var(--ct-green)" }}>+{item.additions}</span>{" "}
                    <span style={{ color: "var(--ct-red)" }}>-{item.deletions}</span>
                  </span>
                </div>
              )}
              <FileDiffPreview diff={item} maxHeight="10rem" />
            </div>
          ))}
        </div>
      )}
      {detail ? (
        <pre className="my-2 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-xs" style={{ color: "var(--ct-muted-fg)" }}>
          {detail}
        </pre>
      ) : !diffs && <div className="h-2" />}

      <div className="flex flex-wrap items-center gap-2">
        {primary.map((option) => (
          <Button
            key={option.value}
            type="button"
            variant={option.tone}
            size="sm"
            disabled={busy}
            onClick={() => void answer(option.value)}
          >
            {keyed(option)}
          </Button>
        ))}
        {extra.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="More approval options"
            aria-expanded={overflow}
            disabled={busy}
            onClick={() => setOverflow((value) => !value)}
          >
            …
          </Button>
        )}
        {overflow && extra.map((option) => (
          <Button
            key={option.value}
            type="button"
            variant={option.tone}
            size="sm"
            disabled={busy}
            onClick={() => void answer(option.value)}
          >
            {keyed(option)}
          </Button>
        ))}
      </div>
    </section>
  );
}

import { useRef, useState, type FormEvent } from "react";
import { ExternalLink } from "lucide-react";
import { invoke } from "../../lib/bridge";
import { writeViewerClipboardText } from "../../lib/clipboardWrite";
import { promptTextResponseArgs } from "../../lib/promptAnswers";
import type { PendingPrompt, Tab } from "../../lib/types";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { t } from "../../i18n";

const BUTTON = "inline-flex h-[30px] items-center gap-1.5 rounded-[8px] px-3 text-[12.5px] font-medium transition disabled:opacity-60 cursor-pointer";

/** A provider-declared typed answer (a sign-in code): the link that issues it and one write. */
export function PtyPromptTextEntry({ tab, prompt, readOnly = false }: { tab: Tab; prompt: PendingPrompt; readOnly?: boolean }) {
  const link = tab.pending_prompt_link ?? null;
  const sent = useRef(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openLink() {
    if (!link) return;
    setError(null);
    try {
      await invoke("open_url", { url: link });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const text = code.trim();
    // One write per occurrence: the daemon's claim refuses a second answer, and this card never resends.
    if (!text || sent.current || readOnly) return;
    sent.current = true;
    setBusy(true);
    setError(null);
    try {
      await invoke("mux_respond_prompt", promptTextResponseArgs(tab.id, text, prompt, tab.pending_prompt_kind ?? "provider"));
      setCode("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  return (
    <div data-testid="pty-prompt-text-entry" className="flex flex-col gap-2">
      {link && (
        <>
          <a
            href={link}
            data-testid="pty-prompt-link"
            title={link}
            onClick={(event) => { event.preventDefault(); void openLink(); }}
            className="block min-w-0 truncate font-mono text-[12px] text-[var(--ct-accent)] underline-offset-[3px] hover:underline"
          >
            {link}
          </a>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => void openLink()}
              className={`${BUTTON} border-0 bg-[var(--ct-accent)] text-[var(--ct-on-accent)] hover:opacity-90`}>
              <ExternalLink aria-hidden="true" size={12} />
              Open sign-in page
            </button>
            <button type="button" onClick={() => void writeViewerClipboardText(link).then(setCopied)}
              className={`${BUTTON} border border-[var(--ct-border)] bg-[var(--ct-bg)] text-[var(--ct-fg)] hover:bg-[var(--ct-hover)]`}>
              {copied ? t("Copied") : t("Copy link")}
            </button>
          </div>
        </>
      )}
      <form onSubmit={(event) => void submit(event)} className="flex flex-wrap items-center gap-2">
        <input
          aria-label="Sign-in code"
          placeholder="Sign-in code from the browser"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          disabled={busy || readOnly}
          autoComplete="off"
          spellCheck={false}
          className="h-[30px] min-w-0 flex-1 rounded-[8px] border border-[var(--ct-border)] bg-[var(--ct-bg)] px-2.5 font-mono text-[12.5px] text-[var(--ct-fg)]"
        />
        <button type="submit" disabled={busy || readOnly || !code.trim()}
          className={`${BUTTON} border border-[var(--ct-border)] bg-[var(--ct-bg)] text-[var(--ct-fg)] hover:bg-[var(--ct-hover)]`}>
          Paste code
        </button>
      </form>
      {error && <InlineErrorNotice error={error} operation="sending the sign-in code" />}
    </div>
  );
}

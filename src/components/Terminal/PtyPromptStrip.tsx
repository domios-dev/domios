import {
  ptyTerminalStripText,
  type PtyTerminalStripKind,
} from "../../lib/ptyStartupPromptState";
import { t } from "../../i18n";

export interface PtyPromptStripProps {
  kind: PtyTerminalStripKind;
  providerName: string;
  onRetry?: () => void;
  onUseAnotherProvider?: () => void;
  retrying?: boolean;
}

const DOT_COLOR: Record<PtyTerminalStripKind, string> = {
  startup_asking: "var(--ct-warn, #d29922)",
  mid_session_asking: "var(--ct-warn, #d29922)",
  mid_session_ready: "var(--ct-muted-fg, #8b949e)",
  timeout: "var(--ct-err, #ff7b72)",
};

/**
 * Calm 36px strip rendered inside the terminal view's grid (never an overlay)
 * so the PTY gets its size once and never reflows when the strip text changes.
 */
export function PtyPromptStrip({
  kind,
  providerName,
  onRetry,
  onUseAnotherProvider,
  retrying = false,
}: PtyPromptStripProps) {
  const text = ptyTerminalStripText(kind, providerName);
  const isError = kind === "timeout";

  return (
    <div
      role={isError ? "alert" : "status"}
      aria-live="polite"
      data-testid="pty-prompt-strip"
      data-strip-kind={kind}
      className="flex items-center gap-[10px] shrink-0 select-none"
      style={{
        height: 36,
        padding: "0 14px",
        background: "var(--ct-surface)",
        borderBottom: "1px solid var(--ct-border-subtle)",
        fontSize: 12.5,
        color: "var(--ct-fg)",
      }}
    >
      <span
        aria-hidden="true"
        className="inline-block shrink-0 rounded-full"
        style={{
          width: 7,
          height: 7,
          background: DOT_COLOR[kind],
        }}
      />
      <span className="min-w-0 truncate" data-testid="pty-prompt-strip-message">
        {text}
      </span>
      <span className="flex-1" />
      {isError && (
        <span className="flex items-center gap-3 shrink-0">
          {onRetry && (
            <button
              type="button"
              disabled={retrying}
              onClick={onRetry}
              data-testid="pty-prompt-strip-retry"
              className="inline-flex items-center justify-center rounded-[8px] border border-[var(--ct-border)] bg-[var(--ct-bg)] px-2.5 text-[12.5px] font-medium text-[var(--ct-fg)] transition hover:bg-[var(--ct-hover)] disabled:opacity-60 cursor-pointer"
              style={{ height: 26 }}
            >
              {retrying ? t("Retrying…") : t("Retry")}
            </button>
          )}
          {onUseAnotherProvider && (
            <button
              type="button"
              onClick={onUseAnotherProvider}
              data-testid="pty-prompt-strip-switch-provider"
              className="border-0 bg-transparent p-0 text-[12.5px] text-[var(--ct-muted-fg)] underline decoration-[var(--ct-border)] underline-offset-[3px] transition hover:text-[var(--ct-fg)] cursor-pointer"
            >
              Use another provider
            </button>
          )}
        </span>
      )}
    </div>
  );
}

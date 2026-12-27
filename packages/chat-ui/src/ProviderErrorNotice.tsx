import { t, type ProviderErrorRemediation } from "@codeterm/chat-core";
import { SquareTerminal } from "lucide-react";
import { Button } from "./Button";
import { CodeBlock } from "./CodeBlock";
import { MarkdownLink } from "./MarkdownLink";

export function ProviderErrorNotice({
  remediation,
  repeatCount,
  onRetry,
  onRunCommand,
}: {
  remediation: ProviderErrorRemediation;
  repeatCount?: number;
  onRetry?: () => void;
  /** Runs a fix in a new terminal the person watches; without it the commands are copy-only. */
  onRunCommand?: (command: string) => void;
}) {
  const count = repeatCount && repeatCount > 1 ? repeatCount : undefined;
  return (
    <section
      role="alert"
      aria-label="Provider API error"
      data-testid="provider-error-notice"
      data-error-code={remediation.code}
      data-repeat-count={count}
      className="mb-2 flex w-full min-w-0 flex-col gap-2.5 rounded-lg border p-3.5 text-left text-sm"
      style={{
        background: "var(--ct-surface)",
        borderColor: "color-mix(in srgb, var(--ct-red) 45%, var(--ct-border))",
      }}
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="m-0 font-medium" style={{ color: "var(--ct-red)" }}>
            {remediation.title}
          </p>
          {count && (
            <span className="ct-turn-stop__count" data-testid="chat-turn-stop-count" aria-label={t("Occurred {count} times", { count })}>
              ×{count}
            </span>
          )}
        </div>
        <p className="m-0 text-xs leading-relaxed" style={{ color: "var(--ct-fg)" }}>
          {remediation.message}
        </p>
      </div>
      {remediation.commands && remediation.commands.length > 0 && (
        <div className="flex w-full min-w-0 flex-col gap-2">
          {remediation.commands.map((entry) => (
            <div key={entry.command} className="flex w-full min-w-0 flex-col gap-1">
              {(entry.label || onRunCommand) && (
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 text-xs" style={{ color: "var(--ct-muted-fg)" }}>
                    {entry.label}
                  </span>
                  {onRunCommand && (
                    <Button variant="outline" size="compact" data-testid="provider-error-run" className="shrink-0 gap-1.5"
                      aria-label={t("Run in terminal: {command}", { command: entry.command })} onClick={() => onRunCommand(entry.command)}>
                      <SquareTerminal size={13} aria-hidden="true" />
                      Run in terminal
                    </Button>
                  )}
                </div>
              )}
              <div role="region" aria-label={entry.label ? t("Command: {label}", { label: entry.label }) : t("Command")} className="w-full min-w-0">
                <CodeBlock text={entry.command} language="bash" wrapLines />
              </div>
            </div>
          ))}
        </div>
      )}
      {remediation.link && (
        <MarkdownLink href={remediation.link.url} data-testid="provider-error-link" className="self-start text-xs underline underline-offset-2" style={{ color: "var(--ct-accent)" }}>
          {remediation.link.label}
        </MarkdownLink>
      )}
      {remediation.retry && onRetry && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" data-testid="provider-error-retry" onClick={onRetry}>
            Retry
          </Button>
        </div>
      )}
      {remediation.rawDetail && (
        <details className="w-full min-w-0 text-xs" style={{ color: "var(--ct-muted-fg)" }}>
          <summary className="cursor-pointer select-none">Details</summary>
          <pre className="mt-1 max-h-48 select-text overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] [overflow-wrap:anywhere]">
            {remediation.rawDetail}
          </pre>
        </details>
      )}
    </section>
  );
}

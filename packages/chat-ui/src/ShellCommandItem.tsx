import React, { useCallback, useId, useState } from "react";
import { t, type NormalizedChatMessage as ChatMessage } from "@codeterm/chat-core";
import { CheckCircle2, Copy, RotateCcw, Terminal } from "lucide-react";
import { shortPath } from "./MarkdownBody";
import { LinkifiedText } from "./MarkdownLink";
import { StatusGlyph, statusName } from "./toolcard/ToolActivityStream";
import { CardChevron } from "./CompactCard";

interface Props {
  message: ChatMessage;
  /** Re-run the command in the tab's PTY (VS Code command-decoration rerun). */
  onRerun?: (command: string) => void;
  /** Surface the command's terminal output (jump-to-command). */
  onJump?: (message: ChatMessage) => void;
}

/** A first-class shell command chat item with VS Code-style decorations:
 *  status glyph + exit code, cwd, and rerun / jump / copy affordances. Renders
 *  from the deterministic OSC 133/633 lifecycle — never assumes output-start, so
 *  it stays valid in A/D-only degraded mode (boundary + exit + cwd only). */
export const ShellCommandItem = React.memo(function ShellCommandItem({ message, onRerun, onJump }: Props) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const regionId = useId();
  const command = message.shellCommand ?? message.content ?? "";
  const status = message.shellExitCode != null && message.shellExitCode !== 0 ? "failed" : message.shellStatus ?? "ok";
  const toolStatus = status === "ok" ? "success" : status === "failed" ? "error" : "pending";

  const copy = useCallback(() => {
    if (!command) return;
    void navigator.clipboard?.writeText(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 1_200);
  }, [command]);

  return (
    <div className="ct-card ct-command-inline mb-1.5 w-full max-w-4xl min-w-0 mx-auto group" data-testid="chat-shell-command" data-shell-status={status}>
      <div
        className="ct-command-inline__head flex items-center gap-2 text-xs font-mono"
        style={{ color: "var(--ct-fg)" }}
      >
        <span data-testid="chat-shell-status-glyph" role="status" aria-label={statusName(toolStatus)} className={toolStatus === "success" ? "sr-only" : "flex shrink-0"}><StatusGlyph status={toolStatus} /></span>
        <Terminal size={12} strokeWidth={2} style={{ stroke: "var(--ct-muted-fg)", flexShrink: 0 }} aria-hidden />
        <span className="min-w-0 flex-1 truncate" title={command} data-testid="chat-shell-command-text">
          {command ? <LinkifiedText text={command} /> : <span className="opacity-50">(no command captured)</span>}
        </span>
        <span className="ct-tool-heading__fact" data-testid="chat-shell-heading-exit" title={status === "failed" && message.shellExitCode != null ? t("Failed, exit code {code}", { code: message.shellExitCode }) : undefined} style={{ width: "8ch", flex: "0 0 8ch", color: status === "failed" ? "var(--ct-red)" : undefined }}>
          {status === "failed" && message.shellExitCode != null ? t("exit {code}", { code: message.shellExitCode }) : null}
        </span>
        {message.shellCwd && (
          <span className="shrink-0 truncate max-w-[40%] opacity-60" title={message.shellCwd} data-testid="chat-shell-cwd">
            {shortPath(message.shellCwd)}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
          <button
            type="button"
            onClick={copy}
            disabled={!command}
            title={copied ? t("Copied") : t("Copy command")}
            data-testid="chat-shell-copy"
            className="rounded p-1 hover:bg-[var(--ct-surface)] disabled:opacity-30"
          >
            {copied
              ? <CheckCircle2 size={12} strokeWidth={2} style={{ stroke: "var(--ct-green)" }} />
              : <Copy size={12} strokeWidth={2} style={{ stroke: "var(--ct-muted-fg)" }} />}
          </button>
          {onRerun && command && (
            <button
              type="button"
              onClick={() => onRerun(command)}
              title="Re-run command"
              data-testid="chat-shell-rerun"
              className="rounded p-1 hover:bg-[var(--ct-surface)]"
            >
              <RotateCcw size={12} strokeWidth={2} style={{ stroke: "var(--ct-muted-fg)" }} />
            </button>
          )}
          {onJump && (
            <button
              type="button"
              onClick={() => onJump(message)}
              title="Jump to command output"
              data-testid="chat-shell-jump"
              className="rounded p-1 hover:bg-[var(--ct-surface)]"
            >
              <Terminal size={12} strokeWidth={2} style={{ stroke: "var(--ct-muted-fg)" }} />
            </button>
          )}
        </span>
        <CardChevron expanded={expanded} controls={regionId} label={expanded ? t("Hide {label}", { label: t("full command") }) : t("Show {label}", { label: t("full command") })} onToggle={() => setExpanded(!expanded)} />
      </div>
      {expanded && <div id={regionId} role="region" aria-label={t("Command output")} className="px-3 pb-2 font-mono text-xs" style={{ color: "var(--ct-muted-fg)" }}>
        {message.shellExitCode != null && <span data-testid="chat-shell-exit">{t("exit {code}", { code: message.shellExitCode })}</span>}
        <pre className="m-0 whitespace-pre-wrap break-words"><LinkifiedText text={command} /></pre>
        {message.content && message.content !== command && <pre className="m-0 whitespace-pre-wrap break-words"><LinkifiedText text={message.content} /></pre>}
      </div>}
    </div>
  );
});

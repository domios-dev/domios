import { useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import { promptResponseArgs } from "../../lib/promptAnswers";
import {
  formatReceiptTime,
  formatRunningDuration,
  ptyChatComposerDisabledPlaceholder,
  ptyStartupReceiptText,
  type PtyStartupReceipt,
} from "../../lib/ptyStartupPromptState";
import { usePtyStartupPromptState } from "../../lib/ptyStartupPromptStore";
import { usePtyPromptScreenSnapshot } from "./usePtyStartupPrompt";
import type { PendingPrompt, Tab } from "../../lib/types";
import { AgentIcon } from "../AgentIcon";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { PtyPromptTextEntry } from "./PtyPromptTextEntry";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";

export interface PtyChatActions {
  onOpenTerminalView?: () => void;
  onRetryAgent?: () => void;
  onUseAnotherProvider?: () => void;
}

export interface PtyScreenSnapshot {
  excerpt: string | null;
  pid: number | null;
  capturedAtMs: number | null;
}

export function extractScreenExcerpt(rawText: string, maxLines = 8): string | null {
  const lines = rawText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !/^[─╌═\-_·•.]+$/.test(trimmed);
    });
  if (lines.length === 0) return null;
  return lines.slice(-maxLines).join("\n");
}

function StatusDot({ color }: { color: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 rounded-full"
      style={{ width: 7, height: 7, background: color }}
    />
  );
}

function ProviderBadge({ tab, providerId }: { tab?: Tab | null; providerId?: string | null }) {
  return (
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
      <AgentIcon tab={tab ?? undefined} providerId={providerId ?? null} className="text-[16px] leading-none" />
    </span>
  );
}

/** D1b: Owner manually switched to chat while a startup prompt is active (A1 known prompt or A3 unknown prompt). */
export function PtyStartupWaitingCard({
  tab,
  providerName,
  prompt,
  knownPrompt,
  screen,
  readOnly = false,
  onOpenTerminal,
}: {
  tab: Tab;
  providerName: string;
  prompt: PendingPrompt | null;
  knownPrompt: boolean;
  screen: PtyScreenSnapshot;
  readOnly?: boolean;
  onOpenTerminal?: () => void;
}) {
  const answering = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function answer(value: string) {
    if (!prompt || answering.current || readOnly) return;
    answering.current = true;
    setBusy(true);
    setError(null);
    try {
      await invoke("mux_respond_prompt", promptResponseArgs(tab.id, value, prompt, tab.pending_prompt_kind ?? "provider"));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  const showKnownChoices = knownPrompt && prompt && prompt.options.length > 0 && prompt.multi_select !== true;

  return (
    <section
      role="status"
      aria-live="polite"
      aria-busy={busy}
      data-testid="pty-startup-waiting-card"
      className="mx-auto my-6 w-full max-w-[680px] rounded-[12px] border border-[var(--ct-border)] bg-[var(--ct-surface)] p-[14px_16px] flex flex-col gap-2.5 text-[13px] text-[var(--ct-fg)]"
    >
      <div className="flex items-center gap-2 font-semibold">
        <ProviderBadge tab={tab} providerId={tab.agent_type} />
        <span>{t("{provider} is waiting for you", { provider: providerName })}</span>
        <span className="ml-auto inline-flex items-center gap-1.5 text-[12px] font-normal text-[var(--ct-muted-fg)]">
          <StatusDot color="var(--ct-warn, #d29922)" />
          Waiting for you
        </span>
      </div>
      {showKnownChoices ? (
        <>
          <p className="m-0">{chatQuestion(prompt.question)}</p>
          {tab.pending_prompt_text_entry && <PtyPromptTextEntry tab={tab} prompt={prompt} readOnly={readOnly} />}
          {screen.excerpt && !tab.pending_prompt_text_entry && (
            <pre className="m-0 overflow-hidden rounded-[8px] border border-[var(--ct-border-subtle)] bg-[var(--ct-bg)] px-3 py-2.5 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap break-words text-[var(--ct-fg)]">
              {screen.excerpt}
            </pre>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {prompt.options.map((option, index) => (
              <button
                key={option.value}
                type="button"
                disabled={busy || readOnly}
                onClick={() => void answer(option.value)}
                className={index === 0 && !tab.pending_prompt_text_entry
                  ? "inline-flex h-[30px] items-center rounded-[8px] border-0 bg-[var(--ct-accent)] px-3 text-[12.5px] font-medium text-[var(--ct-on-accent)] transition hover:opacity-90 disabled:opacity-60 cursor-pointer"
                  : "inline-flex h-[30px] items-center rounded-[8px] border border-[var(--ct-border)] bg-[var(--ct-bg)] px-3 text-[12.5px] font-medium text-[var(--ct-fg)] transition hover:bg-[var(--ct-hover)] disabled:opacity-60 cursor-pointer"}
              >
                {option.label}
              </button>
            ))}
            {onOpenTerminal && (
              <button
                type="button"
                data-terminal-fallback-toggle="true"
                onClick={onOpenTerminal}
                className="inline-flex h-[30px] items-center rounded-[8px] border-0 bg-transparent px-3 text-[12.5px] font-medium text-[var(--ct-muted-fg)] transition hover:text-[var(--ct-fg)] cursor-pointer"
              >
                Open terminal
              </button>
            )}
          </div>
          {error && <InlineErrorNotice error={error} operation="answering the agent" />}
        </>
      ) : (
        <>
          <p className="m-0">
            {t("{provider} is asking something in its terminal. Answer it there; Domios returns you here when it's ready.", { provider: providerName })}
          </p>
          {screen.excerpt && (
            <pre className="m-0 overflow-hidden rounded-[8px] border border-[var(--ct-border-subtle)] bg-[var(--ct-bg)] px-3 py-2.5 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap break-words text-[var(--ct-fg)]">
              {screen.excerpt}
            </pre>
          )}
          {onOpenTerminal && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-terminal-fallback-toggle="true"
                onClick={onOpenTerminal}
                className="inline-flex h-[30px] items-center rounded-[8px] border-0 bg-[var(--ct-accent)] px-3 text-[12.5px] font-medium text-[var(--ct-on-accent)] transition hover:opacity-90 cursor-pointer"
              >
                Open terminal
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** D3: Mid-session prompt card at the end of the transcript (never auto-switches). */
export function PtyMidSessionWaitingCard({
  tab,
  providerName,
  screen,
  onOpenTerminal,
}: {
  tab: Tab;
  providerName: string;
  screen: PtyScreenSnapshot;
  onOpenTerminal?: () => void;
}) {
  return (
    <section
      role="status"
      aria-live="polite"
      data-testid="pty-mid-session-waiting-card"
      className="mx-auto my-3 w-full max-w-[680px] rounded-[12px] border border-[var(--ct-border)] bg-[var(--ct-surface)] p-[14px_16px] flex flex-col gap-2.5 text-[13px] text-[var(--ct-fg)]"
    >
      <div className="flex items-center gap-2 font-semibold">
        <ProviderBadge tab={tab} providerId={tab.agent_type} />
        <span>{t("{provider} is waiting for you", { provider: providerName })}</span>
        <span className="ml-auto inline-flex items-center gap-1.5 text-[12px] font-normal text-[var(--ct-muted-fg)]">
          <StatusDot color="var(--ct-warn, #d29922)" />
          Waiting for you
        </span>
      </div>
      <p className="m-0">
        {t("{provider} is asking something in its terminal. Answer it there to continue.", { provider: providerName })}
      </p>
      {screen.excerpt && (
        <pre className="m-0 overflow-hidden rounded-[8px] border border-[var(--ct-border-subtle)] bg-[var(--ct-bg)] px-3 py-2.5 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap break-words text-[var(--ct-fg)]">
          {screen.excerpt}
        </pre>
      )}
      {onOpenTerminal && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="pty-mid-session-open-terminal"
            data-terminal-fallback-toggle="true"
            onClick={onOpenTerminal}
            className="inline-flex h-[30px] items-center rounded-[8px] border-0 bg-[var(--ct-accent)] px-3 text-[12.5px] font-medium text-[var(--ct-on-accent)] transition hover:opacity-90 cursor-pointer"
          >
            Open terminal
          </button>
        </div>
      )}
    </section>
  );
}

/** D4b / A4: 90s startup timeout card in chat view. */
export function PtyStartupTimeoutCard({
  tab,
  providerName,
  binaryName,
  screen,
  elapsedMs,
  retrying = false,
  onOpenTerminal,
  onRetry,
  onUseAnotherProvider,
}: {
  tab: Tab;
  providerName: string;
  binaryName?: string | null;
  screen: PtyScreenSnapshot;
  elapsedMs: number;
  retrying?: boolean;
  onOpenTerminal?: () => void;
  onRetry?: () => void;
  onUseAnotherProvider?: () => void;
}) {
  const stamp = screen.capturedAtMs ? formatReceiptTime(screen.capturedAtMs) : null;
  const processLine = [
    t("Process: {name}", { name: binaryName || tab.agent_type || providerName }),
    screen.pid != null ? `pid ${screen.pid}` : null,
    t("running {duration}", { duration: formatRunningDuration(elapsedMs) }),
  ].filter(Boolean).join(" · ");

  const detailsBody = [
    screen.excerpt
      ? `${stamp ? t("Last screen ({stamp})", { stamp }) : t("Last screen")}\n${screen.excerpt}`
      : t("No terminal output received."),
    processLine,
  ].join("\n\n");

  return <RecoveryNotice needsAttention={!retrying} cause="runtime" severity="red" rank={4} testId="pty-startup-timeout-card" busy={retrying}
    title={t("{provider} didn't start", { provider: providerName })} detail={t("It hasn't responded for 90 seconds. Its terminal may show why.")} details={detailsBody}
    primary={onRetry ? { label: t("Try again"), loading: retrying, testId: "pty-timeout-retry", run: onRetry } : undefined}
    secondary={onOpenTerminal ? { label: t("Open terminal"), testId: "pty-timeout-open-terminal", run: onOpenTerminal } : undefined}
    body={onUseAnotherProvider ? <button type="button" data-testid="pty-timeout-switch-provider" onClick={onUseAnotherProvider}
      className="underline underline-offset-[3px] text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)]">Use another agent</button> : undefined} />;
}

/** D2: One-line muted receipt recorded in chat after answering startup prompts in the terminal. */
export function PtyStartupReceiptLine({ receipt }: { receipt: PtyStartupReceipt }) {
  return (
    <div
      role="status"
      data-testid="pty-startup-receipt"
      className="mx-auto my-2 flex w-full max-w-[680px] items-center gap-2 text-[12px] text-[var(--ct-muted-fg)]"
    >
      <StatusDot color="var(--ct-muted-fg, #8b949e)" />
      <span>{ptyStartupReceiptText(receipt)}</span>
    </div>
  );
}

/** Store-connected receipt line rendered in TabSessionChat when a startup prompt completed in terminal. */
export function PtyChatReceipt({ tabId, visible }: { tabId: string; visible: boolean }) {
  const state = usePtyStartupPromptState(tabId);
  if (!visible || !state.receipt) return null;
  return <PtyStartupReceiptLine receipt={state.receipt} />;
}

/** Store-connected mid-session prompt card rendered at the end of TabSessionChat. */
export function PtyChatMidSessionCard({
  tab,
  providerName,
  onOpenTerminal,
}: {
  tab: Tab | null | undefined;
  providerName: string;
  onOpenTerminal?: () => void;
}) {
  const state = usePtyStartupPromptState(tab?.id);
  const active = Boolean(tab && state.phase === "mid_session_waiting");
  const screen = usePtyPromptScreenSnapshot(tab?.id, active, state.lastScreenRevision);
  if (!active || !tab) return null;
  return <PtyMidSessionWaitingCard tab={tab} providerName={providerName} screen={screen} onOpenTerminal={onOpenTerminal} />;
}

/** Disabled composer placeholder when the PTY is waiting for terminal input or timed out. */
export function usePtyChatComposerPlaceholder(tabId: string | null | undefined): string | null {
  return ptyChatComposerDisabledPlaceholder(usePtyStartupPromptState(tabId));
}

/** A terminal key hint such as "(c to copy)" means nothing on a card with its own Copy button. */
function chatQuestion(question: string): string {
  return question.replace(/\s*\((?:press )?[a-z] to copy\)/i, "");
}

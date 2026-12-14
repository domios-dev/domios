import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Bot, Square, SquareTerminal } from "lucide-react";
import { useAgentInspection } from "@codeterm/chat-ui";
import {
  backgroundWorkDuration,
  isRunningWork,
  type ComposerBackgroundWorkItem,
} from "./composerBackgroundWorkModel";
import { jumpToMessage } from "./jumpToMessage";
import type { BackgroundStopRequestStatus } from "../../lib/backgroundProcesses";

const MAX_VISIBLE_PROCESSES = 6;
const FOLLOW_SLACK_PX = 8;
const UNKNOWN_EXPLANATION = "The agent restarted while this was running. It may have finished or may still be running.";
const UNCERTAIN_STOP_REASON = "Stop could not be confirmed. Check output or wait before trying another action.";

function sanitizeActionReason(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/^(?:Error|Conflict):\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
}

function classifyStopFailure(
  raw: string,
  serverUnconfirmed: boolean,
): { kind: "refused" | "uncertain"; reason: string } {
  const cleaned = sanitizeActionReason(raw);
  if (serverUnconfirmed) {
    return { kind: "uncertain", reason: UNCERTAIN_STOP_REASON };
  }
  const explicitRefusal = /^Stop task request was refused by the live runtime(?::\s*(.*))?$/i.exec(cleaned);
  if (explicitRefusal) {
    const detail = explicitRefusal[1]?.trim() ?? "";
    return {
      kind: "refused",
      reason: detail
        ? `Stop refused: ${detail.endsWith(".") ? detail : `${detail}.`}`
        : "Stop was refused by the runtime. Try again if the task is still running.",
    };
  }
  const uncertain = /timed?\s*out|unconfirm|uncertain|already pending|in progress|superseded|changed during|pipe|closed|eof|transport|unavailable|exit(?:ed)?|aborted|disconnect|reset/i.test(cleaned);
  if (uncertain) {
    return { kind: "uncertain", reason: UNCERTAIN_STOP_REASON };
  }
  const suffix = cleaned
    ? `Stop refused: ${cleaned.endsWith(".") ? cleaned : `${cleaned}.`}`
    : "Stop was refused by the runtime. Try again if the task is still running.";
  return { kind: "refused", reason: suffix };
}

function displayName(item: ComposerBackgroundWorkItem): string {
  return item.ordinal ? `${item.name} ${item.ordinal}` : item.name;
}

function rowState(
  item: ComposerBackgroundWorkItem,
  stopping: boolean,
  unconfirmed: boolean,
): { tone: string; text: string } {
  if (item.status === "unknown" || !item.status) return { tone: "unknown", text: "outcome unknown" };
  if (item.status === "completed") {
    const duration = item.startedAtMs && item.completedAtMs && item.completedAtMs > item.startedAtMs
      ? backgroundWorkDuration(item.completedAtMs - item.startedAtMs)
      : undefined;
    return { tone: "finished", text: duration ? `finished in ${duration}` : "finished" };
  }
  if (item.status === "failed") {
    return {
      tone: "failed",
      text: typeof item.exitCode === "number" ? `failed, exit ${item.exitCode}` : "failed",
    };
  }
  if (item.status === "stopped" || item.status === "killed") {
    return { tone: "stopped", text: "stopped" };
  }
  if (stopping) return { tone: "stopping", text: "stopping…" };
  if (unconfirmed || item.stopUnconfirmed) return { tone: "unconfirmed", text: "stop not confirmed" };
  if (item.stopping) return { tone: "stopping", text: "stopping…" };
  if (item.unmatched) return { tone: "running", text: "unmatched process" };
  return { tone: "running", text: item.elapsed ? `for ${item.elapsed}` : "running" };
}

function describeRow(item: ComposerBackgroundWorkItem, stateText: string): string {
  return [
    `${displayName(item)}, ${stateText}`,
    item.progress,
    item.model,
    item.effort,
    item.rawId && `id ${item.rawId}`,
  ].filter(Boolean).join(". ");
}

const requestLabels: Record<BackgroundStopRequestStatus, string> = {
  pending: "Stop request queued",
  unconfirmed: "Stop request delivery unconfirmed",
  written: "Stop request written",
};

function ExpandedOutputPreview({
  item,
  onViewOutput,
}: {
  item: ComposerBackgroundWorkItem;
  onViewOutput?: (item: ComposerBackgroundWorkItem) => Promise<string | undefined>;
}) {
  const runIdentity = item.nativeRunToken ?? item.runKey ?? item.id;
  const runIdentityRef = useRef(runIdentity);
  runIdentityRef.current = runIdentity;
  const [fetched, setFetched] = useState<{
    identity: string;
    data: string | undefined;
    fetchedAtSeq: number;
    initialTail: string | undefined;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLPreElement>(null);
  const followRef = useRef(true);

  useEffect(() => {
    let active = true;
    const expectedIdentity = runIdentity;
    const startSeq = item.outputSeq ?? 0;
    const initialTail = item.outputTail;
    setFetched(null);
    setError(null);
    if (!onViewOutput || item.kind !== "shell") {
      setLoading(false);
      return;
    }
    if (!item.outputTail) setLoading(true);
    void onViewOutput(item).then(
      (data) => {
        if (!active || runIdentityRef.current !== expectedIdentity) return;
        setFetched({ identity: expectedIdentity, data, fetchedAtSeq: startSeq, initialTail });
        setLoading(false);
      },
      (reason) => {
        if (!active || runIdentityRef.current !== expectedIdentity) return;
        setError(reason instanceof Error ? reason.message : String(reason));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [runIdentity, item.kind, onViewOutput]);

  const validFetched = fetched && fetched.identity === runIdentity ? fetched : null;
  const liveUpdated = validFetched !== null && (
    (item.outputSeq !== undefined && item.outputSeq > validFetched.fetchedAtSeq)
    || (item.outputSeq === undefined && item.outputTail !== undefined && item.outputTail !== validFetched.initialTail)
  );
  const text = item.kind !== "shell"
    ? item.outputTail
    : validFetched
      ? (liveUpdated && item.outputTail !== undefined ? item.outputTail : validFetched.data)
      : item.outputTail;

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [text]);

  if (error) {
    return <p className="ct-bg-detail__note" role="alert">{error}</p>;
  }
  if (!text) {
    return <p className="ct-bg-detail__note">{loading ? "Loading output…" : "No output captured yet"}</p>;
  }
  return (
    <pre
      ref={scrollRef}
      className="ct-bg-detail__output"
      onScroll={(event) => {
        const el = event.currentTarget;
        followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
      }}
    >
      {text}
    </pre>
  );
}

type PanelActions = {
  onStop: (item: ComposerBackgroundWorkItem) => Promise<void>;
  onViewOutput?: (item: ComposerBackgroundWorkItem) => Promise<string | undefined>;
  onAskStop?: (item: ComposerBackgroundWorkItem) => Promise<BackgroundStopRequestStatus>;
  onDismissUnknown?: (item: ComposerBackgroundWorkItem) => void;
  agentName?: string;
};

function BackgroundWorkRow({
  item,
  expanded,
  onToggleExpand,
  onShowInChat,
  internalAgentLabel,
  onStop,
  onViewOutput,
  onAskStop,
  onDismissUnknown,
  agentName,
}: PanelActions & {
  item: ComposerBackgroundWorkItem;
  expanded: boolean;
  onToggleExpand: () => void;
  onShowInChat: (messageId: string) => void;
  internalAgentLabel: string;
}) {
  const inspect = useAgentInspection();
  const [busy, setBusy] = useState<"stop" | "ask" | null>(null);
  const [stopFailure, setStopFailure] = useState<{ kind: "refused" | "uncertain"; reason: string } | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [request, setRequest] = useState<BackgroundStopRequestStatus>();
  const inFlight = useRef(false);
  const stopUnconfirmedRef = useRef(item.stopUnconfirmed === true);
  stopUnconfirmedRef.current = item.stopUnconfirmed === true;
  const runIdentity = item.nativeRunToken ?? item.runKey ?? item.id;
  const runIdentityRef = useRef(runIdentity);
  runIdentityRef.current = runIdentity;
  const detailId = useId();

  const isAgent = item.kind === "agent";
  const live = isRunningWork(item);
  const unknownStatus = item.status === "unknown" || !item.status;
  const isStopping = busy === "stop" || (item.stopping === true && stopFailure === null && item.stopUnconfirmed !== true);
  const stopUncertain = item.stopUnconfirmed === true || stopFailure?.kind === "uncertain";
  const canNativeStop = live
    && !stopUncertain
    && (item.kind === "terminal" || item.canStop === true || (busy === "stop" && Boolean(item.nativeStopTaskId || item.nativeRunToken)));
  const processes = item.processes ?? [];
  const helperCount = item.helperCount ?? Math.max(0, processes.length - 1);
  const totalProcessCount = Math.max(1, processes.length || helperCount + 1);
  const visibleProcesses = processes.slice(0, MAX_VISIBLE_PROCESSES);
  const hiddenProcessCount = Math.max(0, processes.length - MAX_VISIBLE_PROCESSES);
  const showProcessList = processes.length > 1 || (processes.length === 1 && processes[0].role === "helper");
  const stopLabel = helperCount > 0
    ? `Stop ${displayName(item)} and ${helperCount} ${helperCount === 1 ? "helper" : "helpers"}`
    : `Stop ${displayName(item)}`;
  const helperBadgeLabel = `${helperCount} helper ${helperCount === 1 ? "process" : "processes"}`;
  const { tone, text: stateText } = rowState(item, busy === "stop", stopFailure !== null);
  const Icon = isAgent ? Bot : SquareTerminal;

  const runAction = async (action: "stop" | "ask", apply: () => Promise<void>) => {
    if (inFlight.current) return;
    const expectedIdentity = runIdentityRef.current;
    inFlight.current = true;
    setBusy(action);
    if (action === "stop") setStopFailure(null);
    else setAskError(null);
    try {
      await apply();
    } catch (reason) {
      if (runIdentityRef.current !== expectedIdentity) return;
      const raw = reason instanceof Error ? reason.message : String(reason);
      if (action === "stop") {
        setStopFailure(classifyStopFailure(raw, stopUnconfirmedRef.current));
      } else {
        setAskError(sanitizeActionReason(raw) || "Stop request could not be delivered.");
      }
    } finally {
      inFlight.current = false;
      if (runIdentityRef.current === expectedIdentity) {
        setBusy(null);
      }
    }
  };

  const titleText = displayName(item);
  const ariaDesc = describeRow(item, stateText);

  return (
    <li className="ct-bg-row" data-expanded={expanded || undefined} data-state={tone} data-kind={item.kind}>
      <div className="ct-bg-row__head">
        <button
          type="button"
          className="ct-bg-row__trigger"
          aria-expanded={expanded}
          aria-controls={detailId}
          aria-label={`Details for ${titleText}`}
          aria-description={ariaDesc}
          onClick={onToggleExpand}
        >
          <Icon size={13} className="ct-bg-row__icon" aria-hidden="true" />
          <span className="ct-bg-row__copy">
            <span className="ct-bg-row__name">{titleText}</span>
            {helperCount > 0 && (
              <span className="ct-work-bubble__ordinal" aria-label={helperBadgeLabel}>+{helperCount}</span>
            )}
            {item.progress && <span className="ct-bg-row__progress">{item.progress}</span>}
          </span>
        </button>
        <span className="ct-bg-row__meta">
          <span className="ct-bg-row__state" data-state={tone}>{stateText}</span>
          {canNativeStop && (
            <button
              type="button"
              className="ct-bg-row__stop"
              aria-label={stopLabel}
              title="Stop"
              disabled={busy !== null || item.stopping === true}
              aria-busy={isStopping || undefined}
              onClick={() => void runAction("stop", () => onStop(item))}
            >
              <Square size={10} fill="currentColor" aria-hidden="true" />
            </button>
          )}
        </span>
      </div>

      {expanded && (
        <div id={detailId} role="region" aria-label={`Details for ${titleText}`} className="ct-bg-detail">
          {unknownStatus ? (
            <p className="ct-bg-detail__note">{UNKNOWN_EXPLANATION}</p>
          ) : isAgent ? (
            <>
              {item.recentSteps && item.recentSteps.length > 0 ? (
                <ul className="ct-bg-detail__steps" aria-label={`Recent steps for ${titleText}`}>
                  {item.recentSteps.map((step, index) => (
                    <li key={`${index}:${step}`} className="ct-bg-detail__step">{step}</li>
                  ))}
                </ul>
              ) : item.prompt ? (
                <p className="ct-bg-detail__note">{item.prompt}</p>
              ) : (
                <p className="ct-bg-detail__note">Running in background</p>
              )}
            </>
          ) : (
            <>
              {item.kind !== "unknown" && (
                <ExpandedOutputPreview
                  key={item.nativeRunToken ?? item.runKey ?? item.id}
                  item={item}
                  onViewOutput={onViewOutput}
                />
              )}
              {showProcessList && (
                <ul className="ct-background-command__processes" aria-label={`Processes for ${titleText}`}>
                  {visibleProcesses.map((proc, index) => {
                    const meta = proc.role === "helper"
                      ? proc.osPid != null ? `helper · pid ${proc.osPid}` : "helper"
                      : proc.osPid != null ? `pid ${proc.osPid}` : "";
                    return (
                      <li key={`${proc.processId ?? proc.osPid ?? index}:${proc.role}`} className="ct-background-command__proc" data-role={proc.role}>
                        <span className="ct-background-command__proc-cmd" title={proc.command}>{proc.command}</span>
                        {meta && <span className="ct-background-command__proc-meta">{meta}</span>}
                      </li>
                    );
                  })}
                  {hiddenProcessCount > 0 && (
                    <li className="ct-background-command__proc ct-background-command__proc--more">+{hiddenProcessCount} more</li>
                  )}
                </ul>
              )}
            </>
          )}

          <div className="ct-bg-detail__footer">
            <div className="ct-bg-detail__meta">
              {!isAgent && !unknownStatus && item.command && (
                <code className="ct-bg-detail__cmd">{item.command}</code>
              )}
              {item.kind === "terminal" && totalProcessCount > 1 && (
                <span className="ct-bg-detail__hint">Stop ends all {totalProcessCount}</span>
              )}
              {item.kind === "shell" && !item.nativeStopTaskId && !item.nativeRunToken && live && (
                <span className="ct-bg-detail__hint">
                  Stop unavailable
                  {onAskStop && (
                    <>
                      {" · "}
                      <button
                        type="button"
                        className="ct-bg-detail__link"
                        disabled={busy !== null || request !== undefined}
                        onClick={() => void runAction("ask", async () => setRequest(await onAskStop(item)))}
                      >
                        Ask {agentName || "agent"} to stop it
                      </button>
                    </>
                  )}
                  {request && <span role="status"> · {requestLabels[request]}</span>}
                </span>
              )}
              {live && (stopUncertain || stopFailure) && (
                <span role="status" className="ct-bg-detail__hint">
                  {stopUncertain ? UNCERTAIN_STOP_REASON : stopFailure?.reason}
                </span>
              )}
              {askError && (
                <span role="status" className="ct-bg-detail__hint">{askError}</span>
              )}
            </div>
            <div className="ct-bg-detail__actions">
              {unknownStatus && onDismissUnknown && (
                <button
                  type="button"
                  className="ct-bg-detail__action"
                  onClick={() => onDismissUnknown(item)}
                >
                  Remove from list
                </button>
              )}
              {isAgent && inspect && item.transcriptThreadId && (
                <button
                  type="button"
                  className="ct-bg-detail__action"
                  aria-label={`Open transcript for ${titleText}, ${internalAgentLabel}`}
                  onClick={() => { if (item.transcriptThreadId) inspect(item.transcriptThreadId); }}
                >
                  Open transcript
                </button>
              )}
              {item.sourceItemId && (
                <button
                  type="button"
                  className="ct-bg-detail__action"
                  onClick={() => { if (item.sourceItemId) onShowInChat(item.sourceItemId); }}
                >
                  Show in chat
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </li>
  );
}

export function ComposerBackgroundWorkPanel({
  items,
  internalAgentLabel,
  ...actions
}: PanelActions & {
  items: readonly ComposerBackgroundWorkItem[];
  internalAgentLabel: string;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const activeExpanded = expandedId && items.some((item) => item.id === expandedId) ? expandedId : null;
  const commands = items.filter((item) => item.kind !== "agent");
  const subagents = items.filter((item) => item.kind === "agent");

  const handleShowInChat = (messageId: string) => {
    const surface = panelRef.current
      ?.closest('[data-testid="tab-session-chat"]')
      ?.querySelector<HTMLElement>('[data-testid="tab-session-chat-messages"], [role="log"]')
      ?? document.querySelector<HTMLElement>('[data-testid="tab-session-chat-messages"]');
    jumpToMessage(surface, messageId);
  };

  return (
    <div ref={panelRef} className="ct-bg-panel">
      {commands.length > 0 && (
        <ul aria-label="Background commands" className="ct-bg-list">
          {commands.map((item) => (
            <BackgroundWorkRow
              key={item.id}
              item={item}
              expanded={activeExpanded === item.id}
              onToggleExpand={() => setExpandedId(activeExpanded === item.id ? null : item.id)}
              onShowInChat={handleShowInChat}
              internalAgentLabel={internalAgentLabel}
              {...actions}
            />
          ))}
        </ul>
      )}
      {commands.length > 0 && subagents.length > 0 && <div className="ct-bg-divider" role="separator" />}
      {subagents.length > 0 && (
        <ul aria-label="Subagents" className="ct-bg-list">
          {subagents.map((item) => (
            <BackgroundWorkRow
              key={item.id}
              item={item}
              expanded={activeExpanded === item.id}
              onToggleExpand={() => setExpandedId(activeExpanded === item.id ? null : item.id)}
              onShowInChat={handleShowInChat}
              internalAgentLabel={internalAgentLabel}
              {...actions}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

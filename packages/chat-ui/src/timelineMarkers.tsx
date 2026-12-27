import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  t,
  runtimeCompactionStatus,
  type ChatSessionIntent,
  type ChatTimelineMarker,
  type NormalizedChatMessage as ChatMessage,
} from "@codeterm/chat-core";
import { MotionSpinner } from "./motion/MotionSpinner";
import { useVisibleSecondClock } from "./visibleClock";
import { compactionCopy } from "./compactionCopy";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanIntentText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && !/[\u0000-\u001f\u007f]/.test(text) ? text : undefined;
}

export function normalizedTimelineMarker(message: ChatMessage): ChatTimelineMarker | null {
  if (runtimeCompactionStatus(message)) return { kind: "context_compaction" };
  const marker: unknown = message.timelineMarker;
  if (!isRecord(marker) || typeof marker.kind !== "string") return null;
  if (marker.kind === "queued") return { kind: "queued" };
  if (marker.kind === "context_compaction") return { kind: "context_compaction" };
  if (marker.kind === "external_edit") {
    const path = cleanIntentText(marker.path);
    return path ? { kind: "external_edit", path } : null;
  }
  if (marker.kind === "history_gap") {
    const sessionId = cleanIntentText(marker.session_id);
    if (marker.source === "backend_log") {
      const cursor = marker.cursor;
      if (!sessionId || (cursor != null && (typeof cursor !== "string" || cursor.length === 0))) return null;
      return { kind: "history_gap", source: "backend_log", session_id: sessionId, before_offset: 0, ...(cursor ? { cursor } : {}) };
    }
    const source = marker.source === "provider_session" || marker.source === "chat_backend" ? marker.source : null;
    const before = marker.before_offset;
    if (!sessionId || !source || typeof before !== "number" || !Number.isSafeInteger(before) || before <= 0) return null;
    return { kind: "history_gap", source, session_id: sessionId, before_offset: before };
  }
  return null;
}

/** `automatic` marks a load nobody asked for: it must not move a reader who follows the newest message. */
type HistoryGapLoader = (message: ChatMessage, automatic: boolean) => Promise<void>;

interface HistoryGapOptions {
  load?: HistoryGapLoader;
  label?: (message: ChatMessage) => string | undefined;
  scope?: string;
}

const HistoryGapContext = createContext<HistoryGapOptions>({});

/** Supplies the loader a history-gap row calls to page the older history behind it. */
export function HistoryGapProvider({ onLoad, label, scope, children }: Omit<HistoryGapOptions, "load"> & { onLoad?: HistoryGapLoader; children: ReactNode }) {
  const value = useMemo(() => ({ load: onLoad, label, scope }), [onLoad, label, scope]);
  return <HistoryGapContext.Provider value={value}>{children}</HistoryGapContext.Provider>;
}

function HistoryGapMarker({ message, marker }: { message: ChatMessage; marker: Extract<ChatTimelineMarker, { kind: "history_gap" }> }): ReactNode {
  const options = useContext(HistoryGapContext);
  const key = JSON.stringify([options.scope, message.id, marker.source, marker.session_id, marker.before_offset, marker.cursor]);
  return <HistoryGapRow key={key} message={message} options={options} />;
}

function HistoryGapRow({ message, options: { load, label } }: { message: ChatMessage; options: HistoryGapOptions }): ReactNode {
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const rowRef = useRef<HTMLDivElement | null>(null);
  const inflightRef = useRef(false);
  const autoAttemptedRef = useRef(false);
  const continuationLabel = label?.(message);
  const loadEarlier = useCallback((automatic: boolean) => {
    if (!load || inflightRef.current) return;
    inflightRef.current = true;
    setState("loading");
    load(message, automatic).then(
      () => {
        inflightRef.current = false;
        setState("idle");
      },
      () => {
        inflightRef.current = false;
        setState("failed");
      },
    );
  }, [load, message]);

  useEffect(() => {
    if (!load || state !== "idle" || continuationLabel || autoAttemptedRef.current) return;
    const node = rowRef.current;
    if (!node) return;
    if (typeof IntersectionObserver !== "function") {
      autoAttemptedRef.current = true;
      loadEarlier(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!autoAttemptedRef.current && entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          autoAttemptedRef.current = true;
          loadEarlier(true);
        }
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [load, state, continuationLabel, loadEarlier]);

  return (
    <div
      ref={rowRef}
      role="group"
      aria-label="Earlier history not loaded"
      data-testid="chat-history-gap"
      className="mb-3 flex w-full max-w-4xl min-w-0 items-center gap-3 mx-auto"
      style={{ color: "var(--ct-muted-fg)" }}
    >
      <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
      <span className="text-center text-[11px]">
        {state === "failed"
          ? t("Earlier history could not be loaded.")
          : state === "loading"
            ? t("Loading earlier history…")
            : message.content}
      </span>
      {load ? (
        <button
          type="button"
          aria-disabled={state === "loading" || undefined}
          onClick={() => loadEarlier(false)}
          className="rounded px-2 py-0.5 text-[11px]"
          style={{ border: "1px solid var(--ct-border)", color: "var(--ct-fg)" }}
        >
          {state === "failed" ? t("Retry") : continuationLabel ?? t("Load earlier messages")}
        </button>
      ) : null}
      <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
    </div>
  );
}

export function sessionIntentFromMessages(
  messages: readonly ChatMessage[],
): ChatSessionIntent | null {
  let title: string | undefined;
  let goal: string | undefined;
  let goalStatus: string | undefined;
  for (const message of messages) {
    const intent: unknown = message.sessionIntent;
    if (!isRecord(intent)) continue;
    const nextTitle = cleanIntentText(intent.title);
    const nextGoal = cleanIntentText(intent.goal);
    if (nextTitle) title = nextTitle;
    if (nextGoal) {
      goal = nextGoal;
      goalStatus = cleanIntentText(intent.goalStatus);
    } else if (Object.keys(intent).length === 0 || intent.goal === null) {
      goal = undefined;
      goalStatus = undefined;
    }
  }
  if (!title && !goal) return null;
  return { ...(title ? { title } : {}), ...(goal ? { goal } : {}), ...(goalStatus ? { goalStatus } : {}) };
}

export function isSessionIntentOnlyMessage(message: ChatMessage): boolean {
  return message.type === "custom"
    && !message.content.trim()
    && isRecord(message.sessionIntent)
    && normalizedTimelineMarker(message) === null;
}

function ContextCompactionMarkerRow({ message }: { message: ChatMessage }): ReactNode {
  const [open, setOpen] = useState(false);
  const compaction = runtimeCompactionStatus(message) ?? message.contextCompaction;
  const running = compaction?.state === "running";
  const failed = compaction?.state === "failed";
  const now = useVisibleSecondClock(running);
  const { label } = compactionCopy(compaction, now);
  const duration = running || compaction?.state === "unknown" || compaction?.endedAt == null ? null : Math.max(0, compaction.endedAt - compaction.startedAt);
  const summary = (!compaction || compaction.state === "completed") && message.isCompactSummary && message.content.trim()
    ? message.content.trim()
    : null;

  const centerContent = (
    <>
      {running && <MotionSpinner size={12} />}
      {label}
      {duration != null && <span className="tabular-nums opacity-70">{t("{seconds}s", { seconds: (duration / 1000).toFixed(1) })}</span>}
    </>
  );

  if (!summary) {
    return (
      <div
        role={running || failed || compaction?.state === "unknown" || compaction?.state === "interrupted" ? "status" : "separator"}
        aria-label={label}
        aria-busy={running || undefined}
        data-testid="chat-context-compacted-divider"
        className="mb-3 flex w-full max-w-4xl min-w-0 items-center gap-3 mx-auto"
        style={{ color: failed ? "var(--ct-err)" : "var(--ct-muted-fg)" }}
      >
        <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
        <span className="inline-flex max-w-[70%] items-center gap-2 text-center text-[11px]">
          {centerContent}
        </span>
        <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
      </div>
    );
  }

  return (
    <div className="mb-3 w-full max-w-4xl min-w-0 mx-auto">
      <div
        role="separator"
        aria-label={label}
        data-testid="chat-context-compacted-divider"
        className="flex w-full min-w-0 items-center gap-3"
        style={{ color: "var(--ct-muted-fg)" }}
      >
        <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
          className="inline-flex max-w-[70%] cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 text-center text-[11px] transition-opacity hover:opacity-100"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          {centerContent}
          <svg
            aria-hidden="true"
            viewBox="0 0 12 12"
            width="10"
            height="10"
            className="shrink-0 transition-transform"
            style={{ transform: open ? "rotate(90deg)" : undefined }}
          >
            <path d="M4.5 2.5L8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
      </div>
      {open && (
        <div
          data-testid="chat-compaction-summary"
          className="mt-2 rounded-md border px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words select-text"
          style={{
            borderColor: "var(--ct-border)",
            background: "var(--ct-surface)",
            color: "var(--ct-muted-fg)",
          }}
        >
          {summary}
        </div>
      )}
    </div>
  );
}

export function TimelineMarkerRow({ message }: { message: ChatMessage }): ReactNode {
  const marker = normalizedTimelineMarker(message);
  if (!marker || marker.kind === "queued") return null;
  if (marker.kind === "history_gap") return <HistoryGapMarker message={message} marker={marker} />;
  if (marker.kind === "context_compaction") {
    return <ContextCompactionMarkerRow message={message} />;
  }
  const label = t("changed outside: {path}", { path: marker.path });
  return (
    <div
      role="status"
      aria-label={label}
      data-testid="chat-external-edit-row"
      className="mb-2 w-full max-w-4xl min-w-0 mx-auto"
    >
      <div
        className="inline-flex max-w-full min-w-0 rounded-md px-2.5 py-1 text-xs"
        style={{
          background: "var(--ct-surface)",
          color: "var(--ct-muted-fg)",
        }}
      >
        {label}
      </div>
    </div>
  );
}

export function ChatSessionIntentLine({ intent }: { intent: ChatSessionIntent | null }): ReactNode {
  const goal = cleanIntentText(intent?.goal);
  if (!goal) return null;
  return (
    <div
      data-testid="chat-session-intent"
      role="group"
      aria-label="Session intent"
      className="shrink-0 border-b px-3 py-1.5"
      style={{
        background: "var(--ct-surface)",
        borderColor: "var(--ct-border)",
        color: "var(--ct-muted-fg)",
      }}
    >
      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11px]">
        <span data-testid="chat-session-goal" className="min-w-0">
          <span className="mr-1 font-mono" style={{ color: "var(--ct-accent)" }}>goal</span>
          <span style={{ color: "var(--ct-fg)" }}>{goal}</span>
        </span>
      </div>
    </div>
  );
}

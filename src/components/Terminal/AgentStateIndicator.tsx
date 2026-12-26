import { runtimeActivityLabel } from "../../lib/agentRuntimeTiming";
import { activityCommand, statusActivityLabel, type ActivityTool } from "../../../packages/plugin-sdk/src/activityLabel";
import { effectiveRestoreState, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { memo, type ReactNode } from "react";
import { Square, Terminal, X } from "lucide-react";
import { MotionSpinner } from "@codeterm/chat-ui/MotionSpinner";
import { ActivityDots } from "../shared/ActivityDots";
import { FloatingTooltip } from "../shared/FloatingTooltip";
import { TabLoadingIndicator } from "../shared/TabLoadingIndicator";
import { tabStartingLabel } from "../Sidebar/tabAttention";
import { useStableStatusLabel } from "./useStableStatusLabel";
import { BusyState } from "../shared/BusyState";
import type { Tab } from "../../lib/types";
import { useComposerBackgroundWorkStatus } from "./ComposerBackgroundWorkContext";
import { backgroundOwnsTool } from "./composerBackgroundWorkModel";
import { t } from "../../i18n";

import type { TabActivity } from "../../lib/tabActivity";
export type { AgentState } from "../../lib/tabActivity";

const STATUS_MESSAGE_MAX_CHARS = 80;
const COMPOSER_STATUS_MAX_CHARS = 44;

function compactStatusMessage(text: string, limit = STATUS_MESSAGE_MAX_CHARS): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `${chars.slice(0, limit - 1).join("").trimEnd()}…`;
}

export function agentIdentity(providerName?: string | null, model?: string | null, reasoningEffort?: Tab["reasoning_effort_identity"] | null): string {
  const effort = reasoningEffort?.actual_source === "session-owned" ? reasoningEffort.actual?.trim() : null;
  return [providerName?.trim(), model?.trim(), effort].filter(Boolean).join(" · ");
}

export const AgentStateIndicator = memo(function AgentStateIndicator({
  activity,
  tab,
  runtimeState,
  providerName,
  identityLabel,
  model,
  reasoningEffort,
  className,
  onStop,
  onCancel,
  onOpenTerminal,
  renderIdentity,
  identityElsewhere = false,
  hideWorkingStatus = false,
  showActivity = true,
  suppressLastTurn = false,
  channelLoadingLabel,
  activeTool,
}: {
  activity: TabActivity;
  runtimeState?: AgentRuntimeState | null;
  tab?: Tab | null;
  providerName?: string | null;
  identityLabel?: string;
  model?: string | null;
  reasoningEffort?: Tab["reasoning_effort_identity"] | null;
  className?: string;
  onStop?: () => void;
  onCancel?: () => void;
  onOpenTerminal?: () => void;
  renderIdentity?: (label: string) => ReactNode;
  /** The composer toolbar owns identity and Stop; this row is only the dim status strip. */
  identityElsewhere?: boolean;
  /** The chat transcript's live turn line owns active working status; suppress composer dots and repeated words. */
  hideWorkingStatus?: boolean;
  showActivity?: boolean;
  suppressLastTurn?: boolean;
  channelLoadingLabel?: string;
  activeTool?: ActivityTool & { id?: string; sourceSessionId?: string };
}) {
  const isWorking = activity.canStop;
  const isQuiet = activity.quiet;
  const isQuestion = activity.kind === "waiting-on-user";
  const stopsQuestion = isQuestion && !onCancel;
  const stoppable = isWorking || stopsQuestion;
  const phase = activity.phase;
  const work = useComposerBackgroundWorkStatus();
  const background = backgroundOwnsTool(activeTool, work.items);
  const compacting = phase === "compacting";
  const runningTool = activity.kind === "working" && !background && !compacting ? activeTool : undefined;
  const rawCommandStatusLine = !runningTool && !background && !compacting && activity.kind === "working" && /[\\/]/.test(activity.label)
    ? activity.label
    : undefined;
  const statusMessage = background && activity.kind === "working" && !compacting
    ? activity.status
    : runningTool ? statusActivityLabel(runningTool)
      : rawCommandStatusLine ? statusActivityLabel({ toolKind: "command", toolDetail: rawCommandStatusLine })
        : activity.label;
  const stableMessage = useStableStatusLabel(statusMessage, compacting ? "compacting" : activity.kind, !runningTool && !background && activity.genericWork === true);
  const workingOwnedByTranscript = hideWorkingStatus && activity.kind === "working";
  const runtimeStatus = compacting ? "" : suppressLastTurn && activity.kind === "idle" ? stableMessage
    : runtimeActivityLabel(stableMessage, activity.kind, runtimeState, Date.now(), activity.lastTurnMs);
  const status = workingOwnedByTranscript ? "" : runtimeStatus;
  const detail = workingOwnedByTranscript ? undefined : runningTool ? activityCommand(runningTool) : rawCommandStatusLine;
  const identity = identityLabel ?? agentIdentity(providerName, model, reasoningEffort);
  const text = [identity, status].filter(Boolean).join(" · ");
  const restore = effectiveRestoreState(runtimeState);
  const silentRecovering = restore?.kind === "recovering";
  const animated = activity.active && !background;
  const dotsOnly = !workingOwnedByTranscript && identityElsewhere && activity.kind === "working" && !compacting;
  const composerHoverTitle = (dotsOnly || (workingOwnedByTranscript && identityElsewhere && !compacting))
    ? [detail, runtimeStatus].filter(Boolean).join(" · ") || undefined
    : undefined;
  // The composer status indicator already shows failure state; avoid duplicating "Session unavailable" beside it.
  const suppressComposerFailureText = identityElsewhere && activity.kind === "failed";
  // One fixed-width slot: still dots beside a resting label, moving dots while working, the clock while starting.
  // With nothing to say there is no label to keep in place, so the slot goes too.
  // A failed tab is not resting: nothing will run until the owner acts, so it keeps no activity slot either.
  // In the composer's dim strip, still dots beside "Last turn" read as busy, so a resting strip shows the label alone.
  const restingWithoutLabel = (!animated && activity.kind !== "starting" && (!status || identityElsewhere)) || activity.kind === "failed";
  const recoveringTip = silentRecovering
    ? t("Recovering session ({attempt} of {limit})", { attempt: restore.attempt, limit: restore.limit })
    : undefined;
  const dots = silentRecovering
    ? (
      <FloatingTooltip content={recoveringTip} placement="top-end" touchMode>
        <span data-testid="agent-recovering-indicator" role="status" aria-label="Recovering session" className="inline-flex w-6 shrink-0 items-center justify-center text-[var(--ct-muted-fg)]">
          <MotionSpinner size={13} />
        </span>
      </FloatingTooltip>
    )
    : channelLoadingLabel
      ? <BusyState inline hideLabel deferred label={channelLoadingLabel} phase="work" />
      : !showActivity || compacting || workingOwnedByTranscript || (!dotsOnly && restingWithoutLabel) ? null : (
        <span data-testid="agent-activity-slot" className="inline-flex w-6 shrink-0 items-center justify-center">
          {activity.kind === "starting"
            ? <TabLoadingIndicator label={tab ? tabStartingLabel(tab) : t("Agent starting")} compact />
            : <ActivityDots
              data-testid="agent-activity-dots"
              size="small"
              tone={animated && isWorking ? (phase === "thinking" ? "thinking" : "accent") : "muted"}
              rhythm={phase}
              active={animated}
            />}
        </span>
      );

  return (
    <div
      className={`ct-agent-row ct-agent-row--chat flex items-center gap-2 ${identityElsewhere ? "ct-agent-row--strip " : ""}${className ?? ""}`}
      data-testid="agent-state"
      data-agent-state={activity.state}
      data-tab-activity={activity.kind}
      data-agent-subtype={activity.subtype ?? undefined}
      data-agent-phase={phase}
      role="status"
      aria-live={workingOwnedByTranscript ? "off" : "polite"}
      aria-label={silentRecovering ? t("Recovering session") : dotsOnly || workingOwnedByTranscript ? t("Agent working") : text ? t("Agent {text}", { text }) : t("Agent idle")}
      title={silentRecovering ? recoveringTip : composerHoverTitle}
    >
      {identityElsewhere || (renderIdentity && identity) ? (
        <>
          {!identityElsewhere && renderIdentity && (
            <span
              className="ct-agent-msg ct-agent-identity flex min-w-0 shrink text-sm font-medium tracking-tight"
              style={{ fontFamily: "var(--ct-font-mono)" }}
            >
              {renderIdentity(identity)}
            </span>
          )}
          {dots}
          <span
            className="ct-agent-msg min-w-0 flex-1 truncate text-sm font-medium tracking-tight"
            style={{ fontFamily: "var(--ct-font-mono)" }}
            title={detail || status || undefined}
          >
            {!silentRecovering && !dotsOnly && !suppressComposerFailureText && status ? compactStatusMessage(status, identityElsewhere ? COMPOSER_STATUS_MAX_CHARS : STATUS_MESSAGE_MAX_CHARS) : ""}
          </span>
        </>
      ) : (
        <>
          <span
            className="ct-agent-msg min-w-0 flex-1 truncate text-sm font-medium tracking-tight"
            style={{ fontFamily: "var(--ct-font-mono)" }}
            title={detail || text || undefined}
          >
            {compactStatusMessage(text)}
          </span>
          {dots}
        </>
      )}
      {onStop && (!isQuiet && (!isQuestion || stopsQuestion)) && (
        <button
          type="button"
          data-testid={stoppable ? "agent-stop" : "agent-stop-slot"}
          onClick={stoppable ? onStop : undefined}
          disabled={!stoppable}
          aria-hidden={!stoppable || undefined}
          tabIndex={stoppable ? undefined : -1}
          className={`ct-agent-stop shrink-0 inline-flex items-center gap-1.5 px-2.5 py-0.5 text-xs font-medium${stoppable ? "" : " invisible"}`}
          aria-label="Stop the agent"
          title={stoppable ? t("Stop the agent") : undefined}
        >
          <Square size={9} strokeWidth={0} fill="currentColor" aria-hidden />
          <span className="ct-agent-stop__label">Stop</span>
        </button>
      )}
      {isQuestion && onOpenTerminal && (
        <button
          type="button"
          data-testid="agent-open-terminal"
          onClick={onOpenTerminal}
          className="ct-agent-open-term shrink-0 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium"
        >
          <Terminal size={12} strokeWidth={2} aria-hidden />
          Open terminal
        </button>
      )}
      {isQuestion && tab?.pending_prompt_kind !== "provider" && onCancel && (
        <button
          type="button"
          data-testid="agent-cancel-question"
          onClick={onCancel}
          className="ct-agent-cancel shrink-0 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium"
          aria-label="Cancel the terminal question"
          title="Cancel the terminal question"
        >
          <X size={12} strokeWidth={2} aria-hidden />
          Cancel
        </button>
      )}
    </div>
  );
});

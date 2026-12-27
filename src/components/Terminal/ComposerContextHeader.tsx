import { useChatBlockActivity } from "../../../packages/chat-ui/src/blocks/liveBinding";
import { SessionGoalDetails } from "./SessionGoalDetails";
import { ComposerContextChip } from "./ComposerContextChip";
import { RemovedChatPlugin } from "./RemovedChatPlugin";
import { removedChatPluginId } from "./removedChatPluginError";
import { SYSTEM_ORIGIN_LABEL, type ChatSessionIntent } from "@codeterm/chat-core";
import { useRuntimeStatusPopover } from "./useRuntimeStatusPopover";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { memo, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { Activity, Bot, ChevronUp, ListTodo, Clock3, HeartPulse, TriangleAlert, Infinity as InfinityIcon, Map, Plus, SquareTerminal, Timer, Target, Workflow, X } from "lucide-react";
import type { AutomationGraphAdapter } from "../Automation/types";
import { JobConfirmationDialog } from "../Jobs/JobConfirmationDialog";
import { deleteJobConfirmation, deleteMergedJob, stopMergedJob, type JobsActionAdapter } from "../Jobs/jobActions";
import { canStopJob, jobStateLabel, tabJobKey, type MergedJob, type TabJob } from "../Jobs/jobsModel";
import { requestOpenJob } from "../Jobs/openJobEvent";
import { openTabJob, useTabJobs } from "../Jobs/useTabJobs";
import { formatClock, formatScheduledTime, type DelayedMessage } from "./delayedSend";
import { composerDelayedModel } from "./composerDelayedModel";
import { presentSystemReminder } from "./systemReminderModel";
import { SystemHeartbeatDetail } from "./SystemHeartbeatDetail";
import { useResolvedTabActivity, useTabHasPlan } from "./useTabPlanActivity";
import { usePhoneViewport } from "../../hooks/useSidebarViewport";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { requestChatMessageReveal } from "../../lib/chatMessageReveal";
import { goalVisible } from "./goalModel";
import { ComposerBackgroundWorkPanel } from "./ComposerBackgroundWorkPanel";
import { useComposerBackgroundWorkStatus } from "./ComposerBackgroundWorkContext";
import { useVisibleBackgroundWork } from "./useBackgroundProcessChipVisibility";
import { BACKGROUND_PROCESS_NAME, SUBAGENT_NAME, composerBackgroundWorkBubble } from "./composerBackgroundWorkModel";
import { backgroundCommandLabel } from "../../lib/tabActivity";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { ComposerQueueTray } from "./ComposerQueueTray";
import type { QueuedSendItem } from "./composerQueueModel";
import { msg, t, tp } from "../../i18n";

export type ContextKind = "blueprints" | "crons" | "delayed" | "goal" | "background";

interface ComposerContextHeaderProps {
  pluginError?: string | null;
  sessionIntent?: ChatSessionIntent | null;
  tabId: string;
  isActive?: boolean;
  workspaceId: string | null;
  delayed: readonly DelayedMessage[];
  heartbeats?: readonly DelayedMessage[];
  onEditDelayed: (message: DelayedMessage) => void;
  onDeleteDelayed: (id: string) => void;
  onScheduleDelayed: () => void;
  /** True once the composer holds a draft; typing folds any open strip away. */
  draftActive?: boolean;
  adapter?: AutomationGraphAdapter;
  jobActionAdapter?: JobsActionAdapter;
  /** Queued sends render in this row, never between the model picker and the input. */
  queueItems?: readonly QueuedSendItem[];
  queueEditable?: boolean;
  queueTarget?: HTMLElement | null;
}

type OwnedBlueprint = ReturnType<typeof useTabJobs>["blueprints"][number];

const KIND_ICON = { blueprints: Workflow, crons: Clock3, delayed: Timer, goal: Target, background: Activity } as const;
const KIND_LABEL = { blueprints: msg("Blueprints"), crons: msg("Crons"), delayed: msg("Delayed messages"), goal: msg("Session goal"), background: msg("Background work") } as const;
const KIND_SHORT_LABEL = { blueprints: msg("Blueprints"), crons: msg("Crons"), delayed: msg("Delayed"), goal: msg("Goal"), background: msg("Background") } as const;

function kindCount(kind: Exclude<ContextKind, "goal">, count: number): string {
  if (kind === "blueprints") return tp("{count} blueprint", "{count} blueprints", count);
  if (kind === "crons") return tp("{count} cron", "{count} crons", count);
  if (kind === "delayed") return tp("{count} delayed message", "{count} delayed messages", count);
  return tp("{count} background work", "{count} background work", count);
}

const keepComposerFocus = (event: MouseEvent) => event.preventDefault();

function ContextBubble({ tone, label, onOpen, dismissLabel, dismissTitle, onDismiss, triggerRef, title, expanded, children }: {
  triggerRef?: RefObject<HTMLButtonElement | null>;
  title?: string;
  expanded?: boolean;
  tone: string;
  label?: string;
  onOpen: () => void;
  dismissLabel?: string;
  dismissTitle?: string;
  onDismiss?: () => void;
  children: ReactNode;
}) {
  return (
    <span className="ct-ctx-bubble" data-tone={tone}>
      <button ref={triggerRef} title={title} aria-expanded={expanded} aria-haspopup={expanded === undefined ? undefined : "dialog"} type="button" className="ct-ctx-bubble__open" aria-label={label} onMouseDown={keepComposerFocus} onClick={onOpen}>{children}</button>
      {onDismiss && (
        <button type="button" className="ct-ctx-bubble__dismiss" aria-label={dismissLabel} title={dismissTitle} onMouseDown={keepComposerFocus} onClick={onDismiss}>
          <X size={11} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

function ContextPopoverBubble({ label, tone, title, children, details }: {
  label: string;
  tone: string;
  title?: string;
  children: ReactNode;
  details: ReactNode;
}) {
  const { open, triggerRef, popoverRef, toggle, close } = useRuntimeStatusPopover();
  return <div className="inline-flex min-w-0 max-w-full">
    <ComposerContextChip kind={tone} open={open} ref={triggerRef} aria-label={label} title={title} aria-expanded={open} aria-haspopup="dialog" onClick={toggle}>{children}</ComposerContextChip>
    <AnchoredPopover open={open} anchor={triggerRef} placement="top-end" onClose={close}>
      <div ref={popoverRef} role="dialog" aria-label={label} tabIndex={-1}
        className="ct-menu w-64 max-w-full whitespace-pre-wrap break-words p-3 text-xs text-[var(--ct-fg)]">{details}</div>
    </AnchoredPopover>
  </div>;
}

function RemovedPluginBubble({ error }: { error: string }) {
  return <ContextPopoverBubble tone="waiting" label={t("Plugin removed")} details={<RemovedChatPlugin error={error} />}>
    <TriangleAlert size={13} aria-hidden="true" />
  </ContextPopoverBubble>;
}

function normalizedJobState(state: string): "running" | "active" | "stopped" | "scheduled" | "waiting" | "other" {
  const value = state.toLowerCase();
  if (value === "running" || value === "finishing") return "running";
  if (value === "active") return "active";
  if (value === "stopped" || value === "paused" || value === "expired" || value === "finished") return "stopped";
  if (value === "enabled" || value === "scheduled") return "scheduled";
  if (value === "awaitingownerprompt" || value === "waiting on you") return "waiting";
  return "other";
}

/** A chip says what the job is; where it comes from (" · Audio Studio") stays in its tooltip, and the state is
 *  carried by the dot, with words only when it asks for something (waiting on you, stopped, failed). */
function StateBody({ title, state }: { title: string; state: string }) {
  const label = jobStateLabel(state);
  const name = title.split(" · ")[0] || title;
  const kind = normalizedJobState(state);
  const quiet = kind === "scheduled" || kind === "active" || kind === "running";
  return (
    <>
      <span className="ct-ctx-bubble__dot" aria-hidden="true" />
      <span className="ct-ctx-bubble__title" title={`${title} · ${label}`}>{name}</span>
      {quiet ? <span className="sr-only">{label}</span> : <span className="ct-ctx-bubble__meta">{label}</span>}
    </>
  );
}

function stateTone(state: string): string {
  const kind = normalizedJobState(state);
  if (kind === "active" || kind === "running") return "active";
  if (kind === "waiting") return "waiting";
  if (kind === "stopped") return "stopped";
  return "scheduled";
}

function delayedWhen(message: DelayedMessage): string {
  if (message.state === "unconfirmed") return t("Delivery not confirmed");
  if (message.state === "stashed") return t("stashed");
  return message.state === "failed" ? t("failed") : formatScheduledTime(message.scheduledAtMs);
}

function delayedTone(message: DelayedMessage): string {
  if (message.state === "failed" || message.state === "unconfirmed") return "waiting";
  return message.state === "stashed" ? "stashed" : "scheduled";
}

type ResolvedPlan = ReturnType<typeof useResolvedTabActivity>;

export const ComposerContextHeader = memo(function ComposerContextHeader(props: ComposerContextHeaderProps) {
  return useTabHasPlan(props.tabId) ? <PlannedContextHeader {...props} /> : <ContextHeaderBody {...props} plan={null} />;
});

function PlannedContextHeader(props: ComposerContextHeaderProps) {
  const plan = useResolvedTabActivity(props.tabId, props.workspaceId, props.isActive ?? true);
  return <ContextHeaderBody {...props} plan={plan.activity ? plan : null} />;
}

function ContextHeaderBody({ pluginError, sessionIntent, tabId, workspaceId, delayed: queue, heartbeats = [], onEditDelayed, onDeleteDelayed, onScheduleDelayed, draftActive = false, adapter, jobActionAdapter, plan, queueItems = [], queueEditable = false, queueTarget }: ComposerContextHeaderProps & { plan: ResolvedPlan | null }) {
  const active = useChatBlockActivity();
  const delayedModel = composerDelayedModel(queue, Date.now());
  const delayed = delayedModel.chips;
  const [heartbeatId, setHeartbeatId] = useState<string | null>(null);
  const heartbeat = heartbeats.find(message => message.id === heartbeatId);
  const providerId = useMuxSelector(state => {
    const tab = state.tabs[tabId];
    return tab?.agent_type ?? (tab?.backing?.kind === "chat_backend" ? tab.backing.plugin_id : null);
  });
  const descriptor = useAgentDescriptor(providerId);
  const backgroundWork = useComposerBackgroundWorkStatus();
  const eligibleBackgroundItems = useVisibleBackgroundWork(tabId, backgroundWork.bindingKey, backgroundWork.items);
  const backgroundBubble = composerBackgroundWorkBubble(eligibleBackgroundItems);
  const backgroundItems = backgroundBubble?.items ?? [];
  const liveItems = backgroundItems.filter(item => !item.unmatched);
  const commandCount = backgroundBubble?.commandCount ?? 0;
  const subagentCount = backgroundBubble?.subagentCount ?? 0;
  const subagentLabel = t("Sub-agent of {harness}", { harness: descriptor?.display_name ?? t("parent harness") });
  const singleLive = liveItems.length === 1 ? liveItems[0] : null;
  const backgroundAriaLabel = (() => {
    if (!backgroundBubble) return t(KIND_LABEL.background);
    if (singleLive) {
      if (singleLive.kind === "agent") {
        return singleLive.name === SUBAGENT_NAME
          ? t(SUBAGENT_NAME)
          : t("Sub-agent · {name}", { name: singleLive.name });
      }
      return singleLive.name === BACKGROUND_PROCESS_NAME
        ? t(BACKGROUND_PROCESS_NAME)
        : t("Background command · {name}", { name: singleLive.name });
    }
    if (commandCount > 0 && subagentCount > 0) {
      return `${backgroundCommandLabel(commandCount)}, ${tp("{count} sub-agent", "{count} sub-agents", subagentCount)}`;
    }
    if (commandCount > 0) return backgroundCommandLabel(commandCount);
    if (subagentCount > 0) return tp("{count} sub-agent", "{count} sub-agents", subagentCount);
    return kindCount("background", liveItems.length);
  })();
  const { chips, byKey, authorityByKey, remoteTarget, blueprints, context, refresh } = useTabJobs(tabId, workspaceId, adapter, jobActionAdapter);
  const [requested, setRequested] = useState<ContextKind | null>(null);
  const goalTriggerRef = useRef<HTMLButtonElement>(null);
  const [unavailableGoal, setUnavailableGoal] = useState<string | null>(null);
  const goalKey = JSON.stringify([tabId, providerId, sessionIntent?.goal]);
  const hasGoal = goalVisible(descriptor?.agent_runtime, sessionIntent) && unavailableGoal !== goalKey;
  const [confirming, setConfirming] = useState<MergedJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const phone = usePhoneViewport();
  const linkedGroupId = useId();
  const [unfolded, setUnfolded] = useState(false);

  useEffect(() => {
    if (!active || requested !== "goal") return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.code !== "Escape" || event.defaultPrevented) return;
      setRequested(null);
      goalTriggerRef.current?.focus();
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [active, requested]);

  useEffect(() => {
    if (!draftActive) return;
    setRequested(null);
    setUnfolded(false);
  }, [draftActive]);

  const blueprintChips = chips.filter((chip) => chip.kind !== "cron");
  const cronChips = chips.filter((chip) => chip.kind === "cron");
  const counts: Record<ContextKind, number> = {
    blueprints: blueprintChips.length + blueprints.length,
    crons: cronChips.length,
    delayed: delayedModel.count + heartbeats.length,
    goal: Number(hasGoal),
    background: backgroundBubble?.count ?? 0,
  };
  const alerts: Record<ContextKind, boolean> = {
    blueprints: blueprintChips.some((chip) => chip.state === "waiting on you"),
    crons: cronChips.some((chip) => chip.state === "waiting on you"),
    delayed: delayedModel.alert,
    goal: false,
    background: false,
  };
  const kinds = (Object.keys(counts) as ContextKind[]).filter((kind) =>
    counts[kind] > 0
    || (kind === "delayed" && heartbeats.length > 0)
    || (kind === "background" && backgroundBubble !== null),
  );
  const open = requested && kinds.includes(requested) ? requested : null;

  const hasPluginError = removedChatPluginId(pluginError ?? null) !== null;
  const hasNarrowActiveControls = kinds.includes("background") || kinds.includes("delayed") || Boolean(backgroundWork.stopWarning);
  const hasContext = hasGoal || hasPluginError || plan !== null || kinds.length > 0 || heartbeats.length > 0 || queueItems.length > 0;
  if (!hasContext && !backgroundWork.stopWarning) return null;

  const toggle = (kind: ContextKind) => {
    setRequested(open === kind ? null : kind);
    setUnfolded(true);
  };

  const confirmDelete = async () => {
    if (!confirming) return;
    setBusy(true);
    setError(null);
    try {
      await deleteMergedJob(confirming, context);
    } catch {
      setBusy(false);
      setError(deleteJobConfirmation(confirming).error);
      return;
    }
    await refresh();
    setBusy(false);
    setConfirming(null);
  };

  const jobBubble = (chip: TabJob) => {
    const key = tabJobKey(chip);
    const job = byKey.get(key);
    if (!job) return null;
    const stoppable = canStopJob(job);
    const authority = authorityByKey?.get(key);
    const canDismiss = !authority || (stoppable ? authority.canCancel : authority.canDelete);
    return (
      <ContextBubble
        key={key}
        tone={stateTone(chip.state)}
        onOpen={() => openTabJob(job, workspaceId ? { workspaceId, tabId } : undefined, remoteTarget)}
        dismissLabel={canDismiss ? (stoppable ? t("Stop {title}", { title: chip.title }) : t("Delete {title}", { title: chip.title })) : undefined}
        dismissTitle={canDismiss ? (stoppable ? t("Stop") : t("Delete")) : undefined}
        onDismiss={canDismiss ? () => {
          setError(null);
          if (stoppable) void stopMergedJob(job, context).catch(() => setError(t("Could not stop {title}.", { title: chip.title })));
          else setConfirming(job);
        } : undefined}
      >
        <StateBody title={chip.title} state={chip.state} />
      </ContextBubble>
    );
  };

  const blueprintBubble = ({ workspaceId: ownerWorkspace, blueprint, pipeline }: OwnedBlueprint) => (
    <ContextBubble
      key={`blueprint:${blueprint.id}`}
      tone={stateTone(blueprint.state)}
      onOpen={() => requestOpenJob({ workspaceId: ownerWorkspace, target: { teamId: blueprint.owner?.team_id ?? null, blueprintId: pipeline.id }, returnTo: workspaceId ? { workspaceId, tabId } : undefined })}
    >
      <StateBody title={pipeline.name} state={blueprint.state} />
    </ContextBubble>
  );

  const strip: Record<ContextKind, () => ReactNode> = {
    goal: () => sessionIntent && <SessionGoalDetails key={goalKey} tabId={tabId} intent={sessionIntent} triggerRef={goalTriggerRef} onUnavailable={() => { setUnavailableGoal(goalKey); setRequested(null); }} />,
    blueprints: () => <>{blueprints.map(blueprintBubble)}{blueprintChips.map(jobBubble)}</>,
    crons: () => <>{[...cronChips].sort((a, b) => Number(b.state === "waiting on you") - Number(a.state === "waiting on you")).map(jobBubble)}</>,
    delayed: () => (
      <>
        {heartbeats.map(message => {
          const reminder = presentSystemReminder(message, Date.now(), formatClock);
          return (
            <ContextBubble key={message.id} tone="heartbeat" label={reminder.accessibleLabel} expanded={heartbeatId === message.id} onOpen={() => setHeartbeatId(message.id)}>
              <HeartPulse size={13} aria-hidden="true" />
              <span className="ct-ctx-bubble__title">{reminder.label}</span>
              <span className="ct-ctx-bubble__meta">{reminder.meta}</span>
            </ContextBubble>
          );
        })}
        {delayed.map((message) => {
          return (
          <ContextBubble
            key={message.id}
            tone={delayedTone(message)}
            label={message.state === "stashed"
              ? t("Edit stashed message: {text}", { text: message.text })
              : t("Edit delayed message: {text}", { text: message.text })}
            onOpen={() => onEditDelayed(message)}
            dismissLabel={t("Cancel delayed message")}
            dismissTitle={t("Cancel")}
            onDismiss={() => onDeleteDelayed(message.id)}
          >
            {message.state === "stashed"
              ? <InfinityIcon size={13} aria-label={t("Stashed, sends only when you schedule it")} className="ct-ctx-bubble__stash" />
              : <span className="ct-ctx-bubble__meta">{delayedWhen(message)}</span>}
            <span className="ct-ctx-bubble__title ct-ctx-bubble__title--text">{message.text}</span>
          </ContextBubble>
          );
        })}
        <button type="button" className="ct-ctx-bubble ct-ctx-bubble--add" onMouseDown={keepComposerFocus} onClick={onScheduleDelayed}>
          <Plus size={11} aria-hidden="true" />Schedule
        </button>
      </>
    ),
    background: () => <ComposerBackgroundWorkPanel items={backgroundItems} onStop={backgroundWork.stop}
      onViewOutput={backgroundWork.viewOutput} onAskStop={backgroundWork.askStop}
      agentName={backgroundWork.agentName} onRevealMessage={messageId => requestChatMessageReveal(tabId, messageId, null, "center")}
      internalAgentLabel={subagentLabel} />,
  };

  const fallbackTitle = () => {
    const owned = blueprints[0];
    if (owned) return <ContextTitle kind="blueprints" prefix={t("Blueprint:")} primary={owned.pipeline.name} secondary={jobStateLabel(owned.blueprint.state)} />;
    const job = blueprintChips[0] ?? cronChips[0];
    if (job) return <ContextTitle kind={job.kind === "cron" ? "crons" : "blueprints"} prefix={job.kind === "cron" ? t("Cron:") : t("Blueprint:")} primary={job.title} secondary={jobStateLabel(job.state)} />;
    const next = delayed.filter((message) => message.state !== "stashed").sort((a, b) => a.scheduledAtMs - b.scheduledAtMs)[0];
    return next ? <ContextTitle kind="delayed" prefix={t("Next:")} primary={delayedWhen(next)} secondary={next.text} /> : null;
  };

  const total = kinds.reduce((sum, kind) => sum + counts[kind], 0) + Number(hasPluginError);
  const workingTask = plan?.activity?.kind === "working" ? plan.activity : null;
  const PillIcon = workingTask ? ListTodo : plan ? Map : kinds.length > 0 ? KIND_ICON[kinds[0]] : heartbeats.length > 0 ? HeartPulse : hasGoal ? Target : TriangleAlert;
  const pillTitle = workingTask?.taskTitle ?? plan?.activity?.planTitle ?? (kinds[0] ? t(KIND_LABEL[kinds[0]]) : undefined) ?? (heartbeats.length > 0 ? SYSTEM_ORIGIN_LABEL : hasGoal ? t("Session goal") : hasPluginError ? t("Plugin removed") : t("Subagents"));
  const pill = phone && (
    <button
      type="button"
      className="ct-ctx-pill"
      data-testid="composer-context-pill"
      aria-controls={total > 0 ? linkedGroupId : undefined}
      aria-expanded={unfolded}
      aria-label={unfolded ? t("Hide plan and linked items") : t("Show plan and linked items")}
      title={workingTask ? t("Task: {taskTitle} · Plan: {planTitle}", { taskTitle: workingTask.taskTitle, planTitle: workingTask.planTitle }) : undefined}
      onMouseDown={keepComposerFocus}
      onClick={() => {
        setUnfolded(!unfolded);
        if (unfolded) setRequested(null);
      }}
    >
      <PillIcon size={workingTask ? 14 : 12} aria-hidden="true" className="ct-ctx-pill__icon" data-kind={workingTask ? "task" : plan ? "plan" : kinds[0]} />
      <span className="ct-ctx-pill__title">{pillTitle}</span>
      {total > 0 && <span className="ct-ctx-pill__count">+{total}</span>}
      {total > 0 && <ChevronUp size={12} aria-hidden="true" className="ct-ctx-pill__chev" />}
      {Object.values(alerts).some(Boolean) && <span className="ct-ctx-kind__alert" aria-hidden="true" />}
    </button>
  );

  const body = open && (
    <>
      <div className="ct-ctx__reveal" data-open={open !== null || undefined}>
        <div className="ct-ctx__reveal-inner">
          <div className="ct-ctx__strip" data-kind={open} role={open === "goal" ? "dialog" : "group"} aria-label={t(KIND_LABEL[open])}
            tabIndex={0} style={{ boxSizing: "border-box", maxHeight: "var(--ct-ctx-strip-max-height, 200px)", overflowY: "auto", overscrollBehaviorY: "contain", touchAction: "pan-y" }}>
            {strip[open]()}
          </div>
        </div>
      </div>
    </>
  );

  const linkedChips = (
    (hasGoal || hasPluginError || kinds.length > 0 || heartbeats.length > 0) && (
      <div id={linkedGroupId} hidden={phone && !unfolded} className="ct-ctx__kinds" role="group" aria-label="Linked to this tab">
        {hasPluginError && pluginError && <RemovedPluginBubble error={pluginError} />}
        {kinds.map((kind) => {
          if (kind === "background") {
            const BackgroundIcon = backgroundItems.every(item => item.kind === "agent") ? Bot : SquareTerminal;
            return (
              <ComposerContextChip
                key={kind}
                kind={kind}
                open={open === kind}
                aria-pressed={open === kind}
                aria-label={backgroundAriaLabel}
                onClick={() => toggle(kind)}
              >
                <BackgroundIcon size={13} aria-hidden="true" />
                {commandCount > 1 && <span className="ct-ctx-kind__count">{commandCount}</span>}
              </ComposerContextChip>
            );
          }
          const Icon = KIND_ICON[kind];
          const label = kind === "delayed" ? t(KIND_SHORT_LABEL[kind]) : null;
          return (
            <ComposerContextChip
              key={kind}
              ref={kind === "goal" ? goalTriggerRef : undefined}
              kind={kind}
              open={open === kind}
              aria-pressed={open === kind}
              aria-label={kind === "goal" ? t(KIND_LABEL.goal) : `${kindCount(kind, counts[kind])}${kind === "delayed" && heartbeats.length > 0 ? `, ${t("system reminder")}` : ""}${alerts[kind] ? `, ${t("one needs you")}` : ""}`}
              title={t(KIND_LABEL[kind])}
              onClick={() => toggle(kind)}
            >
              <Icon size={13} aria-hidden="true" />
              {!phone && label && <span className="ct-ctx-kind__label">{label}</span>}
              {(phone || kind === "delayed" || (!label && counts[kind] > 1)) && <span className="ct-ctx-kind__count">{counts[kind]}</span>}
              {alerts[kind] && <span className="ct-ctx-kind__alert" aria-hidden="true" />}
            </ComposerContextChip>
          );
        })}
      </div>
    )
  );

  return (
    <div className="ct-ctx" data-testid="composer-context-header" data-open-kind={open ?? undefined} data-phone={phone || undefined} data-narrow-active={hasNarrowActiveControls || undefined}>
      {hasContext && <div className="ct-ctx__head ct-ctx__compact" data-queue-only={!(hasGoal || hasPluginError || plan !== null || kinds.length > 0 || heartbeats.length > 0) || undefined} data-queue-portaled={Boolean(queueTarget) || undefined}>
        {queueItems.length > 0 && !(hasGoal || hasPluginError || plan !== null || kinds.length > 0 || heartbeats.length > 0)
          ? null
          : phone ? pill : plan ? <PlanTitle plan={plan} /> : fallbackTitle()}
        {!phone && linkedChips}
        {queueItems.length > 0 && <ComposerQueueTray key={tabId} tabId={tabId} items={queueItems} editable={queueEditable} target={queueTarget} inline />}
      </div>}
      {phone && linkedChips}
      {heartbeat && <SystemHeartbeatDetail message={heartbeat} busy={false} onClose={() => setHeartbeatId(null)} />}
      {open && (phone ? (
        <div className="ct-ctx__reveal" data-open={unfolded || undefined}>
          <div className="ct-ctx__reveal-inner">{body}</div>
        </div>
      ) : body)}
      {backgroundWork.stopWarning && <InlineErrorNotice
        description={{ title: t("Background stop unconfirmed"), cause: backgroundWork.stopWarning, actions: [], raw: "" }}
        role="alert"
        actions={[{ label: t("Dismiss"), onClick: backgroundWork.dismissStopWarning }]}
      />}
      {error && !confirming && <InlineErrorNotice error={error} operation="updating the composer context" blocking />}
      {confirming && (() => {
        const copy = deleteJobConfirmation(confirming);
        return (
          <JobConfirmationDialog
            title={copy.title}
            description={copy.description}
            confirmLabel={copy.confirmLabel}
            busy={busy}
            error={error}
            onCancel={() => { if (!busy) { setConfirming(null); setError(null); } }}
            onConfirm={() => void confirmDelete()}
          />
        );
      })()}
    </div>
  );
}

function ContextTitle({ kind, prefix, primary, secondary, extra, onOpen }: {
  kind: "plan" | "task" | ContextKind;
  prefix: string;
  primary: string;
  secondary?: string | null;
  extra?: number;
  onOpen?: () => void;
}) {
  const Icon = kind === "plan" ? Map : kind === "task" ? ListTodo : KIND_ICON[kind];
  const tooltip = secondary ? `${prefix} ${primary} · ${secondary}` : `${prefix} ${primary}`;
  const body = (
    <>
      <Icon size={kind === "task" ? 14 : 13} aria-hidden="true" className="ct-ctx__title-icon" />
      <span className="ct-ctx__prefix">{prefix}</span>
      <span className="ct-ctx__primary">{primary}</span>
      {extra ? <span className="ct-ctx__extra">+{extra}</span> : null}
      {secondary ? <span className="ct-ctx__secondary">· {secondary}</span> : null}
    </>
  );
  return onOpen ? (
    <button type="button" className="ct-ctx__title" data-kind={kind} title={tooltip} onMouseDown={keepComposerFocus} onClick={onOpen}>{body}</button>
  ) : (
    <span className="ct-ctx__title" data-kind={kind} title={tooltip}>{body}</span>
  );
}

function PlanTitle({ plan: { activity, onOpen } }: { plan: ResolvedPlan }) {
  if (!activity) return null;
  if (activity.kind === "working") {
    return <ContextTitle kind="task" prefix={t("Task:")} primary={activity.taskTitle} secondary={t("Plan: {planTitle}", { planTitle: activity.planTitle })} onOpen={onOpen} />;
  }
  return (
    <ContextTitle
      kind="plan"
      prefix={activity.kind === "planning" ? t("Planning:") : t("Plan:")}
      primary={activity.planTitle}
      extra={activity.kind === "orchestrating" ? activity.extraPlans : undefined}
      onOpen={onOpen}
    />
  );
}

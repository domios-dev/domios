import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { t } from "../../i18n";
import { X } from "lucide-react";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { PlanViewModeSwitch, type TemporaryModeTab } from "./PlanViewModeSwitch";
import type { PlanViewSurfaceProps } from "./planViewSurfaceProps";
import type { CanvasWorkspaceTarget } from "./canvasFocusStore";
import { MissionControlPlanSurface } from "./missionControl/MissionControlPlanSurface";
import { resolveBoardTeam } from "./missionControl/boardTeamResolution";
import { TeamAppsView } from "./missionControl/TeamAppsView";
import { JobsView } from "../Jobs/JobsView";
import {
  DEFAULT_PLAN_VIEW_MODE,
  resolvePlanViewMode,
  type PlanViewMode,
} from "./planViewMode";
import { PlanBoardView } from "./planView/PlanBoardView";
import { PlanListView } from "./planView/PlanListView";
import { PlanPlanView, PlanSpecView } from "./planView/PlanDocumentView";
import { TaskSegmentPanel } from "./planView/TaskSegmentPanel";
import { findTaskByReference, taskSegmentLabel } from "./taskDisplayKey";
import { usePlanSummariesOptional } from "./PlansProvider";
import { usePlanTaskDetail } from "./usePlans";
import { taskDetailMatchesReference } from "./usePlanTaskDetail";

const BoardSurface = memo(MissionControlPlanSurface);
const ListSurface = memo(PlanListView);
const SpecSurface = memo(PlanSpecView);
const PlanSurface = memo(PlanPlanView);
const TasksSurface = memo(PlanBoardView);

const PLAN_VIEW_MODE_STORAGE_KEY = "codeterm.planViewMode";
const TASK_SEGMENT_VALUE = "task";

interface TaskSegment {
  planId: string;
  taskRef: string;
}

function readPersistedPlanViewMode(): PlanViewMode {
  try {
    return resolvePlanViewMode(window.localStorage.getItem(PLAN_VIEW_MODE_STORAGE_KEY));
  } catch {
    return DEFAULT_PLAN_VIEW_MODE;
  }
}

function usePersistedPlanViewMode(): [PlanViewMode, (mode: PlanViewMode) => void] {
  const [viewMode, setViewModeState] = useState<PlanViewMode>(readPersistedPlanViewMode);

  const setViewMode = useCallback((mode: PlanViewMode) => {
    setViewModeState(mode);
    try {
      window.localStorage.setItem(PLAN_VIEW_MODE_STORAGE_KEY, mode);
    } catch {
      // Persistence is best-effort; quota/private-mode failures must not block switching.
    }
  }, []);

  return [viewMode, setViewMode];
}

/** Each navigation target is a new object, so re-opening the same task after closing it lands again. */
function useTaskSegment(
  target: CanvasWorkspaceTarget | null | undefined,
  setViewMode: (mode: PlanViewMode) => void,
): [TaskSegment | null, (segment: TaskSegment | null) => void] {
  const [segment, setSegment] = useState<TaskSegment | null>(() => {
    const planId = target?.planId;
    const jump = target?.jump;
    return planId && jump?.view === "task" ? { planId, taskRef: jump.taskId } : null;
  });
  useLayoutEffect(() => {
    const planId = target?.planId;
    const jump = target?.jump;
    if (!jump) return;
    if (jump.view === "task") {
      if (!planId) return;
      setSegment((current) => current?.planId === planId && current.taskRef === jump.taskId
        ? current
        : { planId, taskRef: jump.taskId });
      return;
    }
    setSegment((current) => current === null ? current : null);
    setViewMode(jump.view);
  }, [target, setViewMode]);
  return [segment, setSegment];
}

/** Hidden surfaces keep the props they last rendered with: identical references let memo skip them entirely, so only the visible view pays for live plan ticks. */
export function useFrozenWhenHidden<T>(props: T, visible: boolean): T {
  const lastVisible = useRef(props);
  if (visible) {
    lastVisible.current = props;
  }
  return visible ? props : lastVisible.current;
}

export function PlanViewShell(props: PlanViewSurfaceProps) {
  const [storedMode, setViewMode] = usePersistedPlanViewMode();
  const [segment, setSegment] = useTaskSegment(props.workspaceTarget, setViewMode);
  const viewMode: PlanViewMode = storedMode;
  const selected = segment ? TASK_SEGMENT_VALUE : viewMode;
  const openingTask = props.workspaceTarget?.jump?.view === "task";
  const fullQuery = usePlanSummariesOptional(
    !props.api?.peerId
    && Boolean(props.planIndex)
    && !openingTask
    && selected !== "tasks"
    && selected !== "apps"
    && selected !== "jobs"
    && selected !== TASK_SEGMENT_VALUE,
  );
  const effectiveTeamId = resolveBoardTeam({
    requestedTeamId: props.teamId,
    listedPlanTeamId: props.plans.find((plan) => plan.team_id)?.team_id,
    workspaceId: props.workspaceId,
    teams: props.teams,
  }).teamId;
  const fullPlans = fullQuery?.plans ?? props.plans;
  const fullProps: PlanViewSurfaceProps = {
    ...props,
    plans: fullPlans,
    loading: fullQuery?.loading ?? props.loading,
    reconnecting: fullQuery?.reconnecting ?? props.reconnecting,
    error: fullQuery?.error ?? props.error,
    onRetry: fullQuery?.refetch ?? props.onRetry,
  };
  const listProps = useFrozenWhenHidden(fullProps, selected === "list");
  const specProps = useFrozenWhenHidden(fullProps, selected === "spec");
  const planProps = useFrozenWhenHidden(fullProps, selected === "plan");
  const boardProps = useFrozenWhenHidden(fullProps, selected === "board");
  const tasksProps = useFrozenWhenHidden(props, selected === "tasks");
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const focusSelectedModeRef = useRef(false);
  const segmentTabId = useId();
  const segmentPanelId = useId();

  const selectMode = useCallback((mode: PlanViewMode) => {
    setSegment(null);
    setViewMode(mode);
  }, [setSegment, setViewMode]);
  const openSpec = useCallback(() => selectMode("spec"), [selectMode]);
  const closeSegment = useCallback(() => {
    if (props.workspaceTarget?.returnTo && props.onClose) {
      props.onClose();
      return;
    }
    focusSelectedModeRef.current = true;
    selectMode("tasks");
  }, [selectMode, props.workspaceTarget, props.onClose]);

  useEffect(() => {
    if (segment) {
      panelRef.current?.focus();
      return;
    }
    if (!focusSelectedModeRef.current) return;
    focusSelectedModeRef.current = false;
    rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [segment]);

  const taskDetail = usePlanTaskDetail(
    props.api,
    segment?.planId ?? null,
    segment?.taskRef ?? null,
  );
  const detail = useMemo(() => {
    const selectedDetail = taskDetail.detail;
    if (!segment || !selectedDetail || !taskDetailMatchesReference(selectedDetail, segment.planId, segment.taskRef)) return null;
    return selectedDetail;
  }, [segment, taskDetail.detail]);
  const cachedTask = useMemo(() => {
    if (props.api || !segment) return null;
    const plan = props.plans.find((candidate) => candidate.id === segment.planId);
    const task = plan ? findTaskByReference(plan.tasks, segment.taskRef) : undefined;
    return plan && task ? { plan, task } : null;
  }, [props.api, props.plans, segment]);

  const temporaryTab = useMemo<TemporaryModeTab | null>(() => {
    if (!segment) return null;
    const label = taskSegmentLabel(detail?.task ?? cachedTask?.task ?? { id: segment.taskRef });
    return {
      value: TASK_SEGMENT_VALUE,
      label,
      closeLabel: t("Close {label}", { label }),
      tabId: segmentTabId,
      panelId: segmentPanelId,
      onClose: closeSegment,
    };
  }, [segment, detail, cachedTask, segmentTabId, segmentPanelId, closeSegment]);

  const { onOpenPlanTarget } = props;
  const openRelatedTask = useCallback((taskId: string) => {
    const planId = detail?.context.plan_id ?? cachedTask?.plan.id;
    if (!planId) return;
    onOpenPlanTarget?.({ planId, taskId, teamId: detail?.context.team_id ?? cachedTask?.plan.team_id ?? undefined });
  }, [detail, cachedTask, onOpenPlanTarget]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!segment || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    closeSegment();
  };

  return (
    <div
      ref={rootRef}
      data-testid="plan-view-shell"
      data-plan-view-mode={selected}
      className="flex h-full w-full flex-col overflow-hidden"
      onKeyDown={onKeyDown}
    >
      <header className="ct-jobs-header flex shrink-0 items-start justify-between gap-2 px-3 py-2 sm:items-center sm:gap-3">
        <PlanViewModeSwitch
          value={selected}
          onChange={selectMode}
          temporaryTab={temporaryTab}
        />
        <div className="flex shrink-0 items-center gap-2">
          <div
            ref={setActionsSlot}
            data-testid="plan-view-header-actions"
            className="plan-view-header-actions flex items-center gap-2"
          />
          {props.onClose && (
            <button
              type="button"
              data-testid="plan-view-close"
              onClick={props.onClose}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded border cursor-pointer"
              style={{ background: "var(--ct-bg)", borderColor: "var(--ct-border)", color: "var(--ct-fg)" }}
              title="Close plan"
              aria-label="Close plan"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </header>
      <div className="relative min-h-0 flex-1">
        <div
          className="absolute inset-0"
          hidden={selected !== "spec"}
          aria-hidden={selected !== "spec"}
        >
          {(!props.api?.peerId || selected === "spec") && <SpecSurface {...specProps} />}
        </div>
        <div
          className="absolute inset-0"
          hidden={selected !== "plan"}
          aria-hidden={selected !== "plan"}
        >
          {(!props.api?.peerId || selected === "plan") && <PlanSurface {...planProps} onOpenSpec={openSpec} />}
        </div>
        <div
          className="absolute inset-0"
          hidden={selected !== "board"}
          aria-hidden={selected !== "board"}
        >
          {(!props.api?.peerId || selected === "board") && <BoardSurface
            {...boardProps}
            headerActionsSlot={selected === "board" ? actionsSlot : null}
            onOpenView={selectMode}
          />}
        </div>
        <div
          className="absolute inset-0"
          hidden={selected !== "apps"}
          aria-hidden={selected !== "apps"}
        >
          {selected === "apps" && (
            <TeamAppsView teamId={effectiveTeamId} workspaceId={props.workspaceId} />
          )}
        </div>
        <div
          className="absolute inset-0"
          hidden={selected !== "jobs"}
          aria-hidden={selected !== "jobs"}
        >
          {selected === "jobs" && (
            <JobsView
              workspaces={props.workspaces ?? []}
              teams={props.teams ?? []}
              tabs={props.tabs ?? {}}
              initialFilter={{ workspaceId: props.workspaceId ?? null, teamId: effectiveTeamId }}
            />
          )}
        </div>
        <div
          className="absolute inset-0"
          hidden={selected !== "list"}
          aria-hidden={selected !== "list"}
        >
          {(!props.api?.peerId || selected === "list") && <ListSurface {...listProps} isActive={selected === "list"} onClose={undefined} />}
        </div>
        <div
          className="absolute inset-0"
          hidden={selected !== "tasks"}
          aria-hidden={selected !== "tasks"}
        >
          {(!props.api?.peerId || selected === "tasks") && <TasksSurface {...tasksProps} />}
        </div>
        {segment && (
          <div className="absolute inset-0">
            {taskDetail.error && !detail && (
              <div data-testid="plan-task-segment-error" className="absolute inset-y-0 right-0 z-50 flex w-[min(43vw,720px)] flex-col items-center justify-center gap-3 border-l px-6 text-center" style={{ background: "var(--ct-bg)", borderColor: "var(--ct-border)" }}>
                <InlineErrorNotice error={taskDetail.error} operation={t("loading task details")} />
                <button type="button" onClick={taskDetail.retry} className="rounded border px-3 py-1 text-xs">Retry</button>
              </div>
            )}
            {!taskDetail.error && (
              <TaskSegmentPanel
                panelId={segmentPanelId}
                tabId={segmentTabId}
                panelRef={panelRef}
                detail={detail}
                historyController={taskDetail}
                footer={detail && props.renderTaskActions?.(detail)}
                fallbackPlan={cachedTask?.plan ?? null}
                taskRef={segment.taskRef}
                loading={taskDetail.loading}
                api={props.api}
                tabs={props.tabs}
                onOpenTab={props.onOpenTab}
                onOpenTask={openRelatedTask}
                onOpenSection={selectMode}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

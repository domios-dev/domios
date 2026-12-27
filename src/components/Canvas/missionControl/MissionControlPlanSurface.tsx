import type { PlanView as Plan } from "../planProjection";
import { t } from "../../../i18n";
import { InlineErrorNotice } from "../../shared/ErrorNotice";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { filterPlansForCanvas, isTeamActivePlan } from "../planTabMatch";
import {
  deletePlan,
  fetchPlanLifecyclePreview,
  parkPlan,
  resumePlan,
  setPlanMode,
} from "../plansApi";
import type { PlanLifecycleKind } from "../planLifecycle";
import type { PlanViewSurfaceProps } from "../planViewSurfaceProps";
import { PlanSwitcher } from "../planView/PlanSwitcher";
import { usePlanSwitcherActions } from "../planView/usePlanSwitcherActions";
import { enrichSwitcherOptions, selectActiveWork } from "../planView/activeWork";
import { orderPlansByActivity, selectDefaultPlanId } from "../planView/boardModel";
import { PlanFetchErrorState, PlanFetchReconnectingBanner } from "../planView/PlanFetchErrorState";
import { planFetchShowsData } from "../planView/planViewFetchGate";
import { usePlanProjection } from "../usePlanProjection";
import { MissionControlBoard } from "./MissionControlBoard";
import { MissionControlTeamBoard } from "./MissionControlTeamBoard";
import { MissionControlControls } from "./MissionControlControls";
import { useDeferredPlanBoardState } from "./usePlanBoardState";
import { useTeamMissionControl } from "./useTeamMissionControl";
import { useTeamSpendRead } from "./teamSpend";
import { planForDetail } from "./planDetailTarget";
import { resolveBoardTeam } from "./boardTeamResolution";
import type { NeedsYouDeepLinks } from "../../Notifications/NeedsYouNotificationRow";

const SELECTED_PLAN_STORAGE_KEY = "codeterm.missionControl.selectedPlanId";

function readStoredPlanId(): string | null {
  try {
    return window.sessionStorage.getItem(SELECTED_PLAN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function MissionControlPlanSurface({
  mode,
  plans,
  loading = false,
  reconnecting = false,
  error = null,
  onRetry,
  planId,
  teamId,
  orchestratorTabId,
  tabs = {},
  workspaceId,
  workspaces,
  teams,
  notifications,
  onSelectTab,
  onClearNotifications,
  api,
  headerActionsSlot = null,
  onClose,
  onOpenView,
  onOpenPlanTarget,
  onOpenLiveTeam,
}: PlanViewSurfaceProps) {
  const requestedTeamResolution = useMemo(
    () => resolveBoardTeam({ requestedTeamId: teamId, workspaceId, teams }),
    [teamId, workspaceId, teams],
  );
  const resolvedRequestedTeamId = requestedTeamResolution.teamId ?? undefined;
  const deepLinks = useMemo<NeedsYouDeepLinks | undefined>(
    () => (notifications && onSelectTab
      ? {
          notifications,
          tabs,
          workspaces: workspaces ?? [],
          scope: { teamId: resolvedRequestedTeamId ?? null, workspaceId: workspaceId ?? null },
          onSelectTab,
          onClear: onClearNotifications,
        }
      : undefined),
    [notifications, onSelectTab, onClearNotifications, tabs, workspaces, resolvedRequestedTeamId, workspaceId],
  );
  const { effectivePlans, switcherOptions, handleAction } = usePlanSwitcherActions(plans, api);

  const filteredPlans = useMemo(
    () => (requestedTeamResolution.closedTeamId
      ? []
      : filterPlansForCanvas(effectivePlans, mode, {
          planId,
          teamId: resolvedRequestedTeamId,
          orchestratorTabId,
          tabs,
          workspaceId,
          workspaces,
          teams,
        })),
    [effectivePlans, mode, planId, resolvedRequestedTeamId, requestedTeamResolution.closedTeamId, orchestratorTabId, tabs, workspaceId, workspaces, teams],
  );
  const orderedPlans = useMemo(() => orderPlansByActivity(filteredPlans), [filteredPlans]);
  const defaultPlanId = useMemo(
    () => selectDefaultPlanId(orderedPlans, {
      planId,
      teamId: resolvedRequestedTeamId,
      orchestratorTabId,
      tabs,
      workspaceId,
      workspaces,
      teams,
    }),
    [orderedPlans, planId, resolvedRequestedTeamId, orchestratorTabId, tabs, workspaceId, workspaces, teams],
  );

  const [manualPlanId, setManualPlanId] = useState<string | null>(readStoredPlanId);
  const selectedPlanId = useMemo(() => {
    if (manualPlanId && orderedPlans.some((p) => p.id === manualPlanId)) return manualPlanId;
    return defaultPlanId;
  }, [manualPlanId, orderedPlans, defaultPlanId]);

  const listedPlan = useMemo(
    () => orderedPlans.find((p) => p.id === selectedPlanId) ?? null,
    [orderedPlans, selectedPlanId],
  );

  const selectPlan = useCallback((id: string) => {
    setManualPlanId(id);
    try {
      window.sessionStorage.setItem(SELECTED_PLAN_STORAGE_KEY, id);
    } catch {
    }
  }, []);

  const [actionError, setActionError] = useState<string | null>(null);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [teamNotFound, setTeamNotFound] = useState(false);
  const [boardEvents, setBoardEvents] = useState("0");
  const boardTeamResolution = useMemo(
    () => resolveBoardTeam({
      requestedTeamId: resolvedRequestedTeamId,
      listedPlanTeamId: listedPlan?.team_id,
      workspaceId,
      teams,
    }),
    [resolvedRequestedTeamId, listedPlan?.team_id, workspaceId, teams],
  );
  const boardTeamId = requestedTeamResolution.closedTeamId ? null : boardTeamResolution.teamId;
  const closedTeamId = requestedTeamResolution.closedTeamId ?? (teamNotFound ? boardTeamId : null);
  const isTeamClosed = closedTeamId !== null;
  const liveTeamLinks = requestedTeamResolution.liveTeamLinks.length > 0
    ? requestedTeamResolution.liveTeamLinks
    : (teams ?? []).filter((candidate) => candidate.id !== closedTeamId && candidate.lifecycle !== "closing");
  const activeQueryTeamId = isTeamClosed ? null : boardTeamId;
  const plansRevision = useMemo(
    () => effectivePlans.map((plan) => `${plan.id}:${"revision" in plan ? plan.revision : plan.updated_at}`).sort().join(","),
    [effectivePlans],
  );
  const teamRevision = `${plansRevision}:${boardEvents}`;
  const team = useTeamMissionControl(
    api?.peerId ? undefined : api,
    requestedTeamResolution.closedTeamId ? null : boardTeamId,
    teamRevision,
    setTeamError,
    setTeamNotFound,
  );
  // The daemon's team projection owns the active slot, so a draft absent from the plan feed still fills it.
  const selectedSummary = useMemo(() => {
    if (isTeamClosed) return null;
    if (listedPlan || !resolvedRequestedTeamId) return listedPlan;
    const projected = team?.activePlan ?? null;
    return projected && isTeamActivePlan(projected, resolvedRequestedTeamId) ? projected : null;
  }, [isTeamClosed, listedPlan, resolvedRequestedTeamId, team]);

  const projection = usePlanProjection(api, selectedSummary?.id ?? null, "board");
  const selectedPlan = api ? projection.plan ?? (projection.loading ? selectedSummary : null) : selectedSummary;

  // Never pair a plan with a different Team's spend, events, or Underway activity.
  const matchedPlanTeamId = selectedPlan?.team_id
    ? (selectedPlan.team_id === activeQueryTeamId ? activeQueryTeamId : null)
    : activeQueryTeamId;

  const previousPlans = useMemo(() => {
    const teamOfPlan = selectedPlan?.team_id;
    if (!teamOfPlan) return [] as Plan[];
    return effectivePlans
      .filter((plan) => plan.status === "archived" && plan.team_id === teamOfPlan)
      .sort((a, b) => b.updated_at - a.updated_at);
  }, [effectivePlans, selectedPlan]);

  const boardState = useDeferredPlanBoardState(api, selectedPlan?.id ?? null, selectedPlan?.updated_at ?? 0, Boolean(api?.peerId) || !matchedPlanTeamId || Boolean(teamError));
  const recordedEvents = boardState.state?.mission_control?.event_log.recorded_events ?? 0;
  useEffect(() => setBoardEvents(boardState.state?.revision ?? String(recordedEvents)), [boardState.state?.revision, recordedEvents]);
  const spendRead = useTeamSpendRead(api?.peerId ? undefined : api, selectedPlan ? matchedPlanTeamId : activeQueryTeamId, teamRevision);
  const teamSpend = spendRead.spend;
  const boardPreviousPlans = team?.archivedPlans ?? previousPlans;
  const refPlans = useMemo(() => {
    if (!projection.plan) return effectivePlans;
    return [...effectivePlans.filter((plan) => plan.id !== projection.plan!.id), projection.plan];
  }, [effectivePlans, projection.plan]);
  const activeWork = useMemo(() => selectActiveWork(refPlans, tabs), [refPlans, tabs]);
  const switcherWithInflight = useMemo(
    () => enrichSwitcherOptions(switcherOptions, activeWork),
    [switcherOptions, activeWork],
  );



  const openTask = useCallback(
    (taskId: string, sourcePlanId?: string) => {
      const plan = refPlans.find((candidate) => candidate.id === sourcePlanId || candidate.tasks.some((task) => task.id === taskId));
      const id = sourcePlanId ?? plan?.id ?? selectedPlan?.id;
      if (id) onOpenPlanTarget?.({ planId: id, taskId, teamId: plan?.team_id ?? boardTeamId });
    },
    [refPlans, selectedPlan, boardTeamId, onOpenPlanTarget],
  );

  const openPlanDetail = useCallback(
    (id?: string) => {
      const plan = planForDetail(id, selectedPlan, effectivePlans, team?.archivedPlans ?? []);
      if (!plan) return;
      onOpenPlanTarget?.({ planId: plan.id, teamId: plan.team_id });
    },
    [effectivePlans, selectedPlan, team, onOpenPlanTarget],
  );

  // A refusal used to be discarded here, so a rejected approval looked exactly
  // like a button that does nothing. Surface it instead.
  const approvePlan = useCallback((id: string) => {
    if (!api) return;
    void setPlanMode(api, id, "approved").catch((reason: unknown) => {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    });
  }, [api?.host, api?.port, api?.token]);

  const previewPlanLifecycle = useCallback((id: string, kind: PlanLifecycleKind) => {
    if (!api) return Promise.reject(new Error("Plan API unavailable"));
    return fetchPlanLifecyclePreview(api, id, kind);
  }, [api?.host, api?.port, api?.token]);

  const confirmPlanLifecycle = useCallback(async (id: string, kind: PlanLifecycleKind) => {
    if (!api) throw new Error("Plan API unavailable");
    if (kind === "pause") await parkPlan(api, id, "Paused from Mission Control");
    else await resumePlan(api, id);
  }, [api?.host, api?.port, api?.token]);

  const clearEverything = useCallback((id: string) => {
    if (!api) return;
    void deletePlan(api, id).catch(() => undefined);
  }, [api?.host, api?.port, api?.token]);

  // The team projection answers whether this Team has a plan; the plan feed has nothing left to load for it.
  const teamHasNoPlan = !isTeamClosed && team !== null && !selectedPlan;
  const showsData = isTeamClosed || teamHasNoPlan || planFetchShowsData(loading, error ?? null, plans.length);

  const showSwitcher = Boolean(selectedPlan && !resolvedRequestedTeamId);
  const actions = (
    <>
      <PlanFetchReconnectingBanner
        reconnecting={reconnecting}
        itemCount={plans.length}
        testId="mission-control-reconnecting"
      />
      {showsData && selectedPlan && !api?.peerId && (
        <MissionControlControls
          scope="board"
          planId={selectedPlan.id}
          planPaused={selectedPlan.mode === "paused"}
          onApprovePlan={approvePlan}
          onPreviewPlanLifecycle={previewPlanLifecycle}
          onConfirmPlanLifecycle={confirmPlanLifecycle}
          onClearEverything={clearEverything}
        />
      )}
    </>
  );

  return (
    <div data-testid="mission-control-plan-surface" className="flex h-full w-full flex-col overflow-hidden">
      {headerActionsSlot && !showSwitcher ? (
        createPortal(actions, headerActionsSlot)
      ) : (
        <header
          data-testid="mission-control-surface-header"
          className="mission-control-surface-header ct-jobs-header flex shrink-0 items-center gap-3 px-3 py-1.5"
        >
          <div className="min-w-0 flex-1">
            {showSwitcher && selectedPlan && (
              <PlanSwitcher
                plans={switcherWithInflight}
                selectedId={selectedPlan.id}
                onSelect={selectPlan}
                onAction={handleAction}
              />
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        </header>
      )}
      <div className="relative min-h-0 flex-1">
        {actionError && (
          <div
            data-testid="mission-control-action-error"
            className="mx-4 mt-3 flex items-start justify-between gap-3 rounded-md border border-[var(--ct-border)] bg-[var(--ct-surface)] px-3 py-2 text-xs text-[var(--ct-fg)]"
          >
            <InlineErrorNotice error={actionError} operation={t("updating this plan")} />
            <button
              type="button"
              aria-label="Dismiss"
              className="shrink-0 text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)]"
              onClick={() => setActionError(null)}
            >
              ✕
            </button>
          </div>
        )}
        <PlanFetchErrorState
          loading={loading && !teamHasNoPlan && !isTeamClosed}
          error={isTeamClosed ? null : error}
          itemCount={plans.length}
          onRetry={onRetry}
          testId="mission-control"
          className="p-4"
        />
        {isTeamClosed && (
          <div
            data-testid="mission-control-team-closed"
            className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center"
          >
            <p className="text-[15px] font-medium text-[var(--ct-fg)]">
              This Team was closed.
            </p>
            <p className="max-w-md text-xs text-[var(--ct-muted-fg)]">
              {liveTeamLinks.length === 1
                ? t("Team {teamId} is no longer active. Open {name} to view current work.", {
                    teamId: closedTeamId ?? "",
                    name: liveTeamLinks[0]!.name || liveTeamLinks[0]!.id,
                  })
                : liveTeamLinks.length > 1
                  ? t("Team {teamId} is no longer active. Choose an active Team below to view current work.", {
                      teamId: closedTeamId ?? "",
                    })
                  : t("Team {teamId} is no longer active in this workspace.", {
                      teamId: closedTeamId ?? "",
                    })}
            </p>
            {((liveTeamLinks.length > 0 && onOpenLiveTeam) || onClose) && (
              <div className="flex flex-wrap items-center justify-center gap-2">
                {onOpenLiveTeam && liveTeamLinks.map((liveTeam) => (
                  <button
                    key={liveTeam.id}
                    type="button"
                    data-testid={`mission-control-open-live-team-${liveTeam.id}`}
                    className="ct-btn-secondary px-3 py-1.5 text-xs"
                    onClick={() => onOpenLiveTeam(liveTeam)}
                  >
                    {t("Open {name}", { name: liveTeam.name || liveTeam.id })}
                  </button>
                ))}
                {onClose && (
                  <button
                    type="button"
                    data-testid="mission-control-closed-return"
                    className="ct-btn-secondary px-3 py-1.5 text-xs"
                    onClick={onClose}
                  >
                    Return to workspace
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {!isTeamClosed && (loading && plans.length === 0 || showsData && !selectedPlan && (team || activeQueryTeamId)) && (
          <MissionControlTeamBoard
            teamId={activeQueryTeamId}
            api={api?.peerId ? undefined : api}
            team={team}
            error={teamError}
            plans={effectivePlans}
            teamSpend={teamSpend}
            spendLoading={spendRead.loading}
            spendError={spendRead.error}
            deepLinks={deepLinks}
            onOpenPlan={openPlanDetail}
            onOpenTask={openTask}
          />
        )}
        {!isTeamClosed && showsData && !selectedPlan && !team && !activeQueryTeamId && (
          <div
            data-testid="mission-control-empty"
            className="flex h-full items-center justify-center p-8"
          >
            <p className="text-center text-[15px] text-[var(--ct-muted-fg)]">
              No active plans in this workspace.
            </p>
          </div>
        )}
        {!isTeamClosed && showsData && selectedPlan && (
          <MissionControlBoard
            api={api?.peerId ? undefined : api}
            plan={selectedPlan}
            liveTeamId={matchedPlanTeamId}
            state={boardState.state}
            loading={boardState.loading}
            error={boardState.error ?? projection.error}
            plans={refPlans}
            previousPlans={boardPreviousPlans}
            onOpenView={onOpenView}
            onOpenTask={openTask}
            onOpenPlan={openPlanDetail}
            deepLinks={deepLinks}
            eventPager={matchedPlanTeamId ? (team?.events ?? boardState.events) : boardState.events}
            teamSpend={matchedPlanTeamId ? teamSpend : null}
            spendLoading={matchedPlanTeamId ? spendRead.loading : false}
            spendError={matchedPlanTeamId ? spendRead.error : null}
          />
        )}
      </div>
    </div>
  );
}

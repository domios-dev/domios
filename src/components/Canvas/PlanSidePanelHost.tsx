import type { PlanView as Plan } from "./planProjection";
import { returnToOrigin, type ReturnTo } from "../../lib/returnTo";
import { useReturnToChat } from "../../hooks/useReturnToChat";
import { chatDocumentsStore } from "../Terminal/chatDocumentsStore";
import { TabSidePanel } from "../Terminal/tabPanel/TabSidePanel";
import { tabPanelNavigationStore } from "../Terminal/tabPanel/tabPanelNavigation";
import { chatChangesStore } from "../Terminal/chatChangesStore";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ApiConfig, Tab } from "../../lib/types";
import { useMultiplexer, useMuxSelector } from "../../store/multiplexer/hooks";
import { planNavContextEqual, selectPlanNavContext } from "../../store/multiplexer/selectors";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { revealAssignedAgentTab } from "./planRevealAgentTab";
import { selectDrawerContextKey, selectSelectionSeeds, usePlanSidePanelContextBinding } from "./planSidePanelContext";
import { planSidePanelStore, usePlanSidePanelEntry, type PlanSidePanelTarget } from "./planSidePanelStore";
import { usePlanProjection } from "./usePlanProjection";
import { PlanSidePanel } from "./planView/PlanSidePanel";
import { usePlanTargetNavigation, type PlanTarget } from "./teamViewNavigation";
import { usePlanTaskDetail } from "./usePlans";
import { usePresence, type PresenceMotion } from "./usePresence";
import { RemoteTeamPlanDrawer } from "./RemoteTeamPlanDrawer";

const PLAN_SIDE_PANEL_MOTION: PresenceMotion = { enter: "ct-plan-side-panel-in", exit: "ct-plan-side-panel-out" };

export interface PlanSidePanelLayerProps {
  plans: readonly Plan[];
  loading?: boolean;
  api?: ApiConfig;
  tabs?: Record<string, Tab>;
  onOpenTab?: (tabId: string) => void;
  onOpenPlanTarget: (target: PlanTarget) => void;
  onExited?: () => void;
  onOpenCanvas?: () => void;
  onReturnTo?: (origin: ReturnTo) => boolean;
}

/** A plan outside the loaded list, such as an archived one, is read on demand. */
function useUnlistedPlan(api: ApiConfig | undefined, planId: string | null) {
  return usePlanProjection(api, planId, "document");
}

export function PlanSidePanelLayer({ plans, loading = false, api, tabs, onOpenTab, onOpenPlanTarget, onExited, onReturnTo, onOpenCanvas }: PlanSidePanelLayerProps) {
  const entry = usePlanSidePanelEntry();
  const returnFocusTo = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (entry) returnFocusTo.current = null;
  }, [entry]);

  const finishExit = useCallback((panel: HTMLElement | null) => {
    const opener = returnFocusTo.current;
    returnFocusTo.current = null;
    const active = document.activeElement;
    const focusLeftBehind = !active || active === document.body || Boolean(panel?.contains(active));
    if (opener?.isConnected && focusLeftBehind) opener.focus();
    onExited?.();
  }, [onExited]);

  const presence = usePresence<PlanSidePanelTarget>(entry?.target ?? null, PLAN_SIDE_PANEL_MOTION, finishExit);
  const target = presence.item;
  const dismiss = useCallback(() => {
    returnToOrigin(planSidePanelStore.get()?.target, onReturnTo ?? (() => false));
    const closed = planSidePanelStore.close();
    if (closed) returnFocusTo.current = closed.opener;
  }, [onReturnTo]);

  const listed = target ? plans.find((plan) => plan.id === target.planId) ?? null : null;
  const taskDetail = usePlanTaskDetail(
    api,
    target?.taskId && !target.remoteTeam ? target.planId : null,
    !target?.remoteTeam ? target?.taskId ?? null : null,
  );
  const unlisted = useUnlistedPlan(api, target && !target.remoteTeam && !target.taskId && (Boolean(api) || !listed) && !target.documentsTabId && !target.mediaInspector && !target.directDocument ? target.planId : null);
  if (!target || !presence.state) return null;
  return (
    <div className="plan-side-panel-layer" data-testid="plan-side-panel-layer">
      {target.remoteTeam && api
        ? <RemoteTeamPlanDrawer key={JSON.stringify([target.remoteTeam.peerId, target.remoteTeam.teamId])}
          api={api} target={{ ...target, remoteTeam: target.remoteTeam }} state={presence.state} panelRef={presence.ref} onClose={dismiss} onOpenCanvas={onOpenCanvas} />
        : target.documentsTabId || target.mediaInspector || target.directDocument
        ? <TabSidePanel key={target.documentsTabId || (target.directDocument ? `doc:${target.directDocument.path}` : "inspector")} tabId={target.documentsTabId ?? ""} view={target.tabView ?? (target.mediaInspector ? "inspector" : "documents")} mediaInspector={target.mediaInspector} directDocument={target.directDocument} cwd={target.documentsTabId ? tabs?.[target.documentsTabId]?.cwd : undefined} state={presence.state} panelRef={presence.ref} onClose={dismiss} /> : <PlanSidePanel
        target={target}
        plan={target.taskId ? (!api ? listed : null) : api ? unlisted.plan : listed ?? unlisted.plan}
        taskDetail={taskDetail.detail}
        historyController={taskDetail}
        taskLoading={taskDetail.loading}
        taskError={taskDetail.error}
        onRetryTask={taskDetail.retry}
        loading={!target.taskId && (loading || unlisted.loading)}
        api={api}
        tabs={tabs}
        onOpenTab={onOpenTab}
        onOpenPlanTarget={onOpenPlanTarget}
        onClose={dismiss}
        state={presence.state}
        panelRef={presence.ref}
      />}
    </div>
  );
}

const selectTabRecord = (state: ExtendedState) => state.tabs;

function OpenPlanSidePanel({ api, onExited, onOpenCanvas }: { api: ApiConfig; onExited: () => void; onOpenCanvas?: () => void }) {
  const activateReturnTo = useReturnToChat();
  const openPlanTarget = usePlanTargetNavigation();
  const tabs = useMuxSelector(selectTabRecord);
  const nav = useMuxSelector(selectPlanNavContext, planNavContextEqual);
  const { setActiveTab, setFocusedTab } = useMultiplexer();
  const onOpenTab = useCallback((tabId: string) => {
    planSidePanelStore.close();
    revealAssignedAgentTab({ workspaces: nav.workspaces, setActiveTab, setFocusedTab }, tabId);
  }, [nav.workspaces, setActiveTab, setFocusedTab]);
  return (
    <PlanSidePanelLayer
      plans={[]}
      api={api}
      tabs={tabs}
      onOpenTab={onOpenTab}
      onOpenPlanTarget={openPlanTarget}
      onExited={onExited}
      onReturnTo={activateReturnTo}
      onOpenCanvas={onOpenCanvas}
    />
  );
}

/** App-level host: one side panel over chat, terminal tabs and the team view alike, mounted until its exit finishes. */
export function PlanSidePanelHost({ api, onOpenCanvas }: { api: ApiConfig; onOpenCanvas?: () => void }) {
  usePlanSidePanelContextBinding(useMuxSelector(selectDrawerContextKey), useMuxSelector(selectSelectionSeeds));
  const open = usePlanSidePanelEntry() !== null;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const onExited = useCallback(() => setMounted(false), []);
  useEffect(() => {
    const reset = () => {
      planSidePanelStore.suspend();
      planSidePanelStore.resetCache();
      chatDocumentsStore.clear();
      chatChangesStore.clear();
      tabPanelNavigationStore.resetCache();
      setMounted(false);
    };
    window.addEventListener("codeterm-peer-switch-reset", reset);
    return () => window.removeEventListener("codeterm-peer-switch-reset", reset);
  }, []);
  return mounted ? <OpenPlanSidePanel api={api} onExited={onExited} onOpenCanvas={onOpenCanvas} /> : null;
}

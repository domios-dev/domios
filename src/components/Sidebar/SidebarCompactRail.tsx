import { useEffect, useRef, useState, type MouseEvent } from "react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { observeElementVisibility } from "../shared/elementVisibilityObserver";
import type { Tab, TabStatus } from "../../lib/types";
import { idleBackgroundLabel, tabActivity } from "../../lib/tabActivity";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { AgentIcon } from "../AgentIcon";
import { TerminalIcon } from "../Icons";
import { tabAttention, type TabAttention } from "./tabAttention";
import { TabAttentionMark } from "./TabAttentionMark";
import { TabItem } from "./TabItem";
import { isFirstRunGeneralTab } from "../AgentPicker/constants";
import { RemoteTabIcon, useRemoteTabPresentation, type ObservedTabMachine } from "./RemoteTabPresentation";
import { matchesSidebarMachine, useSidebarMachineFilter } from "./sidebarMachineFilter";
import { effectiveTeamId } from "./workspaceTeamModel";
import { loadWorkspaceInitials, workspaceDisplayInitials } from "./workspaceCardMetadata";
import { t } from "../../i18n";
import { SidebarSelectedRowContext, useSidebarSelectedRow } from "./sidebarSelectedRow";

export interface CompactRailGroup {
  workspaceId: string;
  label: string;
  tabs: Tab[];
  activeTabId: string | null;
  wholeWorkspace?: boolean;
  observed?: ReadonlyMap<string, { machine: ObservedTabMachine; status?: TabStatus }>;
}

interface Props {
  groups: CompactRailGroup[];
  attentionByTab?: Readonly<Record<string, TabAttention>>;
  tabStatuses: Record<string, TabStatus>;
  onActivate: (workspaceId: string, tabId: string) => void;
  touchMode?: boolean;
}

interface Peek {
  tab: Tab;
  workspaceId: string;
  active: boolean;
  x: number;
  y: number;
}

const PEEK_RELEASE_MS = 140;


function RailTab({ tab, observed, status, attention, active, touchMode, hidden, onActivate, onPeek, onLeave }: {
  tab: Tab; observed?: ObservedTabMachine; status: TabStatus | null; attention?: TabAttention; active: boolean; touchMode: boolean;
  hidden: boolean; onActivate: () => void; onPeek: (event: MouseEvent<HTMLButtonElement>) => void; onLeave: () => void;
}) {
  const title = displayTitleForTab(tab);
  const selectedRowRef = useSidebarSelectedRow<HTMLButtonElement>(tab.id, title, active);
  const activity = tabActivity(tab, status);
  const machine = useRemoteTabPresentation(tab, activity, observed);
  const firstRun = isFirstRunGeneralTab(tab);
  const icon = tab.agent_type ? <AgentIcon tab={tab} providerId={tab.agent_type} title={machine ? "" : undefined} className="text-[15px]" /> : <TerminalIcon size={14} />;
  const mark = <TabAttentionMark title={title} attention={attention ?? tabAttention(tab, status, [], active)} active={active} placement="compact" remote={Boolean(machine)} />;
  const activityKind = machine?.unavailable ? "idle" : activity.kind;
  const backgroundLabel = machine?.unavailable ? null : idleBackgroundLabel(activity);
  const backgroundActive = Boolean(backgroundLabel);
  return <button
    ref={selectedRowRef}
    type="button"
    hidden={hidden}
    data-first-run-allowed={firstRun || undefined}
    data-first-run-home={firstRun || undefined}
    aria-disabled={observed?.cached || (firstRun ? false : undefined)}
    className="ct-compact-rail__tab"
    data-active={active || undefined}
    data-activity={activityKind}
    data-background-work={backgroundActive ? "true" : undefined}
    data-touch-mode={touchMode || undefined}
    aria-current={active ? "page" : undefined}
    aria-label={[t("Open tab {title}", { title }), machine?.label, backgroundLabel ? t("Idle, {label}", { label: backgroundLabel }) : null].filter(Boolean).join(", ")}
    onClick={observed?.cached ? undefined : onActivate}
    onMouseEnter={machine ? undefined : onPeek}
    onMouseLeave={machine ? undefined : onLeave}
  >
    {machine ? <RemoteTabIcon machine={machine}>{icon}{mark}</RemoteTabIcon> : <>{icon}{mark}</>}
    {(activityKind === "working" || backgroundActive) && !attention?.showMark && (
      <CompactRailStatusDot working={activityKind === "working" && !backgroundActive} backgroundActive={backgroundActive} />
    )}
  </button>;
}

function CompactRailStatusDot({ working, backgroundActive }: { working: boolean; backgroundActive: boolean }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [onScreen, setOnScreen] = useState(true);
  useEffect(() => {
    const node = ref.current;
    if (!working || !node) {
      setOnScreen(true);
      return;
    }
    return observeElementVisibility(node, setOnScreen);
  }, [working]);
  return (
    <span
      ref={ref}
      className="ct-compact-rail__status"
      data-background-work={backgroundActive ? "true" : undefined}
      data-motion={working && !onScreen ? "paused" : undefined}
      aria-hidden="true"
    />
  );
}

export function SidebarCompactRail({ groups, tabStatuses, onActivate, attentionByTab = {}, touchMode = false }: Props) {
  const [customInitials] = useState(loadWorkspaceInitials);
  const initials = workspaceDisplayInitials(groups.map(group => ({ id: group.workspaceId, name: group.label })), customInitials);
  const [peek, setPeek] = useState<Peek | null>(null);
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filter = useSidebarMachineFilter();
  const hold = () => {
    if (releaseTimer.current) clearTimeout(releaseTimer.current);
    releaseTimer.current = null;
  };
  const release = () => {
    hold();
    releaseTimer.current = setTimeout(() => setPeek(null), PEEK_RELEASE_MS);
  };
  useEffect(() => hold, []);

  const activate = (workspaceId: string, tabId: string) => {
    setPeek(null);
    onActivate(workspaceId, tabId);
  };

  return (
    <nav className="ct-compact-rail" aria-label="Main agents" data-testid="sidebar-compact-rail">
      {groups.filter(group => group.tabs.length).map(group => {
        const matches = (tab: Tab) => group.wholeWorkspace || matchesSidebarMachine(filter, group.observed?.get(tab.id)?.machine.peerId ?? tab.remote_peer_id);
        const visibleTeams = new Set(group.tabs.filter(matches).map(effectiveTeamId).filter(Boolean));
        return <div key={group.workspaceId} className="ct-compact-rail__group" role="group" aria-label={group.label}
          hidden={!group.tabs.some(matches)}>
          <span className="ct-compact-rail__label" title={group.label} aria-hidden="true">{initials.get(group.workspaceId)}</span>
          {group.tabs.map(tab => {
            const observed = group.observed?.get(tab.id);
            const active = tab.id === group.activeTabId;
            return <RailTab key={tab.id} tab={tab} active={active} observed={observed?.machine} touchMode={touchMode}
              hidden={!matches(tab) && !visibleTeams.has(effectiveTeamId(tab))}
              status={tabStatuses[tab.id] ?? observed?.status ?? null} attention={attentionByTab[tab.id]}
              onActivate={() => activate(group.workspaceId, tab.id)}
              onPeek={event => {
                hold();
                const rect = event.currentTarget.getBoundingClientRect();
                setPeek({ tab, workspaceId: group.workspaceId, active, x: rect.right + 10, y: rect.top - 4 });
              }} onLeave={release} />;
          })}
        </div>;
      })}
      {peek && matchesSidebarMachine(filter) && (
        <AnchoredPopover open anchor={{ x: peek.x, y: peek.y }} gap={0}>
          <div key={peek.tab.id} className="ct-compact-peek" data-testid="sidebar-compact-peek" onMouseEnter={hold} onMouseLeave={release}>
            <SidebarSelectedRowContext.Provider value={null}>
              <TabItem tab={peek.tab} index={0} isActive={peek.active} onClick={() => activate(peek.workspaceId, peek.tab.id)}
                onClose={() => undefined} canClose={false} workspaceId={peek.workspaceId} hasAgent={Boolean(peek.tab.agent_type)}
                status={tabStatuses[peek.tab.id] ?? null} attention={attentionByTab[peek.tab.id]} />
            </SidebarSelectedRowContext.Provider>
          </div>
        </AnchoredPopover>
      )}
    </nav>
  );
}

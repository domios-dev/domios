import { isTabDragDisabled } from "./tabDragModel";
import { memo, useContext, type ReactNode } from "react";
import type { Tab } from "../../lib/types";
import {
  applyWorkspaceAppOrder,
  useWorkspaceAppsOrder,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import type { PlanIndexEntry } from "../Canvas/plansApi";
import { resolveTabTabActivity } from "../Canvas/tabTabActivity";
import { isSurfaceTab, surfaceOwnerTitle } from "../../lib/surfaceTab";
import { WorkspaceAppAttachmentRow } from "../Apps/WorkspaceAppAttachmentRow";
import { stopSidebarWorkspaceApp } from "../Apps/sidebarAppMenu";
import { surfaceAppIdForTab } from "../Apps/workspaceAppHostModel";
import { sameIds, sameTabItemRow, SidebarSingleTabRow, type SidebarSingleTabRowProps, type SidebarTabItemRowProps } from "./SidebarPlanPeerPair";
import { SurfaceOwnerBlock, type ExtraSurfaceAttachment } from "./SurfaceAttachments";
import { attachmentInset, ownerRowInset, type OwnerRowContext } from "./surfaceAttachmentModel";
import { APP_PREFIX, SortableContext, SortableRow, TAB_PREFIX, verticalListSortingStrategy } from "./sortable";
import { matchesSidebarMachine, SidebarWholeTeam, SidebarWholeWorkspace, useSidebarMachineFilter } from "./sidebarMachineFilter";
import { terminalOrigin } from "./teamRowLabels";
import { t } from "../../i18n";

const EMPTY_BOUND_APPS: readonly ActiveAppInstance[] = [];

export interface SidebarOwnerTabRowProps extends Omit<SidebarSingleTabRowProps, "activity" | "isClosing" | "isAppearing"> {
  tabs: Record<string, Tab>;
  planIndex: PlanIndexEntry[];
  attachments: readonly Tab[];
  boundApps?: readonly ActiveAppInstance[];
  activeAppId?: string | null;
  onOpenApp?: (workspaceId: string, appId: string) => void;
  onCloseApp?: (appId: string) => void;
  closingTabIds: ReadonlySet<string>;
  appearingTabIds: ReadonlySet<string>;
  compact: boolean;
  context: OwnerRowContext;
  renderOwner?: Parameters<typeof SurfaceOwnerBlock>[0]["renderOwner"];
  /** False when an enclosing sortable carries the owner together with its attachments. */
  ownerSortable?: boolean;
}

/** Drags an owner, its attached surfaces and anything nested under it as one unit. */
export function SidebarSortableBlock({ tab, workspaceId, group, groupKey, pinnedIds, toWorkspaceOrder, className, hidden, children }: Pick<SidebarSingleTabRowProps, "tab" | "workspaceId" | "group" | "groupKey" | "pinnedIds" | "toWorkspaceOrder"> & {
  className?: string;
  hidden?: boolean;
  children: ReactNode;
}) {
  return (
    <SortableRow id={`${TAB_PREFIX}${tab.id}`} hidden={hidden} disabled={isTabDragDisabled(tab)} data={{ group, groupKey, workspaceId, pinnedIds, toWorkspaceOrder }}>
      <div className={className}>{children}</div>
    </SortableRow>
  );
}

type OwnerRowsProps = Omit<SidebarOwnerTabRowProps, "context">;

function rowAt(props: OwnerRowsProps, tab: Tab, index: number): SidebarTabItemRowProps {
  return {
    ...props,
    tab,
    index,
    ownerTitle: surfaceOwnerTitle(tab, props.tabs),
    activity: resolveTabTabActivity(props.planIndex, tab.id, props.tabs),
    isClosing: props.closingTabIds.has(tab.id),
    isAppearing: props.appearingTabIds.has(tab.id),
  };
}

function sameBoundApps(
  prevApps: readonly ActiveAppInstance[] | undefined,
  nextApps: readonly ActiveAppInstance[] | undefined,
  prevActiveAppId: string | null | undefined,
  nextActiveAppId: string | null | undefined,
): boolean {
  const a = prevApps ?? EMPTY_BOUND_APPS;
  const b = nextApps ?? EMPTY_BOUND_APPS;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].app_id !== b[i].app_id
      || a[i].title !== b[i].title
      || a[i].icon !== b[i].icon
      || a[i].controller_tab_id !== b[i].controller_tab_id
      || (prevActiveAppId === a[i].app_id) !== (nextActiveAppId === b[i].app_id)
    ) {
      return false;
    }
  }
  return true;
}

/** Same placement and the same rendered row for the owner and each of its attachments. */
function sameOwnerRows(prev: OwnerRowsProps, next: OwnerRowsProps): boolean {
  if (prev.compact !== next.compact || prev.renderOwner !== next.renderOwner || prev.ownerSortable !== next.ownerSortable
    || prev.sortable !== next.sortable || prev.group !== next.group || prev.groupKey !== next.groupKey
    || prev.toWorkspaceOrder !== next.toWorkspaceOrder || !sameIds(prev.pinnedIds, next.pinnedIds)
    || prev.attachments.length !== next.attachments.length
    || prev.onOpenApp !== next.onOpenApp || prev.onCloseApp !== next.onCloseApp
    || (prev.attachments.length > 0 && prev.activeAppId !== next.activeAppId)
    || !sameBoundApps(prev.boundApps, next.boundApps, prev.activeAppId, next.activeAppId)) return false;
  const prevTabs = [prev.tab, ...prev.attachments];
  const nextTabs = [next.tab, ...next.attachments];
  return prevTabs.every((tab, index) => tab.id === nextTabs[index].id
    && sameTabItemRow(rowAt(prev, tab, index === 0 ? prev.index : index - 1), rowAt(next, nextTabs[index], index === 0 ? next.index : index - 1)));
}

/** An owner row with its attached surfaces; renders only when one of those rows changes. */
export const SidebarOwnerTabRow = memo(function SidebarOwnerTabRow({
  tabs,
  planIndex,
  attachments,
  boundApps = EMPTY_BOUND_APPS,
  activeAppId = null,
  onOpenApp,
  onCloseApp,
  closingTabIds,
  appearingTabIds,
  compact,
  context,
  renderOwner,
  ownerSortable = true,
  ...row
}: SidebarOwnerTabRowProps) {
  const renderRow = (tab: Tab, index: number, extra: Partial<SidebarSingleTabRowProps> = {}) => (
    <SidebarSingleTabRow {...row} tab={tab} index={index}
      ownerTitle={surfaceOwnerTitle(tab, tabs)}
      activity={resolveTabTabActivity(planIndex, tab.id, tabs)}
      isClosing={closingTabIds.has(tab.id)} isAppearing={appearingTabIds.has(tab.id)} {...extra} />
  );
  const wrapAttachments = (rows: ReactNode) => row.sortable === false ? rows : (
    <SortableContext items={attachments.map((tab) => `${TAB_PREFIX}${tab.id}`)} strategy={verticalListSortingStrategy}>{rows}</SortableContext>
  );
  const tabAppOrder = useWorkspaceAppsOrder(`tab:${row.tab.id}`);
  const orderedBoundApps = applyWorkspaceAppOrder(boundApps, tabAppOrder);
  const insetPx = attachmentInset(ownerRowInset(context, row.touchMode));
  const openBoundApp = onOpenApp ?? ((workspaceId: string, appId: string) => {
    workspaceAppsSelectionStore.openApp(workspaceId, appId);
  });
  const closeBoundApp = onCloseApp ?? ((appId: string) => {
    const title = orderedBoundApps.find((item) => item.app_id === appId)?.title;
    void stopSidebarWorkspaceApp(appId, title);
  });
  const extraAttachments: ExtraSurfaceAttachment[] = orderedBoundApps.map((app) => ({
    id: `${APP_PREFIX}${app.app_id}`,
    node: (
      <WorkspaceAppAttachmentRow
        app={app}
        workspaceId={row.workspaceId}
        isActive={activeAppId === app.app_id}
        insetPx={insetPx}
        touchMode={row.touchMode}
        uiFontScale={row.uiFontScale}
        sortable={row.sortable !== false}
        onOpen={openBoundApp}
        onClose={closeBoundApp}
      />
    ),
  }));
  const wrapExtraAttachments = (rows: ReactNode) => row.sortable === false || orderedBoundApps.length === 0 ? rows : (
    <SortableContext items={orderedBoundApps.map((app) => `${APP_PREFIX}${app.app_id}`)} strategy={verticalListSortingStrategy}>{rows}</SortableContext>
  );
  return <SurfaceOwnerBlock ownerId={row.tab.id} attachments={attachments} extraAttachments={extraAttachments} compact={compact}
    renderOwner={renderOwner ?? ((toggle) => renderRow(row.tab, row.index, { attachmentToggle: toggle, sortable: ownerSortable && row.sortable !== false }))}
    wrapAttachments={wrapAttachments}
    wrapExtraAttachments={wrapExtraAttachments}
    renderAttachment={(tab, index) => renderRow(tab, index, {
      group: "child", groupKey: row.tab.id, pinnedIds: [], variant: "attachment",
      insetPx, ownerBadgeTab: compact ? row.tab : null,
      startedBy: null, checklistToggle: null,
      ...(isSurfaceTab(tab) ? {
        activeTabId: activeAppId === surfaceAppIdForTab(tab.id) ? tab.id : null,
        // A surface on screen is shown as an app, not as a workspace tab: like an app chip it is selected by the
        // open app alone, whatever the workspace view is doing.
        ...(activeAppId === surfaceAppIdForTab(tab.id) ? { isActiveVisual: true, workspaceCanvasActive: false } : {}),
        onActivateTab: () => openBoundApp(row.workspaceId, surfaceAppIdForTab(tab.id)),
      } : {}),
    })} />;
}, (prev, next) => prev.context === next.context && sameOwnerRows(prev, next));

type SidebarShellRowProps = OwnerRowsProps & {
  showStartedBy?: boolean;
  /** Row detail that stays inside the member block, below its row. */
  detail?: ReactNode;
};

function creatorLabel({ tab, tabs }: SidebarShellRowProps): [string | null, string | null, boolean] {
  const creator = tab.spawned_by_tab_id ? tabs[tab.spawned_by_tab_id] : undefined;
  return [tab.spawned_by_tab_id ?? null, creator?.title ?? null, Boolean(creator)];
}

/** Same member block: its detail, its creator, and the same owner rows. */
function sameShellRow(prev: SidebarShellRowProps, next: SidebarShellRowProps): boolean {
  if (prev.showStartedBy !== next.showStartedBy || prev.detail !== next.detail) return false;
  if (creatorLabel(prev).some((value, index) => value !== creatorLabel(next)[index])) return false;
  return sameOwnerRows(prev, next);
}

/** A team member block that renders only when one of its own rows changes. */
export const SidebarShellRow = memo(function SidebarShellRow({ showStartedBy = true, detail = null, ...props }: SidebarShellRowProps) {
  const filter = useSidebarMachineFilter();
  const wholeTeam = useContext(SidebarWholeTeam);
  const wholeWorkspace = useContext(SidebarWholeWorkspace);
  const hidden = !wholeWorkspace && !wholeTeam && !matchesSidebarMachine(filter, props.tab.remote_peer_id);
  const creatorId = props.tab.spawned_by_tab_id ?? null;
  const creator = creatorId ? props.tabs[creatorId] : null;
  const origin = terminalOrigin(creatorId, creator?.title, Boolean(creator));
  const startedBy = origin.kind === "tab"
    ? { id: origin.id, label: origin.label, onOpen: () => props.onActivateTab(origin.id) }
    : { id: origin.kind === "closed" ? origin.id : null, label: origin.kind === "closed" ? t("a closed tab") : t("an unknown tab") };
  if (props.sortable === false) {
    return <div hidden={hidden} className="sidebar-team-member">
      <SidebarOwnerTabRow {...props} context="team" startedBy={showStartedBy ? startedBy : undefined} />
      {detail}
    </div>;
  }
  return <SidebarSortableBlock {...props} hidden={hidden} className="sidebar-team-member">
    <SidebarOwnerTabRow {...props} context="team" ownerSortable={false} startedBy={showStartedBy ? startedBy : undefined} />
    {detail}
  </SidebarSortableBlock>;
}, sameShellRow);

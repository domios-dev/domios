import type { ReactNode } from "react";
import { Bot, Clock3, X } from "lucide-react";
import type { CronJob, Tab, TabStatus } from "../../lib/types";
import { invoke } from "../../lib/bridge";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { cronSelectionStore } from "../Cron/cronSelectionStore";
import { cronMeta } from "../Jobs/jobRowModel";
import { cronStateCode, jobStateLabel } from "../Jobs/jobsModel";
import { DropdownMenu } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { cronRowMenu } from "./cronRowMenu";
import { cronReportTitle } from "./teamRowLabels";
import { t } from "../../i18n";

export function SidebarResourceRow({ name, state, meta, icon, title, accessibleName, onOpen, actions }: {
  name: string; state: string; meta?: string; icon: ReactNode; title?: string; accessibleName?: string;
  onOpen: () => void; actions?: ReactNode;
}) {
  return <div className="sidebar-team-cron-row">
    <button type="button" className="sidebar-team-cron-main" onClick={onOpen} title={title} aria-label={accessibleName}>
      {icon}
      <span className="sidebar-team-cron-text">
        <span className="sidebar-team-cron-line">
          <span className="sidebar-team-cron-name">{name}</span>
          <span className="sidebar-team-cron-state">{state}</span>
        </span>
        {meta && <span className="sidebar-team-cron-meta">{meta}</span>}
      </span>
    </button>
    {actions}
  </div>;
}

export interface SidebarCronRunningTab {
  viewerId: string;
  title: string;
  status?: TabStatus | null;
  onOpen: () => void;
}

export function SidebarCronRow({
  job,
  tabs,
  peerId,
  peerName,
  meta,
  canToggle = true,
  canDelete = !job.protected,
  runningTab,
  onBeforeOpen,
  onDeleted,
}: {
  job: CronJob;
  tabs: Record<string, Tab>;
  peerId?: string | null;
  peerName?: string | null;
  meta?: string;
  canToggle?: boolean;
  canDelete?: boolean;
  runningTab?: SidebarCronRunningTab | null;
  onBeforeOpen?: () => void;
  onDeleted: () => void;
}) {
  const reportTitle = cronReportTitle(job.report_target_tab_id, job.report_target_tab_id ? tabs[job.report_target_tab_id]?.title : null);
  const fullMeta = meta ?? cronMeta(job);
  const tooltip = reportTitle ? `${fullMeta} · ${reportTitle}` : fullMeta;
  const menuItems = cronRowMenu(job)
    .filter((item) => {
      if (!peerId) return true;
      return item.action === "toggle" ? canToggle : canDelete;
    })
    .map((item) => ({
      label: item.label,
      disabled: item.disabled || (item.action === "toggle" ? !canToggle : !canDelete),
      danger: item.action === "delete",
      icon: item.action === "delete" ? <X size={11} strokeWidth={2} /> : undefined,
      onClick: item.disabled ? undefined : () => {
        const request = peerId
          ? item.action === "toggle"
            ? daemonTransportForPeer(peerId).json("POST", `/api/crons/${encodeURIComponent(job.id)}/${job.enabled ? "disable" : "enable"}`)
            : daemonTransportForPeer(peerId).json("DELETE", `/api/crons/${encodeURIComponent(job.id)}`)
          : item.action === "toggle"
            ? invoke("cron_toggle", { id: job.id, enabled: !job.enabled })
            : invoke("cron_delete", { id: job.id });
        void request.then(onDeleted, () => undefined);
      },
    }));
  const row = <SidebarResourceRow
    name={job.name}
    state={jobStateLabel(cronStateCode(job))}
    meta={meta}
    accessibleName={t("Open job {name}", { name: job.name })}
    icon={<Clock3 size={11} aria-hidden="true" />}
    title={tooltip}
    onOpen={() => {
      onBeforeOpen?.();
      cronSelectionStore.open({
        cronId: job.id,
        workspaceId: job.workspace_id,
        ...(peerId ? { peerId, peerName } : {}),
      });
    }}
    actions={menuItems.length > 0 ? <DropdownMenu className="sidebar-team-cron-menu" menuLabel="Cron actions"
      items={menuItems}
      trigger={<RowMenuButton label={t("Cron actions for {name}", { name: job.name })} title="Cron actions" />} /> : undefined}
  />;
  if (!runningTab) return row;
  return <>
    {row}
    <div className="sidebar-team-cron-row sidebar-team-cron-run-tab" data-testid="sidebar-cron-running-tab">
      <button
        type="button"
        className="sidebar-team-cron-main"
        onClick={runningTab.onOpen}
        aria-label={t("Open running cron tab {title}", { title: runningTab.title })}
        title={t("Open running cron tab {title}", { title: runningTab.title })}
      >
        <Bot size={11} aria-hidden="true" />
        <span className="sidebar-team-cron-name">{runningTab.title}</span>
        <span className="sidebar-team-cron-state">{runningTab.status === "Waiting" ? t("waiting") : t("live")}</span>
      </button>
    </div>
  </>;
}

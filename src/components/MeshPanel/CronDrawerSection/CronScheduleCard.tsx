import { inventoryFreshness } from "../meshInventoryModel";
import type { CSSProperties } from "react";
import { CalendarClock, Pause, Pencil, Play, Square } from "lucide-react";
import { describeLocalSchedule, formatFuture } from "../../../lib/formatters";
import type { InventoryOperation, Service } from "../types";
import type { CronRunInfo } from "../../../lib/types";
import { CRON_DANGER, CRON_DANGER_TONE, CRON_LABEL, CRON_PILL, CRON_PRIMARY, CronCard, runOutcomeLabel, runStatusLabel, Unavailable } from "./parts";
import { t } from "../../../i18n";

export interface CronScheduleCardProps {
  service: Service;
  quiet?: boolean;
  /** The cron's own last run, when read; it names why a cancelled run stopped. */
  lastRun?: CronRunInfo | null;
  busy: boolean;
  running: boolean;
  editing: boolean;
  scheduleInput: string;
  toggleOperation: InventoryOperation;
  can: (operation: InventoryOperation) => boolean;
  reason: (operation: InventoryOperation) => string | undefined;
  onScheduleInput: (value: string) => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSave: () => void;
  onTrigger: () => void;
  onToggle: () => void;
  onCancelRun: () => void;
}

export function CronScheduleStatus({ service }: { service: Service }) {
  const status = service.last_run_status?.toLowerCase();
  const [label, tone] = inventoryFreshness(service) !== "fresh"
    ? [t("Status unavailable"), "var(--ct-muted)"]
    : status === "awaitingownerprompt" ? [t("Needs your answer"), "var(--ct-yellow)"]
    : status === "running" ? [t("Running"), "var(--ct-accent)"]
    : service.enabled ? [t("Scheduled"), "var(--ct-green)"] : [t("Paused"), "var(--ct-muted)"];
  return <span className="ct-detail__status shrink-0" style={{ "--ct-detail-tone": tone } as CSSProperties}>
    <span className="ct-detail__dot" aria-hidden="true" />{label}
  </span>;
}

export function CronScheduleCard(props: CronScheduleCardProps) {
  const { service, busy, running, editing, scheduleInput, toggleOperation, can, reason } = props;
  const sourceZone = "schedule_tz" in service && typeof service.schedule_tz === "string" ? service.schedule_tz : undefined;
  const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const showClock = props.quiet && sourceZone && (Boolean(service.source_peer_id) || sourceZone !== viewerZone);
  const change = <button type="button" onClick={props.onEdit} disabled={busy || !can("update_schedule")} className={props.quiet ? "ct-job-change" : CRON_PILL} title={reason("update_schedule") ?? t("Edit schedule")}>{props.quiet ? t("Change") : <><Pencil size={12} aria-hidden="true" /><span>Edit</span></>}</button>;
  const nextRun = service.next_run ? formatFuture(service.next_run, true) : t("Not scheduled");
  return <CronCard label={t("Schedule")} icon={<CalendarClock size={14} />} aside={props.quiet ? undefined : <CronScheduleStatus service={service} />}>
    <div className="ct-job-schedule-summary"><p className="ct-job-section__lead">{service.schedule ? describeLocalSchedule(service.schedule, sourceZone, Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone) : t("Schedule not set")}</p>{props.quiet && !editing && change}</div>
    <dl className="ct-detail__lane">
      <div><dt>{t("Next run")}</dt><dd>{nextRun}</dd></div>
      <div className={service.last_run_status?.toLowerCase() === "failed" ? "ct-job-failed" : undefined}><dt>{t("Last run")}</dt><dd>{!service.last_run_status ? t("Not recorded")
        : props.lastRun?.status === service.last_run_status ? runOutcomeLabel(props.lastRun) : runStatusLabel(service.last_run_status)}</dd></div>
      {!editing && !props.quiet && <div><dt>{t("Expression")}</dt><dd className="flex flex-wrap items-center gap-2">
        <code className="ct-detail__mono">{service.schedule ?? "—"}</code>
        {change}
      </dd></div>}
    </dl>
    {props.quiet && service.last_run_status?.toLowerCase() === "failed" && props.lastRun?.status === service.last_run_status && props.lastRun.summary && <p className="ct-job-failed ct-detail__prose">{props.lastRun.summary}</p>}
    {editing && <div className="flex flex-col gap-2">
      <label className={CRON_LABEL} htmlFor={`cron-schedule-${service.id}`}>Cron expression</label>
      <div className="ct-job-actions">
        <input id={`cron-schedule-${service.id}`} value={scheduleInput} onChange={(event) => props.onScheduleInput(event.target.value)} className="ct-field min-w-0 flex-1 font-mono" placeholder="*/30 * * * *" aria-label="Schedule expression" />
        <button type="button" onClick={props.onSave} disabled={busy || !can("update_schedule")} className={CRON_PRIMARY}>Save</button>
        <button type="button" onClick={props.onCancelEdit} className={CRON_PILL} aria-label="Cancel schedule edit">Cancel</button>
      </div>
    </div>}
    {!can("update_schedule") && <Unavailable operation="update_schedule" reason={reason("update_schedule")} />}
    <div role="group" aria-label="Schedule controls" className="ct-job-actions">
      <button type="button" onClick={props.onTrigger} disabled={busy || !can("trigger")} className={CRON_PRIMARY} title={reason("trigger")}><Play size={12} aria-hidden="true" /><span>{props.quiet ? t("Run now") : t("Trigger now")}</span></button>
      <button type="button" onClick={props.onToggle} disabled={busy || !can(toggleOperation)} className={CRON_PILL} title={reason(toggleOperation)}>{service.enabled ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}<span>{service.enabled ? t("Pause") : t("Resume")}</span></button>
      {running && <button type="button" onClick={props.onCancelRun} disabled={busy || !can("cancel")} className={CRON_DANGER} style={CRON_DANGER_TONE} title={reason("cancel")}><Square size={11} aria-hidden="true" /><span>Cancel running</span></button>}
    </div>
    {showClock && <p className="ct-job-clock">{t("Time on this computer · {zone}", { zone: viewerZone })}</p>}
    {!can("trigger") && <Unavailable operation="trigger" reason={reason("trigger")} />}
    {!can(toggleOperation) && <Unavailable operation={toggleOperation} reason={reason(toggleOperation)} />}
    {running && !can("cancel") && <Unavailable operation="cancel" reason={reason("cancel")} />}
  </CronCard>;
}

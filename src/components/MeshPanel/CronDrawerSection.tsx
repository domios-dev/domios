import { useEffect, useState, type ReactNode } from "react";
import type { CronJob, CronRunInfo } from "../../lib/types";
import type { InventoryOperation, Service } from "./types";
import { serviceIdToCronId } from "./types";
import { formatTime } from "../../lib/formatters";
import { RunChatPopup } from "../AgentRun/RunChatPopup";
import { Unavailable } from "./CronDrawerSection/parts";
import { CronPurposeCard } from "./CronDrawerSection/CronPurposeCard";
import { CronRunHistory } from "./CronDrawerSection/CronRunHistory";
import { CronScheduleCard } from "./CronDrawerSection/CronScheduleCard";
import {
  capabilityFor,
  capabilityReason,
  createMeshResourceActionAdapter,
  isUnconfirmedMutation,
  mutationFailure,
  resourceTarget,
  unavailableFailure,
  type MeshResourceActionAdapter,
} from "./meshResourceActions";
import { t } from "../../i18n";

interface Props {
  service: Service;
  quiet?: boolean;
  technicalDetails?: ReactNode;
  machineName: string;
  onUpdate: () => void;
  actionAdapter?: MeshResourceActionAdapter;
  onAnnouncement?: (message: string) => void;
}

const defaultAdapter = createMeshResourceActionAdapter();

export function CronDrawerSection({ quiet = false, technicalDetails, service, machineName, onUpdate, actionAdapter = defaultAdapter, onAnnouncement }: Props) {
  const [editingSchedule, setEditingSchedule] = useState(false);
  const [scheduleInput, setScheduleInput] = useState(service.schedule ?? "");
  const [historyState, setHistoryState] = useState<"loading" | "loaded" | "failed">("loading");
  const [readRevision, setReadRevision] = useState(0);
  const [jobFailed, setJobFailed] = useState(false);
  const [runs, setRuns] = useState<CronRunInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<CronJob | null>(null);
  const [openRun, setOpenRun] = useState<CronRunInfo | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const target = resourceTarget(service, machineName);
  const can = (operation: InventoryOperation) => capabilityFor(service, operation).allowed;
  const reason = (operation: InventoryOperation) => capabilityReason(service, operation);
  const running = ["running", "awaitingownerprompt"].includes(service.last_run_status?.toLowerCase() ?? "");

  useEffect(() => {
    setScheduleInput(service.schedule ?? "");
  }, [service.id, service.schedule]);

  useEffect(() => {
    let cancelled = false;
    setHistoryState("loading");
    setJobFailed(false);
    setRuns([]);
    setJob(null);
    if (can("history")) {
      void actionAdapter.history(service)
        .then((history) => {
          if (!cancelled) {
            setRuns(Array.isArray(history) ? history.slice().reverse() : []);
            setHistoryState("loaded");
          }
        })
        .catch(() => { if (!cancelled) setHistoryState("failed"); });
    } else {
      setRuns([]);
    }
    if (can("get")) {
      void actionAdapter.get(service)
        .then((next) => {
          if (!cancelled) setJob(next);
        })
        .catch(() => { if (!cancelled) setJobFailed(true); });
    } else {
      setJob(null);
    }
    return () => {
      cancelled = true;
    };
  }, [actionAdapter, service.id, service.capabilities, service.schedule, readRevision]);

  const confirmAction = (message: string): boolean =>
    typeof window === "undefined" || typeof window.confirm !== "function" || window.confirm(message);

  const runMutation = async (
    operation: InventoryOperation,
    label: string,
    action: () => Promise<unknown>,
    confirmation?: string,
  ) => {
    const capability = capabilityFor(service, operation);
    if (!capability.allowed) {
      const message = unavailableFailure(label, capability.unavailable_reason);
      setAnnouncement(message);
      onAnnouncement?.(message);
      return false;
    }
    if (confirmation && !confirmAction(confirmation)) return false;
    setBusy(true);
    try {
      await action();
      const message = t("{label} succeeded on target machine {name}.", { label, name: target.name });
      setAnnouncement(message);
      onAnnouncement?.(message);
      onUpdate();
      return true;
    } catch (error) {
      const message = mutationFailure(label, target, error);
      setAnnouncement(message);
      onAnnouncement?.(message);
      if (isUnconfirmedMutation(error)) onUpdate();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleTrigger = () => runMutation(
    "trigger",
    "Trigger",
    () => actionAdapter.trigger(service),
    target.remote ? `Run schedule "${service.name}" on target machine "${target.name}"?` : undefined,
  );
  const toggleOperation: InventoryOperation = service.enabled ? "disable" : "enable";
  const handleToggle = () => runMutation(
    toggleOperation,
    service.enabled ? "Pause" : "Resume",
    () => actionAdapter.setEnabled(service, !service.enabled),
    target.remote ? `${service.enabled ? "Pause" : "Resume"} schedule "${service.name}" on target machine "${target.name}"?` : undefined,
  );
  const handleCancel = () => runMutation(
    "cancel",
    "Cancel running execution",
    () => actionAdapter.cancel(service),
    `Cancel the running execution of schedule "${service.name}" on target machine "${target.name}"?`,
  );
  const handleSaveSchedule = async () => {
    const schedule = scheduleInput.trim();
    if (!schedule) return;
    const succeeded = await runMutation(
      "update_schedule",
      "Update schedule",
      () => actionAdapter.updateSchedule(service, schedule),
      target.remote ? `Update schedule "${service.name}" on target machine "${target.name}"?` : undefined,
    );
    if (succeeded) setEditingSchedule(false);
  };

  return (
    <div className="ct-job-detail" data-testid="mesh-cron-actions" aria-busy={busy}>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="mesh-resource-announcement">{announcement}</div>
      <CronScheduleCard
        quiet={quiet}
        service={service}
        lastRun={job?.last_run ?? null}
        busy={busy}
        running={running}
        editing={editingSchedule}
        scheduleInput={scheduleInput}
        toggleOperation={toggleOperation}
        can={can}
        reason={reason}
        onScheduleInput={setScheduleInput}
        onEdit={() => setEditingSchedule(true)}
        onCancelEdit={() => { setEditingSchedule(false); setScheduleInput(service.schedule ?? ""); }}
        onSave={() => void handleSaveSchedule()}
        onTrigger={() => void handleTrigger()}
        onToggle={() => void handleToggle()}
        onCancelRun={() => void handleCancel()}
      />
      {job && <CronPurposeCard job={job} quiet={quiet} peerId={service.source_peer_id} />}
      {!can("get") && <Unavailable operation="get" reason={reason("get")} />}
      {jobFailed && <p role="status" className="ct-job-read-error">{t("Could not load job details.")} <button type="button" onClick={() => setReadRevision(value => value + 1)}>{t("Retry")}</button></p>}
      <CronRunHistory state={historyState} onRetry={() => setReadRevision(value => value + 1)} runs={runs} allowed={can("history")} reason={reason("history")} onOpen={setOpenRun} runLabel={job?.role === "curator" ? "Curator round" : undefined} />
      {quiet && technicalDetails && <details className="ct-job-technical">
        <summary>{t("Technical details")}</summary>
        {technicalDetails}
        {job && <dl className="ct-detail__lane">
          <div><dt>{t("Runs")}</dt><dd>{job.oneshot ? t("Once") : t("Recurring")}</dd></div>
          {job.report_target_tab_id && <div><dt>{t("Report target ID")}</dt><dd><code>{job.report_target_tab_id}</code></dd></div>}
        </dl>}
      </details>}
      {openRun && openRun.session_id && <RunChatPopup cronId={serviceIdToCronId(service.id)} runId={openRun.run_id} ownerInstanceId={service.source_peer_id ? openRun.owner_instance_id ?? service.source_peer_id : undefined} tabId={openRun.tab_id} title={`cron:${service.name}`} subtitle={formatTime(openRun.started_at)} status={openRun.status} provider={openRun.provider ?? ""} cwd={openRun.cwd ?? ""} sessionId={openRun.session_id} live={openRun.status === "Running" || openRun.status === "AwaitingOwnerPrompt"} onClose={() => setOpenRun(null)} />}
    </div>
  );
}

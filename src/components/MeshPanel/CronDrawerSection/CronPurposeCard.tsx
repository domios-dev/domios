import type { ReactNode } from "react";
import { CronReportTarget } from "./CronReportTarget";
import { Target } from "lucide-react";
import type { CronJob } from "../../../lib/types";
import { CRON_LABEL, CronCard } from "./parts";
import { msg, t } from "../../../i18n";

const MEMORY_PURPOSE = msg("Memory optimizer. Runs nightly as a graph worker inside Memory Panel. Toggle on/off in settings. Cannot be deleted.");

function Fact({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return <div><dt>{label}</dt><dd className={mono ? "ct-detail__mono" : undefined}>{value}</dd></div>;
}

export function CronPurposeCard({ job, quiet = false, peerId }: { job: CronJob; quiet?: boolean; peerId?: string }) {
  const description = job.description?.trim();
  return <CronCard label={quiet ? t("What it does") : t("Purpose")} icon={<Target size={14} />}>
    <p className="ct-detail__prose m-0 whitespace-pre-wrap break-words">{description === MEMORY_PURPOSE ? t(MEMORY_PURPOSE) : description || job.task}</p>
    {description && (quiet ? <details className="ct-job-instructions"><summary>{t("Agent instructions")}</summary><p className="ct-detail__prose whitespace-pre-wrap break-words">{job.task}</p></details> : <div className="flex flex-col gap-1.5">
      <h4 className={CRON_LABEL}>Agent task</h4>
      <p className="ct-job-quote">{job.task}</p>
    </div>)}
    <dl className="ct-detail__lane">
      <Fact label={quiet ? t("Result") : t("Reports to")} value={job.report_target_tab_id ? <CronReportTarget tabId={job.report_target_tab_id} peerId={peerId} /> : quiet ? t("Stays with the worker") : t("Private worker")} />
      {!quiet && <Fact label={t("Runs")} value={job.oneshot ? t("Once") : t("Recurring")} />}
      <Fact label={t("Agent")} value={job.model ? `${job.agent} · ${job.model}` : job.agent} />
      <Fact label={quiet ? t("Working folder") : t("Directory")} value={job.cwd ?? t("Workspace directory")} />
    </dl>
  </CronCard>;
}

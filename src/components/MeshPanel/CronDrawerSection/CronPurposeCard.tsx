import { Target } from "lucide-react";
import type { CronJob } from "../../../lib/types";
import { CRON_LABEL, CronCard } from "./parts";
import { msg, t } from "../../../i18n";

const MEMORY_PURPOSE = msg("Memory optimizer. Runs nightly as a graph worker inside Memory Panel. Toggle on/off in settings. Cannot be deleted.");

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return <div><dt>{label}</dt><dd className={mono ? "ct-detail__mono" : undefined}>{value}</dd></div>;
}

export function CronPurposeCard({ job }: { job: CronJob }) {
  const description = job.description?.trim();
  return <CronCard label={t("Purpose")} icon={<Target size={14} />}>
    <p className="ct-detail__prose m-0 whitespace-pre-wrap break-words">{description === MEMORY_PURPOSE ? t(MEMORY_PURPOSE) : description || job.task}</p>
    {description && <div className="flex flex-col gap-1.5">
      <h4 className={CRON_LABEL}>Agent task</h4>
      <p className="ct-job-quote">{job.task}</p>
    </div>}
    <dl className="ct-detail__lane">
      <Fact label={t("Reports to")} value={job.report_target_tab_id ? t("Tab {id}", { id: job.report_target_tab_id }) : t("Private worker")} />
      <Fact label={t("Runs")} value={job.oneshot ? t("Once") : t("Recurring")} />
      <Fact label={t("Agent")} value={job.model ? `${job.agent} · ${job.model}` : job.agent} />
      <Fact label={t("Directory")} value={job.cwd ?? t("Workspace directory")} />
    </dl>
  </CronCard>;
}

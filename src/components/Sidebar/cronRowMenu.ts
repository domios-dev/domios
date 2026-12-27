import type { CronJob } from "../../lib/types";
import { t } from "../../i18n";

export function cronRowMenu(job: Pick<CronJob, "enabled" | "protected">) {
  return [
    { action: "toggle", label: job.enabled ? t("Disable") : t("Enable"), disabled: false },
    job.protected
      ? { action: "delete", label: t("System job cannot be deleted"), disabled: true }
      : { action: "delete", label: t("Delete cron"), disabled: false },
  ] as const;
}

import type { UpdatePhase, UpdateStatus } from "../hooks/useUpdate";
import { UPDATE_NOT_INSTALLED_TITLE } from "./installFailure";
import { t } from "../i18n";

export function updateStatusForPhase(phase: UpdatePhase, installing: boolean): UpdateStatus | null {
  switch (phase) {
    case "checking": return installing ? "checking" : null;
    case "downloading": return "downloading";
    case "applying": return "applying";
    case "success": return "restarting";
    case "error": return "error";
    case "idle": return null;
  }
}

export function updatePresentation(status: UpdateStatus, installing: boolean, version: string | null) {
  const blocking = status === "applying" || status === "restarting";
  const retry = status === "error";
  const background = !blocking && (retry || (installing && (status === "checking" || status === "downloading")));
  const title = blocking
    ? (version ? t("Restarting to install {version}…", { version }) : t("Restarting to install the update…"))
    : retry ? t(UPDATE_NOT_INSTALLED_TITLE)
    : status === "downloading" ? t("Downloading and preparing update")
    : t("Preparing update");
  return { blocking, background, retry, title };
}

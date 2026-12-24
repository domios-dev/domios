import type { UpdatePhase, UpdateStatus } from "../hooks/useUpdate";
import { UPDATE_NOT_INSTALLED_TITLE } from "./installFailure";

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
    ? `Restarting to install ${version ?? "the update"}…`
    : retry ? UPDATE_NOT_INSTALLED_TITLE
    : status === "downloading" ? "Downloading and preparing update"
    : "Preparing update";
  return { blocking, background, retry, title };
}

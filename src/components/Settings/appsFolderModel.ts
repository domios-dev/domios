import { t, tp } from "../../i18n";
export const APPS_ROOT_MOVE_PROGRESS_EVENT = "workspace-app-root-move-progress";
export const APPS_ROOT_CHANGED_EVENT = "workspace-app-root-changed";

export interface AppsRootStatus {
  root: string;
  default_root: string;
  is_default: boolean;
  saved_dir: string;
  data_dir: string;
  runtime_dir: string;
  previous_root?: string | null;
  move_in_progress: boolean;
}

export interface AppsRootMoveProgress {
  phase: string;
  from_root: string;
  to_root: string;
  files_copied: number;
  total_files: number;
  bytes_copied: number;
  total_bytes: number;
  message: string;
}

export interface MoveAppsRootResponse {
  changed: boolean;
  root: string;
  default_root: string;
  is_default: boolean;
  previous_root?: string | null;
  files_copied: number;
  bytes_copied: number;
  verified_sha256: string;
  backends_restarted: number;
  backends_failed?: string[];
}

export interface DeletePreviousAppsRootResponse {
  ok: boolean;
  deleted_root: string;
  removed_entries: number;
}

export interface AppsRootError {
  code?: string;
  message: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

export function parseAppsRootStatus(value: unknown): AppsRootStatus | null {
  const obj = asRecord(value);
  if (!obj) return null;
  const root = readString(obj, "root");
  const defaultRoot = readString(obj, "default_root");
  if (!root || !defaultRoot) return null;
  return {
    root,
    default_root: defaultRoot,
    is_default: Boolean(obj.is_default),
    saved_dir: readString(obj, "saved_dir") ?? "",
    data_dir: readString(obj, "data_dir") ?? "",
    runtime_dir: readString(obj, "runtime_dir") ?? "",
    previous_root: readString(obj, "previous_root"),
    move_in_progress: Boolean(obj.move_in_progress),
  };
}

export function parseAppsRootProgress(value: unknown): AppsRootMoveProgress | null {
  const obj = asRecord(value);
  if (!obj) return null;
  const phase = readString(obj, "phase");
  if (!phase) return null;
  return {
    phase,
    from_root: readString(obj, "from_root") ?? "",
    to_root: readString(obj, "to_root") ?? "",
    files_copied: readNumber(obj, "files_copied"),
    total_files: readNumber(obj, "total_files"),
    bytes_copied: readNumber(obj, "bytes_copied"),
    total_bytes: readNumber(obj, "total_bytes"),
    message: readString(obj, "message") ?? "",
  };
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const fixed = value >= 10 ? value.toFixed(0) : value.toFixed(1);
  return `${fixed} ${units[idx]}`;
}

export function formatAppsRootProgress(progress: AppsRootMoveProgress): string {
  switch (progress.phase) {
    case "validating":
      return t("Checking target folder…");
    case "stopping_backends":
      return t("Stopping running app backends…");
    case "copying":
      if (progress.total_files > 0) {
        return t("Copying files ({files_copied}/{total_files}, {bytes} / {bytes2})…", { files_copied: progress.files_copied, total_files: progress.total_files, bytes: formatBytes(progress.bytes_copied), bytes2: formatBytes(progress.total_bytes) });
      }
      return t("Copying files…");
    case "verifying":
      return progress.total_files > 0
        ? tp("Verifying {count} file…", "Verifying {count} files…", progress.total_files)
        : t("Verifying copy…");
    case "switching":
      return t("Switching apps folder…");
    case "restarting_backends":
      return t("Restarting app backends…");
    case "done":
      return t("Apps folder moved.");
    default:
      return progress.message || t("Moving apps folder…");
  }
}

export function formatAppsRootMoveResult(result: MoveAppsRootResponse): string {
  if (!result.changed) {
    return t("Apps folder is already set to this location.");
  }
  const filePart =
    result.files_copied === 0
      ? "No existing files needed copying"
      : `Moved ${result.files_copied} file${result.files_copied === 1 ? "" : "s"} (${formatBytes(result.bytes_copied)}, verified)`;
  const backendPart =
    result.backends_restarted > 0
      ? ` and restarted ${result.backends_restarted} backend${result.backends_restarted === 1 ? "" : "s"}`
      : "";
  const failedCount = result.backends_failed?.length ?? 0;
  const failedPart =
    failedCount > 0
      ? ` (${failedCount} backend${failedCount === 1 ? "" : "s"} failed to restart)`
      : "";
  return `${filePart}${backendPart}${failedPart}.`;
}

export function parseAppsRootError(cause: unknown): AppsRootError {
  if (cause instanceof Error) {
    try {
      const parsed = asRecord(JSON.parse(cause.message));
      if (parsed) {
        const message = readString(parsed, "message");
        const code = readString(parsed, "error") ?? undefined;
        if (message) return { code, message };
      }
    } catch {
      // Plain error message rather than JSON body.
    }
    return { message: cause.message || t("Could not update apps folder.") };
  }
  const obj = asRecord(cause);
  if (obj) {
    const code = readString(obj, "error") ?? readString(obj, "code") ?? undefined;
    const message = readString(obj, "message");
    if (message) return { code, message };
  }
  return { message: typeof cause === "string" && cause.trim() ? cause : t("Could not update apps folder.") };
}

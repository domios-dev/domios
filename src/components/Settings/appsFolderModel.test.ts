import assert from "node:assert/strict";
import {
  formatAppsRootMoveResult,
  formatAppsRootProgress,
  formatBytes,
  parseAppsRootError,
  parseAppsRootProgress,
  parseAppsRootStatus,
} from "./appsFolderModel";

assert.equal(formatBytes(0), "0 B");
assert.equal(formatBytes(512), "512 B");
assert.equal(formatBytes(1536), "1.5 KB");
assert.equal(formatBytes(12 * 1024 * 1024), "12 MB");

assert.equal(parseAppsRootStatus(null), null);
assert.equal(parseAppsRootStatus({}), null);
const parsedStatus = parseAppsRootStatus({
  root: "/mnt/fast/apps",
  default_root: "/home/me/.domios",
  is_default: false,
  saved_dir: "/mnt/fast/apps/apps",
  data_dir: "/mnt/fast/apps/apps-data",
  runtime_dir: "/mnt/fast/apps/runtime/apps",
  previous_root: "/home/me/.domios",
  move_in_progress: false,
});
assert.deepEqual(parsedStatus, {
  root: "/mnt/fast/apps",
  default_root: "/home/me/.domios",
  is_default: false,
  saved_dir: "/mnt/fast/apps/apps",
  data_dir: "/mnt/fast/apps/apps-data",
  runtime_dir: "/mnt/fast/apps/runtime/apps",
  previous_root: "/home/me/.domios",
  move_in_progress: false,
});

const copying = parseAppsRootProgress({
  phase: "copying",
  from_root: "/home/me/.domios",
  to_root: "/mnt/fast/apps",
  files_copied: 3,
  total_files: 10,
  bytes_copied: 2048,
  total_bytes: 4096,
  message: "Copying",
});
assert(copying);
assert.equal(
  formatAppsRootProgress(copying),
  "Copying files (3/10, 2.0 KB / 4.0 KB)…",
);
assert.equal(
  formatAppsRootProgress({ ...copying, phase: "stopping_backends" }),
  "Stopping running app backends…",
);
assert.equal(
  formatAppsRootProgress({ ...copying, phase: "verifying" }),
  "Verifying 10 files…",
);
assert.equal(
  formatAppsRootProgress({ ...copying, phase: "restarting_backends" }),
  "Restarting app backends…",
);

assert.equal(
  formatAppsRootMoveResult({
    changed: false,
    root: "/home/me/.domios",
    default_root: "/home/me/.domios",
    is_default: true,
    files_copied: 0,
    bytes_copied: 0,
    verified_sha256: "",
    backends_restarted: 0,
  }),
  "Apps folder is already set to this location.",
);
assert.equal(
  formatAppsRootMoveResult({
    changed: true,
    root: "/mnt/fast/apps",
    default_root: "/home/me/.domios",
    is_default: false,
    previous_root: "/home/me/.domios",
    files_copied: 4,
    bytes_copied: 2048,
    verified_sha256: "abc",
    backends_restarted: 2,
  }),
  "Moved 4 files (2.0 KB, verified) and restarted 2 backends.",
);

assert.deepEqual(
  parseAppsRootError({ error: "target_not_empty", message: "Target folder is not empty" }),
  { code: "target_not_empty", message: "Target folder is not empty" },
);
assert.deepEqual(
  parseAppsRootError(new Error(JSON.stringify({ error: "target_inside_source", message: "Cannot move inside current folder" }))),
  { code: "target_inside_source", message: "Cannot move inside current folder" },
);
assert.deepEqual(
  parseAppsRootError(new Error("Plain failure")),
  { message: "Plain failure" },
);

console.log("appsFolderModel: status, progress, result and typed refusal parsing passed");

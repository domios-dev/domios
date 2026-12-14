import fs from "node:fs";
import path from "node:path";

const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_SCANS = 3;

const present = { absent: false, reason: "transcript_present" };
const changed = { absent: false, reason: "store_changed", retry: true };
const refused = (stage, error) => ({ absent: false, reason: `${stage}_${error?.code ?? "failed"}` });
const sameEntry = (before, after) => before.ino === after.ino && before.mtimeMs === after.mtimeMs;

async function attempt(read) {
  try {
    return { value: await read() };
  } catch (error) {
    return { error };
  }
}

/** Returns null when the folder holds no such transcript. */
async function scanProject(files, directory, linked, threadId) {
  const identify = () => attempt(() => (linked ? files.stat(directory) : files.lstat(directory)));
  const before = await identify();
  if (before.error) {
    if (before.error.code !== "ENOENT") return refused("project", before.error);
    return linked ? null : changed;
  }
  if (!before.value.isDirectory()) return linked ? null : changed;
  const transcript = await attempt(() => files.lstat(path.join(directory, `${threadId}.jsonl`)));
  if (!transcript.error) return present;
  if (transcript.error.code !== "ENOENT") return refused("transcript", transcript.error);
  const after = await identify();
  if (after.error) return after.error.code === "ENOENT" ? changed : refused("project", after.error);
  return sameEntry(before.value, after.value) ? null : changed;
}

async function scanStore(files, root, threadId) {
  const before = await attempt(() => files.lstat(root));
  if (before.error) {
    return before.error.code === "ENOENT" ? { absent: true } : refused("store", before.error);
  }
  if (!before.value.isDirectory()) return { absent: false, reason: "store_not_directory" };
  for await (const entry of await files.opendir(root)) {
    const linked = entry.isSymbolicLink();
    if (!linked && !entry.isDirectory()) continue;
    const outcome = await scanProject(files, path.join(root, entry.name), linked, threadId);
    if (outcome) return outcome;
  }
  const after = await files.lstat(root);
  return sameEntry(before.value, after) ? { absent: true } : changed;
}

/** Proves that no project folder of the store holds this transcript; any doubt is a refusal. */
export async function proveTranscriptAbsent(configDir, threadId, files = fs.promises) {
  if (!path.isAbsolute(configDir) || !THREAD_ID.test(threadId)) {
    return { absent: false, reason: "invalid_scope" };
  }
  const config = await attempt(() => files.lstat(configDir));
  if (config.error) return refused("config", config.error);
  if (!config.value.isDirectory()) return { absent: false, reason: "config_not_directory" };
  let outcome = changed;
  for (let scan = 0; scan < MAX_SCANS && outcome.retry; scan += 1) {
    const result = await attempt(() => scanStore(files, path.join(configDir, "projects"), threadId));
    outcome = result.error ? refused("store", result.error) : result.value;
  }
  return outcome;
}

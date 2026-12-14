import { ioValue, type HostIoSteps } from "@codeterm/plugin-sdk";
import { INTEGRATION_HOOK_KEYS, type ClaudeSettings } from "./hookOwnership";

const MAX_ATTEMPTS = 3;
const CHANGED = "changed";

/** Replaces the settings only while they still hold `original` (null: no file), so nobody's edit is lost. */
export function* replaceSettings(path: string, original: string | null, settings: ClaudeSettings): HostIoSteps<boolean | typeof CHANGED> {
  const exists = yield* ioValue<boolean>({ op: "fileExists", path });
  if (exists !== (original !== null)) return CHANGED;
  if (exists && (yield* host.io.fs.readFile(path)) !== original) return CHANGED;
  return yield* host.io.fs.writeFileAtomic(path, JSON.stringify(settings, null, 2));
}

/** Keeps the person's settings from before the first install (null: no file); a later install never replaces them. */
export function* keepFirstBackup(path: string, original: string | null): HostIoSteps<"kept" | "fresh" | false> {
  const backup = path + ".codeterm-backup";
  if (yield* ioValue<boolean>({ op: "fileExists", path: backup })) return "kept";
  return (yield* host.io.fs.writeFile(backup, original ?? ""))
    && (yield* host.io.fs.writeFile(backup + "-state", original === null ? "absent" : "present"))
    && "fresh";
}

/** Takes back a backup whose install did not happen: those settings were never ours to restore. */
export function* dropBackup(path: string): HostIoSteps<boolean> {
  const backup = path + ".codeterm-backup";
  return (yield* host.io.fs.removeFile(backup)) && (yield* host.io.fs.removeFile(backup + "-state"));
}

/** Starts over from the new content when someone else saved the settings in the meantime. */
export function* untilUnchanged<T>(path: string, work: () => HostIoSteps<T | typeof CHANGED>): HostIoSteps<T | { ok: false; error: string }> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const result = yield* work();
    if (result !== CHANGED) return result;
  }
  return { ok: false, error: path + " kept changing while Domios was updating it" };
}

export function* readIntegrationSettings(path: string): HostIoSteps<
  { ok: true; original: string; settings: ClaudeSettings } | { ok: false; error: string }
> {
  const original = yield* host.io.fs.readFile(path);
  if (typeof original !== "string") return { ok: false, error: "could not safely read settings JSON at " + path };
  let parsed: unknown;
  try {
    parsed = JSON.parse(original);
  } catch (_) {
    return { ok: false, error: "existing settings JSON is malformed at " + path };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "existing settings JSON must contain an object at " + path };
  }
  const settings = parsed as ClaudeSettings;
  if (settings.hooks !== undefined) {
    if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
      return { ok: false, error: "hooks is not an object" };
    }
    for (const key of INTEGRATION_HOOK_KEYS) {
      if (settings.hooks[key] !== undefined && !Array.isArray(settings.hooks[key])) {
        return { ok: false, error: "hooks." + key + " is not an array" };
      }
    }
  }
  return { ok: true, original, settings };
}

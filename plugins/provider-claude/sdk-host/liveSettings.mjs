import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { FULL_ACCESS, reportedMode, setSessionMode } from "./planMode.mjs";
import { makeRpcNotification } from "./protocol.mjs";
import { withTimeout } from "./reusableQuery.mjs";

export const SETTINGS_TIMEOUT_MS = 10_000;
const LEAVE_TIMEOUT_MS = 5_000;
const SETTING_REASONS = new Set(["model", "effort", "mode"]);

/** What has to change in the running process, or null when only a new process can take the settings. */
function liveChanges(reusable, next) {
  if (!reusable || reusable.isDead() || reusable.isDistrusted()) return null;
  const query = reusable.queryHandle;
  const live = reusable.liveSettings();
  // The right to Full access is given at launch only.
  if (next.allowDangerouslySkipPermissions && !live.allowDangerouslySkipPermissions) return null;
  const changes = [
    ["model", "setModel", (value) => query.setModel(value || undefined)],
    ["effort", "applyFlagSettings", (value) => query.applyFlagSettings({ effortLevel: value || null })],
    ["permissionMode", "setPermissionMode", (value) => query.setPermissionMode(value || "default")],
  ].filter(([key]) => (next[key] || "") !== (live[key] || "") && !(key === "model" && reusable.runsModel(next.model)));
  return changes.every(([, method]) => typeof query[method] === "function") ? changes : null;
}

export const canTakeLive = (reusable, next) => liveChanges(reusable, next) !== null;

/**
 * Leaving Full access cannot fail: the session has left it already, so Domios allows nothing by itself,
 * and Claude either names another mode in time or is stopped. Returns that mode, or null when it was stopped.
 */
export async function leaveFullAccess(reusable, session, emit, timeoutMs = LEAVE_TIMEOUT_MS) {
  if (reusable.isDead()) return null;
  reusable.setChanging(true);
  // A process that missed a change before is not asked again.
  const answer = reusable.isDistrusted() ? null : await withTimeout(
    Promise.resolve().then(() => reusable.queryHandle.setPermissionMode(session.permissionMode)),
    Math.min(timeoutMs, LEAVE_TIMEOUT_MS), "settings",
  ).catch(() => null);
  reusable.setChanging(false);
  if (reusable.isDead()) return null;
  const mode = reportedMode(answer?.mode);
  if (mode && mode !== FULL_ACCESS) {
    reusable.adoptSettings({ permissionMode: mode });
    return mode;
  }
  announceLostBackgroundWork(emit, session, reusable);
  notify(emit, session, "It is not certain that Claude left Full access, so Domios stopped it. A message starts it again without Full access.");
  void reusable.close("cancelled");
  return null;
}

/**
 * Changes the running process the way the terminal does, so background work goes on. Returns the mode
 * Claude is in afterwards, or null when only a new process can take the settings; throws when the change
 * was not made completely, and the next message then gets a new process.
 */
export async function applyLiveSettings(reusable, next, { session, emit, timeoutMs = SETTINGS_TIMEOUT_MS }) {
  if (!reusable || reusable.isDead()) return null;
  const until = Date.now() + timeoutMs;
  const wanted = next.permissionMode || "default";
  let mode = wanted;
  if (reusable.liveSettings().permissionMode === FULL_ACCESS && wanted !== FULL_ACCESS) {
    setSessionMode(session, wanted);
    mode = await leaveFullAccess(reusable, session, emit, timeoutMs);
    if (!mode) return null;
  }
  const changes = liveChanges(reusable, { ...next, permissionMode: mode });
  if (!changes) return null;
  // Frames written before Claude's answer still tell the old mode.
  reusable.setChanging(true);
  try {
    for (const [key, , apply] of changes) {
      const answer = await withTimeout(apply(next[key]), until - Date.now(), "settings");
      if (key === "permissionMode") mode = reportedMode(answer?.mode) ?? wanted;
    }
  } catch (error) {
    if (reusable.isDead()) return null;
    reusable.distrust();
    throw error?.timedOut ? new Error("Claude did not answer in time, so this change was not made. Try it again or send a message.") : error;
  } finally {
    reusable.setChanging(false);
  }
  if (reusable.isDead()) return null;
  if (mode === FULL_ACCESS && wanted !== FULL_ACCESS) {
    void reusable.close("cancelled");
    return null;
  }
  reusable.adoptSettings(Object.fromEntries(changes.map(([key]) => [key, key === "permissionMode" ? mode : next[key] || ""])));
  return mode;
}

/** Whether the next message can go to the running process, after giving it the settings it lacks. */
export async function reuseWithSettings(reusable, fingerprint, host) {
  if (!reusable) return { ok: false, reason: "no_query" };
  const check = reusable.checkReuse(fingerprint);
  if (check.ok || !SETTING_REASONS.has(check.reason)) return check;
  try {
    const mode = await applyLiveSettings(reusable, fingerprint, host);
    return mode ? { ...reusable.checkReuse({ ...fingerprint, permissionMode: mode }), mode } : check;
  } catch (error) {
    return { ...check, refused: error instanceof Error ? error.message : String(error) };
  }
}

/** For Domios's own sentences; text from Claude goes through claudeNotices.mjs. */
export function notify(emit, session, message) {
  emit(makeRpcNotification("session/notice", { threadId: session.sessionId, message }));
}

/** A new process ends the background work of the old one, which the person should not have to find out. */
export function announceLostBackgroundWork(emit, session, reusable) {
  if (!reusable || reusable.isDead() || !hasLiveBackgroundTasks(session)) return;
  notify(emit, session, "Claude had to restart, so its background work was stopped. Ask Claude to start it again if you still need it.");
}

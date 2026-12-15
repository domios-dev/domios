import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { DEFERRABLE_RESTART_REASONS } from "./controls.mjs";
import { FULL_ACCESS, reportedMode, setSessionMode } from "./planMode.mjs";
import { makeRpcNotification } from "./protocol.mjs";
import { withTimeout } from "./reusableQuery.mjs";

export const SETTINGS_TIMEOUT_MS = 10_000;
const LEAVE_TIMEOUT_MS = 5_000;
const SETTING_REASONS = new Set(["model", "effort", "mode"]);

const RESTART_REASONS = Object.freeze({
  auth: "your Claude account changed",
  scope: "your account settings changed",
  env: "the session environment changed",
  mode: "the permission mode changed",
  leave_full_access: "it could not be confirmed that Claude left Full access",
  tools: "the allowed tools changed",
  tools_restricted: "tool permissions were tightened",
  model: "the model changed",
  effort: "the effort level changed",
  system_prompt: "the session instructions changed",
  executable: "Claude Code was updated",
  cwd: "the working folder changed",
  compact: "the conversation had to be compacted",
  disabled: "this message needed a separate session",
  distrusted: "a settings change did not complete",
});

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
  announceLostBackgroundWork(emit, session, reusable, "leave_full_access");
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

function settleReuse(reusable, check, fingerprint, session, mode = undefined) {
  if (check.ok) {
    reusable.adoptAuth?.(fingerprint.auth);
    return mode ? { ...check, mode } : check;
  }
  if (DEFERRABLE_RESTART_REASONS.has(check.reason) && hasLiveBackgroundTasks(session)) {
    reusable.adoptAuth?.(fingerprint.auth);
    return { ok: true, reason: "deferred", deferredReason: check.reason, ...(mode ? { mode } : {}) };
  }
  return check;
}

/** Whether the next message can go to the running process, after giving it the settings it lacks. */
export async function reuseWithSettings(reusable, fingerprint, host) {
  if (!reusable) return { ok: false, reason: "no_query" };
  const check = reusable.checkReuse(fingerprint);
  if (check.ok || !SETTING_REASONS.has(check.reason)) {
    return settleReuse(reusable, check, fingerprint, host.session);
  }
  try {
    const mode = await applyLiveSettings(reusable, fingerprint, host);
    if (!mode) return check;
    const after = reusable.checkReuse({ ...fingerprint, permissionMode: mode });
    return settleReuse(reusable, after, fingerprint, host.session, mode);
  } catch (error) {
    return { ...check, refused: error instanceof Error ? error.message : String(error) };
  }
}

const announcedRestarts = new WeakSet();

/** For Domios's own sentences; text from Claude goes through claudeNotices.mjs. */
export function notify(emit, session, message, { key } = {}) {
  emit(makeRpcNotification("session/notice", {
    threadId: session.sessionId,
    message,
    timestamp: new Date().toISOString(),
    ...(key ? { key } : {}),
  }));
}

/** A new process ends the background work of the old one, which the person should not have to find out. */
export function announceLostBackgroundWork(emit, session, reusable, reason = null) {
  if (!reusable || reusable.isDead() || !hasLiveBackgroundTasks(session)) return;
  if (announcedRestarts.has(reusable)) return;
  announcedRestarts.add(reusable);
  const why = reason && RESTART_REASONS[reason] ? ` because ${RESTART_REASONS[reason]}` : "";
  notify(emit, session, `Claude had to restart${why}, so its background work was stopped. Ask Claude to start it again if you still need it.`);
}

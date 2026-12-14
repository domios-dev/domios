import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { FULL_ACCESS, reportedMode } from "./planMode.mjs";
import { makeRpcNotification, redactSecrets } from "./protocol.mjs";
import { withTimeout } from "./reusableQuery.mjs";

export const SETTINGS_TIMEOUT_MS = 15_000;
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
  return changes.every(([, method]) => typeof query[method] === "function") ? { live, changes } : null;
}

export const canTakeLive = (reusable, next) => liveChanges(reusable, next) !== null;

/**
 * Changes the running process the way the terminal does, so background work goes on. Returns the mode
 * Claude is in afterwards, or null when only a new process can take the settings; throws Claude's refusal.
 */
export async function applyLiveSettings(reusable, next, timeoutMs = SETTINGS_TIMEOUT_MS) {
  const plan = liveChanges(reusable, next);
  if (!plan) return null;
  const { live, changes } = plan;
  const wanted = next.permissionMode || "default";
  let mode = wanted;
  const undo = [];
  // Frames written before Claude's answer still tell the old mode.
  reusable.setChanging(true);
  try {
    for (const [key, , apply] of changes) {
      const answer = await withTimeout(apply(next[key]), timeoutMs, "settings");
      undo.unshift(() => apply(live[key]));
      if (key === "permissionMode") mode = reportedMode(answer?.mode) ?? wanted;
    }
  } catch (error) {
    if (reusable.isDead()) return null;
    if (error?.timedOut) {
      reusable.distrust();
      throw new Error("Claude did not answer the change. Your settings are as before; send a message or try the change again.");
    }
    for (const revert of undo) {
      await withTimeout(revert(), timeoutMs, "settings").catch(() => reusable.distrust());
    }
    throw error;
  } finally {
    reusable.setChanging(false);
  }
  if (reusable.isDead()) return null;
  if (mode === FULL_ACCESS && wanted !== FULL_ACCESS && live.permissionMode !== FULL_ACCESS) {
    void reusable.close("cancelled");
    return null;
  }
  const adopted = Object.fromEntries(changes.map(([key]) => [key, next[key] || ""]));
  reusable.adoptSettings("permissionMode" in adopted ? { ...adopted, permissionMode: mode } : adopted);
  return mode;
}

/** Whether the next message can go to the running process, after giving it the settings it lacks. */
export async function reuseWithSettings(reusable, fingerprint, timeoutMs) {
  if (!reusable) return { ok: false, reason: "no_query" };
  const check = reusable.checkReuse(fingerprint);
  if (check.ok || !SETTING_REASONS.has(check.reason)) return check;
  try {
    const mode = await applyLiveSettings(reusable, fingerprint, timeoutMs);
    return mode ? { ...reusable.checkReuse({ ...fingerprint, permissionMode: mode }), mode } : check;
  } catch (error) {
    return { ...check, refused: error instanceof Error ? error.message : String(error) };
  }
}

/** Claude reports Full access the person did not choose: it has to leave it, or it is stopped. */
export async function leaveFullAccess(reusable, session, emit) {
  if (reusable.isDead()) return;
  const left = await withTimeout(
    Promise.resolve().then(() => reusable.queryHandle.setPermissionMode(session.permissionMode)), SETTINGS_TIMEOUT_MS, "settings",
  ).then((answer) => reportedMode(answer?.mode) !== FULL_ACCESS, () => false);
  if (left || reusable.isDead()) return;
  notify(emit, session, "Claude went back to Full access by itself, so Domios stopped it. Send your message again to go on.");
  void reusable.close("cancelled");
}

export function notify(emit, session, message) {
  emit(makeRpcNotification("session/notice", { threadId: session.sessionId, message: redactSecrets(message) }));
}

/** A new process ends the background work of the old one, which the person should not have to find out. */
export function announceLostBackgroundWork(emit, session, reusable) {
  if (!reusable || reusable.isDead() || !hasLiveBackgroundTasks(session)) return;
  notify(emit, session, "Claude had to restart, so its background work was stopped. Ask Claude to start it again if you still need it.");
}

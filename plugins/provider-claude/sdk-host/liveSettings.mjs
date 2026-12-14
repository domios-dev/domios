import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { makeRpcNotification } from "./protocol.mjs";

const SETTING_REASONS = new Set(["model", "effort", "mode"]);

/**
 * Changes the running process the way the terminal does, so background work goes on.
 * Returns false when only a new process can take the settings; throws Claude's own refusal.
 */
export async function applyLiveSettings(reusable, next) {
  if (!reusable || reusable.isDead()) return false;
  const query = reusable.queryHandle;
  const live = reusable.liveSettings();
  // The right to Full access is given at launch only.
  if (next.allowDangerouslySkipPermissions && !live.allowDangerouslySkipPermissions) return false;
  const changes = [
    ["model", "setModel", (value) => query.setModel(value || undefined)],
    ["effort", "applyFlagSettings", (value) => query.applyFlagSettings({ effortLevel: value || null })],
    ["permissionMode", "setPermissionMode", (value) => query.setPermissionMode(value || "default")],
  ].filter(([key]) => (next[key] || "") !== (live[key] || "") && !(key === "model" && reusable.runsModel(next.model)));
  if (changes.some(([, method]) => typeof query[method] !== "function")) return false;

  const undo = [];
  try {
    for (const [key, , apply] of changes) {
      await apply(next[key]);
      undo.unshift(() => apply(live[key]));
    }
  } catch (error) {
    if (reusable.isDead()) return false;
    for (const revert of undo) await revert().catch(() => {});
    throw error;
  }
  if (reusable.isDead()) return false;
  reusable.adoptSettings(Object.fromEntries(changes.map(([key]) => [key, next[key] || ""])));
  return true;
}

/** Whether the next message can go to the running process, after giving it the settings it lacks. */
export async function reuseWithSettings(reusable, fingerprint) {
  if (!reusable) return { ok: false, reason: "no_query" };
  const check = reusable.checkReuse(fingerprint);
  if (check.ok || !SETTING_REASONS.has(check.reason)) return check;
  try {
    return await applyLiveSettings(reusable, fingerprint) ? reusable.checkReuse(fingerprint) : check;
  } catch (error) {
    return { ...check, refused: error instanceof Error ? error.message : String(error) };
  }
}

/** A new process ends the background work of the old one, which the person should not have to find out. */
export function announceLostBackgroundWork(emit, session, reusable) {
  if (!reusable || reusable.isDead() || !hasLiveBackgroundTasks(session)) return;
  emit(makeRpcNotification("session/notice", {
    threadId: session.sessionId,
    message: "Claude had to restart for this message, so its background work was stopped. Ask Claude to start it again if you still need it.",
  }));
}

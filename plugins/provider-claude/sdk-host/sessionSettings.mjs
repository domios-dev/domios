import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { normalizeSdkModeToRuntime, resolveNextSettings } from "./controls.mjs";
import { applyLiveSettings, canTakeLive, notify } from "./liveSettings.mjs";
import { FULL_ACCESS, grantsFullAccess, OWN_MODE, setSessionMode } from "./planMode.mjs";
import { RPC_ERROR } from "./protocol.mjs";

const MODE_NAMES = Object.freeze({
  default: "Approval required",
  acceptEdits: "Auto accept edits",
  auto: "Auto",
  plan: "Plan",
  dontAsk: "Don't ask",
  bypassPermissions: "Full access",
});

/** Full access chosen during an answer is the person's choice already, though it starts with the next message. */
export const chosenMode = (session) => session.nextMode ?? session.permissionMode;

export const shownSettings = (session) => ({
  model: session.model,
  effort: session.effort,
  mode: normalizeSdkModeToRuntime(chosenMode(session)),
});

/** The settings a message or a change asks for, on top of what the person chose before. */
export function requestedSettings(session, params) {
  const resolved = resolveNextSettings({ ...session, permissionMode: chosenMode(session) }, params);
  return resolved.ok ? { ok: true, model: resolved.nextModel, effort: resolved.nextEffort, mode: resolved.nextSdkMode } : resolved;
}

/** The session as it would be with `wanted`, so nothing changes before Claude accepted it. */
export function sessionWith(session, { model, effort, mode }) {
  const candidate = { ...session, model, effort };
  setSessionMode(candidate, mode);
  return candidate;
}

/** Keeps accepted settings, and tells the person when Claude chose another mode. Returns how to take them back. */
export function commitSettings(session, wanted, emit, mode = wanted.mode) {
  const { model, effort, permissionMode, modeBeforePlan, allowDangerouslySkipPermissions, nextMode } = session;
  Object.assign(session, { model: wanted.model, effort: wanted.effort });
  // Claude may have named its mode while another setting was changed.
  setSessionMode(session, mode === OWN_MODE ? permissionMode : mode);
  if (mode !== wanted.mode) {
    notify(emit, session, `Claude did not switch to ${MODE_NAMES[wanted.mode] ?? wanted.mode}. It works in ${MODE_NAMES[mode] ?? mode}.`);
  }
  return () => Object.assign(session, { model, effort, permissionMode, modeBeforePlan, allowDangerouslySkipPermissions, nextMode });
}

export async function changeSettings(params, host) {
  const { session, reusableQuery, activeTurn, emit } = host;
  if (!session) host.fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
  const wanted = requestedSettings(session, params);
  if (!wanted.ok) host.fail(RPC_ERROR.INVALID_PARAMS, wanted.reason);

  // A choice made here comes before the mode of the person's own Claude settings.
  if (wanted.mode !== OWN_MODE) session.awaitsLaunchMode = false;

  // An answer that started without Full access never gets it on the way.
  const told = session.nextMode === FULL_ACCESS;
  const leaves = session.permissionMode === FULL_ACCESS && wanted.mode !== FULL_ACCESS;
  const waits = Boolean(activeTurn) && wanted.mode === FULL_ACCESS && session.permissionMode !== FULL_ACCESS;
  const liveForm = (mode) => ({
    model: wanted.model,
    effort: wanted.effort,
    permissionMode: mode,
    allowDangerouslySkipPermissions: grantsFullAccess(session, mode),
  });
  const restarts = Boolean(reusableQuery) && !canTakeLive(reusableQuery, liveForm(wanted.mode));
  if (restarts && !leaves && hasLiveBackgroundTasks(session)) {
    host.fail(RPC_ERROR.INVALID_PARAMS, "Claude has to restart for this change, and that would stop its background work. Wait until the work is done or stop it, then try again.");
  }

  const current = session.permissionMode === OWN_MODE ? "default" : session.permissionMode;
  const now = waits ? current : wanted.mode;
  let mode = now;
  if (!restarts || activeTurn || leaves) {
    const running = reusableQuery ?? activeTurn?.reusable;
    try {
      const applied = await applyLiveSettings(running, liveForm(now), host);
      if (!applied && activeTurn && !running.isDead()) notify(emit, session, "This change starts with your next message.");
      mode = applied ?? now;
    } catch (error) {
      host.onChanged();
      host.fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error));
    }
  } else {
    host.dropQuery();
  }
  commitSettings(session, { ...wanted, mode: now }, emit, mode);
  if (waits) {
    session.nextMode = FULL_ACCESS;
    if (!told) notify(emit, session, "Full access starts with your next message. The answer Claude is writing now still asks.");
  }
  host.onChanged();
  return shownSettings(session);
}

export async function changeModel(params, host) {
  if (typeof params.model !== "string" || !params.model.trim()) host.fail(RPC_ERROR.INVALID_PARAMS, "Choose a model first");
  const { model } = await changeSettings({ model: params.model }, host);
  return { model };
}

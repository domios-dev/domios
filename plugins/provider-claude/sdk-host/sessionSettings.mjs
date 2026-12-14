import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import {
  isQuerySettingChange,
  normalizeSdkModeToRuntime,
  resolveNextSettings,
} from "./controls.mjs";
import { applyLiveSettings } from "./liveSettings.mjs";
import { grantsFullAccess, setSessionMode } from "./planMode.mjs";
import { RPC_ERROR } from "./protocol.mjs";

/** A turn whose process ends with it still takes the change for the answer it is writing. */
async function applyToPassingTurn(query, session, { nextModel, nextSdkMode }) {
  if (nextModel && nextModel !== session.model) await query?.setModel?.(nextModel);
  if (nextSdkMode !== session.permissionMode) await query?.setPermissionMode?.(nextSdkMode);
}

export async function changeSettings(params, host) {
  const { session, reusableQuery } = host;
  if (!session) host.fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
  const resolved = resolveNextSettings(session, params);
  if (!resolved.ok) host.fail(RPC_ERROR.INVALID_PARAMS, resolved.reason);
  const { nextModel, nextEffort, nextSdkMode } = resolved;

  if (isQuerySettingChange(session, reusableQuery, resolved)) {
    let applied = false;
    try {
      applied = await applyLiveSettings(reusableQuery, {
        model: nextModel,
        effort: nextEffort,
        permissionMode: nextSdkMode,
        allowDangerouslySkipPermissions: grantsFullAccess(session, nextSdkMode),
      });
      if (!applied && !reusableQuery) await applyToPassingTurn(host.activeQuery(), session, resolved);
    } catch (error) {
      host.fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error));
    }
    if (!applied && hasLiveBackgroundTasks(session)) {
      host.fail(RPC_ERROR.INVALID_PARAMS, "Claude has to restart for this change, and that would stop its background work. Wait until the work is done or stop it, then try again.");
    }
    if (!applied) host.dropQuery();
  }
  session.model = nextModel;
  session.effort = nextEffort;
  setSessionMode(session, nextSdkMode);
  host.onChanged();
  return {
    model: session.model,
    effort: session.effort,
    mode: normalizeSdkModeToRuntime(session.permissionMode),
  };
}

export async function changeModel(params, host) {
  if (typeof params.model !== "string" || !params.model.trim()) host.fail(RPC_ERROR.INVALID_PARAMS, "Choose a model first");
  const { model } = await changeSettings({ model: params.model }, host);
  return { model };
}

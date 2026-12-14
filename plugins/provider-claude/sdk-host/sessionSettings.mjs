import {
  isQuerySettingChange,
  normalizeSdkModeToRuntime,
  resolveNextSettings,
  validateRequestedModel,
} from "./controls.mjs";
import { RPC_ERROR } from "./protocol.mjs";

export async function changeModel(params, host) {
  const { session } = host;
  const checked = validateRequestedModel(params.model);
  if (!checked.ok) host.fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
  const queryChanged = !session || isQuerySettingChange(session, host.reusableQuery, {
    nextModel: checked.model,
    nextEffort: session.effort,
    nextSdkMode: session.permissionMode,
  });
  if (queryChanged && typeof host.activeQuery()?.setModel === "function") {
    await host.activeQuery().setModel(checked.model);
  }
  if (session) {
    if (queryChanged) host.dropQuery();
    session.model = checked.model;
    host.onChanged();
  }
  return { model: checked.model };
}

export async function changeSettings(params, host) {
  const { session } = host;
  if (!session) host.fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
  const resolved = resolveNextSettings(session, params);
  if (!resolved.ok) host.fail(RPC_ERROR.INVALID_PARAMS, resolved.reason);
  const { nextModel, nextEffort, nextSdkMode } = resolved;
  const queryChanged = isQuerySettingChange(session, host.reusableQuery, resolved);

  if (queryChanged && nextModel && nextModel !== session.model && host.activeQuery()?.setModel) {
    try { await host.activeQuery().setModel(nextModel); }
    catch (error) { host.fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error)); }
  }
  if (queryChanged && nextSdkMode !== session.permissionMode && host.activeQuery()?.setPermissionMode) {
    try { await host.activeQuery().setPermissionMode(nextSdkMode); }
    catch (error) { host.fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error)); }
  }
  if (queryChanged) host.dropQuery();
  session.model = nextModel;
  session.effort = nextEffort;
  session.permissionMode = nextSdkMode;
  session.allowDangerouslySkipPermissions = nextSdkMode === "bypassPermissions";
  host.onChanged();
  return {
    model: session.model,
    effort: session.effort,
    mode: normalizeSdkModeToRuntime(session.permissionMode),
  };
}

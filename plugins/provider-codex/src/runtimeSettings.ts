import type { AgentEvent, HostOwnedCapabilities, JsonValue, RuntimeSettings, RuntimeContext } from "@codeterm/plugin-sdk";
import { object, text } from "./runtimeProtocol";

const windowsSandboxFeatures = ["prefer_mxc", "experimental_windows_sandbox", "enable_experimental_windows_sandbox", "elevated_windows_sandbox"];
const neighborReplyMcp = "domios_neighbor_reply";

export function codexNeighborReplyMcpConfig(ctx: RuntimeContext): Record<string, JsonValue> {
  const server = ctx.hostMcp;
  if (server?.name !== neighborReplyMcp) return {};
  return {[`mcp_servers.${neighborReplyMcp}`]: {
    command:server.command,args:[...server.args],env:{...(server.env ?? {})},env_vars:["CODETERM_API_TOKEN"],required:true,
    enabled_tools:["reply"],tools:{reply:{approval_mode:"approve"}},
  }};
}

export function codexNeighborReadInstructions(ctx: RuntimeContext, instructions?: string): string | undefined {
  if (ctx.hostMcp?.name !== neighborReplyMcp) return instructions;
  const readGuidance = `For an in-scope file, try a native file read or a read-only shell command before reporting it unavailable. Resolve relative file paths from the working directory ${JSON.stringify(ctx.cwd)}. The writable AgentPad is only for pad files.`;
  return instructions ? `${instructions}\n\n${readGuidance}` : readGuidance;
}

export function codexRestrictedCliConfig(ctx: RuntimeContext): Record<string, JsonValue> {
  const policy = ctx.restrictedCli;
  if (!policy) return {};
  const hash = (value: string) => /^[0-9a-f]{64}$/.test(value);
  if (policy.tabId !== ctx.tabId || policy.bindingNonce !== ctx.bindingNonce || policy.epoch !== ctx.epoch
    || policy.cwd !== ctx.cwd || policy.metadataDirectory !== ".codex"
    || !["workspace-write", "read-only-with-writable-roots"].includes(ctx.settings.mode ?? "") || ctx.settings.networkAccess !== false
    || !/^[A-Za-z0-9/\\:._~-]+$/.test(policy.executable)
    || !/^(?:[A-Za-z]:[\\/]|\/)/.test(policy.executable) || policy.executable.includes("\0")
    || ![policy.executableSha256,policy.configSha256,policy.ruleSha256].every(hash))
    throw {code:"binding_mismatch",message:"Restricted CLI policy differs from the bound launch"};
  return {project_root_markers:[],projects:{[ctx.cwd]:{trust_level:"trusted"}}};
}

export function codexValidateCliTrust(ctx: RuntimeContext, raw: unknown): void {
  if (!ctx.restrictedCli) return;
  codexRestrictedCliConfig(ctx);
  const root = object(raw);
  if (!root.config || typeof root.config !== "object" || Array.isArray(root.config))
    throw {code:"invalid_schema",message:"Restricted CLI project trust was not reported"};
  const config = object(root.config);
  if (config.projects === undefined || config.projects === null) return;
  if (typeof config.projects !== "object" || Array.isArray(config.projects))
    throw {code:"invalid_schema",message:"Invalid configured project trust"};
  const normalize = (path: string) => path.replace(/\\/g,"/").replace(/\/$/,"").toLowerCase();
  const cwd = normalize(ctx.cwd);
  for (const [path,value] of Object.entries(object(config.projects))) {
    if (cwd !== normalize(path) && !cwd.startsWith(normalize(path)+"/")) continue;
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw {code:"invalid_schema",message:"Invalid configured project trust"};
    const project = object(value);
    const trust = project.trust_level ?? project.trustLevel;
    if (trust !== undefined && trust !== null && trust !== "trusted")
      throw {code:"provider_refused",message:"Configured project trust refuses the restricted CLI exception"};
  }
}

export function codexNeedsWindowsSandboxSelection(raw: unknown, needsSplitRoots = false): boolean {
  const root = object(raw);
  if (root.config === null || typeof root.config !== "object" || Array.isArray(root.config))
    throw {code:"invalid_schema",message:"Windows sandbox configuration was not reported"};
  const config = object(root.config);
  const windows = object(config.windows);
  if (config.windows != null && (typeof config.windows !== "object" || Array.isArray(config.windows)))
    throw {code:"invalid_schema",message:"Invalid Windows sandbox configuration"};
  if (windows.sandbox != null) {
    if (!["mxc", "elevated", "unelevated"].includes(String(windows.sandbox)))
      throw {code:"invalid_schema",message:"Unknown configured Windows sandbox"};
    if (windows.sandbox !== "unelevated" || !needsSplitRoots) return false;
  }
  if (windows.allow_mxc !== undefined && !(needsSplitRoots && windows.allow_mxc === null)) {
    if (typeof windows.allow_mxc !== "boolean") throw {code:"invalid_schema",message:"Invalid Windows MXC policy"};
    if (!windows.allow_mxc) return false;
  }
  if (config.features != null && (typeof config.features !== "object" || Array.isArray(config.features)))
    throw {code:"invalid_schema",message:"Invalid Windows sandbox features"};
  const features = object(config.features);
  for (const key of windowsSandboxFeatures) {
    if (features[key] !== undefined) {
      if (typeof features[key] !== "boolean") throw {code:"invalid_schema",message:"Invalid Windows sandbox feature selection"};
      return false;
    }
  }
  return true;
}

export function codexNeedsSplitWindowsRoots(ctx: RuntimeContext): boolean {
  return ctx.settings.mode === "read-only-with-writable-roots"
    && (ctx.restrictedCli?.splitWindowsRoots === true
      || (ctx.hostMcp?.name === neighborReplyMcp && /^[A-Za-z]:[\\/]/.test(ctx.hostMcp.command)));
}

export function codexManagedMxcRefusal(error: {code: number; message: string}): boolean {
  // Codex can omit allow_mxc from requirements/read and reject it before opening the thread.
  const prefix = "failed to load configuration: invalid value for `windows.sandbox`: `Some(Mxc)` is not in the allowed set windows.allow_mxc = false (set by ";
  if (error.code !== -32600 || !error.message.startsWith(prefix) || !error.message.endsWith(")")) return false;
  const source = error.message.slice(prefix.length,-1);
  if (!source.trim() || source.length > 4096 || /[\r\n\u2028\u2029]/.test(source)) return false;
  return /^(?:[^()]|\([^()]*\))+$/.test(source);
}

export function codexWindowsSandboxOverride(raw: unknown): "mxc" | undefined {
  const root = object(raw);
  if (root.requirements === null) return "mxc";
  if (typeof root.requirements !== "object" || Array.isArray(root.requirements))
    throw {code:"invalid_schema",message:"Windows sandbox requirements were not reported"};
  const requirements = object(root.requirements);
  const allowed = requirements.allowedWindowsSandboxImplementations;
  if (allowed !== null && (!Array.isArray(allowed) || allowed.some(mode => !["mxc", "elevated", "unelevated"].includes(String(mode)))))
    throw {code:"invalid_schema",message:"Windows sandbox implementation requirements are unknown"};
  if (Array.isArray(allowed) && !allowed.includes("mxc")) return undefined;
  const modes = requirements.allowedSandboxModes;
  if (modes !== null && (!Array.isArray(modes) || modes.some(mode => !["read-only", "workspace-write", "danger-full-access"].includes(String(mode)))))
    throw {code:"invalid_schema",message:"Sandbox mode requirements are unknown"};
  if (Array.isArray(modes) && !modes.includes("workspace-write")) return undefined;
  if (requirements.defaultPermissions != null || requirements.allowedPermissionProfiles != null) return undefined;
  if (requirements.featureRequirements != null && (typeof requirements.featureRequirements !== "object" || Array.isArray(requirements.featureRequirements)))
    throw {code:"invalid_schema",message:"Windows sandbox feature requirements are unknown"};
  const features = object(requirements.featureRequirements);
  if (windowsSandboxFeatures.some(key => features[key] !== undefined)) return undefined;
  return "mxc";
}

export function codexServiceTier(settings: RuntimeSettings): Record<string, string | null> {
  return settings.serviceTier === undefined ? {} : {serviceTier:settings.serviceTier.id};
}

/** No policy is sent, so Codex applies the person's own config.toml. */
const OWN_SETTINGS = "cli-default";
const FULL_ACCESS = "full-access";
const policies: Record<string, [string,string,string]> = {
  "approval-required":["untrusted","user","readOnly"],
  "auto-accept-edits":["on-request","user","workspaceWrite"],
  "auto":["on-request","auto_review","workspaceWrite"],
  "full-access":["never","user","dangerFullAccess"],
  "read-only":["never","user","readOnly"],
  "ask-read-only":["on-request","user","readOnly"],
  "workspace-no-ask":["never","user","workspaceWrite"],
  "read-only-with-writable-roots":["never","user","workspaceWrite"],
  "workspace-write":["never","user","workspaceWrite"],
};
/** Modes only the person's own settings lead to; any other chat is named as before. */
const ownModes = [OWN_SETTINGS,"ask-read-only","workspace-no-ask"];

/** Names the person's own policy only when a mode means exactly that; otherwise it stays theirs. */
function ownMode(approval: unknown, reviewer: unknown, sandbox: unknown): string {
  return ["approval-required","auto-accept-edits","auto","full-access","read-only","ask-read-only","workspace-no-ask"].find(id => {
    const policy = policies[id];
    return approval === policy[0] && (approval === "never" || reviewer === policy[1]) && sandbox === policy[2];
  }) ?? OWN_SETTINGS;
}

export function codexRuntimePolicy(settings: RuntimeSettings): Record<string, unknown> {
  const selected = settings.mode ?? "auto-accept-edits";
  if (selected === OWN_SETTINGS) return {};
  const policy = policies[selected];
  if (!policy) throw {code:"unsupported",message:`Unsupported runtime mode: ${selected}`};
  const padOnly = selected === "read-only-with-writable-roots";
  if (padOnly && !settings.additionalDirectories?.length) throw {code:"invalid_schema",message:"Read-only writable roots are missing"};
  return {approvalPolicy:policy[0],approvalsReviewer:policy[1],...(padOnly ? {runtimeWorkspaceRoots:[...settings.additionalDirectories!]} : {}),sandboxPolicy:{type:policy[2],
    ...((policy[2] === "workspaceWrite" || selected === "read-only") && settings.networkAccess !== undefined ? {networkAccess:settings.networkAccess} : {}),
    ...(selected === "workspace-write" || padOnly ? {writableRoots:[...(settings.additionalDirectories ?? [])],excludeTmpdirEnvVar:true,excludeSlashTmp:true} : {}),
    ...(policy[2] === "workspaceWrite" && settings.additionalDirectories?.length ? {writableRoots:[...settings.additionalDirectories]} : {})}};
}
export function codexThreadConfig(settings: RuntimeSettings, hostOwned?: HostOwnedCapabilities): Record<string, JsonValue> {
  const own = settings.mode === OWN_SETTINGS;
  const workspaceWrite = object(codexRuntimePolicy(settings).sandboxPolicy).type === "workspaceWrite";
  // Codex has no feature switch for update_plan.
  return {check_for_update_on_startup:false,project_doc_max_bytes:65536,
    ...(["read-only","workspace-write","read-only-with-writable-roots"].includes(settings.mode ?? "") ? {
      "sandbox_workspace_write.writable_roots":[...(settings.additionalDirectories ?? [])],
      "sandbox_workspace_write.exclude_tmpdir_env_var":true,"sandbox_workspace_write.exclude_slash_tmp":true,
    } : {}),
    ...(workspaceWrite && settings.networkAccess !== undefined ? {"sandbox_workspace_write.network_access":settings.networkAccess} : {}),
    ...(!own && settings.additionalDirectories?.length ? {"sandbox_workspace_write.writable_roots":[...settings.additionalDirectories]} : {}),
    ...(settings.effort ? {model_reasoning_effort:settings.effort} : {}),
    ...(hostOwned?.questions ? {"features.default_mode_request_user_input":false} : {})};
}

export function codexReportedSettings(raw: unknown, requested?: RuntimeSettings): RuntimeSettings {
  const root = object(raw);
  const settings = root.threadSettings ? object(root.threadSettings) : root;
  const thread = object(settings.thread);
  const tier = settings.serviceTier !== undefined ? settings.serviceTier : thread.serviceTier;
  const serviceTier = tier === undefined ? undefined : tier === null || typeof tier === "string" ? {id:tier === "default" ? null : tier === "fast" ? "priority" : tier} : undefined;
  const model = text(settings.model) ?? text(thread.model);
  const effort = text(settings.reasoningEffort) ?? text(settings.effort) ?? text(thread.reasoningEffort) ?? text(thread.effort);
  const policy = object(settings.sandboxPolicy ?? settings.sandbox ?? thread.sandboxPolicy ?? thread.sandbox);
  const sandbox = policy.type;
  const approval = settings.approvalPolicy ?? thread.approvalPolicy;
  const reviewer = settings.approvalsReviewer ?? thread.approvalsReviewer;
  const own = ownModes.includes(requested?.mode ?? "") && approval !== undefined && sandbox !== undefined;
  // Later turns name the whole sandbox, so what the person allowed there has to come along.
  const ownSandbox = own && requested?.mode === OWN_SETTINGS && sandbox === "workspaceWrite" ? {
    ...(typeof policy.networkAccess === "boolean" ? {networkAccess:policy.networkAccess} : {}),
    ...(Array.isArray(policy.writableRoots) ? {additionalDirectories:policy.writableRoots.filter(root => typeof root === "string") as string[]} : {}),
  } : {};
  const mode = own ? ownMode(approval,reviewer,sandbox) :text(settings.mode) ?? text(thread.mode) ?? (approval === "untrusted" ? "approval-required"
    : approval === "never" && sandbox === "dangerFullAccess" ? "full-access"
    : approval === "never" && sandbox === "readOnly" ? "read-only"
    : approval === "never" && sandbox === "workspaceWrite" ? "workspace-write"
    : approval === "on-request" && reviewer === "auto_review" ? "auto"
    : approval === "on-request" && reviewer === "user" && sandbox === "workspaceWrite" ? "auto-accept-edits"
    // A chat that did not get Full access must never be shown with it.
    : requested?.mode === FULL_ACCESS && approval !== undefined && sandbox !== undefined ? ownMode(approval,reviewer,sandbox) : undefined);
  const effectiveMode = requested?.mode === "read-only-with-writable-roots" && mode === "workspace-write" ? requested.mode : mode;
  return {...(serviceTier !== undefined ? {serviceTier} : {}),...(model ? {model} : {}),...(effort ? {effort} : {}),...(effectiveMode ? {mode:effectiveMode} : {}),...ownSandbox};
}
export function codexEffectiveSettings(requested: RuntimeSettings, reply: unknown): RuntimeSettings {
  const {serviceTier: _requestedTier,...other} = requested;
  return {...other,...codexReportedSettings(reply,requested)};
}
/** Full access from the person's settings counts when a chat is opened, not when it comes back with changed ones. */
export function codexResumedSettings(requested: RuntimeSettings, reply: unknown): RuntimeSettings {
  const settings = codexEffectiveSettings(requested,reply);
  return requested.mode === OWN_SETTINGS && settings.mode === FULL_ACCESS ? {...settings,mode:"auto-accept-edits"} : settings;
}
/** Codex opens the chat with less access than asked for when the rules of this computer forbid Full access. */
export function codexAccessNotice(threadId: string, requested: RuntimeSettings, loaded: RuntimeSettings): AgentEvent[] {
  return requested.mode !== FULL_ACCESS || loaded.mode === FULL_ACCESS ? [] : [{kind:"notice",threadId,
    message:"Codex does not allow Full access on this computer, usually because an organisation manages it. This chat works with less access; the model menu shows which."}];
}

export function codexWorkspaceWriteConfirmed(raw: unknown): boolean {
  const root = object(raw);
  const settings = root.threadSettings ? object(root.threadSettings) : root;
  const thread = object(settings.thread);
  const sandbox = object(settings.sandboxPolicy ?? settings.sandbox ?? thread.sandboxPolicy ?? thread.sandbox);
  return codexReportedSettings(raw).mode === "workspace-write" && sandbox.type === "workspaceWrite"
    && (settings.approvalPolicy ?? thread.approvalPolicy) === "never" && sandbox.networkAccess === false;
}

export function codexWritableRootsConfirmed(settings: RuntimeSettings, reply: unknown): boolean {
  if (settings.mode !== "read-only-with-writable-roots") return true;
  const root = object(reply);
  const reported = root.threadSettings ? object(root.threadSettings) : root;
  const roots = reported.runtimeWorkspaceRoots;
  const sandbox = object(reported.sandboxPolicy ?? reported.sandbox);
  const expected = settings.additionalDirectories ?? [];
  const same = (value: unknown) => Array.isArray(value) && value.length === expected.length && value.every(path => typeof path === "string" && expected.includes(path));
  return expected.length > 0 && reported.approvalPolicy === "never" && sandbox.type === "workspaceWrite"
    && sandbox.networkAccess === settings.networkAccess
    && sandbox.excludeTmpdirEnvVar === true && sandbox.excludeSlashTmp === true && same(roots) && same(sandbox.writableRoots);
}

export function codexRestrictedCliInstructions(ctx: RuntimeContext, instructions?: string): string | undefined {
  if (!ctx.restrictedCli) return instructions;
  codexRestrictedCliConfig(ctx);
  const executable = ctx.restrictedCli.executable;
  return [instructions, `Trusted Domios CLI executable: ${executable}. Use this exact bare command token with normal Domios arguments in the native command tool. Do not add a PowerShell call operator, executable quotes, environment assignments or another interpreter. Single-quote opaque string arguments, especially IDs beginning with digits; keep the executable itself unquoted. Keep the inherited connection and credential; server authorization decides allowed operations. This exception applies only to the trusted CLI; other commands retain their sandbox.`].filter(value=>value!==undefined).join("\n\n");
}

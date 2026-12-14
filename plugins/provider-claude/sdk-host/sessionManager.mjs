import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DIRECT_LOCAL_OWNER_ORIGIN,
  isOwnerOrigin,
  OWNER_SUBSCRIPTION_SCOPE,
  MIN_NODE_VERSION,
  PINNED_SDK_PACKAGE,
  PINNED_SDK_VERSION,
  applySdkPromptSuggestionsEnv,
  buildScopedSdkEnv,
  classifyAccountProbe,
  evaluateAuthAndEntitlement,
  hasConflictingAmbientSecrets,
  meetsMinVersion,
  normalizeBillingMethod,
  normalizeSubscriptionScope,
  sdkPromptSuggestionsOptedOut,
  validateExecutablePath,
  validateScopedConfigDir,
  validateSubscriptionEndpoint,
  validateTurnScopeAndAuthority,
} from "./environment.mjs";
import { createPackagedSdkLoader } from "./runtimeResolution.mjs";
import {
  RPC_ERROR,
  collectSecrets,
  makeRpcNotification,
  redactText,
} from "./protocol.mjs";
import {
  buildTurnUserMessage,
  createStderrTail,
  createTurnPromptChannel,
  mapHistoryMessages,
  paginateHistoryItems,
  sanitizeUserAttachmentsForHistory,
} from "./messages.mjs";
import {
  buildQueryCompatibilityFingerprint,
  buildTurnQueryOptions,
  createCanUseToolHandler,
  executeLiveMcpControl,
  isQuerySettingChange,
  normalizeRuntimeModeToSdk,
  normalizeSdkModeToRuntime,
  probeQueryAccountAndCommands,
  resolveNextSettings,
  validateRequestedModel,
} from "./controls.mjs";
import {
  executeLiveStopTask,
  executeLiveTaskOutput,
  hasLiveBackgroundTasks,
  invalidateSessionBackgroundTasks,
  routeIdleSdkTaskMessage,
  settleStoppedTasks,
  syncBackgroundHandleGeneration,
} from "./backgroundTasks.mjs";
import {
  DEFAULT_IDLE_QUERY_TTL_MS,
  DEFAULT_SUGGESTION_TAIL_TIMEOUT_MS,
  createReusableQuerySession,
  createSessionRecord,
  createTurnStreamState,
  emitSuggestionDiagnostic,
  emptyPromptStream,
  extractMsgSessionId,
  handleSystemMessage,
  normalizeCommandsList,
  processTurnMessage,
  resolveTurnOutcome,
  validateAndBindRootSession,
  withTimeout,
} from "./stream.mjs";
import { executeForkSession } from "./forkCursor.mjs";
import { createMidTurnCapability, createMidTurnInput, steerRunningTurn } from "./midTurnInput.mjs";
import { createPlanUsageReader } from "./planUsage.mjs";
import { proveTranscriptAbsent } from "./transcriptStore.mjs";

const CONTROL_PROBE_TIMEOUT_MS = 15_000;
const INTERRUPT_SETTLE_TIMEOUT_MS = 5_000;
const DEFAULT_CONTROL_REQUEST_TIMEOUT_MS = 120_000;
const HISTORY_PAGE_LIMIT = 200;

export function defaultSdkLoader(
  packageName = PINNED_SDK_PACKAGE,
  options = {},
) {
  return createPackagedSdkLoader({
    packageName,
    expectedVersion: options.expectedVersion || PINNED_SDK_VERSION,
    minNodeVersion: options.minNodeVersion || MIN_NODE_VERSION,
    ...(options.sdkHostDir ? { sdkHostDir: options.sdkHostDir } : {}),
    ...(options.fsPort ? { fsPort: options.fsPort } : {}),
    ...(options.importModule ? { importModule: options.importModule } : {}),
  });
}

export class ClaudeSdkSessionManager {
  constructor({
    env = process.env,
    nodeVersion = process.version,
    fsPort = fs,
    sdkLoader = null,
    allocateSessionId = () => crypto.randomUUID(),
    emit = () => {},
    controlTimeoutMs = DEFAULT_CONTROL_REQUEST_TIMEOUT_MS,
    suggestionTailTimeoutMs = DEFAULT_SUGGESTION_TAIL_TIMEOUT_MS,
    idleQueryTtlMs = DEFAULT_IDLE_QUERY_TTL_MS,
    interruptSettleTimeoutMs = INTERRUPT_SETTLE_TIMEOUT_MS,
  } = {}) {
    this.interruptSettleTimeoutMs = interruptSettleTimeoutMs;
    this.env = env;
    this.secrets = collectSecrets(env);
    this.nodeVersion = nodeVersion;
    this.fsPort = fsPort;
    this.sdkLoader = sdkLoader || defaultSdkLoader(env.DOMIOS_SDK_PACKAGE || PINNED_SDK_PACKAGE, {
      expectedVersion: env.DOMIOS_SDK_PINNED_VERSION || PINNED_SDK_VERSION,
      minNodeVersion: MIN_NODE_VERSION,
      fsPort,
    });
    this.allocateSessionId = allocateSessionId;
    this.emit = emit;
    this.refreshPlanUsage = createPlanUsageReader({ emit });
    this.controlTimeoutMs = controlTimeoutMs;
    this.suggestionTailTimeoutMs = suggestionTailTimeoutMs;
    this.idleQueryTtlMs = idleQueryTtlMs;

    this.initialized = false;
    this.sdk = null;
    this.sdkVersion = null;
    this.executablePath = null;
    this.launchScope = null;
    this.authState = null;
    this.cachedCommands = [];
    this.session = null;
    this.activeTurn = null;
    this.pendingControls = new Map();
    this.closed = false;
    this.reusableQuery = null;
    this.sessionGeneration = 0;
    this.liveHandleMeta = new WeakMap();
  }

  #fail(code, message, data) {
    const err = new Error(redactText(message, this.secrets));
    err.rpcCode = code;
    if (data !== undefined) err.rpcData = data;
    throw err;
  }

  #requireInitialized() {
    if (this.closed) {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime has closed");
    }
    if (!this.initialized) this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime is not initialized");
  }

  #emitSessionUpdated() {
    if (!this.session || this.closed) return;
    const mappedMode = normalizeSdkModeToRuntime(this.session.permissionMode);
    this.emit(makeRpcNotification("session/updated", {
      sessionId: this.session.sessionId, model: this.session.model, effort: this.session.effort,
      ...(mappedMode ? { mode: mappedMode } : {}), permissionMode: this.session.permissionMode,
      ...(this.cachedCommands.length > 0 ? { commands: this.cachedCommands } : {}),
    }));
  }

  #createSessionRecord(opts) {
    return createSessionRecord(this.launchScope, opts);
  }

  handleClientResponse(id, result, error) {
    const key = String(id ?? "");
    const pending = this.pendingControls.get(key);
    if (!pending) return false;
    this.pendingControls.delete(key);
    clearTimeout(pending.timer);
    pending.settleFromClient(result, error);
    return true;
  }

  #cancelPendingControls(reason = "Turn cancelled") {
    const entries = [...this.pendingControls.entries()];
    this.pendingControls.clear();
    for (const [requestId, pending] of entries) {
      clearTimeout(pending.timer);
      pending.cancel(reason);
      if (!this.closed && this.session) {
        this.emit(makeRpcNotification("request/resolved", {
          threadId: this.session.sessionId,
          requestId,
          reason,
        }));
      }
    }
  }

  async handle(method, params = {}) {
    if (this.closed && method !== "session/close") {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime is closed");
    }
    switch (method) {
      case "initialize": return this.initialize(params);
      case "account/read": return this.readAccount();
      case "commands/list": return this.listCommands();
      case "session/start": return this.startSession(params);
      case "session/resume": return this.resumeSession(params);
      case "session/fork": return this.forkSession(params);
      case "session/history": return this.readHistory(params);
      case "turn/start": return this.startTurn(params);
      case "turn/steer": return this.steerTurn(params);
      case "turn/interrupt": return this.interruptTurn(params);
      case "session/setModel": return this.setModel(params);
      case "session/setSettings": return this.setSettings(params);
      case "session/mcpStatus": return this.#handleMcpControl("status", params);
      case "session/mcpReconnect": return this.#handleMcpControl("reconnect", params);
      case "session/mcpToggle": return this.#handleMcpControl("toggle", params);
      case "session/stopTask": return this.#handleBackgroundControl("stop", params);
      case "session/taskOutput": return this.#handleBackgroundControl("output", params);
      case "session/compact": return this.compactSession(params);
      case "session/close": return this.close();
      default:
        this.#fail(RPC_ERROR.METHOD_NOT_FOUND, `Unsupported Claude SDK method: ${method}`);
    }
  }

  async initialize(params = {}) {
    if (!meetsMinVersion(this.nodeVersion, MIN_NODE_VERSION)) {
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `Node ${this.nodeVersion} does not satisfy minimum required >= ${MIN_NODE_VERSION}`,
      );
    }

    const expectedSdkVersion = this.env.DOMIOS_SDK_PINNED_VERSION || PINNED_SDK_VERSION;
    const expectedPackage = this.env.DOMIOS_SDK_PACKAGE || PINNED_SDK_PACKAGE;
    const execPath = this.env.DOMIOS_CLAUDE_EXECUTABLE || "";
    const execCheck = validateExecutablePath(execPath, this.fsPort);
    if (!execCheck.ok) {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, execCheck.reason);
    }

    let loaded;
    try {
      loaded = await this.sdkLoader();
    } catch (error) {
      const detail = error instanceof Error && error.message
        ? error.message
        : `Pinned SDK ${expectedPackage}@${expectedSdkVersion} is unavailable`;
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `${detail}; raw CLI fallback is forbidden`,
      );
    }
    const sdkMod = loaded?.module;
    const sdkVer = loaded?.version;
    if (!sdkMod || typeof sdkMod.query !== "function") {
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `Loaded ${expectedPackage} does not expose query()`,
      );
    }
    if (sdkVer && expectedSdkVersion && sdkVer !== expectedSdkVersion) {
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `SDK version mismatch: expected ${expectedSdkVersion}, found ${sdkVer}`,
      );
    }

    const accountId = this.env.DOMIOS_RUNTIME_ACCOUNT_ID || "default";
    const installationId = this.env.DOMIOS_RUNTIME_INSTALLATION_ID || null;
    const launchProfile = this.env.DOMIOS_RUNTIME_LAUNCH_PROFILE || null;
    const isolatedAccount = accountId !== "default";
    const configDirCheck = validateScopedConfigDir(this.env.CLAUDE_CONFIG_DIR || null, isolatedAccount);
    const endpoint = this.env.ANTHROPIC_BASE_URL || null;
    const endpointCheck = validateSubscriptionEndpoint(endpoint);
    const selectedBillingMethod = normalizeBillingMethod(this.env.DOMIOS_RUNTIME_BILLING_METHOD);
    const subscriptionScope = normalizeSubscriptionScope(this.env.DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE);
    const ambientSecretConflict =
      !isolatedAccount && !selectedBillingMethod && hasConflictingAmbientSecrets(this.env);

    this.sdk = sdkMod;
    this.sdkVersion = sdkVer || expectedSdkVersion;
    this.executablePath = execCheck.path;
    this.launchScope = {
      installationId,
      accountId,
      launchProfile,
      configDir: configDirCheck.ok ? configDirCheck.configDir : null,
      configDirConflict: configDirCheck.ok ? null : configDirCheck.reason,
      endpoint,
      endpointConflict: endpointCheck.ok ? null : endpointCheck.reason,
      ambientSecretConflict,
      cwd: typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : process.cwd(),
      isolatedAccount,
      allowInheritedApiKey: false,
      selectedBillingMethod,
      subscriptionScope,
    };
    this.initialized = true;

    const account = await this.readAccount();
    return {
      agentName: "Claude Code",
      binaryVersion: this.sdkVersion,
      sdkPackage: expectedPackage,
      sdkVersion: this.sdkVersion,
      nodeVersion: this.nodeVersion,
      midTurnInput: true,
      sessionCapabilities: {
        compact: true,
        compactCommand: "compact",
        fork: true,
        assistantCursorFork: typeof this.sdk.getSessionMessages === "function"
          && typeof this.sdk.forkSession === "function",
        list: true,
        close: true,
      },
      account,
    };
  }

  async #probeQueryAccountAndCommands() {
    const activeQuery = this.activeTurn?.query || null;
    return probeQueryAccountAndCommands({
      sdk: this.sdk,
      activeQuery,
      cwd: this.session?.cwd || this.launchScope.cwd,
      executablePath: this.executablePath,
      scopedEnv: buildScopedSdkEnv(this.env, this.launchScope),
      timeoutMs: CONTROL_PROBE_TIMEOUT_MS,
      withTimeout,
      normalizeCommandsList,
      emptyPromptStream,
      hasCachedCommands: () => this.cachedCommands.length > 0,
      setCommands: (cmds) => { this.cachedCommands = cmds; },
    });
  }

  async readAccount() {
    this.#requireInitialized();
    const sessionBefore = this.session;
    const reusableBefore = this.reusableQuery;
    let info = null;
    let probeVerified = false;
    try {
      info = await this.#probeQueryAccountAndCommands();
      probeVerified = Boolean(info && typeof info === "object");
    } catch {
      info = null;
      probeVerified = false;
    }

    const { billingMode, ambiguousBilling, accountLabel, cliStatus, sdkStatus } = classifyAccountProbe(info, probeVerified);
    this.authState = evaluateAuthAndEntitlement({
      cliAuth: { status: cliStatus }, sdkAuth: { status: sdkStatus },
      billingMode, selectedBillingMethod: this.launchScope.selectedBillingMethod,
      subscriptionScope: this.launchScope.subscriptionScope,
      configDirConflict: this.launchScope.configDirConflict,
      endpointConflict: this.launchScope.endpointConflict,
      ambientSecretConflict: this.launchScope.ambientSecretConflict,
      ambiguousBilling, targetInstallationId: this.launchScope.installationId,
      targetAccountId: this.launchScope.accountId, accountLabel,
    });

    if (!this.authState.allowedForInference && !this.#keepsTurnWhileAccountUnknown() && this.session === sessionBefore && this.reusableQuery === reusableBefore && reusableBefore !== null) {
      await this.#cancelSuggestionTail("authority_lost");
    }
    this.emit(makeRpcNotification("account/updated", { account: this.authState }));
    return this.authState;
  }

  // A failed or timed-out probe proves nothing about access, so it blocks the next turn, not the running one.
  #keepsTurnWhileAccountUnknown() {
    return Boolean(this.activeTurn) && this.authState?.cliAuth === "unknown";
  }

  async listCommands() {
    this.#requireInitialized();
    if (this.activeTurn?.query && typeof this.activeTurn.query.supportedCommands === "function") {
      const commands = await this.activeTurn.query.supportedCommands();
      const normalized = normalizeCommandsList(commands);
      if (normalized.length > 0) this.cachedCommands = normalized;
    }
    return { commands: this.cachedCommands };
  }

  async startSession(params = {}) {
    this.#requireInitialized();
    const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : null;
    if (!cwd) this.#fail(RPC_ERROR.INVALID_PARAMS, "Session cwd is required");

    let model = null;
    if (params.model !== undefined && params.model !== null && params.model !== "") {
      const checked = validateRequestedModel(params.model);
      if (!checked.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
      model = checked.model;
    }
    const rawMode = params.mode ?? params.permissionMode ?? "approval-required";
    const sdkMode = normalizeRuntimeModeToSdk(rawMode);
    if (!sdkMode) this.#fail(RPC_ERROR.INVALID_PARAMS, `Unsupported permission mode '${rawMode}'`);

    this.#cancelSuggestionTail();
    this.sessionGeneration += 1;
    const sessionId = this.allocateSessionId();
    this.session = this.#createSessionRecord({
      sessionId,
      cwd,
      model,
      effort: typeof params.effort === "string" && params.effort.trim() ? params.effort.trim() : null,
      permissionMode: sdkMode,
      allowDangerouslySkipPermissions: sdkMode === "bypassPermissions",
      allowedTools: params.allowedTools,
      disallowedTools: params.disallowedTools,
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : "",
      persisted: false,
    });
    this.#emitSessionUpdated();
    return {
      threadId: sessionId,
      model: this.session.model,
      effort: this.session.effort,
      mode: normalizeSdkModeToRuntime(this.session.permissionMode),
      commands: this.cachedCommands,
      account: this.authState,
    };
  }

  async resumeSession(params = {}) {
    this.#requireInitialized();
    const threadId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : null;
    if (!threadId) this.#fail(RPC_ERROR.INVALID_PARAMS, "Resume requires exact threadId");
    const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : null;
    if (!cwd) this.#fail(RPC_ERROR.INVALID_PARAMS, "Resume requires session cwd");
    if (params.expectedAccountId && params.expectedAccountId !== this.launchScope.accountId) {
      this.#fail(RPC_ERROR.ACCOUNT_MISMATCH, "Cross-account session resume is forbidden");
    }
    if (params.expectedInstallationId && this.launchScope.installationId && params.expectedInstallationId !== this.launchScope.installationId) {
      this.#fail(RPC_ERROR.ACCOUNT_MISMATCH, "Cross-installation session resume is forbidden");
    }
    if (params.expectedConfigDir && this.launchScope.configDir && path.resolve(params.expectedConfigDir) !== path.resolve(this.launchScope.configDir)) {
      this.#fail(RPC_ERROR.ACCOUNT_MISMATCH, "Cross-profile session resume is forbidden");
    }
    // The daemon re-reads a bound thread after a bookkeeping failure; that must not end its running turn.
    if (this.#runsTurnFor(threadId)) return this.#resumedSessionView();

    if (typeof this.sdk.getSessionMessages !== "function") {
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        "SDK getSessionMessages() is unavailable; cannot prove session exists for resume",
      );
    }
    let existingMessages;
    try {
      existingMessages = await this.sdk.getSessionMessages(threadId, { dir: cwd });
    } catch (error) {
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `Cannot resume unproven Claude session '${threadId}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!Array.isArray(existingMessages) || existingMessages.length === 0) {
      const configDir = this.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
      const ownerScope =
        Array.isArray(existingMessages) &&
        this.launchScope.subscriptionScope === OWNER_SUBSCRIPTION_SCOPE &&
        !this.launchScope.configDirConflict &&
        path.resolve(cwd) === path.resolve(this.launchScope.cwd) &&
        this.authState.billingMode === "subscription" &&
        this.authState.allowedForInference;
      const proof = ownerScope
        ? await proveTranscriptAbsent(configDir.normalize("NFC"), threadId)
        : { absent: false, reason: "outside_owner_scope" };
      if (proof.absent) {
        this.#fail(RPC_ERROR.THREAD_NOT_FOUND, "Exact transcript is absent from the scoped session store", { threadId });
      }
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `No persisted Claude transcript found for session '${threadId}'`,
        { diagnostic: proof.reason },
      );
    }

    let model = null;
    if (params.model !== undefined && params.model !== null && params.model !== "") {
      const checked = validateRequestedModel(params.model);
      if (!checked.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
      model = checked.model;
    }
    const rawMode = params.mode ?? params.permissionMode ?? "approval-required";
    const sdkMode = normalizeRuntimeModeToSdk(rawMode);
    if (!sdkMode) this.#fail(RPC_ERROR.INVALID_PARAMS, `Unsupported permission mode '${rawMode}'`);

    // A turn may have started while the transcript was read.
    if (this.#runsTurnFor(threadId)) return this.#resumedSessionView();
    this.#cancelSuggestionTail();
    this.sessionGeneration += 1;
    this.session = this.#createSessionRecord({
      sessionId: threadId,
      cwd,
      model,
      effort: typeof params.effort === "string" && params.effort.trim() ? params.effort.trim() : null,
      permissionMode: sdkMode,
      allowDangerouslySkipPermissions: sdkMode === "bypassPermissions",
      allowedTools: params.allowedTools,
      disallowedTools: params.disallowedTools,
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : "",
      persisted: true,
      identityPinned: true,
    });
    this.#emitSessionUpdated();
    return this.#resumedSessionView();
  }

  #runsTurnFor(threadId) {
    return Boolean(this.activeTurn && this.session?.sessionId === threadId);
  }

  #resumedSessionView() {
    return {
      threadId: this.session.sessionId,
      model: this.session.model,
      effort: this.session.effort,
      mode: normalizeSdkModeToRuntime(this.session.permissionMode),
      commands: this.cachedCommands,
      account: this.authState,
    };
  }

  async forkSession(params = {}) {
    this.#requireInitialized();
    if (this.activeTurn) {
      this.#fail(RPC_ERROR.BACKPRESSURE, "Cannot fork while a turn is active");
    }
    return executeForkSession({
      sdk: this.sdk,
      launchScope: this.launchScope,
      currentSession: this.session,
      params,
      allocateSessionId: () => this.allocateSessionId(),
      createSessionRecord: (opts) => this.#createSessionRecord(opts),
      cancelSuggestionTail: () => this.#cancelSuggestionTail(),
      nextSessionGeneration: () => { this.sessionGeneration += 1; },
      bindSession: (record) => { this.session = record; },
      fail: (code, message, data) => this.#fail(code, message, data),
    });
  }

  async readHistory(params = {}) {
    this.#requireInitialized();
    const threadId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : null;
    if (!this.session || !threadId) {
      this.#fail(RPC_ERROR.ACCOUNT_MISMATCH, "History read requires the exact bound Claude session");
    }
    const isRoot = threadId === this.session.sessionId;
    const isKnownChild = !isRoot && this.session.knownChildren.has(threadId);
    if (!isRoot && !isKnownChild) {
      this.#fail(RPC_ERROR.ACCOUNT_MISMATCH, "History read requires the exact bound Claude session or a proven child");
    }
    if (isRoot && !this.session.persisted) {
      return { threadId, items: [], nextCursor: null };
    }

    let rawMessages;
    if (isKnownChild) {
      if (typeof this.sdk.getSubagentMessages !== "function") {
        return { threadId, items: [], nextCursor: null };
      }
      rawMessages = await this.sdk.getSubagentMessages(this.session.sessionId, threadId, { dir: this.session.cwd });
    } else {
      if (typeof this.sdk.getSessionMessages !== "function") {
        this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "SDK getSessionMessages() is unavailable");
      }
      rawMessages = await this.sdk.getSessionMessages(threadId, { dir: this.session.cwd });
    }
    if (!Array.isArray(rawMessages)) {
      this.#fail(RPC_ERROR.INTERNAL_ERROR, "SDK history reader returned an invalid transcript");
    }

    const mapped = mapHistoryMessages(rawMessages, {
      isSubagent: isKnownChild,
      secrets: this.secrets,
      expectedSessionId: isRoot ? threadId : null,
    });
    const paged = paginateHistoryItems(mapped, params, HISTORY_PAGE_LIMIT);
    if (!paged.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, paged.reason);
    return { threadId, items: paged.items, nextCursor: paged.nextCursor };
  }

  #buildCanUseTool(turnId, controller) {
    return createCanUseToolHandler({
      turnId,
      controller,
      getSession: () => this.session,
      isClosed: () => this.closed,
      pendingControls: this.pendingControls,
      secrets: this.secrets,
      controlTimeoutMs: this.controlTimeoutMs,
      emit: this.emit,
    });
  }

  #assertTurnScopeAndAuthority(params, auth, fallbackReason) {
    const execCheck = validateExecutablePath(this.executablePath, this.fsPort);
    if (!execCheck.ok) {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, execCheck.reason);
    }
    const check = validateTurnScopeAndAuthority({
      launchScope: this.launchScope,
      sessionScope: this.session?.scope,
      params,
      auth,
      fallbackReason,
    });
    if (!check.ok) {
      if (check.emitAccountUpdate && !this.closed) {
        this.emit(makeRpcNotification("account/updated", { account: auth }));
      }
      this.#fail(RPC_ERROR.ENTITLEMENT_BLOCKED, check.message, check.data);
    }
  }

  async startTurn(params = {}) {
    this.#requireInitialized();
    if (!this.session) {
      this.#fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
    }
    if (this.activeTurn) {
      this.#fail(RPC_ERROR.BACKPRESSURE, "A turn is already active for this session");
    }
    const auth = this.authState || (await this.readAccount());
    this.#assertTurnScopeAndAuthority(
      params,
      auth,
      "Inference blocked until billing and entitlement authority are verified",
    );

    const promptText = typeof params.prompt === "string" ? params.prompt : "";
    const attachments = Array.isArray(params.attachments) ? params.attachments : [];
    const sanitizedAttachments = sanitizeUserAttachmentsForHistory(attachments);

    const override = resolveNextSettings(this.session, {
      model: params.model,
      effort: typeof params.effort === "string" && params.effort.trim() ? params.effort : undefined,
      mode: params.mode ?? params.permissionMode,
    });
    if (!override.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, override.reason);
    this.session.model = override.nextModel;
    this.session.effort = override.nextEffort;
    this.session.permissionMode = override.nextSdkMode;
    this.session.allowDangerouslySkipPermissions = override.nextSdkMode === "bypassPermissions";

    const turnId = typeof params.turnId === "string" && params.turnId.trim()
      ? params.turnId.trim()
      : `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const sendId = typeof params.sendId === "string" ? params.sendId : "";
    const userMessageUuid = this.allocateSessionId();
    const turnController = new AbortController();
    const userMessage = buildTurnUserMessage(promptText, attachments, {
      sessionId: this.session.sessionId,
      uuid: userMessageUuid,
      fsPort: this.fsPort,
    });
    const scopedEnv = buildScopedSdkEnv(this.env, {
      ...this.launchScope,
      effectiveBillingMethod: auth.billingMode,
      preserveTabIdentity: true,
    });
    const isDeferredForkTurn = Boolean(this.session.forkedFrom && !this.session.forkConsumed);
    const forkSourceId = isDeferredForkTurn ? this.session.forkedFrom : null;
    const resumedHistory = Boolean(this.session.persisted);
    const isDirectLocalOwner = params.hostTurnOrigin === DIRECT_LOCAL_OWNER_ORIGIN;
    const requestedPromptSuggestions = params.promptSuggestions === true && isDirectLocalOwner;
    const promptSuggestionsEnabled = requestedPromptSuggestions
      && !sdkPromptSuggestionsOptedOut(scopedEnv, { cwd: this.session.cwd, fsPort: this.fsPort });
    const queryEnv = applySdkPromptSuggestionsEnv(scopedEnv, promptSuggestionsEnabled);
    const retainLiveQuery = isOwnerOrigin(params.hostTurnOrigin);
    const suggestionDiagnosticsEnabled = params.hostSuggestionDiagnostics === true;
    const fingerprint = buildQueryCompatibilityFingerprint({
      session: this.session,
      promptSuggestionsEnabled,
      executablePath: this.executablePath,
      auth,
      launchScope: this.launchScope,
      scopedEnv: queryEnv,
    });

    const reuseCheck = !retainLiveQuery
      ? { ok: false, reason: "disabled" }
      : isDeferredForkTurn
        ? { ok: false, reason: "deferred_fork" }
        : !this.reusableQuery
          ? { ok: false, reason: "no_query" }
          : this.reusableQuery.checkReuse(fingerprint);
    let reusable = null;
    let queryReused = false;
    if (reuseCheck.ok) {
      reusable = this.reusableQuery;
      queryReused = true;
    } else {
      await this.#cancelSuggestionTail();
      const sessionBindingOptions = {};
      if (isDeferredForkTurn) {
        sessionBindingOptions.resume = forkSourceId;
        sessionBindingOptions.forkSession = true;
        this.session.forkConsumed = true;
        this.session.forkedFrom = null;
      } else if (this.session.persisted) {
        sessionBindingOptions.resume = this.session.sessionId;
      } else {
        sessionBindingOptions.sessionId = this.session.sessionId;
      }
      const queryController = new AbortController();
      const channel = createTurnPromptChannel({ signal: queryController.signal });
      const stderrTail = createStderrTail();
      const queryOptions = buildTurnQueryOptions({
        onStderr: stderrTail.push,
        session: this.session,
        sessionBindingOptions,
        promptSuggestionsEnabled,
        executablePath: this.executablePath,
        scopedEnv: queryEnv,
        abortController: queryController,
        canUseTool: (toolName, input, opts) => (
          reusable?.activeToolHandler
            ? reusable.activeToolHandler(toolName, input, opts)
            : Promise.resolve({ behavior: "deny", message: "No active turn for tool approval" })
        ),
      });
      let queryHandle;
      try {
        queryHandle = this.sdk.query({ prompt: channel.prompt, options: queryOptions });
      } catch (error) {
        channel.close();
        emitSuggestionDiagnostic(this.emit, requestedPromptSuggestions, {
          stage: "sdk_tail",
          threadId: this.session.sessionId,
          turnId,
          outcome: "error",
          stageAtEnd: "drain_ended",
        });
        const message = redactText(error instanceof Error ? error.message : String(error), this.secrets);
        this.#fail(RPC_ERROR.INTERNAL_ERROR, message || "Claude SDK query failed to start");
      }
      const handleGeneration = ++this.sessionGeneration;
      this.liveHandleMeta.set(queryHandle, { generation: handleGeneration, directLocalOwner: isDirectLocalOwner, sessionRef: this.session });
      syncBackgroundHandleGeneration(this.session, handleGeneration, this.emit, this.session.sessionId);
      const ownerSession = this.session;
      reusable = createReusableQuerySession({
        queryHandle, channel, queryController, fingerprint,
        optionPassed: queryOptions.promptSuggestions === true,
        emit: this.emit, getSecrets: () => this.secrets,
        isCurrentSession: (ref) => this.session === ref, isClosed: () => this.closed,
        handleGeneration,
        onIdleTaskMessage: (msg, idleThreadId, idleGen) => routeIdleSdkTaskMessage(this.#streamContext(null, idleGen), ownerSession, idleThreadId, msg, idleGen),
        onCliTurn: () => this.#startCliTurn(reusable),
        suggestionTimeoutMs: this.suggestionTailTimeoutMs, idleTtlMs: this.idleQueryTtlMs,
        onDead: () => {
          invalidateSessionBackgroundTasks(ownerSession, this.emit, ownerSession?.sessionId, "process_exited");
          if (this.reusableQuery === reusable) { this.reusableQuery = null; this.sessionGeneration += 1; }
        },
      });
      reusable.stderrTail = stderrTail;
      if (retainLiveQuery) this.reusableQuery = reusable;
    }

    const outcome = await this.#runTurn(turnId, reusable, {
      userMessage, expectedUserUuid: userMessageUuid, sendId, userText: promptText,
      attachments: sanitizedAttachments, controller: turnController,
      retainLiveQuery, promptSuggestionsEnabled,
      requestedPromptSuggestions,
      suggestionDiagnosticsEnabled, resumedHistory, queryReused,
      reuseReject: reuseCheck.reason, isDeferredForkTurn, forkSourceId,
    });

    if (!outcome.userAccepted) {
      this.#fail(
        RPC_ERROR.INTERNAL_ERROR,
        outcome.error || "Claude SDK did not confirm user message delivery",
      );
    }

    return {
      threadId: this.session.sessionId,
      turnId,
      sendId,
      status: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
  }

  async steerTurn(params = {}) {
    this.#requireInitialized();
    const decline = (message) => this.#fail(RPC_ERROR.BACKPRESSURE, message);
    if (this.#keepsTurnWhileAccountUnknown()) decline("Account access is being verified");
    this.#assertTurnScopeAndAuthority(params, this.authState, "Mid-turn input requires verified account authority");
    const session = this.session;
    return steerRunningTurn({
      params,
      session,
      getTurn: () => (!this.closed && this.session === session ? this.activeTurn : null),
      buildMessage: (text, attachments, uuid) => buildTurnUserMessage(text, attachments, {
        sessionId: session.sessionId, uuid, fsPort: this.fsPort,
      }),
      describeAttachments: sanitizeUserAttachmentsForHistory,
      decline,
    });
  }

  /** Not read is claimed only when the CLI cancelled the message and its transcript never recorded it. */
  async #reportWithdrawn(active, receipt) {
    try {
      const answer = await Promise.race([receipt, active.midTurn.abandoned]);
      const cancelled = Array.isArray(answer?.cancelled) ? answer.cancelled : [];
      if (active.midTurn.noteCancelled(cancelled)) active.endHeldTurn?.();
      if (!(await active.midTurn.accounted())) return;
      const unread = active.midTurn.cancelledUnread(cancelled);
      if (unread.length === 0) return;
      const { sessionId, cwd } = this.session;
      const messages = await this.sdk.getSessionMessages(sessionId, { dir: cwd });
      if (!Array.isArray(messages) || messages.length === 0 || this.closed) return;
      const recorded = new Set(messages.map((entry) => entry?.uuid));
      for (const { uuid, sendId } of unread) {
        if (recorded.has(uuid)) continue;
        this.emit(makeRpcNotification("user/withdrawn", { threadId: sessionId, turnId: active.turnId, sendId }));
      }
    } catch {
      // Without this proof the message stays unconfirmed.
    }
  }

  #runTurn(turnId, reusable, options) {
    reusable.activeToolHandler = this.#buildCanUseTool(turnId, options.controller);
    reusable.midTurnCapability ??= createMidTurnCapability();
    const turn = {
      turnId, controller: options.controller, query: reusable.queryHandle,
      midTurn: createMidTurnInput({ capability: reusable.midTurnCapability }),
      push: (message) => reusable.channel.push(message),
      releasePrompt: () => { void reusable.close("cancelled"); },
    };
    this.activeTurn = turn;
    turn.settled = this.#drainTurn(turnId, reusable, options);
    return turn.settled;
  }

  // Claude answers finished background work by itself; that answer is a turn with no user message.
  #startCliTurn(reusable) {
    if (this.closed || this.activeTurn || this.reusableQuery !== reusable) return;
    void this.#runTurn(`cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, reusable, {
      cliStarted: true, controller: new AbortController(), retainLiveQuery: true,
    });
  }

  #streamContext(onObservedRuntimeState = null, handleGeneration = 0) {
    return {
      emit: this.emit, session: this.session, secrets: this.secrets,
      handleGeneration,
      setCommands: (cmds) => { this.cachedCommands = cmds; },
      onSessionUpdated: () => this.#emitSessionUpdated(),
      ...(onObservedRuntimeState ? { onObservedRuntimeState } : {}),
    };
  }

  async #verifyTranscriptUserAppend(expectedUuid) {
    if (!this.session || !expectedUuid || typeof this.sdk?.getSessionMessages !== "function") {
      return false;
    }
    try {
      const messages = await this.sdk.getSessionMessages(this.session.sessionId, { dir: this.session.cwd });
      return Array.isArray(messages) && messages.some(
        (entry) => entry && typeof entry === "object" && entry.type === "user" && entry.uuid === expectedUuid,
      );
    } catch {
      return false;
    }
  }

  #cancelSuggestionTail(reason = "cancelled") {
    const prev = this.reusableQuery;
    this.reusableQuery = null;
    if (!prev) return Promise.resolve();
    this.sessionGeneration += 1;
    return prev.close(reason);
  }

  async #drainTurn(turnId, reusable, {
    userMessage = null, expectedUserUuid = null, sendId = "", userText = "", attachments = [], controller,
    cliStarted = false, retainLiveQuery = false, promptSuggestionsEnabled = false, requestedPromptSuggestions = false,
    suggestionDiagnosticsEnabled = false, resumedHistory = false, queryReused = false,
    reuseReject = "none", isDeferredForkTurn = false, forkSourceId = null,
  }) {
    let emittedTurnStarted = false;
    let streamEndOutcome = null;
    let keepAlive = false;
    let armSuggestion = null;
    const turn = this.activeTurn;
    const { midTurn } = turn;
    const streamState = createTurnStreamState({ expectedUserUuid, sendId, userText, attachments, midTurn, cliStarted });
    const handleGeneration = this.liveHandleMeta.get(reusable.queryHandle)?.generation || 0;
    const ctx = this.#streamContext((obs) => reusable.noteObservedState(obs), handleGeneration);
    const reportUnavailableSuggestion = (outcome) => {
      if (!requestedPromptSuggestions) return;
      emitSuggestionDiagnostic(this.emit, true, {
        stage: "sdk_tail",
        threadId: this.session?.sessionId || "",
        turnId,
        outcome,
        mismatchCount: 0,
        stageAtEnd: "drain_ended",
        idleSysState: 0,
        idleOther: 0,
        lastIdleKind: "none",
        preResultSuggestions: streamState.preResultSuggestionCount,
        initAck: reusable.getInitAck(),
      });
    };

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const settle = (err) => {
          if (settled) return;
          settled = true;
          midTurn.close();
          reusable.detachCurrentTurn(streamState.preResultSuggestionCount);
          if (err) reject(err);
          else resolve();
        };
        const endNativeTurn = () => {
          midTurn.close();
          if (retainLiveQuery) settle();
          else reusable.channel.close();
        };
        turn.endHeldTurn = () => {
          if (settled) return;
          streamState.sawResult = true;
          endNativeTurn();
        };
        const querySends = reusable.beginTurn({
          sendsPrompt: !cliStarted,
          onMessage: (msg) => {
            streamState.interrupted = controller.signal.aborted;
            if (this.closed) {
              settle();
              return;
            }
            const guard = validateAndBindRootSession(this.session, msg, {
              allowFreshInitBind: !isDeferredForkTurn,
              allowDeferredForkBind: isDeferredForkTurn,
              forkSourceId, expectedUserUuid,
              onSessionUpdated: () => this.#emitSessionUpdated(),
            });
            if (!guard.accepted) return;
            const threadId = guard.threadId;
            if (threadId) reusable.updateSessionId(threadId);
            if (!emittedTurnStarted && threadId) {
              emittedTurnStarted = true;
              this.emit(makeRpcNotification("turn/started", { threadId, turnId }));
            }
            processTurnMessage(ctx, threadId, turnId, msg, streamState);
            if (streamState.sawResult) endNativeTurn();
          },
          onEnded: (error) => {
            streamEndOutcome = error ? "error" : "not_started_eof";
            midTurn.abandon();
            settle(error || null);
          },
        });
        emitSuggestionDiagnostic(this.emit, suggestionDiagnosticsEnabled, {
          stage: "sdk_query",
          requested: requestedPromptSuggestions,
          optionPassed: reusable.promptSuggestionsPassed(),
          resumedHistory, queryReused, reuseReject, querySends,
          initAck: reusable.getInitAck(),
        });
        if (userMessage && !reusable.channel.push(userMessage)) {
          settle(new Error("Claude SDK prompt channel closed before user message delivery"));
        }
      });

      if (!cliStarted && !streamState.sawUserAccepted && (streamState.sawResult || streamState.sawSubstantiveOutput)) {
        const verifiedOnDisk = await this.#verifyTranscriptUserAppend(expectedUserUuid);
        if (verifiedOnDisk && this.session) {
          streamState.sawUserAccepted = true;
          this.session.persisted = true;
          this.session.identityPinned = true;
          this.emit(makeRpcNotification("user/delivered", {
            threadId: this.session.sessionId,
            turnId,
            sendId: sendId || null,
            itemId: expectedUserUuid,
            userText,
            attachments,
          }));
        }
      }

      await turn.withdrawal;

      const hostCloseReason = reusable.getHostCloseReason();
      const { status, error: outcomeError } = resolveTurnOutcome(
        streamState,
        Boolean(this.activeTurn?.controller.signal.aborted),
        hostCloseReason,
      );
      const cliEnded = status === "failed" && !streamState.sawResult && !hostCloseReason;
      const error = cliEnded
        ? reusable.stderrTail.describe(outcomeError, this.secrets)
        : outcomeError ?? turn.stopNote ?? null;
      if (status === "interrupted" && !this.closed) {
        settleStoppedTasks(this.session, this.emit, this.session?.sessionId, turnId);
      }

      if (!this.closed && emittedTurnStarted) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId: this.session?.sessionId || "",
          turnId,
          status,
          ...(error ? { error } : {}),
        }));
      }
      const completedOwnerTurn = retainLiveQuery && !this.closed
        && status === "completed"
        && (streamState.sawUserAccepted || cliStarted)
        && Boolean(this.session?.sessionId)
        && !controller?.signal?.aborted;
      // A turn the CLI itself stopped leaves its background commands running in the same process.
      const stoppedInPlace = retainLiveQuery && !this.closed && status === "interrupted" && streamState.sawResult;
      keepAlive = (completedOwnerTurn || stoppedInPlace) && !streamEndOutcome && !reusable.isDead();
      if (completedOwnerTurn && promptSuggestionsEnabled) {
        armSuggestion = { threadId: this.session.sessionId, turnId, diagnosticsEnabled: suggestionDiagnosticsEnabled };
      } else {
        const unavailable = controller.signal.aborted || this.closed
          ? "cancelled"
          : streamEndOutcome || "not_started_status";
        reportUnavailableSuggestion(promptSuggestionsEnabled ? unavailable : "disabled_provider");
      }
      return { status, error, userAccepted: streamState.sawUserAccepted };
    } catch (error) {
      const status = controller.signal.aborted ? "interrupted" : "failed";
      const reported = redactText(error instanceof Error ? error.message : String(error), this.secrets);
      const message = status === "failed" ? reusable.stderrTail.describe(reported, this.secrets) : reported;
      if (!this.closed && emittedTurnStarted) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId: this.session?.sessionId || "",
          turnId,
          status,
          error: message,
        }));
      }
      reportUnavailableSuggestion(status === "interrupted" ? "cancelled" : "error");
      return { status, error: message, userAccepted: streamState.sawUserAccepted };
    } finally {
      this.#cancelPendingControls("Turn ended before decision");
      if (this.activeTurn?.turnId === turnId) {
        this.activeTurn = null;
      }
      if (!keepAlive && this.reusableQuery === reusable) {
        this.reusableQuery = null;
      }
      const keepReusable = keepAlive && this.reusableQuery === reusable;
      if (!keepReusable) {
        this.sessionGeneration += 1;
      }
      void reusable.finishTurn({ keepAlive: keepReusable, armSuggestion });
      if (keepReusable) {
        const session = this.session;
        void this.refreshPlanUsage({
          queryHandle: reusable.queryHandle,
          applies: this.authState?.billingMode === "subscription",
          currentThreadId: () => (!this.closed && this.session === session ? session?.sessionId : null),
        });
      }
    }
  }

  async interruptTurn() {
    this.#requireInitialized();
    this.#cancelPendingControls("Turn interrupted by owner");
    const active = this.activeTurn;
    if (!active) {
      if (!hasLiveBackgroundTasks(this.session)) this.#cancelSuggestionTail();
      return { interrupted: false };
    }
    active.stopping ??= this.#stopTurn(active);
    await active.stopping;
    return { interrupted: true, turnId: active.turnId };
  }

  async #stopTurn(active) {
    active.midTurn.close();
    active.controller.abort();
    // The query outlives Stop, and a plain interrupt would let it run a still unread message.
    const cancelQueued = active.midTurn.hasUnread();
    const receipt = Promise.resolve().then(() => active.query?.interrupt?.({ cancelQueued }));
    if (cancelQueued) active.withdrawal = this.#reportWithdrawn(active, receipt);
    const interrupted = receipt.then(() => active.settled);
    try {
      await withTimeout(interrupted, this.interruptSettleTimeoutMs, "Claude interrupt");
    } catch {
      if (this.activeTurn !== active || this.closed) return;
      const ended = settleStoppedTasks(this.session, this.emit, this.session?.sessionId, active.turnId, { includeBackground: true });
      active.stopNote = "Claude did not stop in time, so Domios closed its session."
        + (ended > 0 ? ` ${ended} background ${ended === 1 ? "task" : "tasks"} ended too.` : "");
      active.midTurn.abandon();
      this.#cancelSuggestionTail();
      active.releasePrompt();
    }
  }

  async setModel(params = {}) {
    this.#requireInitialized();
    const checked = validateRequestedModel(params.model);
    if (!checked.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
    const queryChanged = !this.session || isQuerySettingChange(this.session, this.reusableQuery, {
      nextModel: checked.model,
      nextEffort: this.session.effort,
      nextSdkMode: this.session.permissionMode,
    });
    if (queryChanged && this.activeTurn?.query && typeof this.activeTurn.query.setModel === "function") {
      await this.activeTurn.query.setModel(checked.model);
    }
    if (this.session) {
      if (queryChanged) {
        if (this.activeTurn) this.reusableQuery = null;
        else this.#cancelSuggestionTail();
      }
      this.session.model = checked.model;
      this.#emitSessionUpdated();
    }
    return { model: checked.model };
  }

  async setSettings(params = {}) {
    this.#requireInitialized();
    if (!this.session) this.#fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
    const resolved = resolveNextSettings(this.session, params);
    if (!resolved.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, resolved.reason);
    const { nextModel, nextEffort, nextSdkMode } = resolved;
    const queryChanged = isQuerySettingChange(this.session, this.reusableQuery, resolved);

    if (queryChanged && nextModel && nextModel !== this.session.model && this.activeTurn?.query?.setModel) {
      try { await this.activeTurn.query.setModel(nextModel); }
      catch (error) { this.#fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error)); }
    }
    if (queryChanged && nextSdkMode !== this.session.permissionMode && this.activeTurn?.query?.setPermissionMode) {
      try { await this.activeTurn.query.setPermissionMode(nextSdkMode); }
      catch (error) { this.#fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error)); }
    }
    if (queryChanged) {
      if (this.activeTurn) this.reusableQuery = null;
      else this.#cancelSuggestionTail();
    }
    this.session.model = nextModel;
    this.session.effort = nextEffort;
    this.session.permissionMode = nextSdkMode;
    this.session.allowDangerouslySkipPermissions = nextSdkMode === "bypassPermissions";
    this.#emitSessionUpdated();
    return {
      model: this.session.model,
      effort: this.session.effort,
      mode: normalizeSdkModeToRuntime(this.session.permissionMode),
      commands: this.cachedCommands,
    };
  }

  async compactSession(params = {}) {
    this.#requireInitialized();
    if (!this.session) {
      this.#fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
    }
    if (this.activeTurn) {
      this.#fail(RPC_ERROR.BACKPRESSURE, "Compaction requires an idle session");
    }
    if (!this.session.persisted) {
      this.#fail(RPC_ERROR.INVALID_PARAMS, "Cannot compact a session before its first turn");
    }
    const auth = this.authState || (await this.readAccount());
    this.#assertTurnScopeAndAuthority(
      { ...params, hostTurnOrigin: params.hostControlOrigin ?? params.hostTurnOrigin },
      auth,
      "Compaction requires verified account authority",
    );
    this.#cancelSuggestionTail();

    const controller = new AbortController();
    const scopedEnv = buildScopedSdkEnv(this.env, {
      ...this.launchScope,
      effectiveBillingMethod: auth.billingMode,
      preserveTabIdentity: true,
    });
    const compactTurnId = `compact-${Date.now().toString(36)}`;
    const compactQuery = this.sdk.query({
      prompt: "/compact",
      // The turn's own options: other tools, mode or effort miss the prompt cache and re-read it all.
      options: buildTurnQueryOptions({
        session: this.session,
        sessionBindingOptions: { resume: this.session.sessionId },
        promptSuggestionsEnabled: false,
        executablePath: this.executablePath,
        scopedEnv,
        abortController: controller,
        canUseTool: async () => ({ behavior: "deny", message: "Compaction runs no tools" }),
      }),
    });

    const expectedSessionId = this.session.sessionId;
    let sawBoundary = false;
    let sawOwnResult = false;
    try {
      for await (const msg of compactQuery) {
        if (this.closed) break;
        const msgSessionId = extractMsgSessionId(msg);
        if (msgSessionId !== expectedSessionId) continue;
        if (msg?.type === "system" && msg.subtype === "compact_boundary") {
          sawBoundary = true;
          handleSystemMessage(this.#streamContext(), expectedSessionId, compactTurnId, msg);
        } else if (msg?.type === "result" && msg.is_error !== true && (!msg.subtype || msg.subtype === "success")) {
          sawOwnResult = true;
        }
      }
      if (!sawBoundary && !sawOwnResult) {
        this.#fail(RPC_ERROR.INTERNAL_ERROR, "Compaction ended without own-session confirmation");
      }
      if (!sawBoundary && !this.closed) {
        this.emit(makeRpcNotification("compaction/completed", {
          threadId: expectedSessionId,
          itemId: `${compactTurnId}:compact`,
        }));
      }
      return { ok: true, compacted: true };
    } finally {
      if (typeof compactQuery?.close === "function") {
        try {
          await compactQuery.close();
        } catch {
          // Ignore teardown close error.
        }
      }
    }
  }

  #getOwnedLiveHandle(requireDirectOwner = false) {
    if (this.closed || !this.session) return null;
    const queryHandle = this.activeTurn?.query || (this.reusableQuery && !this.reusableQuery.isDead() ? this.reusableQuery.queryHandle : null);
    if (!queryHandle) return null;
    const meta = this.liveHandleMeta.get(queryHandle);
    if (!meta || meta.sessionRef !== this.session || (requireDirectOwner && meta.directLocalOwner !== true)) return null;
    return { queryHandle, generation: meta.generation, directLocalOwner: meta.directLocalOwner === true, sessionRef: meta.sessionRef };
  }

  #onControlAuthorityLoss(anchor) {
    if (this.closed || this.session !== anchor?.sessionRef || this.#keepsTurnWhileAccountUnknown()) return;
    const cur = this.reusableQuery;
    if (cur && (!anchor.queryHandle || cur.queryHandle === anchor.queryHandle)) {
      return this.#cancelSuggestionTail("authority_lost");
    }
  }

  #onControlDeadReusable(deadHandle) {
    if (this.reusableQuery?.queryHandle === deadHandle) {
      this.reusableQuery = null;
      this.sessionGeneration += 1;
    }
  }

  #handleBackgroundControl(kind, params = {}) {
    const fn = kind === "stop" ? executeLiveStopTask : executeLiveTaskOutput;
    return fn({
      params,
      getState: () => ({
        closed: this.closed, initialized: this.initialized, session: this.session,
        liveHandle: this.#getOwnedLiveHandle(false), reusableQuery: this.reusableQuery,
        generation: this.sessionGeneration, secrets: this.secrets,
      }),
      assertAuthority: async (authParams) => {
        const auth = this.authState || (await this.readAccount());
        this.#assertTurnScopeAndAuthority(authParams, auth, "Background task controls require verified session authority");
      },
      onAuthorityLoss: (anchor) => this.#onControlAuthorityLoss(anchor),
      onDeadReusable: (deadHandle) => this.#onControlDeadReusable(deadHandle),
      emit: this.emit, withTimeout, timeoutMs: CONTROL_PROBE_TIMEOUT_MS,
      fail: (code, message, data) => this.#fail(code, message, data),
    });
  }

  #handleMcpControl(action, params = {}) {
    return executeLiveMcpControl({
      action, params,
      getState: () => ({
        closed: this.closed, initialized: this.initialized, session: this.session,
        liveHandle: this.#getOwnedLiveHandle(true), reusableQuery: this.reusableQuery,
        generation: this.sessionGeneration, secrets: this.secrets,
      }),
      assertAuthority: async (authParams) => {
        const auth = this.authState || (await this.readAccount());
        this.#assertTurnScopeAndAuthority(authParams, auth, "MCP controls require verified session authority");
      },
      onAuthorityLoss: (anchor) => this.#onControlAuthorityLoss(anchor),
      onDeadReusable: (deadHandle) => this.#onControlDeadReusable(deadHandle),
      withTimeout, timeoutMs: CONTROL_PROBE_TIMEOUT_MS,
      fail: (code, message, data) => this.#fail(code, message, data),
    });
  }

  async close() {
    if (this.closed) return { closed: true };
    this.closed = true;
    this.sessionGeneration += 1;
    await this.#cancelSuggestionTail();
    this.#cancelPendingControls("Session closed");
    if (this.activeTurn) {
      this.activeTurn.controller.abort();
      if (typeof this.activeTurn.query?.interrupt === "function") {
        try { await this.activeTurn.query.interrupt({ cancelQueued: true }); } catch {}
      }
      if (typeof this.activeTurn.query?.close === "function") {
        try { await this.activeTurn.query.close(); } catch {}
      }
      this.activeTurn = null;
    }
    return { closed: true };
  }
}

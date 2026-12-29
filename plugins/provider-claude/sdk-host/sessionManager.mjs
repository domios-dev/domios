import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DIRECT_LOCAL_OWNER_ORIGIN,
  LIMITED_PEER_ORIGIN,
  isOwnerOrigin,
  MIN_NODE_VERSION,
  PINNED_SDK_PACKAGE,
  PINNED_SDK_VERSION,
  applySdkArtifactEnv,
  applySdkPromptSuggestionsEnv,
  buildScopedSdkEnv,
  classifyAccountProbe,
  evaluateAuthAndEntitlement,
  normalizeBillingMethod,
  normalizeSubscriptionScope,
  sdkPromptSuggestionsOptedOut,
  validateExecutablePath,
  validateScopedConfigDir,
  validateTurnScopeAndAuthority,
} from "./environment.mjs";
import { accountIdentityFields, adoptSharedCheck, resolveAccountChoice, sharedCheckFields, sharedCheckFromEnv } from "./accountChoice.mjs";
import { defaultSdkLoader } from "./runtimeResolution.mjs";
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
  sanitizeUserAttachmentsForHistory,
} from "./messages.mjs";
import {
  buildQueryCompatibilityFingerprint,
  buildTurnQueryOptions,
  createCanUseToolHandler,
  liveAnswerHandlers,
  executeLiveMcpControl,
  normalizeRuntimeModeToSdk,
  normalizeSdkModeToRuntime,
  probeQueryAccountAndCommands,
  validateRequestedModel,
} from "./controls.mjs";
import {
  executeLiveStopTask,
  executeLiveTaskOutput,
  hasLiveBackgroundTasks,
  invalidateSessionBackgroundTasks,
  settleStoppedTasks,
  syncBackgroundHandleGeneration,
} from "./backgroundTasks.mjs";
import { readLiveModels } from "./liveModels.mjs";
import {
  createSessionRecord,
  createTurnStreamState,
  flushHeldErrorItems,
  handleIdleMessage,
  normalizeCommandsList,
  processTurnMessage,
  resolveTurnOutcome,
  applyContextUsageSnapshot,
  validateAndBindRootSession,
} from "./stream.mjs";
import { createElicitationHandler } from "./elicitation.mjs";
import { executeForkSession } from "./forkCursor.mjs";
import { createMidTurnCapability, createMidTurnInput, steerRunningTurn } from "./midTurnInput.mjs";
import { adoptMode } from "./planMode.mjs";
import { createPlanUsageReader } from "./planUsage.mjs";
import {
  StaleHistoryCursor,
  holdsUserMessage,
  markTranscript,
  readHistoryPage,
} from "./transcriptWindow.mjs";
import { createNoticeLedger } from "./claudeNotices.mjs";
import { awaitCompactionBeforeTurn, startSessionCompaction } from "./compaction.mjs";
import { announceLostBackgroundWork, leaveFullAccess, reuseWithSettings, SETTINGS_TIMEOUT_MS } from "./liveSettings.mjs";
import { changeModel, changeSettings, commitSettings, requestedSettings, sessionWith, shownSettings } from "./sessionSettings.mjs";
import { loadPinnedSdk, requireRecordedSession } from "./sessionStartup.mjs";
import { cancelStartingTurn, createOwnPrompt, createStartingTurns, interruptSessionTurn, stopStartedInput } from "./stopTurn.mjs";
import { emitSuggestionDiagnostic } from "./promptSuggestions.mjs";
import {
  DEFAULT_IDLE_QUERY_TTL_MS,
  DEFAULT_SUGGESTION_TAIL_TIMEOUT_MS,
  createReusableQuerySession,
  emptyPromptStream,
  withTimeout,
} from "./reusableQuery.mjs";

const CONTROL_PROBE_TIMEOUT_MS = 15_000;
const INTERRUPT_SETTLE_TIMEOUT_MS = 5_000;
const UNATTENDED_CONTROL_REQUEST_TIMEOUT_MS = 120_000;
const HISTORY_PAGE_LIMIT = 200;

export class ClaudeSdkSessionManager {
  constructor({
    env = process.env,
    nodeVersion = process.version,
    fsPort = fs,
    sdkLoader = null,
    allocateSessionId = () => crypto.randomUUID(),
    emit = () => {},
    controlTimeoutMs = UNATTENDED_CONTROL_REQUEST_TIMEOUT_MS,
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
    this.liveModels = null;
    this.session = null;
    this.activeTurn = null;
    this.startingTurns = createStartingTurns();
    this.pendingControls = new Map();
    this.unattended = false;
    this.closed = false;
    this.compaction = null;
    this.reusableQuery = null;
    this.sessionGeneration = 0;
    this.settingsTimeoutMs = SETTINGS_TIMEOUT_MS;
    this.settingsQueue = Promise.resolve();
    this.liveHandleMeta = new WeakMap();
    this.noticeLedger = createNoticeLedger({ env: this.env, fsPort: this.fsPort });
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

  #emitSessionUpdated(extra = {}) {
    if (!this.session || this.closed) return;
    const { mode, ...settings } = shownSettings(this.session);
    const planReturnMode = mode === "plan" && normalizeSdkModeToRuntime(this.session.modeBeforePlan);
    this.emit(makeRpcNotification("session/updated", {
      ...(planReturnMode ? { planReturnMode } : {}),
      sessionId: this.session.sessionId, ...settings,
      ...(mode ? { mode } : {}), permissionMode: this.session.permissionMode,
      ...(this.cachedCommands.length > 0 ? { commands: this.cachedCommands } : {}),
      ...(this.liveModels ? { models: this.liveModels } : {}),
      ...(extra?.chosenModel ? { chosenModel: true } : {}),
      ...(extra?.chosenEffort ? { chosenEffort: true } : {}),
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

  /** Ends every open question, except those of background work when only the answer ends. */
  #cancelPendingControls(reason, ends = (pending) => !pending.stillWorks?.()) {
    for (const [requestId, pending] of [...this.pendingControls]) {
      if (!ends(pending)) continue;
      this.pendingControls.delete(requestId);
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
      // In order too: a check must not change the account between a turn's own check and its start.
      case "account/read": return this.#inOrder(() => this.readAccount({ sharedCheck: params.sharedCheck }));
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
    const { sdk, sdkVersion, expectedPackage, executablePath } = await loadPinnedSdk({
      env: this.env, nodeVersion: this.nodeVersion, fsPort: this.fsPort, sdkLoader: this.sdkLoader,
      fail: (reason) => this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, reason),
    });

    const accountId = this.env.DOMIOS_RUNTIME_ACCOUNT_ID || "default";
    const installationId = this.env.DOMIOS_RUNTIME_INSTALLATION_ID || null;
    const launchProfile = this.env.DOMIOS_RUNTIME_LAUNCH_PROFILE || null;
    const isolatedAccount = accountId !== "default";
    const configDirCheck = validateScopedConfigDir(this.env.CLAUDE_CONFIG_DIR || null, isolatedAccount);
    const endpoint = this.env.ANTHROPIC_BASE_URL || null;
    const selectedBillingMethod = normalizeBillingMethod(this.env.DOMIOS_RUNTIME_BILLING_METHOD);
    const subscriptionScope = normalizeSubscriptionScope(this.env.DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE);

    const scope = { installationId, accountId, launchProfile, endpoint, isolatedAccount, allowInheritedApiKey: false,
      configDir: configDirCheck.ok ? configDirCheck.configDir : null, configDirConflict: configDirCheck.ok ? null : configDirCheck.reason,
      cwd: typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : process.cwd(),
      selectedBillingMethod, billingBinding: this.env.DOMIOS_RUNTIME_BILLING_BINDING || null, subscriptionScope, useSubscription: false };
    this.sdk = sdk; this.sdkVersion = sdkVersion; this.executablePath = executablePath; this.launchScope = scope;
    this.ownerChat = this.env.DOMIOS_RUNTIME_OWNER_CHAT === "1";
    this.initialized = true;

    const account = await this.readAccount({ sharedCheck: sharedCheckFromEnv(this.env) });
    return {
      agentName: "Claude Code", binaryVersion: this.sdkVersion, sdkPackage: expectedPackage,
      sdkVersion: this.sdkVersion, nodeVersion: this.nodeVersion, midTurnInput: true,
      sessionCapabilities: { compact: true, compactCommand: "compact", fork: true, assistantCursorFork: true, list: true, close: true },
      account,
    };
  }

  async #probeQueryAccountAndCommands(useSubscription = this.launchScope.useSubscription, signal, isCurrent = () => true) {
    const activeQuery = this.activeTurn?.query || null;
    return probeQueryAccountAndCommands({
      sdk: this.sdk,
      activeQuery,
      cwd: this.session?.cwd || this.launchScope.cwd,
      executablePath: this.executablePath,
      scopedEnv: buildScopedSdkEnv(this.env, { ...this.launchScope, useSubscription }),
      timeoutMs: CONTROL_PROBE_TIMEOUT_MS,
      withTimeout,
      signal,
      normalizeCommandsList,
      emptyPromptStream,
      hasCachedCommands: () => this.cachedCommands.length > 0,
      setCommands: (cmds) => { if (isCurrent()) this.cachedCommands = cmds; },
      setModels: (raw) => {
        if (!isCurrent()) return;
        const models = readLiveModels(raw);
        if (models) { this.liveModels = models; this.#emitSessionUpdated(); }
      },
    });
  }

  async readAccount({ sharedCheck = null, signal } = {}) {
    this.#requireInitialized();
    const sessionBefore = this.session;
    const bindingBefore = sessionBefore?.sessionId;
    const reusableBefore = this.reusableQuery;
    const isCurrent = () => !this.closed && !signal?.aborted
      && this.session === sessionBefore && this.session?.sessionId === bindingBefore;
    const requireCurrent = () => {
      signal?.throwIfAborted();
      if (!isCurrent()) this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude session changed during account check");
    };
    requireCurrent();
    let choice = null;
    try {
      if (this.activeTurn) {
        const info = await this.#probeQueryAccountAndCommands(undefined, signal, isCurrent);
        choice = info ? { ...this.accountChoice, ...classifyAccountProbe(info, true) } : null;
      } else {
        const shared = adoptSharedCheck({ env: this.env, scope: this.launchScope, shared: sharedCheck });
        if (shared && this.cachedCommands.length === 0) this.cachedCommands = shared.commands;
        choice = shared !== undefined ? shared : await resolveAccountChoice({
          env: this.env, scope: this.launchScope, fsPort: this.fsPort,
          probe: (useSubscription) => this.#probeQueryAccountAndCommands(useSubscription, signal, isCurrent),
          signal,
        });
        requireCurrent();
        if (choice) {
          this.accountChoice = choice;
          this.launchScope.useSubscription = choice.useSubscription;
        }
      }
    } catch {
      choice = null;
    }
    requireCurrent();

    const { billingMode, apiProvider, accountLabel, cliStatus, sdkStatus } = choice ?? classifyAccountProbe(null, false);
    this.authState = evaluateAuthAndEntitlement({
      cliAuth: { status: cliStatus }, sdkAuth: { status: sdkStatus },
      billingMode, apiProvider, choiceRequired: choice?.choiceRequired === true,
      selectedBillingMethod: choice?.selectedBillingMethod ?? null, identity: accountIdentityFields(choice),
      subscriptionScope: this.launchScope.subscriptionScope,
      configDirConflict: this.launchScope.configDirConflict,
      targetInstallationId: this.launchScope.installationId,
      targetAccountId: this.launchScope.accountId, accountLabel,
    });

    if (!this.authState.allowedForInference && !this.#keepsTurnWhileAccountUnknown() && this.session === sessionBefore && this.reusableQuery === reusableBefore && reusableBefore !== null) {
      await this.#cancelSuggestionTail("authority_lost");
    }
    requireCurrent();
    this.emit(makeRpcNotification("account/updated", { account: this.authState }));
    return { ...this.authState, shared: sharedCheckFields(this.env, this.launchScope, this.cachedCommands) };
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
    this.compaction?.controller.abort();
    this.sessionGeneration += 1;
    const sessionId = this.allocateSessionId();
    this.session = this.#createSessionRecord({
      sessionId,
      cwd,
      model,
      effort: typeof params.effort === "string" && params.effort.trim() ? params.effort.trim() : null,
      permissionMode: sdkMode,
      modeBeforePlan: normalizeRuntimeModeToSdk(params.planReturnMode),
      allowedTools: params.allowedTools,
      disallowedTools: params.disallowedTools,
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : "",
      persisted: false,
    });
    this.#emitSessionUpdated();
    return this.#sessionView();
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
    if (this.#runsTurnFor(threadId)) return this.#sessionView();

    await requireRecordedSession({
      env: this.env, threadId, cwd, launchScope: this.launchScope,
      fail: (...refusal) => this.#fail(...refusal),
    });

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
    if (this.#runsTurnFor(threadId)) return this.#sessionView();
    this.#cancelSuggestionTail();
    this.compaction?.controller.abort();
    this.sessionGeneration += 1;
    this.session = this.#createSessionRecord({
      sessionId: threadId,
      cwd,
      model,
      effort: typeof params.effort === "string" && params.effort.trim() ? params.effort.trim() : null,
      permissionMode: sdkMode,
      modeBeforePlan: normalizeRuntimeModeToSdk(params.planReturnMode),
      allowedTools: params.allowedTools,
      disallowedTools: params.disallowedTools,
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : "",
      persisted: true,
      identityPinned: true,
    });
    this.#emitSessionUpdated();
    return this.#sessionView();
  }

  #runsTurnFor(threadId) {
    return Boolean(this.activeTurn && this.session?.sessionId === threadId);
  }

  #sessionView() {
    return {
      threadId: this.session.sessionId,
      ...shownSettings(this.session),
      commands: this.cachedCommands,
      models: this.liveModels,
      account: this.authState,
    };
  }

  async forkSession(params = {}) {
    this.#requireInitialized();
    if (this.activeTurn) {
      this.#fail(RPC_ERROR.BACKPRESSURE, "Cannot fork while a turn is active");
    }
    return executeForkSession({
      env: this.env,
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

    // Read before the page too: a call may end, and its turn with it, while the page is read.
    const runningBefore = this.activeTurn?.toolsById;
    let page;
    try {
      page = await readHistoryPage(this.env, {
        cwd: this.session.cwd,
        sessionId: this.session.sessionId,
        agentId: isKnownChild ? threadId : null,
        cursor: params.cursor,
        rows: HISTORY_PAGE_LIMIT,
      });
    } catch (error) {
      if (error instanceof StaleHistoryCursor) this.#fail(RPC_ERROR.INVALID_PARAMS, error.message);
      throw error;
    }
    const items = mapHistoryMessages(page.records, {
      isSubagent: isKnownChild,
      secrets: this.secrets,
      expectedSessionId: isRoot ? threadId : null,
      // An older page can end between a call and its result.
      mayStillEnd: (id) => !isRoot || Boolean(params.cursor)
        || Boolean(runningBefore?.has(id) || this.activeTurn?.toolsById?.has(id)),
    });
    return { threadId, items, nextCursor: page.nextCursor };
  }

  #answerPorts(turnId, controller) {
    return {
      turnId,
      controller,
      getSession: () => this.session,
      isClosed: () => this.closed,
      pendingControls: this.pendingControls,
      secrets: this.secrets,
      controlTimeoutMs: this.unattended ? this.controlTimeoutMs : null,
      emit: this.emit,
      onModeChosen: (mode) => adoptMode(mode, this.session, this.reusableQuery, () => this.#emitSessionUpdated()),
    };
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

  #turnEnv(auth, origin) {
    const scopedEnv = buildScopedSdkEnv(this.env, {
      ...this.launchScope,
      effectiveBillingMethod: auth.billingMode,
      preserveTabIdentity: true,
      connectors: this.ownerChat && isOwnerOrigin(origin),
    });
    return applySdkArtifactEnv(scopedEnv, { cwd: this.session.cwd, fsPort: this.fsPort });
  }

  /** Settings changes and turn starts happen one at a time, so each one sees what the last one left. */
  #inOrder(change) {
    const run = this.settingsQueue.then(change);
    this.settingsQueue = run.catch(() => {});
    return run;
  }

  async startTurn(params = {}) {
    const starting = this.startingTurns.begin(params, this.session, { waitingForCompaction: Boolean(this.compaction) });
    const { turnId, sendId } = starting;
    let begun;
    try {
      const cancelled = this.compaction && await awaitCompactionBeforeTurn({
        getOperation: () => this.compaction, starting, isClosed: () => this.closed, getSession: () => this.session,
        requireInitialized: () => this.#requireInitialized(), fail: (...args) => this.#fail(...args),
        cancel: () => cancelStartingTurn(starting, { emit: this.emit, session: this.session, isClosed: () => this.closed }),
      });
      if (cancelled) return cancelled;
      begun = await this.#inOrder(() => this.#beginTurn(params, starting));
    } finally { starting.done(); }
    if (begun.withdrawn) {
      return { threadId: begun.threadId ?? this.session?.sessionId ?? "", turnId, sendId, status: "interrupted" };
    }
    const outcome = await begun.running;
    if (!outcome.userAccepted && !outcome.withdrawn) {
      this.#fail(RPC_ERROR.INTERNAL_ERROR, outcome.error || "Claude SDK did not confirm user message delivery");
    }
    return { threadId: outcome.threadId ?? this.session.sessionId, turnId, sendId, status: outcome.status, ...(outcome.error ? { error: outcome.error } : {}) };
  }

  /** Returns once the turn runs; `running` settles with its outcome. */
  async #beginTurn(params, starting) {
    const { turnId, sendId } = starting;
    const cancelBeforeWrite = (revert = null) => cancelStartingTurn(starting, {
      emit: this.emit, session: this.session, isClosed: () => this.closed, revert,
    });
    this.#requireInitialized();
    if (!this.session) this.#fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
    if (starting.stopped) return cancelBeforeWrite();
    if (this.activeTurn) this.#fail(RPC_ERROR.BACKPRESSURE, "A turn is already active for this session");
    if (this.compaction) this.#fail(RPC_ERROR.BACKPRESSURE, "Context compaction is still in progress");
    // Such a message runs in a process of its own, which would end the owner's background work.
    if (params.hostTurnOrigin === LIMITED_PEER_ORIGIN && hasLiveBackgroundTasks(this.session)) {
      this.#fail(RPC_ERROR.BACKPRESSURE, "This message waits for the background work to end");
    }
    const auth = this.authState || (await this.readAccount());
    if (starting.stopped) return cancelBeforeWrite();
    this.#assertTurnScopeAndAuthority(
      params,
      auth,
      "Inference blocked until billing and entitlement authority are verified",
    );

    const promptText = typeof params.prompt === "string" ? params.prompt : "";
    const attachments = Array.isArray(params.attachments) ? params.attachments : [];
    const sanitizedAttachments = sanitizeUserAttachmentsForHistory(attachments);

    const wanted = requestedSettings(this.session, {
      model: params.model,
      effort: typeof params.effort === "string" && params.effort.trim() ? params.effort : undefined,
      mode: params.mode ?? params.permissionMode,
    });
    if (!wanted.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, wanted.reason);

    const userMessageUuid = this.allocateSessionId();
    const turnController = new AbortController();
    const userMessage = buildTurnUserMessage(promptText, attachments, {
      sessionId: this.session.sessionId,
      uuid: userMessageUuid,
      fsPort: this.fsPort,
    });
    const scopedEnv = this.#turnEnv(auth, params.hostTurnOrigin);
    const resumedHistory = Boolean(this.session.persisted);
    const isDirectLocalOwner = params.hostTurnOrigin === DIRECT_LOCAL_OWNER_ORIGIN;
    const requestedPromptSuggestions = params.promptSuggestions === true && isDirectLocalOwner;
    const promptSuggestionsEnabled = requestedPromptSuggestions
      && !sdkPromptSuggestionsOptedOut(scopedEnv, { cwd: this.session.cwd, fsPort: this.fsPort });
    const queryEnv = applySdkPromptSuggestionsEnv(scopedEnv, promptSuggestionsEnabled);
    this.unattended = params.hostUnattended === true;
    const retainLiveQuery = isOwnerOrigin(params.hostTurnOrigin);
    const suggestionDiagnosticsEnabled = params.hostSuggestionDiagnostics === true;
    const fingerprint = {
      ...buildQueryCompatibilityFingerprint({
        session: sessionWith(this.session, wanted),
        executablePath: this.executablePath,
        auth,
        launchScope: this.launchScope,
        scopedEnv: queryEnv,
      }),
      sessionRef: this.session,
    };

    const [reuseCheck, promptMark] = await Promise.all([
      retainLiveQuery
        ? reuseWithSettings(this.reusableQuery, fingerprint, this.#settingsHost())
        : Promise.resolve({ ok: false, reason: "disabled" }),
      markTranscript(this.env, this.session).catch(() => null),
    ]);
    if (starting.stopped) return cancelBeforeWrite();
    if (reuseCheck.refused) this.#fail(RPC_ERROR.INVALID_PARAMS, redactText(reuseCheck.refused, this.secrets));
    this.#requireInitialized();
    if (this.activeTurn) this.#fail(RPC_ERROR.BACKPRESSURE, "A turn is already active for this session");
    const contextRevision = this.session.contextUsageRevision ?? 0;
    const revertSettings = commitSettings(this.session, wanted, this.emit, reuseCheck.mode);
    let reusable = null;
    let queryReused = false;
    if (reuseCheck.ok) {
      reusable = this.reusableQuery;
      queryReused = true;
      if ((this.session.contextUsageRevision ?? 0) !== contextRevision) void reusable.refreshContextUsage();
    } else {
      announceLostBackgroundWork(this.emit, this.session, this.reusableQuery, reuseCheck.reason);
      await this.#cancelSuggestionTail();
      if (starting.stopped) return cancelBeforeWrite(revertSettings);
      const sessionBindingOptions = {};
      if (this.session.persisted) {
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
        keepsQuery: retainLiveQuery,
        ...liveAnswerHandlers(() => reusable, () => this.session),
      });
      let queryHandle;
      try {
        queryHandle = this.sdk.query({ prompt: channel.prompt, options: queryOptions });
      } catch (error) {
        revertSettings();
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
        onIdleTaskMessage: (msg, idleThreadId, idleGen) => {
          handleIdleMessage(this.#streamContext(reusable, idleGen), ownerSession, idleThreadId, msg, idleGen);
          this.#endQuestionsOfEndedWork();
        },
        onCliTurn: () => this.#startCliTurn(reusable),
        onStoppedInput: () => stopStartedInput({
          active: this.activeTurn, queryHandle,
          interruptActive: () => this.interruptTurn(), stopHost: (a) => this.#stopHost(a),
        }),
        suggestionTimeoutMs: this.suggestionTailTimeoutMs, idleTtlMs: this.idleQueryTtlMs,
        onModels: (raw) => {
          if (this.closed || this.session !== ownerSession || this.sessionGeneration !== handleGeneration) return;
          const models = readLiveModels(raw);
          if (models) { this.liveModels = models; this.#emitSessionUpdated(); }
        },
        onContextUsage: (raw) => { applyContextUsageSnapshot(ownerSession, raw, this.emit); },
        onDead: () => {
          invalidateSessionBackgroundTasks(ownerSession, this.emit, ownerSession?.sessionId, "process_exited");
          this.#endQuestionsOfEndedWork();
          if (this.reusableQuery === reusable) { this.reusableQuery = null; this.sessionGeneration += 1; }
        },
      });
      reusable.stderrTail = stderrTail;
      const agentPorts = this.#answerPorts(null, queryController);
      reusable.agentToolHandler = createCanUseToolHandler(agentPorts);
      reusable.agentElicitationHandler = createElicitationHandler(agentPorts);
      if (retainLiveQuery) this.reusableQuery = reusable;
    }

    const running = this.#runTurn(turnId, reusable, {
      userMessage, expectedUserUuid: userMessageUuid, sendId, promptMark, starting, userText: promptText,
      attachments: sanitizedAttachments, controller: turnController,
      retainLiveQuery, promptSuggestionsEnabled,
      requestedPromptSuggestions,
      suggestionDiagnosticsEnabled, resumedHistory, queryReused,
      reuseReject: reuseCheck.reason,
    });
    return { turnId, sendId, running };
  }

  async steerTurn(params = {}) {
    this.#requireInitialized();
    const decline = (message) => this.#fail(RPC_ERROR.BACKPRESSURE, message);
    if (this.#keepsTurnWhileAccountUnknown()) decline("Account access is being verified");
    this.#assertTurnScopeAndAuthority(params, this.authState, "Mid-turn input requires verified account authority");
    // The running answer may have the owner's connectors.
    if (params.hostTurnOrigin === LIMITED_PEER_ORIGIN) decline("This message waits for the running turn to end");
    const session = this.session;
    return steerRunningTurn({
      params,
      session,
      getTurn: () => (!this.closed && this.session === session ? this.activeTurn : null),
      buildMessage: (text, attachments, uuid) => buildTurnUserMessage(text, attachments, {
        sessionId: session.sessionId, uuid, fsPort: this.fsPort,
      }),
      describeAttachments: sanitizeUserAttachmentsForHistory,
      markTranscript: () => markTranscript(this.env, session),
      decline,
    });
  }

  #runTurn(turnId, reusable, options) {
    const ports = this.#answerPorts(turnId, options.controller);
    reusable.activeToolHandler = createCanUseToolHandler(ports);
    reusable.activeElicitationHandler = createElicitationHandler(ports);
    reusable.midTurnCapability ??= createMidTurnCapability();
    const turn = {
      turnId, controller: options.controller, reusable, query: reusable.queryHandle, userText: options.userText,
      midTurn: createMidTurnInput({ capability: reusable.midTurnCapability }),
      push: (message) => reusable.channel.push(message),
      releasePrompt: () => { void reusable.close("cancelled"); },
    };
    this.activeTurn = turn;
    if (options.starting) options.starting.turn = turn;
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

  #streamContext(reusable = null, handleGeneration = 0) {
    return {
      emit: this.emit, session: this.session, secrets: this.secrets,
      noticeLedger: this.noticeLedger,
      handleGeneration, knownCommands: () => this.cachedCommands,
      setCommands: (cmds) => { this.cachedCommands = cmds; },
      liveModels: () => this.liveModels,
      onSessionUpdated: (extra) => this.#emitSessionUpdated(extra),
      ...(reusable ? {
        onObservedRuntimeState: reusable.noteObservedState,
        onAdoptedSettings: reusable.adoptSettings,
        isChangingSettings: reusable.isChanging,
        onRefreshContextUsage: reusable.refreshContextUsage,
        onUnchosenFullAccess: () => { void leaveFullAccess(reusable, this.session, this.emit); },
      } : {}),
    };
  }

  async #verifyTranscriptUserAppend(expectedUuid) {
    if (!this.session || !expectedUuid) return false;
    try {
      return await holdsUserMessage(this.env, this.session, expectedUuid);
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
    userMessage = null, expectedUserUuid = null, sendId = "", promptMark = null, userText = "", attachments = [], controller,
    cliStarted = false, retainLiveQuery = false, promptSuggestionsEnabled = false, requestedPromptSuggestions = false,
    suggestionDiagnosticsEnabled = false, resumedHistory = false, queryReused = false,
    reuseReject = "none",
  }) {
    let emittedTurnStarted = false;
    let streamEndOutcome = null;
    let keepAlive = false;
    let armSuggestion = null;
    const turn = this.activeTurn;
    const { midTurn } = turn;
    const streamState = createTurnStreamState({ expectedUserUuid, sendId, userText, attachments, midTurn, cliStarted });
    turn.ownPrompt = cliStarted ? null : createOwnPrompt({
      uuid: expectedUserUuid, sendId, mark: promptMark,
      isAccepted: () => streamState.sawUserAccepted, hasOutput: () => streamState.sawSubstantiveOutput,
    });
    turn.toolsById = streamState.toolsById;
    const handleGeneration = this.liveHandleMeta.get(reusable.queryHandle)?.generation || 0;
    const ctx = this.#streamContext(reusable, handleGeneration);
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
            this.#endQuestionsOfEndedWork();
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

      if (!this.closed && (emittedTurnStarted || (status === "interrupted" && !cliStarted && this.session?.sessionId))) {
        flushHeldErrorItems(this.emit, streamState);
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
      return { status, error, userAccepted: streamState.sawUserAccepted, withdrawn: Boolean(turn.ownPrompt?.isWithdrawn()) };
    } catch (error) {
      midTurn.abandon();
      await turn.withdrawal;
      const status = controller.signal.aborted ? "interrupted" : "failed";
      const reported = redactText(error instanceof Error ? error.message : String(error), this.secrets);
      const message = status === "failed" ? reusable.stderrTail.describe(reported, this.secrets) : reported;
      if (!this.closed && (emittedTurnStarted || (status === "interrupted" && !cliStarted && this.session?.sessionId))) {
        flushHeldErrorItems(this.emit, streamState);
        this.emit(makeRpcNotification("turn/completed", {
          threadId: this.session?.sessionId || "",
          turnId,
          status,
          error: message,
        }));
      }
      reportUnavailableSuggestion(status === "interrupted" ? "cancelled" : "error");
      return { status, error: message, userAccepted: streamState.sawUserAccepted, withdrawn: Boolean(turn.ownPrompt?.isWithdrawn()) };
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

  #endQuestionsOfEndedWork() {
    this.#cancelPendingControls("Background work ended", (pending) => pending.stillWorks?.() === false);
  }

  #stopHost(active) {
    return {
      env: this.env, session: this.session, emit: this.emit,
      settleTimeoutMs: this.interruptSettleTimeoutMs,
      isClosed: () => this.closed, isActive: () => this.activeTurn === active,
      keepsQuery: () => this.reusableQuery === active.reusable,
      closeQuery: () => { this.#cancelSuggestionTail(); active.releasePrompt(); },
    };
  }

  async interruptTurn(params = {}) {
    this.#requireInitialized();
    this.#cancelPendingControls("Turn interrupted by owner");
    return interruptSessionTurn({
      params, getActive: () => this.activeTurn, getCompaction: () => this.compaction, startingTurns: this.startingTurns, session: this.session,
      cancelIdleTail: () => { this.#cancelSuggestionTail(); }, stopHost: (active) => this.#stopHost(active),
    });
  }

  #settingsHost() {
    return {
      session: this.session,
      reusableQuery: this.reusableQuery,
      activeTurn: this.activeTurn,
      emit: this.emit,
      timeoutMs: this.settingsTimeoutMs,
      dropQuery: () => { this.#cancelSuggestionTail(); },
      onChanged: () => { this.#emitSessionUpdated(); void this.reusableQuery?.refreshContextUsage?.(); },
      fail: (code, message) => this.#fail(code, message),
    };
  }

  async setModel(params = {}) {
    this.#requireInitialized();
    return this.#inOrder(() => changeModel(params, this.#settingsHost()));
  }

  async setSettings(params = {}) {
    this.#requireInitialized();
    const applied = await this.#inOrder(() => changeSettings(params, this.#settingsHost()));
    return { ...applied, commands: this.cachedCommands };
  }

  async compactSession(params = {}) {
    this.#requireInitialized();
    const origin = params.hostControlOrigin ?? params.hostTurnOrigin;
    return startSessionCompaction({
      params, session: this.session, sdk: this.sdk, executablePath: this.executablePath,
      getOperation: () => this.compaction, setOperation: (operation) => { this.compaction = operation; },
      isBusy: () => Boolean(this.activeTurn || this.startingTurns.hasUnblocked()), streamContext: this.#streamContext(),
      fail: (code, message, data) => this.#fail(code, message, data),
      settingsQueue: this.settingsQueue, getAccount: (signal) => this.authState || this.readAccount({ signal }),
      authorize: (auth) => this.#assertTurnScopeAndAuthority({ ...params, hostTurnOrigin: origin }, auth, "Compaction requires verified account authority"),
      closeIdleQuery: () => {
        announceLostBackgroundWork(this.emit, this.session, this.reusableQuery, "compact");
        return this.#cancelSuggestionTail();
      },
      turnEnv: (auth) => this.#turnEnv(auth, origin),
    });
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
    if (this.closed) {
      await this.compaction?.done;
      return { closed: true };
    }
    this.closed = true;
    const compaction = this.compaction;
    compaction?.controller.abort();
    this.startingTurns.stopAll();
    this.sessionGeneration += 1;
    await this.#cancelSuggestionTail();
    this.#cancelPendingControls("Session closed", () => true);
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
    await compaction?.done;
    return { closed: true };
  }
}

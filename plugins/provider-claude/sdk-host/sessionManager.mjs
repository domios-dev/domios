import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DIRECT_LOCAL_OWNER_ORIGIN,
  LOCAL_OWNER_GENERAL_SCOPE,
  MIN_NODE_VERSION,
  PINNED_SDK_PACKAGE,
  PINNED_SDK_VERSION,
  buildScopedSdkEnv,
  classifyBillingMode,
  evaluateAuthAndEntitlement,
  hasAmbiguousBillingSignals,
  hasConflictingAmbientSecrets,
  meetsMinVersion,
  normalizeBillingMethod,
  normalizeSubscriptionScope,
  validateExecutablePath,
  validateScopedConfigDir,
  validateSubscriptionEndpoint,
} from "./environment.mjs";
import { createPackagedSdkLoader } from "./runtimeResolution.mjs";
import {
  MAX_PENDING_REQUESTS,
  RPC_ERROR,
  collectSecrets,
  makeRpcNotification,
  makeRpcRequest,
  redactText,
} from "./protocol.mjs";
import {
  buildTurnUserPrompt,
  mapHistoryMessages,
  sanitizeUserAttachmentsForHistory,
} from "./messages.mjs";
import {
  buildPermissionRequestParams,
  buildQuestionRequestParams,
  evaluateToolPermissionPolicy,
  normalizeRuntimeModeToSdk,
  normalizeSdkModeToRuntime,
  parsePermissionReply,
  parseQuestionReply,
  validateRequestedModel,
} from "./controls.mjs";
import {
  createTurnStreamState,
  extractMsgSessionId,
  handleSystemMessage,
  normalizeCommandsList,
  processTurnMessage,
  validateAndBindRootSession,
} from "./stream.mjs";

const CONTROL_PROBE_TIMEOUT_MS = 15_000;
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

function emptyPromptStream(signal) {
  return {
    async *[Symbol.asyncIterator]() {
      if (signal?.aborted) return;
      await new Promise((resolve) => {
        if (!signal) {
          resolve();
          return;
        }
        signal.addEventListener("abort", resolve, { once: true });
      });
    },
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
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
  } = {}) {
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
    this.controlTimeoutMs = controlTimeoutMs;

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
    if (!this.initialized) {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime is not initialized");
    }
  }

  #emitSessionUpdated() {
    if (!this.session || this.closed) return;
    const mappedMode = normalizeSdkModeToRuntime(this.session.permissionMode);
    this.emit(makeRpcNotification("session/updated", {
      sessionId: this.session.sessionId,
      model: this.session.model,
      effort: this.session.effort,
      ...(mappedMode ? { mode: mappedMode } : {}),
      permissionMode: this.session.permissionMode,
      ...(this.cachedCommands.length > 0 ? { commands: this.cachedCommands } : {}),
    }));
  }

  #createSessionRecord({
    sessionId,
    cwd,
    model = null,
    effort = null,
    permissionMode = "default",
    allowDangerouslySkipPermissions = false,
    allowedTools = [],
    disallowedTools = [],
    systemPrompt = "",
    persisted = false,
    identityPinned = false,
    forkedFrom = null,
    forkConsumed = false,
  }) {
    return {
      sessionId,
      cwd,
      model,
      effort,
      permissionMode,
      allowDangerouslySkipPermissions,
      allowedTools: Array.isArray(allowedTools) ? [...allowedTools] : [],
      disallowedTools: Array.isArray(disallowedTools) ? [...disallowedTools] : [],
      systemPrompt,
      persisted,
      identityPinned,
      forkedFrom,
      forkConsumed,
      knownChildren: new Map(),
      childOrdinal: 0,
      lastContextWindow: 0,
      lastAutoCompactWindow: null,
      scope: { ...this.launchScope },
    };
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
      case "initialize":
        return this.initialize(params);
      case "account/read":
        return this.readAccount();
      case "commands/list":
        return this.listCommands();
      case "session/start":
        return this.startSession(params);
      case "session/resume":
        return this.resumeSession(params);
      case "session/fork":
        return this.forkSession(params);
      case "session/history":
        return this.readHistory(params);
      case "turn/start":
        return this.startTurn(params);
      case "turn/interrupt":
        return this.interruptTurn(params);
      case "session/setModel":
        return this.setModel(params);
      case "session/setSettings":
        return this.setSettings(params);
      case "session/compact":
        return this.compactSession(params);
      case "session/close":
        return this.close();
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
    const subscriberApproval =
      this.env.DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL === "approved_verified"
        ? "approved_verified"
        : "unverified";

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
      subscriberApproval,
    };
    this.initialized = true;

    const account = await this.readAccount();
    return {
      agentName: "Claude Code",
      binaryVersion: this.sdkVersion,
      sdkPackage: expectedPackage,
      sdkVersion: this.sdkVersion,
      nodeVersion: this.nodeVersion,
      midTurnInput: false,
      sessionCapabilities: {
        compact: true,
        compactCommand: "compact",
        fork: true,
        list: true,
        close: true,
      },
      account,
    };
  }

  async #probeQueryAccountAndCommands() {
    if (this.activeTurn?.query) {
      const activeQuery = this.activeTurn.query;
      const info = typeof activeQuery.accountInfo === "function"
        ? await withTimeout(activeQuery.accountInfo(), CONTROL_PROBE_TIMEOUT_MS, "Query.accountInfo")
        : null;
      if (typeof activeQuery.supportedCommands === "function") {
        try {
          const cmds = await withTimeout(activeQuery.supportedCommands(), CONTROL_PROBE_TIMEOUT_MS, "Query.supportedCommands");
          const normalized = normalizeCommandsList(cmds);
          if (normalized.length > 0) this.cachedCommands = normalized;
        } catch {
          // Keep previously cached commands.
        }
      }
      return info;
    }

    const controller = new AbortController();
    const probeQuery = this.sdk.query({
      prompt: emptyPromptStream(controller.signal),
      options: {
        cwd: this.session?.cwd || this.launchScope.cwd,
        persistSession: false,
        pathToClaudeCodeExecutable: this.executablePath,
        env: buildScopedSdkEnv(this.env, this.launchScope),
        abortController: controller,
      },
    });
    try {
      if (typeof probeQuery?.initializationResult === "function") {
        const init = await withTimeout(
          probeQuery.initializationResult(),
          CONTROL_PROBE_TIMEOUT_MS,
          "Query.initializationResult",
        );
        const normalized = normalizeCommandsList(init?.commands);
        if (normalized.length > 0) this.cachedCommands = normalized;
      }
      if (typeof probeQuery?.supportedCommands === "function" && this.cachedCommands.length === 0) {
        try {
          const cmds = await withTimeout(
            probeQuery.supportedCommands(),
            CONTROL_PROBE_TIMEOUT_MS,
            "Query.supportedCommands",
          );
          const normalized = normalizeCommandsList(cmds);
          if (normalized.length > 0) this.cachedCommands = normalized;
        } catch {
          // Non-fatal; commands remain empty.
        }
      }
      if (typeof probeQuery?.accountInfo === "function") {
        return await withTimeout(
          probeQuery.accountInfo(),
          CONTROL_PROBE_TIMEOUT_MS,
          "Query.accountInfo",
        );
      }
      return null;
    } finally {
      controller.abort();
      if (typeof probeQuery?.close === "function") {
        try {
          await probeQuery.close();
        } catch {
          // Bounded probe teardown ignores late close errors.
        }
      }
    }
  }

  async readAccount() {
    this.#requireInitialized();
    let info = null;
    let probeVerified = false;
    try {
      info = await this.#probeQueryAccountAndCommands();
      probeVerified = Boolean(info && typeof info === "object");
    } catch {
      info = null;
      probeVerified = false;
    }

    const billingMode = probeVerified ? classifyBillingMode(info) : "unknown";
    const ambiguousBilling = probeVerified && hasAmbiguousBillingSignals(info);
    const accountLabel =
      typeof info?.email === "string" && info.email.includes("@")
        ? info.email
        : null;
    const hasAccountProof = Boolean(
      probeVerified
      && info?.loggedIn !== false
      && (accountLabel || billingMode !== "unknown" || info?.organization || info?.apiKeySource || info?.tokenSource),
    );
    const cliStatus = hasAccountProof
      ? "authenticated"
      : (info?.loggedIn === false || probeVerified)
        ? "signed_out"
        : "unknown";
    const sdkStatus = hasAccountProof && billingMode !== "unknown" && !ambiguousBilling
      ? "authorized"
      : "missing";

    this.authState = evaluateAuthAndEntitlement({
      cliAuth: { status: cliStatus },
      sdkAuth: { status: sdkStatus },
      billingMode,
      selectedBillingMethod: this.launchScope.selectedBillingMethod,
      subscriberApproval: this.launchScope.subscriberApproval,
      subscriptionScope: this.launchScope.subscriptionScope,
      configDirConflict: this.launchScope.configDirConflict,
      endpointConflict: this.launchScope.endpointConflict,
      ambientSecretConflict: this.launchScope.ambientSecretConflict,
      ambiguousBilling,
      targetInstallationId: this.launchScope.installationId,
      targetAccountId: this.launchScope.accountId,
      accountLabel,
    });

    this.emit(makeRpcNotification("account/updated", { account: this.authState }));
    return this.authState;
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
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `No persisted Claude transcript found for session '${threadId}'`,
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
    return {
      threadId,
      model: this.session.model,
      effort: this.session.effort,
      mode: normalizeSdkModeToRuntime(this.session.permissionMode),
      commands: this.cachedCommands,
      account: this.authState,
    };
  }

  async forkSession(params = {}) {
    this.#requireInitialized();
    const rawSource = params.sessionId ?? params.sourceThreadId;
    const sourceThreadId = typeof rawSource === "string" && rawSource.trim() ? rawSource.trim() : null;
    if (!sourceThreadId) this.#fail(RPC_ERROR.INVALID_PARAMS, "Fork requires sessionId/sourceThreadId");
    const cwd = (typeof params.cwd === "string" && params.cwd.trim()) || this.session?.cwd || this.launchScope.cwd;
    const sdkMode = normalizeRuntimeModeToSdk(params.mode ?? params.permissionMode ?? this.session?.permissionMode ?? "default") || "default";

    if (typeof this.sdk.forkSession === "function") {
      const forked = await this.sdk.forkSession(sourceThreadId, { dir: cwd });
      const nextId = typeof forked?.sessionId === "string" && forked.sessionId.trim()
        ? forked.sessionId.trim()
        : null;
      if (!nextId || nextId === sourceThreadId) {
        this.#fail(RPC_ERROR.INTERNAL_ERROR, "SDK forkSession did not return a distinct session id");
      }
      this.session = this.#createSessionRecord({
        sessionId: nextId,
        cwd,
        model: params.model || this.session?.model || null,
        effort: params.effort || this.session?.effort || null,
        permissionMode: sdkMode,
        allowDangerouslySkipPermissions: sdkMode === "bypassPermissions",
        allowedTools: params.allowedTools ?? this.session?.allowedTools ?? [],
        disallowedTools: params.disallowedTools ?? this.session?.disallowedTools ?? [],
        systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : (this.session?.systemPrompt || ""),
        persisted: true,
        identityPinned: true,
        forkedFrom: null,
        forkConsumed: true,
      });
      return {
        sourceThreadId,
        threadId: nextId,
        turnId: params.turnId || "",
      };
    }

    const nextId = this.allocateSessionId();
    this.session = this.#createSessionRecord({
      sessionId: nextId,
      cwd,
      model: params.model || this.session?.model || null,
      effort: params.effort || this.session?.effort || null,
      permissionMode: sdkMode,
      allowDangerouslySkipPermissions: sdkMode === "bypassPermissions",
      allowedTools: params.allowedTools ?? this.session?.allowedTools ?? [],
      disallowedTools: params.disallowedTools ?? this.session?.disallowedTools ?? [],
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : (this.session?.systemPrompt || ""),
      persisted: false,
      forkedFrom: sourceThreadId,
      forkConsumed: false,
    });
    return {
      sourceThreadId,
      threadId: nextId,
      turnId: params.turnId || "",
    };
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

    const mapped = mapHistoryMessages(rawMessages, { isSubagent: isKnownChild, secrets: this.secrets });
    const ordered = params.order === "desc" ? [...mapped].reverse() : mapped;
    const offset = params.cursor ? Number.parseInt(String(params.cursor), 10) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > ordered.length) {
      this.#fail(RPC_ERROR.INVALID_PARAMS, "Invalid history cursor");
    }
    const page = ordered.slice(offset, offset + HISTORY_PAGE_LIMIT);
    const nextOffset = offset + page.length;
    return {
      threadId,
      items: page,
      nextCursor: nextOffset < ordered.length ? String(nextOffset) : null,
    };
  }

  #buildCanUseTool(turnId, controller) {
    return async (toolName, input, options) => {
      const toolUseID = typeof options?.toolUseID === "string" ? options.toolUseID : undefined;
      if (toolName !== "AskUserQuestion") {
        const immediate = evaluateToolPermissionPolicy({
          toolName,
          input,
          session: this.session,
          toolUseID,
        });
        if (immediate) return immediate;
      }

      if (this.pendingControls.size >= MAX_PENDING_REQUESTS) {
        return {
          behavior: "deny",
          message: "Too many pending interactive tool requests",
          ...(toolUseID ? { toolUseID } : {}),
        };
      }

      const isQuestion = toolName === "AskUserQuestion";
      const requestId = `${isQuestion ? "q" : "perm"}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const threadId = this.session?.sessionId || "";

      const requestParams = isQuestion
        ? buildQuestionRequestParams({ threadId, turnId, requestId, input, toolUseID })
        : buildPermissionRequestParams({
            threadId,
            turnId,
            requestId,
            toolName,
            input,
            options,
            secrets: this.secrets,
          });

      if (isQuestion && requestParams.questions.length === 0) {
        return {
          behavior: "deny",
          message: "AskUserQuestion contained no valid questions.",
          ...(toolUseID ? { toolUseID } : {}),
        };
      }

      return new Promise((resolve) => {
        let settled = false;
        const finish = (decision) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener("abort", onAbort);
          options?.signal?.removeEventListener("abort", onAbort);
          clearTimeout(timer);
          this.pendingControls.delete(requestId);
          resolve(decision);
        };

        const emitResolved = (reason) => {
          if (!this.closed && this.session) {
            this.emit(makeRpcNotification("request/resolved", {
              threadId: this.session.sessionId,
              requestId,
              reason,
            }));
          }
        };

        const onAbort = () => {
          emitResolved("aborted");
          finish({
            behavior: "deny",
            message: isQuestion ? "User cancelled tool execution." : "Turn aborted before decision",
            ...(toolUseID ? { toolUseID } : {}),
          });
        };

        const timer = setTimeout(() => {
          emitResolved("expired");
          finish({
            behavior: "deny",
            message: isQuestion ? "Question timed out before answer." : "Permission request expired.",
            ...(toolUseID ? { toolUseID } : {}),
          });
        }, this.controlTimeoutMs);

        controller.signal.addEventListener("abort", onAbort, { once: true });
        options?.signal?.addEventListener("abort", onAbort, { once: true });

        this.pendingControls.set(requestId, {
          kind: isQuestion ? "question" : "permission",
          timer,
          settleFromClient: (result, error) => {
            const decision = isQuestion
              ? parseQuestionReply(result, error, {
                  input,
                  questions: requestParams.questions,
                  toolUseID,
                })
              : parsePermissionReply(result, error, {
                  input,
                  toolUseID,
                  suggestions: options?.suggestions,
                  toolName,
                  session: this.session,
                });
            finish(decision);
          },
          cancel: (reason) => {
            finish({
              behavior: "deny",
              message: reason,
              ...(toolUseID ? { toolUseID } : {}),
            });
          },
        });

        this.emit(makeRpcRequest(
          requestId,
          isQuestion ? "question/request" : "permission/request",
          requestParams,
        ));
      });
    };
  }

  #authErrorData(auth, blockedOverride = false) {
    return {
      kind: "auth_authority",
      version: 1,
      targetInstallationId: auth.targetInstallationId ?? null,
      targetAccount: auth.targetAccountId ?? null,
      accountLabel: auth.accountLabel ?? null,
      billingMode: auth.billingMode,
      confirmedBillingMethod: auth.confirmedBillingMethod ?? null,
      billingConfirmationRequired: Boolean(auth.billingConfirmationRequired),
      cliAuth: auth.cliAuth,
      sdkAuth: auth.sdkAuth,
      entitlement: blockedOverride ? "blocked_unverified" : auth.entitlement,
      skipLogin: Boolean(auth.skipLogin),
      allowedForInference: false,
    };
  }

  #assertTurnScopeAndAuthority(params, auth, fallbackReason) {
    const execCheck = validateExecutablePath(this.executablePath, this.fsPort);
    if (!execCheck.ok) {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, execCheck.reason);
    }
    const scope = this.launchScope;
    const sessionScope = this.session?.scope;
    const scopeKeys = [
      "installationId",
      "accountId",
      "launchProfile",
      "configDir",
      "endpoint",
      "ambientSecretConflict",
      "selectedBillingMethod",
      "subscriptionScope",
      "subscriberApproval",
    ];
    if (!sessionScope || scopeKeys.some((key) => sessionScope[key] !== scope[key])) {
      this.#fail(
        RPC_ERROR.ENTITLEMENT_BLOCKED,
        "Session scope no longer matches the launch authority; refusing inference.",
        this.#authErrorData(auth, true),
      );
    }
    if (params.expectedScope !== undefined && params.expectedScope !== null) {
      if (typeof params.expectedScope !== "object" || Array.isArray(params.expectedScope)) {
        this.#fail(
          RPC_ERROR.ENTITLEMENT_BLOCKED,
          "Invalid turn scope verification payload; refusing inference.",
          this.#authErrorData(auth, true),
        );
      }
      const expected = params.expectedScope;
      const expectedKeys = [
        "installationId",
        "accountId",
        "launchProfile",
        "selectedBillingMethod",
        "subscriptionScope",
      ];
      for (const key of expectedKeys) {
        if (Object.prototype.hasOwnProperty.call(expected, key) && (expected[key] ?? null) !== (scope[key] ?? null)) {
          this.#fail(
            RPC_ERROR.ENTITLEMENT_BLOCKED,
            `Turn scope mismatch on ${key}; refusing inference.`,
            this.#authErrorData(auth, true),
          );
        }
      }
    }
    if (!auth.allowedForInference) {
      if (!this.closed) {
        this.emit(makeRpcNotification("account/updated", { account: auth }));
      }
      this.#fail(
        RPC_ERROR.ENTITLEMENT_BLOCKED,
        auth.recoveryAction || fallbackReason,
        this.#authErrorData(auth, false),
      );
    }
    if (auth.billingMode === "subscription" && scope.subscriberApproval !== "approved_verified") {
      const billingAllowed =
        scope.selectedBillingMethod === null || scope.selectedBillingMethod === "subscription";
      if (
        scope.subscriptionScope !== LOCAL_OWNER_GENERAL_SCOPE
        || !billingAllowed
        || (scope.selectedBillingMethod === null && scope.ambientSecretConflict)
        || scope.configDirConflict
        || scope.endpointConflict
        || auth.cliAuth !== "authenticated"
        || auth.sdkAuth !== "authorized"
        || auth.entitlement !== "not_required"
        || params.hostTurnOrigin !== DIRECT_LOCAL_OWNER_ORIGIN
      ) {
        this.#fail(
          RPC_ERROR.ENTITLEMENT_BLOCKED,
          "Native Claude subscription turns require direct local owner General scope.",
          this.#authErrorData(auth, true),
        );
      }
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

    if (params.model !== undefined && params.model !== null && params.model !== "") {
      const checked = validateRequestedModel(params.model);
      if (!checked.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
      this.session.model = checked.model;
    }
    if (typeof params.effort === "string" && params.effort.trim()) {
      this.session.effort = params.effort.trim();
    }
    if (params.mode !== undefined || params.permissionMode !== undefined) {
      const sdkMode = normalizeRuntimeModeToSdk(params.mode ?? params.permissionMode);
      if (!sdkMode) this.#fail(RPC_ERROR.INVALID_PARAMS, "Unsupported permission mode");
      this.session.permissionMode = sdkMode;
      this.session.allowDangerouslySkipPermissions = sdkMode === "bypassPermissions";
    }

    const turnId = typeof params.turnId === "string" && params.turnId.trim()
      ? params.turnId.trim()
      : `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const sendId = typeof params.sendId === "string" ? params.sendId : "";
    const userMessageUuid = this.allocateSessionId();
    const controller = new AbortController();
    const { prompt: sdkPrompt, release: releasePrompt } = buildTurnUserPrompt(promptText, attachments, {
      sessionId: this.session.sessionId,
      uuid: userMessageUuid,
      fsPort: this.fsPort,
      signal: controller.signal,
    });
    const scopedEnv = buildScopedSdkEnv(this.env, {
      ...this.launchScope,
      effectiveBillingMethod: auth.billingMode,
      preserveTabIdentity: true,
    });
    const canUseTool = this.#buildCanUseTool(turnId, controller);

    const sessionBindingOptions = {};
    let isDeferredForkTurn = false;
    let forkSourceId = null;
    if (this.session.forkedFrom && !this.session.forkConsumed) {
      sessionBindingOptions.resume = this.session.forkedFrom;
      sessionBindingOptions.forkSession = true;
      isDeferredForkTurn = true;
      forkSourceId = this.session.forkedFrom;
      this.session.forkConsumed = true;
      this.session.forkedFrom = null;
    } else if (this.session.persisted) {
      sessionBindingOptions.resume = this.session.sessionId;
    } else {
      sessionBindingOptions.sessionId = this.session.sessionId;
    }

    const queryOptions = {
      cwd: this.session.cwd,
      model: this.session.model || undefined,
      effort: this.session.effort || undefined,
      permissionMode: this.session.permissionMode || "default",
      ...(this.session.allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
      ...(this.session.disallowedTools.length > 0 ? { disallowedTools: [...this.session.disallowedTools] } : {}),
      ...(this.session.allowedTools.length > 0 ? { allowedTools: [...this.session.allowedTools] } : {}),
      systemPrompt: this.session.systemPrompt || undefined,
      ...sessionBindingOptions,
      persistSession: true,
      replayUserMessages: true,
      extraArgs: { "replay-user-messages": null },
      includePartialMessages: true,
      thinking: { type: "adaptive", display: "summarized" },
      settings: { showThinkingSummaries: true },
      pathToClaudeCodeExecutable: this.executablePath,
      env: scopedEnv,
      abortController: controller,
      canUseTool,
    };

    let queryHandle;
    try {
      queryHandle = this.sdk.query({
        prompt: sdkPrompt,
        options: queryOptions,
      });
    } catch (error) {
      releasePrompt();
      const message = redactText(error instanceof Error ? error.message : String(error), this.secrets);
      this.#fail(RPC_ERROR.INTERNAL_ERROR, message || "Claude SDK query failed to start");
    }

    this.activeTurn = { turnId, controller, query: queryHandle, releasePrompt };
    const outcome = await this.#drainTurn(turnId, queryHandle, {
      expectedUserUuid: userMessageUuid,
      sendId,
      userText: promptText,
      attachments: sanitizedAttachments,
      releasePrompt,
      isDeferredForkTurn,
      forkSourceId,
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

  #streamContext() {
    return {
      emit: this.emit,
      session: this.session,
      secrets: this.secrets,
      setCommands: (cmds) => { this.cachedCommands = cmds; },
      onSessionUpdated: () => this.#emitSessionUpdated(),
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

  async #drainTurn(turnId, queryHandle, {
    expectedUserUuid,
    sendId,
    userText,
    attachments,
    releasePrompt,
    isDeferredForkTurn = false,
    forkSourceId = null,
  }) {
    let emittedTurnStarted = false;
    const streamState = createTurnStreamState({
      expectedUserUuid,
      sendId,
      userText,
      attachments,
    });
    const ctx = this.#streamContext();

    try {
      for await (const msg of queryHandle) {
        if (this.closed) break;
        const guard = validateAndBindRootSession(this.session, msg, {
          allowFreshInitBind: !isDeferredForkTurn,
          allowDeferredForkBind: isDeferredForkTurn,
          forkSourceId,
          expectedUserUuid,
          onSessionUpdated: () => this.#emitSessionUpdated(),
        });
        if (!guard.accepted) continue;
        const threadId = guard.threadId;
        if (!emittedTurnStarted && threadId) {
          emittedTurnStarted = true;
          this.emit(makeRpcNotification("turn/started", { threadId, turnId }));
        }
        processTurnMessage(ctx, threadId, turnId, msg, streamState);
        if (streamState.sawResult) {
          releasePrompt();
        }
      }

      if (!streamState.sawUserAccepted && (streamState.sawResult || streamState.sawSubstantiveOutput)) {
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

      let status;
      let error = null;
      if (this.activeTurn?.controller.signal.aborted) {
        status = "interrupted";
      } else if (streamState.resultOutcome === "failed") {
        status = "failed";
        error = streamState.resultError || "Claude turn ended with an error";
      } else if (streamState.resultOutcome === "success") {
        if (streamState.sawUserAccepted) {
          status = "completed";
        } else {
          status = "failed";
          error = "Claude SDK finished without confirming user message delivery";
        }
      } else {
        status = "failed";
        error = "Claude SDK stream ended without a terminal result";
      }

      if (!this.closed && emittedTurnStarted) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId: this.session?.sessionId || "",
          turnId,
          status,
          ...(error ? { error } : {}),
        }));
      }
      return { status, error, userAccepted: streamState.sawUserAccepted };
    } catch (error) {
      const status = this.activeTurn?.controller.signal.aborted ? "interrupted" : "failed";
      const message = redactText(error instanceof Error ? error.message : String(error), this.secrets);
      if (!this.closed && emittedTurnStarted) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId: this.session?.sessionId || "",
          turnId,
          status,
          error: message,
        }));
      }
      return { status, error: message, userAccepted: streamState.sawUserAccepted };
    } finally {
      releasePrompt();
      this.#cancelPendingControls("Turn ended before decision");
      if (this.activeTurn?.turnId === turnId) {
        this.activeTurn = null;
      }
    }
  }

  async interruptTurn() {
    this.#requireInitialized();
    this.#cancelPendingControls("Turn interrupted by owner");
    if (!this.activeTurn) {
      return { interrupted: false };
    }
    const active = this.activeTurn;
    active.controller.abort();
    active.releasePrompt?.();
    if (typeof active.query?.interrupt === "function") {
      try {
        await active.query.interrupt();
      } catch {
        // AbortController already signaled cancellation.
      }
    }
    return { interrupted: true, turnId: active.turnId };
  }

  async setModel(params = {}) {
    this.#requireInitialized();
    const checked = validateRequestedModel(params.model);
    if (!checked.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
    if (this.activeTurn?.query && typeof this.activeTurn.query.setModel === "function") {
      await this.activeTurn.query.setModel(checked.model);
    }
    if (this.session) {
      this.session.model = checked.model;
      this.#emitSessionUpdated();
    }
    return { model: checked.model };
  }

  async setSettings(params = {}) {
    this.#requireInitialized();
    if (!this.session) {
      this.#fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
    }
    let nextModel = this.session.model;
    let nextEffort = this.session.effort;
    let nextSdkMode = this.session.permissionMode;

    if (params.model !== undefined && params.model !== null && params.model !== "") {
      const checked = validateRequestedModel(params.model);
      if (!checked.ok) this.#fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
      nextModel = checked.model;
    }
    if (params.effort !== undefined) {
      if (params.effort === null || params.effort === "") {
        nextEffort = null;
      } else if (typeof params.effort === "string") {
        nextEffort = params.effort.trim();
      } else {
        this.#fail(RPC_ERROR.INVALID_PARAMS, "Effort must be a string");
      }
    }
    if (params.mode !== undefined && params.mode !== null && params.mode !== "") {
      const mapped = normalizeRuntimeModeToSdk(params.mode);
      if (!mapped) this.#fail(RPC_ERROR.INVALID_PARAMS, `Unsupported permission mode '${params.mode}'`);
      nextSdkMode = mapped;
    }

    if (nextModel && nextModel !== this.session.model && this.activeTurn?.query?.setModel) {
      try {
        await this.activeTurn.query.setModel(nextModel);
      } catch (error) {
        this.#fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error));
      }
    }
    if (nextSdkMode !== this.session.permissionMode && this.activeTurn?.query?.setPermissionMode) {
      try {
        await this.activeTurn.query.setPermissionMode(nextSdkMode);
      } catch (error) {
        this.#fail(RPC_ERROR.INVALID_PARAMS, error instanceof Error ? error.message : String(error));
      }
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
      params,
      auth,
      "Compaction requires verified account authority",
    );

    const controller = new AbortController();
    const scopedEnv = buildScopedSdkEnv(this.env, {
      ...this.launchScope,
      effectiveBillingMethod: auth.billingMode,
      preserveTabIdentity: true,
    });
    const compactTurnId = `compact-${Date.now().toString(36)}`;
    const compactQuery = this.sdk.query({
      prompt: "/compact",
      options: {
        cwd: this.session.cwd,
        model: this.session.model || undefined,
        resume: this.session.sessionId,
        persistSession: true,
        pathToClaudeCodeExecutable: this.executablePath,
        env: scopedEnv,
        abortController: controller,
      },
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

  async close() {
    if (this.closed) return { closed: true };
    this.closed = true;
    this.#cancelPendingControls("Session closed");
    if (this.activeTurn) {
      this.activeTurn.controller.abort();
      if (typeof this.activeTurn.query?.interrupt === "function") {
        try {
          await this.activeTurn.query.interrupt();
        } catch {
          // Bounded close ignores late query errors.
        }
      }
      if (typeof this.activeTurn.query?.close === "function") {
        try {
          await this.activeTurn.query.close();
        } catch {
          // Bounded close ignores late query close errors.
        }
      }
      this.activeTurn = null;
    }
    return { closed: true };
  }
}

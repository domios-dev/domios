import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import {
  MIN_NODE_VERSION,
  PINNED_SDK_PACKAGE,
  PINNED_SDK_VERSION,
  buildScopedSdkEnv,
  classifyBillingMode,
  evaluateAuthAndEntitlement,
  meetsMinVersion,
  validateExecutablePath,
} from "./environment.mjs";
import { MAX_PENDING_REQUESTS, RPC_ERROR, makeRpcNotification } from "./protocol.mjs";

const require = createRequire(import.meta.url);

export function defaultSdkLoader(packageName = PINNED_SDK_PACKAGE) {
  return async () => {
    let pkgVersion = null;
    try {
      const pkg = require(`${packageName}/package.json`);
      pkgVersion = typeof pkg?.version === "string" ? pkg.version : null;
    } catch {
      pkgVersion = null;
    }
    const mod = await import(packageName);
    return { module: mod, version: pkgVersion };
  };
}

export class ClaudeSdkSessionManager {
  constructor({
    env = process.env,
    nodeVersion = process.version,
    fsPort = fs,
    sdkLoader = null,
    emit = () => {},
  } = {}) {
    this.env = env;
    this.nodeVersion = nodeVersion;
    this.fsPort = fsPort;
    this.sdkLoader = sdkLoader || defaultSdkLoader(env.DOMIOS_SDK_PACKAGE || PINNED_SDK_PACKAGE);
    this.emit = emit;

    this.initialized = false;
    this.sdk = null;
    this.sdkVersion = null;
    this.executablePath = null;
    this.launchScope = null;
    this.authState = null;
    this.session = null;
    this.activeTurn = null;
    this.pendingControls = new Map();
    this.closed = false;
  }

  #fail(code, message, data) {
    const err = new Error(message);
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
      case "turn/start":
        return this.startTurn(params);
      case "turn/interrupt":
        return this.interruptTurn(params);
      case "session/setModel":
        return this.setModel(params);
      case "session/compact":
        return this.compactSession(params);
      case "permission/respond":
        return this.resolvePendingControl("permission", params);
      case "question/respond":
        return this.resolvePendingControl("question", params);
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
    const execPath = params.executablePath || this.env.DOMIOS_CLAUDE_EXECUTABLE || "";
    const execCheck = validateExecutablePath(execPath, this.fsPort);
    if (!execCheck.ok) {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, execCheck.reason);
    }

    let loaded;
    try {
      loaded = await this.sdkLoader();
    } catch {
      this.#fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `Pinned SDK ${expectedPackage}@${expectedSdkVersion} is unavailable; raw CLI fallback is forbidden`,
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

    const accountId = params.accountId || this.env.DOMIOS_RUNTIME_ACCOUNT_ID || "default";
    const installationId = params.installationId || this.env.DOMIOS_RUNTIME_INSTALLATION_ID || null;
    const configDir = params.configDir || this.env.CLAUDE_CONFIG_DIR || null;
    const endpoint = params.endpoint || this.env.ANTHROPIC_BASE_URL || null;

    this.sdk = sdkMod;
    this.sdkVersion = sdkVer || expectedSdkVersion;
    this.executablePath = execCheck.path;
    this.launchScope = {
      installationId,
      accountId,
      configDir,
      endpoint,
      isolatedAccount: accountId !== "default",
      allowInheritedApiKey: Boolean(params.allowInheritedApiKey),
      subscriberApproval: params.subscriberApproval || "unverified",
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
        fork: true,
        list: true,
        close: true,
      },
      account,
    };
  }

  async readAccount() {
    this.#requireInitialized();
    let info = null;
    if (typeof this.sdk.accountInfo === "function") {
      try {
        info = await this.sdk.accountInfo({
          pathToClaudeCodeExecutable: this.executablePath,
          env: buildScopedSdkEnv(this.env, this.launchScope),
        });
      } catch {
        info = null;
      }
    }
    const hasApiKey = Boolean(
      buildScopedSdkEnv(this.env, this.launchScope).ANTHROPIC_API_KEY,
    );
    const billingMode = info
      ? classifyBillingMode(info)
      : hasApiKey
        ? "api"
        : "unknown";
    const cliStatus = info?.loggedIn === true
      ? "authenticated"
      : info?.loggedIn === false
        ? "signed_out"
        : hasApiKey
          ? "authenticated"
          : "unknown";
    const sdkStatus = info?.sdkAuthorized === true || (billingMode === "api" && hasApiKey)
      ? "authorized"
      : info?.sdkAuthorized === false
        ? "missing"
        : "unknown";
    const accountLabel = typeof info?.email === "string" && info.email.includes("@")
      ? info.email
      : null;

    this.authState = evaluateAuthAndEntitlement({
      cliAuth: { status: cliStatus },
      sdkAuth: { status: sdkStatus },
      billingMode,
      subscriberApproval: this.launchScope.subscriberApproval,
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
      return { commands: Array.isArray(commands) ? commands : [] };
    }
    if (typeof this.sdk.supportedCommands === "function") {
      const commands = await this.sdk.supportedCommands();
      return { commands: Array.isArray(commands) ? commands : [] };
    }
    return { commands: [] };
  }

  async startSession(params = {}) {
    this.#requireInitialized();
    const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : null;
    if (!cwd) this.#fail(RPC_ERROR.INVALID_PARAMS, "Session cwd is required");
    const sessionId = typeof params.sessionId === "string" && params.sessionId.trim()
      ? params.sessionId.trim()
      : `claude-sdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.session = {
      sessionId,
      cwd,
      model: params.model || null,
      effort: params.effort || null,
      permissionMode: params.permissionMode || "default",
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : "",
      scope: { ...this.launchScope },
    };
    this.emit(makeRpcNotification("session/updated", {
      sessionId,
      model: this.session.model,
      effort: this.session.effort,
      permissionMode: this.session.permissionMode,
    }));
    return {
      threadId: sessionId,
      model: this.session.model,
      effort: this.session.effort,
      mode: this.session.permissionMode,
      account: this.authState,
    };
  }

  async resumeSession(params = {}) {
    this.#requireInitialized();
    const threadId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : null;
    if (!threadId) this.#fail(RPC_ERROR.INVALID_PARAMS, "Resume requires exact threadId");
    if (params.expectedAccountId && params.expectedAccountId !== this.launchScope.accountId) {
      this.#fail(
        RPC_ERROR.ACCOUNT_MISMATCH,
        "Cross-account session resume is forbidden",
      );
    }
    if (params.expectedInstallationId && this.launchScope.installationId && params.expectedInstallationId !== this.launchScope.installationId) {
      this.#fail(
        RPC_ERROR.ACCOUNT_MISMATCH,
        "Cross-installation session resume is forbidden",
      );
    }
    if (params.expectedConfigDir && this.launchScope.configDir && path.resolve(params.expectedConfigDir) !== path.resolve(this.launchScope.configDir)) {
      this.#fail(
        RPC_ERROR.ACCOUNT_MISMATCH,
        "Cross-profile session resume is forbidden",
      );
    }
    return this.startSession({ ...params, sessionId: threadId });
  }

  async forkSession(params = {}) {
    this.#requireInitialized();
    const sourceThreadId = typeof params.sourceThreadId === "string" && params.sourceThreadId.trim()
      ? params.sourceThreadId.trim()
      : null;
    if (!sourceThreadId) this.#fail(RPC_ERROR.INVALID_PARAMS, "Fork requires sourceThreadId");
    const nextId = `claude-sdk-fork-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.session = {
      sessionId: nextId,
      forkedFrom: sourceThreadId,
      cwd: params.cwd || this.session?.cwd || process.cwd(),
      model: params.model || this.session?.model || null,
      effort: params.effort || this.session?.effort || null,
      permissionMode: params.permissionMode || this.session?.permissionMode || "default",
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : (this.session?.systemPrompt || ""),
      scope: { ...this.launchScope },
    };
    return {
      sourceThreadId,
      threadId: nextId,
      turnId: params.turnId || "",
    };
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
    if (!auth.allowedForInference) {
      this.#fail(
        RPC_ERROR.ENTITLEMENT_BLOCKED,
        auth.recoveryAction || "Inference blocked until billing and entitlement authority are verified",
        {
          billingMode: auth.billingMode,
          cliAuth: auth.cliAuth,
          sdkAuth: auth.sdkAuth,
          entitlement: auth.entitlement,
        },
      );
    }
    const prompt = typeof params.prompt === "string" ? params.prompt : "";
    const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const controller = new AbortController();
    const scopedEnv = buildScopedSdkEnv(this.env, this.launchScope);

    const canUseTool = async (toolName, input, options) => {
      if (this.pendingControls.size >= MAX_PENDING_REQUESTS) {
        return { behavior: "deny", message: "Too many pending interactive tool requests" };
      }
      const requestId = `ctrl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const isQuestion = toolName === "AskUserQuestion";
      this.emit(makeRpcNotification(isQuestion ? "question/request" : "permission/request", {
        threadId: this.session.sessionId,
        turnId,
        requestId,
        toolName,
        input,
      }));
      return new Promise((resolve) => {
        const onAbort = () => {
          this.pendingControls.delete(requestId);
          resolve({ behavior: "deny", message: "Turn aborted before decision" });
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (options?.signal) {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
        this.pendingControls.set(requestId, {
          kind: isQuestion ? "question" : "permission",
          resolve: (decision) => {
            controller.signal.removeEventListener("abort", onAbort);
            this.pendingControls.delete(requestId);
            resolve(decision);
          },
        });
      });
    };

    const queryHandle = this.sdk.query({
      prompt,
      options: {
        cwd: this.session.cwd,
        model: params.model || this.session.model || undefined,
        effort: params.effort || this.session.effort || undefined,
        permissionMode: params.permissionMode || this.session.permissionMode || "default",
        systemPrompt: this.session.systemPrompt || undefined,
        resume: this.session.forkedFrom || this.session.sessionId,
        forkSession: Boolean(this.session.forkedFrom),
        persistSession: true,
        pathToClaudeCodeExecutable: this.executablePath,
        env: scopedEnv,
        abortController: controller,
        canUseTool,
      },
    });

    this.activeTurn = { turnId, controller, query: queryHandle };
    this.emit(makeRpcNotification("turn/started", {
      threadId: this.session.sessionId,
      turnId,
      sendId: params.sendId || null,
    }));

    void this.#drainTurn(this.session.sessionId, turnId, queryHandle);
    return {
      threadId: this.session.sessionId,
      turnId,
      sendId: params.sendId || "",
    };
  }

  async #drainTurn(threadId, turnId, queryHandle) {
    try {
      for await (const msg of queryHandle) {
        if (this.closed) break;
        if (msg?.type === "result") {
          this.emit(makeRpcNotification("usage/updated", {
            threadId,
            turnId,
            modelUsage: msg.modelUsage || null,
            usage: msg.usage || null,
            totalCostUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : null,
          }));
        } else {
          this.emit(makeRpcNotification("item/delta", {
            threadId,
            turnId,
            message: msg,
          }));
        }
      }
      if (!this.closed) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId,
          turnId,
          status: this.activeTurn?.controller.signal.aborted ? "interrupted" : "completed",
        }));
      }
    } catch (error) {
      if (!this.closed) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId,
          turnId,
          status: this.activeTurn?.controller.signal.aborted ? "interrupted" : "failed",
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    } finally {
      if (this.activeTurn?.turnId === turnId) {
        this.activeTurn = null;
      }
    }
  }

  async interruptTurn() {
    this.#requireInitialized();
    if (!this.activeTurn) {
      return { interrupted: false };
    }
    const active = this.activeTurn;
    active.controller.abort();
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
    const model = typeof params.model === "string" && params.model.trim() ? params.model.trim() : null;
    if (!model) this.#fail(RPC_ERROR.INVALID_PARAMS, "Model id is required");
    if (this.activeTurn?.query && typeof this.activeTurn.query.setModel === "function") {
      await this.activeTurn.query.setModel(model);
    }
    if (this.session) {
      this.session.model = model;
    }
    return { model };
  }

  async compactSession() {
    this.#requireInitialized();
    return { ok: true };
  }

  async resolvePendingControl(expectedKind, params = {}) {
    this.#requireInitialized();
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    const entry = this.pendingControls.get(requestId);
    if (!entry || entry.kind !== expectedKind) {
      this.#fail(RPC_ERROR.INVALID_PARAMS, `No pending ${expectedKind} request '${requestId}'`);
    }
    entry.resolve(params.decision ?? { behavior: "deny", message: "No decision supplied" });
    return { ok: true, requestId };
  }

  async close() {
    if (this.closed) return { closed: true };
    this.closed = true;
    for (const [, pending] of this.pendingControls) {
      pending.resolve({ behavior: "deny", message: "Session closed" });
    }
    this.pendingControls.clear();
    if (this.activeTurn) {
      this.activeTurn.controller.abort();
      if (typeof this.activeTurn.query?.interrupt === "function") {
        try {
          await this.activeTurn.query.interrupt();
        } catch {
          // Bounded close ignores late query errors.
        }
      }
      this.activeTurn = null;
    }
    return { closed: true };
  }
}

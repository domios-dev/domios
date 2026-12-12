import crypto from "node:crypto";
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
  normalizeBillingMethod,
  validateExecutablePath,
} from "./environment.mjs";
import { MAX_PENDING_REQUESTS, RPC_ERROR, makeRpcNotification } from "./protocol.mjs";

const require = createRequire(import.meta.url);
const CONTROL_PROBE_TIMEOUT_MS = 15_000;
const HISTORY_PAGE_LIMIT = 200;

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

function mapSessionMessageToChatMsg(raw, seq) {
  if (!raw || typeof raw !== "object") return null;
  const rawType = raw.type === "user" || raw.type === "assistant" ? raw.type : null;
  if (!rawType) return null;
  const msg = raw.message && typeof raw.message === "object" ? raw.message : raw;
  let content = "";
  if (typeof msg.content === "string") {
    content = msg.content;
  } else if (Array.isArray(msg.content)) {
    content = msg.content
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        if (block.type === "text" && typeof block.text === "string") return block.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (!content) return null;
  return {
    id: typeof raw.uuid === "string" && raw.uuid ? raw.uuid : `hist-${seq}`,
    seq,
    type: rawType,
    content,
    ...(typeof raw.timestamp === "string" ? { timestamp: raw.timestamp } : {}),
  };
}

export class ClaudeSdkSessionManager {
  constructor({
    env = process.env,
    nodeVersion = process.version,
    fsPort = fs,
    sdkLoader = null,
    allocateSessionId = () => crypto.randomUUID(),
    emit = () => {},
  } = {}) {
    this.env = env;
    this.nodeVersion = nodeVersion;
    this.fsPort = fsPort;
    this.sdkLoader = sdkLoader || defaultSdkLoader(env.DOMIOS_SDK_PACKAGE || PINNED_SDK_PACKAGE);
    this.allocateSessionId = allocateSessionId;
    this.emit = emit;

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
      case "session/history":
        return this.readHistory(params);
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
    // Executable, installation, account, profile, billing choice and subscriber approval
    // are strictly host-bound via trusted process environment, never untrusted RPC params.
    const execPath = this.env.DOMIOS_CLAUDE_EXECUTABLE || "";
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

    const accountId = this.env.DOMIOS_RUNTIME_ACCOUNT_ID || "default";
    const installationId = this.env.DOMIOS_RUNTIME_INSTALLATION_ID || null;
    const launchProfile = this.env.DOMIOS_RUNTIME_LAUNCH_PROFILE || null;
    const configDir = this.env.CLAUDE_CONFIG_DIR || null;
    const endpoint = this.env.ANTHROPIC_BASE_URL || null;
    const selectedBillingMethod = normalizeBillingMethod(this.env.DOMIOS_RUNTIME_BILLING_METHOD);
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
      configDir,
      endpoint,
      cwd: typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : process.cwd(),
      isolatedAccount: accountId !== "default",
      allowInheritedApiKey: false,
      selectedBillingMethod,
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
        fork: true,
        list: true,
        close: true,
      },
      account,
    };
  }

  /**
   * Probes real `Query.initializationResult()` and `Query.accountInfo()` without sending any
   * user prompt (zero inference). Never treats ambient env vars as verified SDK authorization.
   */
  async #probeQueryAccountAndCommands() {
    if (this.activeTurn?.query) {
      const activeQuery = this.activeTurn.query;
      const info = typeof activeQuery.accountInfo === "function"
        ? await withTimeout(activeQuery.accountInfo(), CONTROL_PROBE_TIMEOUT_MS, "Query.accountInfo")
        : null;
      if (typeof activeQuery.supportedCommands === "function") {
        try {
          const cmds = await withTimeout(activeQuery.supportedCommands(), CONTROL_PROBE_TIMEOUT_MS, "Query.supportedCommands");
          if (Array.isArray(cmds)) this.cachedCommands = cmds;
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
        if (Array.isArray(init?.commands)) {
          this.cachedCommands = init.commands;
        }
      }
      if (typeof probeQuery?.supportedCommands === "function" && this.cachedCommands.length === 0) {
        try {
          const cmds = await withTimeout(
            probeQuery.supportedCommands(),
            CONTROL_PROBE_TIMEOUT_MS,
            "Query.supportedCommands",
          );
          if (Array.isArray(cmds)) this.cachedCommands = cmds;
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
    const accountLabel =
      typeof info?.email === "string" && info.email.includes("@")
        ? info.email
        : null;
    const hasAccountProof = Boolean(
      probeVerified
      && (accountLabel || billingMode !== "unknown" || info?.organization || info?.apiKeySource || info?.tokenSource),
    );
    const cliStatus = hasAccountProof
      ? "authenticated"
      : info?.loggedIn === false
        ? "signed_out"
        : "unknown";
    const sdkStatus = hasAccountProof && billingMode !== "unknown"
      ? "authorized"
      : "missing";

    this.authState = evaluateAuthAndEntitlement({
      cliAuth: { status: cliStatus },
      sdkAuth: { status: sdkStatus },
      billingMode,
      selectedBillingMethod: this.launchScope.selectedBillingMethod,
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
      if (Array.isArray(commands)) {
        this.cachedCommands = commands;
      }
    }
    return { commands: this.cachedCommands };
  }

  async startSession(params = {}) {
    this.#requireInitialized();
    const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : null;
    if (!cwd) this.#fail(RPC_ERROR.INVALID_PARAMS, "Session cwd is required");
    const sessionId = this.allocateSessionId();
    this.session = {
      sessionId,
      cwd,
      model: params.model || null,
      effort: params.effort || null,
      permissionMode: params.permissionMode || "default",
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : "",
      persisted: false,
      forkedFrom: null,
      forkConsumed: false,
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

    // Prove the persisted session transcript exists before binding a resumed session.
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

    this.session = {
      sessionId: threadId,
      cwd,
      model: params.model || null,
      effort: params.effort || null,
      permissionMode: params.permissionMode || "default",
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : "",
      persisted: true,
      forkedFrom: null,
      forkConsumed: false,
      scope: { ...this.launchScope },
    };
    this.emit(makeRpcNotification("session/updated", {
      sessionId: threadId,
      model: this.session.model,
      effort: this.session.effort,
      permissionMode: this.session.permissionMode,
    }));
    return {
      threadId,
      model: this.session.model,
      effort: this.session.effort,
      mode: this.session.permissionMode,
      account: this.authState,
    };
  }

  async forkSession(params = {}) {
    this.#requireInitialized();
    const sourceThreadId = typeof params.sourceThreadId === "string" && params.sourceThreadId.trim()
      ? params.sourceThreadId.trim()
      : null;
    if (!sourceThreadId) this.#fail(RPC_ERROR.INVALID_PARAMS, "Fork requires sourceThreadId");
    const cwd = (typeof params.cwd === "string" && params.cwd.trim()) || this.session?.cwd || this.launchScope.cwd;

    if (typeof this.sdk.forkSession === "function") {
      const forked = await this.sdk.forkSession(sourceThreadId, { dir: cwd });
      const nextId = typeof forked?.sessionId === "string" && forked.sessionId.trim()
        ? forked.sessionId.trim()
        : null;
      if (!nextId || nextId === sourceThreadId) {
        this.#fail(RPC_ERROR.INTERNAL_ERROR, "SDK forkSession did not return a distinct session id");
      }
      this.session = {
        sessionId: nextId,
        cwd,
        model: params.model || this.session?.model || null,
        effort: params.effort || this.session?.effort || null,
        permissionMode: params.permissionMode || this.session?.permissionMode || "default",
        systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : (this.session?.systemPrompt || ""),
        persisted: true,
        forkedFrom: null,
        forkConsumed: true,
        scope: { ...this.launchScope },
      };
      return {
        sourceThreadId,
        threadId: nextId,
        turnId: params.turnId || "",
      };
    }

    const nextId = this.allocateSessionId();
    this.session = {
      sessionId: nextId,
      cwd,
      model: params.model || this.session?.model || null,
      effort: params.effort || this.session?.effort || null,
      permissionMode: params.permissionMode || this.session?.permissionMode || "default",
      systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : (this.session?.systemPrompt || ""),
      persisted: false,
      forkedFrom: sourceThreadId,
      forkConsumed: false,
      scope: { ...this.launchScope },
    };
    return {
      sourceThreadId,
      threadId: nextId,
      turnId: params.turnId || "",
    };
  }

  async readHistory(params = {}) {
    this.#requireInitialized();
    const threadId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : null;
    if (!this.session || !threadId || threadId !== this.session.sessionId) {
      this.#fail(RPC_ERROR.ACCOUNT_MISMATCH, "History read requires the exact bound Claude session");
    }
    if (!this.session.persisted) {
      return {
        threadId,
        items: [],
        nextCursor: null,
      };
    }
    if (typeof this.sdk.getSessionMessages !== "function") {
      this.#fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "SDK getSessionMessages() is unavailable");
    }
    const rawMessages = await this.sdk.getSessionMessages(threadId, { dir: this.session.cwd });
    if (!Array.isArray(rawMessages)) {
      this.#fail(RPC_ERROR.INTERNAL_ERROR, "SDK getSessionMessages() returned an invalid transcript");
    }
    const mapped = [];
    for (let i = 0; i < rawMessages.length; i++) {
      const row = mapSessionMessageToChatMsg(rawMessages[i], i + 1);
      if (row) mapped.push(row);
    }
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

    // Fresh session passes `sessionId` (never `resume`); resumed session passes `resume`;
    // deferred fork passes `{ resume: source, forkSession: true }` exactly once.
    const sessionBindingOptions = {};
    if (this.session.forkedFrom && !this.session.forkConsumed) {
      sessionBindingOptions.resume = this.session.forkedFrom;
      sessionBindingOptions.forkSession = true;
      this.session.forkConsumed = true;
      this.session.forkedFrom = null;
    } else if (this.session.persisted) {
      sessionBindingOptions.resume = this.session.sessionId;
    } else {
      sessionBindingOptions.sessionId = this.session.sessionId;
    }

    const queryHandle = this.sdk.query({
      prompt,
      options: {
        cwd: this.session.cwd,
        model: params.model || this.session.model || undefined,
        effort: params.effort || this.session.effort || undefined,
        permissionMode: params.permissionMode || this.session.permissionMode || "default",
        systemPrompt: this.session.systemPrompt || undefined,
        ...sessionBindingOptions,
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

    void this.#drainTurn(turnId, queryHandle);
    return {
      threadId: this.session.sessionId,
      turnId,
      sendId: params.sendId || "",
    };
  }

  async #drainTurn(turnId, queryHandle) {
    let observedMessage = false;
    try {
      for await (const msg of queryHandle) {
        if (this.closed) break;
        observedMessage = true;
        if (typeof msg?.session_id === "string" && msg.session_id.trim()) {
          const providerId = msg.session_id.trim();
          const changed = this.session && this.session.sessionId !== providerId;
          if (this.session) {
            this.session.sessionId = providerId;
            this.session.persisted = true;
          }
          if (changed) {
            this.emit(makeRpcNotification("session/updated", {
              sessionId: providerId,
              model: this.session.model,
              effort: this.session.effort,
              permissionMode: this.session.permissionMode,
            }));
          }
        }
        const threadId = this.session?.sessionId || "";
        if (msg?.type === "result") {
          if (this.session) this.session.persisted = true;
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
      if (observedMessage && this.session) {
        this.session.persisted = true;
      }
      if (!this.closed) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId: this.session?.sessionId || "",
          turnId,
          status: this.activeTurn?.controller.signal.aborted ? "interrupted" : "completed",
        }));
      }
    } catch (error) {
      if (!this.closed) {
        this.emit(makeRpcNotification("turn/completed", {
          threadId: this.session?.sessionId || "",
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

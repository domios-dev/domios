import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import {
  compareQueryFingerprints,
  matchesReusableModel,
} from "./controls.mjs";
import { extractMsgSessionId } from "./messages.mjs";
import { classifyPromptSuggestionMessage, emitSuggestionDiagnostic } from "./promptSuggestions.mjs";
import { makeRpcNotification } from "./protocol.mjs";

export const DEFAULT_SUGGESTION_TAIL_TIMEOUT_MS = 15_000;
export const DEFAULT_IDLE_QUERY_TTL_MS = 300_000;
const SUGGESTION_TEARDOWN_TIMEOUT_MS = 2_000;

export function emptyPromptStream(signal) {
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

export function withTimeout(promise, ms, label, signal) {
  let timer;
  let abort;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { timedOut: true })), ms);
      if (signal) {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  });
}

// The CLI answers finished background work without a prompt. A subagent's frames name their parent tool.
function opensCliTurn(msg) {
  if (!msg || msg.parent_tool_use_id != null || msg.agent_id) return false;
  if (msg.type === "system") return msg.subtype === "status" && msg.status === "requesting";
  return msg.type === "stream_event" || msg.type === "assistant";
}

export async function teardownQueryHandle(iterator, queryHandle) {
  const ops = [];
  if (typeof iterator?.return === "function") {
    ops.push(Promise.resolve().then(() => iterator.return()).catch(() => {}));
  }
  if (typeof queryHandle?.close === "function") {
    ops.push(Promise.resolve().then(() => queryHandle.close()).catch(() => {}));
  }
  if (ops.length === 0) return;
  await Promise.race([
    Promise.allSettled(ops),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, SUGGESTION_TEARDOWN_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

function classifyIdleFrameKind(msg) {
  const type = typeof msg?.type === "string" ? msg.type : "";
  if (type === "system") {
    return msg?.subtype === "session_state_changed" ? "sys_state" : "sys_other";
  }
  if (type === "rate_limit_event") return "rate_limit";
  if (type === "user") return "user";
  if (type === "assistant") return "assistant";
  if (type === "stream_event") return "stream_event";
  if (type === "result") return "result";
  return "other";
}

function emptyPostResultStats() {
  return {
    idleSysState: 0,
    idleOther: 0,
    lastIdleKind: "none",
    preResultSuggestions: 0,
  };
}

const LEFT_CONVERSATION = "Claude left this conversation by itself, so its answer ends here. "
  + "Send a message to go on here, or type /clear to start fresh.";

export function createReusableQuerySession({
  queryHandle,
  channel,
  queryController,
  fingerprint,
  optionPassed = false,
  emit,
  getSecrets,
  isCurrentSession,
  isClosed,
  handleGeneration = 0,
  onIdleTaskMessage = null,
  onCliTurn = null,
  onStoppedInput = null,
  suggestionTimeoutMs = DEFAULT_SUGGESTION_TAIL_TIMEOUT_MS,
  idleTtlMs = DEFAULT_IDLE_QUERY_TTL_MS,
  onModels = null,
  onContextUsage = null,
  onDead = () => {},
}) {
  const iterator = queryHandle[Symbol.asyncIterator]();
  const observed = { model: null, permissionMode: null };
  let contextUsageInFlight = null;
  let contextUsagePending = false;
  let dead = false;
  const refreshContextUsage = () => {
    if (dead || isClosed() || !isCurrentSession(fingerprint.sessionRef)) return Promise.resolve();
    if (typeof queryHandle?.getContextUsage !== "function") return Promise.resolve();
    if (contextUsageInFlight) {
      contextUsagePending = true;
      return contextUsageInFlight;
    }
    contextUsageInFlight = Promise.resolve()
      .then(() => queryHandle.getContextUsage())
      .then((usage) => {
        if (!dead && !isClosed() && isCurrentSession(fingerprint.sessionRef) && usage) {
          onContextUsage?.(usage);
        }
      }, () => {})
      .finally(() => {
        contextUsageInFlight = null;
        if (contextUsagePending) {
          contextUsagePending = false;
          void refreshContextUsage();
        }
      });
    return contextUsageInFlight;
  };
  let initAck = typeof queryHandle?.initializationResult === "function" ? "pending" : "unsupported";
  if (initAck === "pending") {
    Promise.resolve(queryHandle.initializationResult()).then(
      (init) => {
        initAck = "ok";
        if (init?.models) onModels?.(init.models);
        void refreshContextUsage();
      },
      () => { initAck = "error"; },
    );
  }
  let distrusted = false;
  let changingSettings = false;
  let sendCount = 0;
  // Messages the person stopped that Claude may still start.
  const stoppedInputs = new Set();
  let currentTurn = null;
  let streamEndOutcome = null;
  let hostCloseReason = null;
  let suggestionWindow = null;
  let lastSuggestionDiag = null;
  let bufferedPostResultSuggestion = null;
  // A CLI turn can open while the previous turn is still being settled; its frames wait here in order.
  const heldFrames = [];
  let postResultStats = emptyPostResultStats();
  let idleTimer = null;
  let teardownPromise = null;
  let windowSeq = 0;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const recordNonSuggestionIdleFrame = (msg) => {
    const kind = classifyIdleFrameKind(msg);
    const target = suggestionWindow || postResultStats;
    if (kind === "sys_state") {
      target.idleSysState = Math.min(65535, target.idleSysState + 1);
    } else {
      target.idleOther = Math.min(65535, target.idleOther + 1);
    }
    target.lastIdleKind = kind;
  };

  const closeSuggestionWindow = (fallbackOutcome, stageAtEnd = "post_result_tail") => {
    if (!suggestionWindow) return;
    const win = suggestionWindow;
    suggestionWindow = null;
    windowSeq += 1;
    clearTimeout(win.timer);
    const outcome = fallbackOutcome === "timeout" ? win.rejectedOutcome || fallbackOutcome : fallbackOutcome;
    emitSuggestionDiagnostic(emit, true, {
      stage: "sdk_tail",
      threadId: win.threadId,
      turnId: win.turnId,
      outcome,
      mismatchCount: win.mismatchCount,
      stageAtEnd,
      idleSysState: win.idleSysState,
      idleOther: win.idleOther,
      lastIdleKind: win.lastIdleKind,
      preResultSuggestions: win.preResultSuggestions,
      initAck,
    });
    lastSuggestionDiag = {
      threadId: win.threadId,
      turnId: win.turnId,
      diagnosticsEnabled: win.diagnosticsEnabled,
      mismatchCount: win.mismatchCount,
      idleSysState: win.idleSysState,
      idleOther: win.idleOther,
      lastIdleKind: win.lastIdleKind,
      preResultSuggestions: win.preResultSuggestions,
      lateReported: false,
    };
  };

  const handleIdleMessage = (msg, beforeStreamEnd = false) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type !== "prompt_suggestion") {
      if (!dead && !isClosed() && isCurrentSession(fingerprint.sessionRef)) {
        const msgSessionId = extractMsgSessionId(msg);
        if (msgSessionId === null || msgSessionId === fingerprint.sessionId) {
          onIdleTaskMessage?.(msg, fingerprint.sessionId, handleGeneration);
        }
      }
      recordNonSuggestionIdleFrame(msg);
      return;
    }
    if (!suggestionWindow) {
      if (lastSuggestionDiag?.diagnosticsEnabled && !lastSuggestionDiag.lateReported) {
        lastSuggestionDiag.lateReported = true;
        emitSuggestionDiagnostic(emit, true, {
          stage: "sdk_tail",
          threadId: lastSuggestionDiag.threadId,
          turnId: lastSuggestionDiag.turnId,
          outcome: "rejected_late",
          mismatchCount: lastSuggestionDiag.mismatchCount,
          stageAtEnd: "idle_late",
          idleSysState: lastSuggestionDiag.idleSysState,
          idleOther: lastSuggestionDiag.idleOther,
          lastIdleKind: lastSuggestionDiag.lastIdleKind,
          preResultSuggestions: lastSuggestionDiag.preResultSuggestions,
          initAck,
        });
      }
      return;
    }
    if ((dead && !beforeStreamEnd) || isClosed() || !isCurrentSession(fingerprint.sessionRef)) {
      closeSuggestionWindow("cancelled", "post_result_tail");
      return;
    }
    const classified = classifyPromptSuggestionMessage(msg, suggestionWindow.threadId, getSecrets());
    if (classified?.kind === "accepted") {
      emit(makeRpcNotification("prompt/suggestion", {
        threadId: suggestionWindow.threadId,
        turnId: suggestionWindow.turnId,
        suggestion: classified.suggestion,
        ...(classified.uuid ? { uuid: classified.uuid } : {}),
      }));
      closeSuggestionWindow("received", "post_result_tail");
      return;
    }
    if (classified?.kind === "rejected_foreign") {
      suggestionWindow.mismatchCount = Math.min(65535, suggestionWindow.mismatchCount + 1);
      suggestionWindow.rejectedOutcome = "rejected_foreign";
    } else if (classified?.kind === "rejected_empty") {
      suggestionWindow.rejectedOutcome = suggestionWindow.rejectedOutcome || "rejected_empty";
    }
  };

  const closeInternal = (reason = "cancelled", preserveBuffered = false) => {
    dead = true;
    clearIdleTimer();
    closeSuggestionWindow(reason, "post_result_tail");
    if (!preserveBuffered) bufferedPostResultSuggestion = null;
    channel.close();
    if (!queryController.signal.aborted) {
      queryController.abort();
    }
    if (!teardownPromise) {
      teardownPromise = teardownQueryHandle(iterator, queryHandle);
    }
    return teardownPromise;
  };

  const finishTurnStream = (error) => {
    const turn = currentTurn;
    currentTurn = null;
    if (turn) {
      turn.onEnded(error);
    }
  };

  const receive = (msg) => {
    if (msg?.type === "conversation_reset") {
      // Claude left the conversation the person sees; the next message resumes that one in a new process.
      finishTurnStream(new Error(LEFT_CONVERSATION));
      void closeInternal("error");
      return;
    }
    const stopped = msg?.type === "user" && stoppedInputs.delete(msg.uuid);
    if (stopped && !currentTurn && bufferedPostResultSuggestion === null) onCliTurn?.();
    if (!currentTurn) {
      const settling = bufferedPostResultSuggestion !== null;
      if (settling && msg?.type === "prompt_suggestion") {
        if (bufferedPostResultSuggestion.length < 4) bufferedPostResultSuggestion.push(msg);
        return;
      }
      if (settling && (heldFrames.length > 0 || opensCliTurn(msg))) {
        heldFrames.push(msg);
        return;
      }
      if (opensCliTurn(msg) && !dead && !isClosed() && isCurrentSession(fingerprint.sessionRef)
        && extractMsgSessionId(msg) === fingerprint.sessionId) {
        onCliTurn?.();
      }
    }
    if (currentTurn) currentTurn.onMessage(msg);
    else handleIdleMessage(msg);
    if (stopped) onStoppedInput?.();
  };

  const armIdleTimer = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (currentTurn !== null || dead) return;
      if (hasLiveBackgroundTasks(fingerprint.sessionRef)) armIdleTimer();
      else void closeInternal("cancelled");
    }, idleTtlMs);
    idleTimer.unref?.();
  };

  void (async () => {
    let streamError = null;
    try {
      while (!dead) {
        const step = await iterator.next();
        if (step.done) break;
        if (isClosed()) break;
        const msg = step.value;
        receive(msg);
      }
    } catch (error) {
      streamError = error;
    } finally {
      streamEndOutcome = streamError ? "error" : "eof_without_frame";
      dead = true;
      clearIdleTimer();
      finishTurnStream(streamError);
      closeSuggestionWindow(streamEndOutcome, "post_result_tail");
      onDead();
      await closeInternal(streamEndOutcome, true);
    }
  })();

  const checkReuse = (nextFingerprint) => {
    if (dead) return { ok: false, reason: "dead" };
    if (isClosed()) return { ok: false, reason: "closed" };
    if (currentTurn !== null) return { ok: false, reason: "busy" };
    if (channel.isClosed()) return { ok: false, reason: "channel_closed" };
    if (queryController.signal.aborted) return { ok: false, reason: "aborted" };
    if (distrusted) return { ok: false, reason: "distrusted" };
    return compareQueryFingerprints(fingerprint, nextFingerprint, observed);
  };

  const sessionObj = {
    queryHandle,
    channel,
    activeToolHandler: null,
    activeElicitationHandler: null,
    agentToolHandler: null,
    agentElicitationHandler: null,
    isDead: () => dead,
    stopInputs: (uuids) => { for (const uuid of uuids) stoppedInputs.add(uuid); },
    /** A change without an answer leaves unknown settings behind, so the next message gets a new process. */
    distrust: () => { distrusted = true; },
    isDistrusted: () => distrusted,
    setChanging: (changing) => { changingSettings = changing; },
    isChanging: () => changingSettings,
    getSendCount: () => sendCount,
    promptSuggestionsPassed: () => Boolean(optionPassed),
    getInitAck: () => initAck,
    getHostCloseReason: () => hostCloseReason,
    checkReuse,
    canReuse: (nextFingerprint) => checkReuse(nextFingerprint).ok,
    noteObservedState: ({ model, permissionMode } = {}) => {
      if (typeof model === "string" && model.trim()) {
        observed.model = model.trim();
      }
      if (typeof permissionMode === "string" && permissionMode.trim()) {
        observed.permissionMode = permissionMode.trim();
      }
    },
    runsModel: (model) => matchesReusableModel(fingerprint.model, observed.model, model),
    liveSettings: () => ({
      model: observed.model || fingerprint.model,
      effort: fingerprint.effort,
      permissionMode: observed.permissionMode || fingerprint.permissionMode,
      allowDangerouslySkipPermissions: fingerprint.allowDangerouslySkipPermissions,
    }),
    adoptSettings: (settings) => {
      Object.assign(fingerprint, settings);
      if ("model" in settings) observed.model = null;
      if ("permissionMode" in settings) observed.permissionMode = settings.permissionMode || null;
    },
    /** Latches late-arriving account metadata so a later change to another account is caught. */
    adoptAuth: (nextAuth) => {
      if (!fingerprint?.auth || !nextAuth) return;
      if ((!fingerprint.auth.billingMode || fingerprint.auth.billingMode === "unknown")
        && nextAuth.billingMode && nextAuth.billingMode !== "unknown") {
        fingerprint.auth.billingMode = nextAuth.billingMode;
      }
      for (const field of ["accountLabel", "organization", "credentialFingerprint"]) {
        if (!fingerprint.auth[field] && nextAuth[field]) fingerprint.auth[field] = nextAuth[field];
      }
    },
    updateSessionId: (nextSessionId) => {
      if (typeof nextSessionId === "string" && nextSessionId) {
        fingerprint.sessionId = nextSessionId;
      }
    },
    beginTurn: ({ onMessage, onEnded, sendsPrompt = true }) => {
      clearIdleTimer();
      closeSuggestionWindow("cancelled", "post_result_tail");
      lastSuggestionDiag = null;
      bufferedPostResultSuggestion = [];
      postResultStats = emptyPostResultStats();
      if (sendsPrompt) {
        sendCount = Math.min(65535, sendCount + 1);
        // Claude may join an old message with this one, and stopping it would stop both.
        stoppedInputs.clear();
      }
      currentTurn = { onMessage, onEnded };
      return sendCount;
    },
    detachCurrentTurn: (preResultSuggestions = 0) => {
      currentTurn = null;
      postResultStats.preResultSuggestions = Math.min(65535, Math.max(0, Number(preResultSuggestions) || 0));
    },
    finishTurn: ({ keepAlive, armSuggestion = null }) => {
      currentTurn = null;
      sessionObj.activeToolHandler = null;
      sessionObj.activeElicitationHandler = null;
      const buffered = bufferedPostResultSuggestion || [];
      bufferedPostResultSuggestion = null;
      const stats = postResultStats;
      postResultStats = emptyPostResultStats();
      if (armSuggestion) {
        const mySeq = ++windowSeq;
        const win = {
          seq: mySeq,
          threadId: armSuggestion.threadId,
          turnId: armSuggestion.turnId,
          diagnosticsEnabled: Boolean(armSuggestion.diagnosticsEnabled),
          mismatchCount: 0,
          rejectedOutcome: null,
          idleSysState: stats.idleSysState,
          idleOther: stats.idleOther,
          lastIdleKind: stats.lastIdleKind,
          preResultSuggestions: stats.preResultSuggestions,
          timer: null,
        };
        suggestionWindow = win;
        if (keepAlive || streamEndOutcome === "eof_without_frame") {
          for (const msg of buffered) {
            if (!suggestionWindow) break;
            handleIdleMessage(msg, true);
          }
        }
        if (suggestionWindow && keepAlive && !dead && !isClosed()) {
          win.timer = setTimeout(() => {
            if (suggestionWindow?.seq !== mySeq) return;
            closeSuggestionWindow("timeout", "post_result_tail");
          }, suggestionTimeoutMs);
          win.timer.unref?.();
        }
      }
      if (!keepAlive || dead || isClosed()) {
        return closeInternal(streamEndOutcome || "cancelled");
      }
      armIdleTimer();
      for (const msg of heldFrames.splice(0)) receive(msg);
      return Promise.resolve();
    },
    refreshContextUsage,
    close: (reason = "cancelled") => {
      sessionObj.activeToolHandler = null;
      sessionObj.activeElicitationHandler = null;
      if (!dead) hostCloseReason = reason;
      finishTurnStream(null);
      return closeInternal(reason);
    },
  };

  return sessionObj;
}

import fs from "node:fs";
import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { compactionFailure } from "./claudeNotices.mjs";
import { buildTurnQueryOptions } from "./controls.mjs";
import { extractMsgSessionId } from "./messages.mjs";
import { RPC_ERROR, makeRpcNotification, redactText } from "./protocol.mjs";
import { QUERY_TEARDOWN_TIMEOUT_MS, teardownQueryHandle, withTimeout } from "./queryLifecycle.mjs";
import { handleSystemMessage } from "./stream.mjs";
import { findTranscript, readWindow } from "./transcriptWindow.mjs";

function extractSummaryText(record) {
  const msg = record?.message && typeof record.message === "object" ? record.message : record;
  if (typeof msg?.content === "string") return msg.content.trim();
  if (Array.isArray(msg?.content)) {
    return msg.content
      .filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n")
      .trim();
  }
  return "";
}

async function readStoredCompactionSummary(scopedEnv, session, sessionId, boundaryId, secrets) {
  if (!session?.cwd || !boundaryId) return "";
  let handle = null;
  try {
    const file = await findTranscript(scopedEnv ?? {}, { cwd: session.cwd, sessionId });
    if (!file) return "";
    handle = await fs.promises.open(file, "r");
    const { records } = await readWindow(handle, null);
    const boundaryIndex = records.findLastIndex(({ record }) =>
      record.type === "system" && record.subtype === "compact_boundary" && record.uuid === boundaryId);
    if (boundaryIndex < 0) return "";
    for (const { record: rec } of records.slice(boundaryIndex + 1)) {
      if (rec.type === "system" && rec.subtype === "compact_boundary") break;
      if (rec.type !== "user") continue;
      if (rec.isCompactSummary === true || rec.is_compact_summary === true) {
        const text = extractSummaryText(rec);
        if (text) return redactText(text, secrets);
      }
    }
    return "";
  } catch {
    return "";
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore transcript handle close error.
      }
    }
  }
}

/** Settles on the first own-session boundary or terminal result, even if the SDK keeps its stream open. */
export async function runCompaction({
  sdk, session, executablePath, scopedEnv, prepare, streamContext, fail, typed = false,
  lifecycle = new AbortController().signal, expiresAtMs, timeoutMs = 29_500, ownCleanup = () => {},
}) {
  const controller = new AbortController();
  const startedAt = new Date().toISOString();
  const compactTurnId = `compact-${Date.now().toString(36)}`;
  const threadId = session.sessionId;
  let compactQuery;
  let iterator;
  let boundary;
  let boundaryId;
  let commandAdvertised = null;
  let sawAssistant = false;
  let admitted = false;
  let outcome = "stream_ended";
  let reason = "";
  let commandReason = "";
  let summaryText = "";

  const stopQuery = () => {
    controller.abort();
    const query = compactQuery;
    const stream = iterator;
    compactQuery = undefined;
    iterator = undefined;
    if (query) ownCleanup(teardownQueryHandle(stream, query));
  };
  const expired = () => expiresAtMs !== undefined && Date.now() >= expiresAtMs;
  let settleCancellation;
  const cancelled = new Promise((resolve) => { settleCancellation = resolve; });
  const sessionEnded = () => settleCancellation("session_ended");
  lifecycle.addEventListener("abort", sessionEnded, { once: true });
  const delay = expiresAtMs === undefined ? timeoutMs : Math.max(0, Math.min(300_000, expiresAtMs - Date.now()));
  const timer = setTimeout(() => settleCancellation("deadline"), delay);
  const diagnostic = (code) => ({
    diagnostic: code,
    compactAdmitted: admitted,
    compactCommandAdvertised: commandAdvertised,
    compactAssistantSeen: sawAssistant,
    compactBoundarySeen: Boolean(boundary),
  });
  const unconfirmed = () => fail(
    RPC_ERROR.INTERNAL_ERROR, "Claude did not confirm compaction before the request timed out.", diagnostic("deadline"),
  );
  const emit = (frame) => {
    if (expired()) unconfirmed();
    streamContext.emit(frame);
  };

  const insufficientHistory = (text) =>
    typeof text === "string" && /^Not enough messages to compact[.!]?$/i.test(text.trim());

  async function consume() {
    if (prepare) {
      const preparing = prepare(controller.signal);
      ownCleanup(preparing);
      scopedEnv = await preparing;
    }
    if (controller.signal.aborted || lifecycle.aborted || expired()) return;
    admitted = true;
    compactQuery = sdk.query({
      prompt: "/compact",
      options: buildTurnQueryOptions({
        session,
        sessionBindingOptions: { resume: threadId },
        promptSuggestionsEnabled: false,
        executablePath,
        scopedEnv,
        abortController: controller,
        canUseTool: async () => ({ behavior: "deny", message: "Compaction runs no tools" }),
      }),
    });
    const stream = compactQuery[Symbol.asyncIterator]();
    iterator = stream;
    while (!controller.signal.aborted) {
      const { done, value: msg } = await stream.next();
      if (done || controller.signal.aborted || lifecycle.aborted || expired()) return;
      if (extractMsgSessionId(msg) !== threadId) continue;
      if (msg.type === "system" && msg.subtype === "compact_boundary") {
        boundary = msg;
        boundaryId = typeof msg.uuid === "string" && msg.uuid ? msg.uuid : undefined;
        stopQuery();
        // Streamed summary messages carry no boundary UUID.
        summaryText = await withTimeout(
          readStoredCompactionSummary(scopedEnv, session, threadId, boundaryId, streamContext.secrets),
          250, "Compaction summary",
        ).catch(() => "");
        return;
      }
      if (msg.type === "system" && msg.subtype === "init" && Array.isArray(msg.slash_commands)) {
        commandAdvertised = msg.slash_commands.some((name) => name === "compact" || name === "/compact");
      } else if (msg.type === "assistant") {
        sawAssistant = true;
      } else if (msg.type === "system" && msg.subtype === "status" && msg.compact_result === "failed") {
        outcome = "status_failed";
        reason = msg.compact_error || reason;
        return;
      } else if (msg.type === "system" && msg.subtype === "local_command_output" && typeof msg.content === "string") {
        const output = msg.content.replace(/<\/?local-command-(?:stdout|stderr)>/g, "").trim();
        commandReason = output || commandReason;
        if (commandReason && outcome !== "stream_ended") return;
      } else if (msg.type === "result") {
        const failed = msg.is_error === true || (msg.subtype && msg.subtype !== "success");
        outcome = failed ? "result_error" : (sawAssistant ? "assistant_without_boundary" : "result_without_boundary");
        reason = msg.errors?.[0] || (!sawAssistant || failed ? msg.result : "") || reason;
        if (commandReason) return;
      }
    }
  }

  try {
    let cancellation;
    try {
      cancellation = lifecycle.aborted || expired() ? undefined : await Promise.race([
        consume().finally(() => { stopQuery(); }),
        cancelled,
      ]);
    } catch (error) {
      if (!expired() && !lifecycle.aborted) {
        if (!admitted) throw error;
        if (outcome === "stream_ended" && !commandReason) {
          fail(RPC_ERROR.INTERNAL_ERROR, redactText(error?.message ?? error, streamContext.secrets), diagnostic("sdk_error"));
        }
      }
    }
    if (lifecycle.aborted) {
      if (lifecycle.reason === "interrupted") {
        fail(RPC_ERROR.INTERNAL_ERROR, "Compaction was stopped.", diagnostic("interrupted"));
      }
      fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "The Claude session closed or changed during compaction.", diagnostic("session_ended"));
    }
    if (cancellation === "deadline" || expired()) {
      unconfirmed();
    }
    if (!boundary) {
      if (outcome !== "status_failed" || !reason) reason = commandReason || reason;
      if (insufficientHistory(reason)) {
        outcome = "insufficient_history";
      }
      const message = reason ? compactionFailure(reason)
        : "Claude ended the compaction request without confirming that the context was compacted.";
      fail(RPC_ERROR.INTERNAL_ERROR, redactText(message, streamContext.secrets), diagnostic(outcome));
    }

    handleSystemMessage({ ...streamContext, emit }, threadId, compactTurnId, boundary);
    if (typed) {
      emit(makeRpcNotification("item/completed", {
        threadId,
        turnId: compactTurnId,
        item: { id: `${compactTurnId}:user`, type: "user", content: "/compact", timestamp: startedAt },
      }));
    }
    emit(makeRpcNotification("item/completed", {
      threadId,
      turnId: compactTurnId,
      item: {
        id: boundaryId ?? `${compactTurnId}:compact`,
        type: "system",
        systemSubtype: "compact_boundary",
        timelineMarker: { kind: "context_compaction" },
        content: summaryText || "Context compacted",
        ...(summaryText ? { isCompactSummary: true, collapsed: true } : {}),
        ...(!typed ? { fromContext: "auto_compact" } : {}),
        timestamp: new Date().toISOString(),
      },
    }));
    return { ok: true, compacted: true, ...diagnostic("boundary") };
  } finally {
    clearTimeout(timer);
    lifecycle.removeEventListener("abort", sessionEnded);
    stopQuery();
  }
}

export function startSessionCompaction({
  params, session, sdk, executablePath, getOperation, setOperation, isBusy, streamContext, fail,
  settingsQueue, getAccount, authorize, closeIdleQuery, turnEnv,
}) {
  const refuse = (code, message, diagnostic) => fail(code, message, { diagnostic, compactAdmitted: false });
  if (!session || (params.threadId && params.threadId !== session.sessionId)) {
    refuse(RPC_ERROR.INVALID_PARAMS, "No matching Claude SDK session", "binding_mismatch");
  }
  if (!session.persisted) {
    refuse(RPC_ERROR.INVALID_PARAMS, "Cannot compact a session before its first turn", "unpersisted");
  }
  if (getOperation()) {
    refuse(RPC_ERROR.BACKPRESSURE, "Context compaction is already in progress", "already_running");
  }
  const requireIdle = () => {
    if (isBusy()) refuse(RPC_ERROR.BACKPRESSURE, "Compaction requires an idle session", "busy");
    if (hasLiveBackgroundTasks(session)) {
      refuse(RPC_ERROR.BACKPRESSURE,
        "Compacting now would stop Claude's background work. Wait for it to finish or stop it, then try again.",
        "background_work");
    }
  };
  requireIdle();
  const controller = new AbortController();
  const operation = {
    controller,
    cleanup: new Set(),
    done: null,
  };
  setOperation(operation);
  const result = runCompaction({
    sdk, session, executablePath,
    prepare: async (signal) => {
      await settingsQueue;
      signal.throwIfAborted();
      requireIdle();
      const auth = await getAccount(signal);
      signal.throwIfAborted();
      try {
        authorize(auth);
      } catch (error) {
        refuse(error.rpcCode ?? RPC_ERROR.INTERNAL_ERROR, error.message, "authority_refused");
      }
      requireIdle();
      await closeIdleQuery();
      signal.throwIfAborted();
      return turnEnv(auth);
    },
    streamContext,
    lifecycle: controller.signal,
    ownCleanup: (work) => {
      operation.cleanup.add(work);
      const clear = () => operation.cleanup.delete(work);
      void work.then(clear, clear);
    },
    timeoutMs: Number.isSafeInteger(params.hostCompactTimeoutMs) && params.hostCompactTimeoutMs > 0
      ? Math.min(params.hostCompactTimeoutMs, 299_500) : undefined,
    expiresAtMs: Number.isSafeInteger(params.hostCompactExpiresAtMs) ? params.hostCompactExpiresAtMs : undefined,
    fail, typed: params.typed === true,
  });
  const settle = async () => {
    controller.abort();
    if (operation.cleanup.size) {
      await withTimeout(Promise.allSettled(operation.cleanup), QUERY_TEARDOWN_TIMEOUT_MS, "Compaction teardown").catch(() => {});
    }
    if (getOperation() === operation) setOperation(null);
  };
  operation.done = result.then(settle, settle);
  return result;
}

/** Holds a turn start until an active or tearing-down compaction settles, unless stopped or closed. */
export async function awaitCompactionBeforeTurn({
  getOperation, starting, isClosed, getSession, requireInitialized, cancel, fail,
}) {
  while (getOperation() && !starting.stopped && !isClosed() && getSession() === starting.sessionRef) {
    await Promise.race([getOperation().done, starting.stopSignal]);
  }
  starting.waitingForCompaction = false;
  requireInitialized();
  if (starting.stopped) return { ...cancel(), status: "interrupted" };
  if (getSession() !== starting.sessionRef) {
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude session changed before turn started");
  }
  return null;
}

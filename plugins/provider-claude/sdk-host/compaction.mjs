import fs from "node:fs";
import { compactionFailure } from "./claudeNotices.mjs";
import { buildTurnQueryOptions } from "./controls.mjs";
import { extractMsgSessionId } from "./messages.mjs";
import { RPC_ERROR, makeRpcNotification, redactText } from "./protocol.mjs";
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
  lifecycle = new AbortController().signal, timeoutMs = 29_500,
}) {
  const controller = new AbortController();
  const startedAt = new Date().toISOString();
  const compactTurnId = `compact-${Date.now().toString(36)}`;
  const threadId = session.sessionId;
  let compactQuery;
  let boundary;
  let boundaryId;
  let commandAdvertised = null;
  let sawAssistant = false;
  let admitted = false;
  let outcome = "stream_ended";
  let reason = "";
  let summaryText = "";

  const stopQuery = () => {
    controller.abort();
    const query = compactQuery;
    compactQuery = undefined;
    if (typeof query?.close === "function") {
      try { void Promise.resolve(query.close()).catch(() => {}); } catch {}
    }
  };
  let settleCancellation;
  const cancelled = new Promise((resolve) => { settleCancellation = resolve; });
  const sessionEnded = () => settleCancellation("session_ended");
  lifecycle.addEventListener("abort", sessionEnded, { once: true });
  const timer = setTimeout(() => settleCancellation("deadline"), timeoutMs);
  const diagnostic = (code) => ({
    diagnostic: code,
    compactAdmitted: admitted,
    compactCommandAdvertised: commandAdvertised,
    compactAssistantSeen: sawAssistant,
    compactBoundarySeen: Boolean(boundary),
  });

  async function consume() {
    if (prepare) scopedEnv = await prepare();
    if (controller.signal.aborted || lifecycle.aborted) return;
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
    while (!controller.signal.aborted) {
      const { done, value: msg } = await stream.next();
      if (done || controller.signal.aborted || lifecycle.aborted) return;
      if (extractMsgSessionId(msg) !== threadId) continue;
      if (msg.type === "system" && msg.subtype === "compact_boundary") {
        boundary = msg;
        boundaryId = typeof msg.uuid === "string" && msg.uuid ? msg.uuid : undefined;
        handleSystemMessage(streamContext, threadId, compactTurnId, boundary);
        stopQuery();
        // Streamed summary messages carry no boundary UUID.
        summaryText = await readStoredCompactionSummary(
          scopedEnv, session, threadId, boundaryId, streamContext.secrets,
        );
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
        reason = msg.content.replace(/<\/?local-command-(?:stdout|stderr)>/g, "").trim() || reason;
      } else if (msg.type === "result") {
        const failed = msg.is_error === true || (msg.subtype && msg.subtype !== "success");
        outcome = failed ? "result_error" : (sawAssistant ? "assistant_without_boundary" : "result_without_boundary");
        reason = msg.errors?.[0] || (!sawAssistant || failed ? msg.result : "") || reason;
        return;
      }
    }
  }

  try {
    let cancellation;
    try {
      cancellation = lifecycle.aborted ? "session_ended" : await Promise.race([consume(), cancelled]);
    } catch (error) {
      if (!admitted) throw error;
      fail(RPC_ERROR.INTERNAL_ERROR, redactText(error?.message ?? error, streamContext.secrets), diagnostic("sdk_error"));
    }
    if (lifecycle.aborted) {
      fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "The Claude session closed or changed during compaction.", diagnostic("session_ended"));
    }
    if (!boundary) {
      if (typeof reason === "string" && /^Not enough messages to compact[.!]?$/i.test(reason.trim())) {
        outcome = "insufficient_history";
      }
      const message = cancellation === "deadline"
        ? "Claude did not confirm compaction before the request timed out."
        : reason ? compactionFailure(reason)
        : "Claude ended the compaction request without confirming that the context was compacted.";
      fail(RPC_ERROR.INTERNAL_ERROR, redactText(message, streamContext.secrets), diagnostic(cancellation ?? outcome));
    }

    if (typed) {
      streamContext.emit(makeRpcNotification("item/completed", {
        threadId,
        turnId: compactTurnId,
        item: { id: `${compactTurnId}:user`, type: "user", content: "/compact", timestamp: startedAt },
      }));
    }
    streamContext.emit(makeRpcNotification("item/completed", {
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

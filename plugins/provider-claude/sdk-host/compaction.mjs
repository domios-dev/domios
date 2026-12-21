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

/** Runs /compact in a query of its own on an idle session and waits for the CLI to confirm it. */
export async function runCompaction({
  sdk, session, executablePath, scopedEnv, streamContext, isClosed, fail, typed = false,
}) {
  const controller = new AbortController();
  const startedAt = new Date().toISOString();
  const compactTurnId = `compact-${Date.now().toString(36)}`;
  const compactQuery = sdk.query({
    prompt: "/compact",
    // The turn's own options: other tools, mode or effort miss the prompt cache and re-read it all.
    options: buildTurnQueryOptions({
      session,
      sessionBindingOptions: { resume: session.sessionId },
      promptSuggestionsEnabled: false,
      executablePath,
      scopedEnv,
      abortController: controller,
      canUseTool: async () => ({ behavior: "deny", message: "Compaction runs no tools" }),
    }),
  });

  const expectedSessionId = session.sessionId;
  let boundary = null;
  let summaryText = "";
  let failure = null;
  let commandOutput = null;
  try {
    for await (const msg of compactQuery) {
      if (isClosed()) break;
      const msgSessionId = extractMsgSessionId(msg);
      if (msgSessionId !== expectedSessionId) continue;
      if (msg?.type === "system" && msg.subtype === "compact_boundary") {
        boundary = msg;
      } else if (msg?.type === "user" && (msg.isCompactSummary === true || msg.is_compact_summary === true)) {
        const text = extractSummaryText(msg);
        if (text) summaryText = redactText(text, streamContext.secrets);
      } else if (msg?.type === "result" && (msg.is_error === true || (msg.subtype && msg.subtype !== "success"))) {
        failure ??= msg.errors?.[0] ?? msg.result ?? null;
      } else if (msg?.type === "system" && msg.subtype === "status" && msg.compact_result === "failed") {
        failure = msg.compact_error || failure;
      } else if (msg?.type === "system" && msg.subtype === "local_command_output" && typeof msg.content === "string") {
        commandOutput = msg.content.replace(/<\/?local-command-(?:stdout|stderr)>/g, "").trim() || commandOutput;
      }
    }
    if (isClosed()) {
      fail(RPC_ERROR.INTERNAL_ERROR, "The Claude session closed before compaction was confirmed.");
    }
    if (!boundary) {
      const reason = failure || commandOutput;
      const message = reason
        ? compactionFailure(reason)
        : "Claude ended the compaction request without confirming that the context was compacted.";
      fail(RPC_ERROR.INTERNAL_ERROR, redactText(message, streamContext.secrets));
    }

    const storedBoundaryId = typeof boundary.uuid === "string" && boundary.uuid ? boundary.uuid : null;
    const boundaryId = storedBoundaryId ?? `${compactTurnId}:compact`;
    if (!summaryText) {
      summaryText = await readStoredCompactionSummary(
        scopedEnv, session, expectedSessionId, storedBoundaryId, streamContext.secrets,
      );
    }
    if (isClosed()) {
      fail(RPC_ERROR.INTERNAL_ERROR, "The Claude session closed before the compaction result could be published.");
    }
    handleSystemMessage(streamContext, expectedSessionId, compactTurnId, boundary);
    if (typed) {
      streamContext.emit(makeRpcNotification("item/completed", {
        threadId: expectedSessionId,
        turnId: compactTurnId,
        item: {
          id: `${compactTurnId}:user`,
          type: "user",
          content: "/compact",
          timestamp: startedAt,
        },
      }));
    }
    streamContext.emit(makeRpcNotification("item/completed", {
      threadId: expectedSessionId,
      turnId: compactTurnId,
      item: {
        id: boundaryId,
        type: "system",
        systemSubtype: "compact_boundary",
        timelineMarker: { kind: "context_compaction" },
        content: summaryText || "Context compacted",
        ...(summaryText ? { isCompactSummary: true, collapsed: true } : {}),
        ...(!typed ? { fromContext: "auto_compact" } : {}),
        timestamp: new Date().toISOString(),
      },
    }));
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

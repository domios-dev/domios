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
  if (!session?.cwd) return "";
  let handle = null;
  try {
    const file = await findTranscript(scopedEnv ?? {}, { cwd: session.cwd, sessionId });
    if (!file) return "";
    handle = await fs.promises.open(file, "r");
    const { records } = await readWindow(handle, null);
    let startIndex = 0;
    if (boundaryId) {
      for (let i = records.length - 1; i >= 0; i -= 1) {
        if (records[i]?.record?.uuid === boundaryId) {
          startIndex = i + 1;
          break;
        }
      }
    }
    for (let i = records.length - 1; i >= startIndex; i -= 1) {
      const rec = records[i]?.record;
      if (!rec || rec.type !== "user") continue;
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

function createCompactionTracker({ compactTurnId, expectedSessionId, streamContext }) {
  const state = {
    sawBoundary: false,
    boundaryId: `${compactTurnId}:compact`,
    summaryText: "",
    sawOwnResult: false,
    failure: null,
    refused: false,
    done: false,
  };
  const onMessage = (msg) => {
    const msgSessionId = extractMsgSessionId(msg);
    if (msgSessionId !== expectedSessionId) return false;
    if (msg?.type === "system" && msg.subtype === "compact_boundary") {
      state.sawBoundary = true;
      if (typeof msg.uuid === "string" && msg.uuid) state.boundaryId = msg.uuid;
      handleSystemMessage(streamContext, expectedSessionId, compactTurnId, msg);
      return true;
    }
    if (msg?.type === "user" && (msg.isCompactSummary === true || msg.is_compact_summary === true)) {
      const text = extractSummaryText(msg);
      if (text) state.summaryText = redactText(text, streamContext.secrets);
      return true;
    }
    if (msg?.type === "result" && msg.is_error !== true && (!msg.subtype || msg.subtype === "success")) {
      state.sawOwnResult = true;
      state.done = true;
      return true;
    }
    if (msg?.type === "result") {
      state.failure ??= msg.errors?.[0] ?? msg.result ?? null;
      state.done = true;
      return true;
    }
    if (msg?.type === "system" && msg.subtype === "status" && msg.compact_result === "failed") {
      state.failure = msg.compact_error ?? null;
      state.refused = true;
      state.done = true;
      return true;
    }
    return false;
  };
  return { state, onMessage };
}

async function finishCompaction({
  state, scopedEnv, session, expectedSessionId, compactTurnId, startedAt, streamContext, isClosed, fail, typed,
}) {
  if (!isClosed() && !state.sawBoundary && (state.refused || !state.sawOwnResult)) {
    fail(RPC_ERROR.INTERNAL_ERROR, redactText(compactionFailure(state.failure), streamContext.secrets));
  }
  if (!isClosed()) {
    let summaryText = state.summaryText;
    if (!summaryText) {
      summaryText = await readStoredCompactionSummary(
        scopedEnv,
        session,
        expectedSessionId,
        state.sawBoundary ? state.boundaryId : null,
        streamContext.secrets,
      );
    }
    const completedAt = new Date().toISOString();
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
        id: state.boundaryId,
        type: "system",
        systemSubtype: "compact_boundary",
        timelineMarker: { kind: "context_compaction" },
        content: summaryText || "Context compacted",
        ...(summaryText ? { isCompactSummary: true, collapsed: true } : {}),
        ...(!typed ? { fromContext: "auto_compact" } : {}),
        timestamp: completedAt,
      },
    }));
    if (!state.sawBoundary) {
      streamContext.emit(makeRpcNotification("compaction/completed", {
        threadId: expectedSessionId,
        itemId: state.boundaryId,
      }));
    }
  }
  return { ok: true, compacted: true };
}

/** Runs a typed /compact on the already-running process so background work stays alive. */
export async function runLiveCompaction({
  reusable, session, scopedEnv, streamContext, userMessage, isClosed, fail, onIdleFrame = null,
}) {
  const startedAt = new Date().toISOString();
  const compactTurnId = `compact-${Date.now().toString(36)}`;
  const expectedSessionId = session.sessionId;
  const { state, onMessage } = createCompactionTracker({ compactTurnId, expectedSessionId, streamContext });
  let streamEnded = false;
  reusable.activeToolHandler = async () => ({ behavior: "deny", message: "Compaction runs no tools" });
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (err) => {
        if (settled) return;
        settled = true;
        reusable.detachCurrentTurn(0);
        if (err) reject(err);
        else resolve();
      };
      reusable.beginTurn({
        sendsPrompt: true,
        onMessage: (msg) => {
          if (isClosed()) { settle(); return; }
          if (!onMessage(msg)) onIdleFrame?.(msg);
          if (state.done) settle();
        },
        onEnded: (error) => {
          streamEnded = true;
          settle(error || null);
        },
      });
      if (!reusable.channel.push(userMessage)) {
        settle(new Error("Claude SDK prompt channel closed before compaction"));
      }
    });
  } finally {
    const keepAlive = !streamEnded && !reusable.isDead() && !isClosed();
    void reusable.finishTurn({ keepAlive });
  }
  return finishCompaction({
    state, scopedEnv, session, expectedSessionId, compactTurnId, startedAt, streamContext, isClosed, fail, typed: true,
  });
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
  const { state, onMessage } = createCompactionTracker({ compactTurnId, expectedSessionId, streamContext });
  try {
    for await (const msg of compactQuery) {
      if (isClosed()) break;
      onMessage(msg);
    }
    return await finishCompaction({
      state, scopedEnv, session, expectedSessionId, compactTurnId, startedAt, streamContext, isClosed, fail, typed,
    });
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

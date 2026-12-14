import { compactionFailure } from "./claudeNotices.mjs";
import { buildTurnQueryOptions } from "./controls.mjs";
import { extractMsgSessionId } from "./messages.mjs";
import { RPC_ERROR, makeRpcNotification, redactText } from "./protocol.mjs";
import { handleSystemMessage } from "./stream.mjs";

/** Runs /compact in a query of its own on an idle session and waits for the CLI to confirm it. */
export async function runCompaction({ sdk, session, executablePath, scopedEnv, streamContext, isClosed, fail }) {
  const controller = new AbortController();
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
  let sawBoundary = false;
  let sawOwnResult = false;
  let failure = null;
  let refused = false;
  try {
    for await (const msg of compactQuery) {
      if (isClosed()) break;
      const msgSessionId = extractMsgSessionId(msg);
      if (msgSessionId !== expectedSessionId) continue;
      if (msg?.type === "system" && msg.subtype === "compact_boundary") {
        sawBoundary = true;
        handleSystemMessage(streamContext, expectedSessionId, compactTurnId, msg);
      } else if (msg?.type === "result" && msg.is_error !== true && (!msg.subtype || msg.subtype === "success")) {
        sawOwnResult = true;
      } else if (msg?.type === "result") {
        failure ??= msg.errors?.[0] ?? msg.result ?? null;
      } else if (msg?.type === "system" && msg.subtype === "status" && msg.compact_result === "failed") {
        failure = msg.compact_error ?? null;
        refused = true;
      }
    }
    if (!isClosed() && !sawBoundary && (refused || !sawOwnResult)) {
      fail(RPC_ERROR.INTERNAL_ERROR, redactText(compactionFailure(failure), streamContext.secrets));
    }
    if (!sawBoundary && !isClosed()) {
      streamContext.emit(makeRpcNotification("compaction/completed", {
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

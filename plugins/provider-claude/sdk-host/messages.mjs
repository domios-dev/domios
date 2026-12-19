import fs from "node:fs";
import path from "node:path";
import { RPC_ERROR, redactText } from "./protocol.mjs";
import { storedNotice, toolResultOutcome } from "./cliNotices.mjs";
import { computeHistoryEligibleAssistantCursors } from "./forkCursor.mjs";
import { splitMergedUserBlocks } from "./transcriptRecords.mjs";

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOOL_RESULT_CHARS = 32_768;
const COMPACTION_BUFFER_TOKENS = 33_000;
const IMAGE_DISPLAY_METADATA_RE = /^\[Image:\s*original\s+\d+x\d+,\s*displayed\s+at\s+\d+x\d+\.(?:\s*Multiply\s+coordinates\s+by\s+[0-9.]+\s+to\s+map\s+to\s+original\s+image\.)?\]$/;

function fail(code, message) {
  const err = new Error(message);
  err.rpcCode = code;
  throw err;
}

export function isImageDisplayMetadata(text) {
  return typeof text === "string" && IMAGE_DISPLAY_METADATA_RE.test(text.trim());
}

export function sanitizeUserAttachmentsForHistory(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  const out = [];
  for (let i = 0; i < attachments.length && out.length < 32; i++) {
    const item = attachments[i];
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `att-${i + 1}`;
    const mimeType = typeof item.mimeType === "string" && item.mimeType.trim()
      ? item.mimeType.trim()
      : "application/octet-stream";
    const entry = { id, mimeType };
    if (typeof item.path === "string" && item.path.trim()) entry.path = item.path.trim();
    if (typeof item.url === "string" && item.url.trim()) entry.url = item.url.trim();
    if (typeof item.filename === "string" && item.filename.trim()) entry.filename = item.filename.trim();
    if (typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0) entry.size = item.size;
    out.push(entry);
  }
  return out;
}

function readAttachmentBytes(attachment, fsPort, maxBytes) {
  if (typeof attachment.data === "string" && attachment.data.length > 0) {
    const raw = attachment.data.replace(/^data:[^;]+;base64,/i, "");
    const buf = Buffer.from(raw, "base64");
    if (buf.length > maxBytes) {
      fail(RPC_ERROR.INVALID_PARAMS, `Attachment '${attachment.id || "file"}' exceeds byte limit`);
    }
    return { base64: buf.toString("base64"), bytes: buf.length };
  }
  if (typeof attachment.path === "string" && attachment.path.trim()) {
    const filePath = attachment.path.trim();
    let stat;
    try {
      stat = fsPort.statSync(filePath);
    } catch {
      fail(RPC_ERROR.INVALID_PARAMS, `Attachment file is unreadable: ${path.basename(filePath)}`);
    }
    if (!stat.isFile()) {
      fail(RPC_ERROR.INVALID_PARAMS, `Attachment path is not a regular file: ${path.basename(filePath)}`);
    }
    if (stat.size > maxBytes) {
      fail(RPC_ERROR.INVALID_PARAMS, `Attachment '${path.basename(filePath)}' exceeds byte limit`);
    }
    const buf = fsPort.readFileSync(filePath);
    return { base64: buf.toString("base64"), bytes: buf.length };
  }
  return null;
}

export function buildTurnUserMessage(text, attachments = [], { sessionId = "", uuid = "", fsPort = fs } = {}) {
  const promptText = typeof text === "string" ? text : "";
  const list = Array.isArray(attachments) ? attachments : [];

  const content = [];
  const fileRefs = [];
  let totalBytes = 0;

  for (const attachment of list) {
    if (!attachment || typeof attachment !== "object") {
      fail(RPC_ERROR.INVALID_PARAMS, "Invalid attachment descriptor");
    }
    const mime = typeof attachment.mimeType === "string" ? attachment.mimeType.trim().toLowerCase() : "";
    if (mime.startsWith("image/")) {
      if (!ALLOWED_IMAGE_MIMES.has(mime)) {
        fail(RPC_ERROR.INVALID_PARAMS, `Unsupported image MIME type: ${mime}`);
      }
      const loaded = readAttachmentBytes(attachment, fsPort, MAX_IMAGE_BYTES);
      if (!loaded) {
        fail(RPC_ERROR.INVALID_PARAMS, "Image attachment has neither data nor readable local path");
      }
      totalBytes += loaded.bytes;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        fail(RPC_ERROR.INVALID_PARAMS, "Total attachment payload exceeds size budget");
      }
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: mime,
          data: loaded.base64,
        },
      });
    } else if (mime === "application/pdf") {
      const loaded = readAttachmentBytes(attachment, fsPort, MAX_DOCUMENT_BYTES);
      if (loaded && totalBytes + loaded.bytes <= MAX_TOTAL_ATTACHMENT_BYTES) {
        totalBytes += loaded.bytes;
        content.push({
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: loaded.base64,
          },
        });
      } else if (typeof attachment.path === "string" && attachment.path.trim()) {
        fileRefs.push(attachment.path.trim());
      } else {
        fail(RPC_ERROR.INVALID_PARAMS, "PDF attachment exceeds budget or lacks local path");
      }
    } else if (typeof attachment.path === "string" && attachment.path.trim()) {
      fileRefs.push(attachment.path.trim());
    } else if (typeof attachment.url === "string" && attachment.url.trim()) {
      fileRefs.push(attachment.url.trim());
    } else {
      fail(RPC_ERROR.INVALID_PARAMS, `Unsupported attachment kind: ${mime || "unknown"}`);
    }
  }

  const finalText = [
    promptText,
    ...fileRefs.map((ref) => `Attached file: ${ref}`),
  ].filter(Boolean).join("\n");

  // Images/documents precede the text block so skill/command expansion sees them cleanly.
  if (finalText || content.length === 0) {
    content.push({ type: "text", text: finalText });
  }

  return {
    type: "user",
    session_id: sessionId || "",
    parent_tool_use_id: null,
    ...(uuid ? { uuid } : {}),
    message: {
      role: "user",
      content,
    },
  };
}

export function createTurnPromptChannel({ signal = null } = {}) {
  const queue = [];
  let waiter = null;
  let closed = false;

  const wake = () => {
    if (!waiter) return;
    const fn = waiter;
    waiter = null;
    fn();
  };
  const onAbort = () => {
    closed = true;
    wake();
  };
  if (signal) {
    if (signal.aborted) closed = true;
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const push = (userMessage) => {
    if (closed || signal?.aborted) return false;
    queue.push(userMessage);
    wake();
    return true;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    wake();
  };

  const prompt = {
    async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          if (queue.length > 0) {
            yield queue.shift();
            continue;
          }
          if (closed || signal?.aborted) return;
          await new Promise((resolve) => {
            if (queue.length > 0 || closed || signal?.aborted) {
              resolve();
              return;
            }
            waiter = resolve;
          });
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };

  return { prompt, push, close, isClosed: () => closed };
}

const STDERR_BUFFER_CHARS = 8_192;
const STDERR_DETAIL_CHARS = 600;

// Redaction runs on the larger buffer, so a secret cut at its edge never reaches the shown tail.
export function createStderrTail() {
  let buffer = "";
  return {
    push: (chunk) => { buffer = (buffer + String(chunk ?? "")).slice(-STDERR_BUFFER_CHARS); },
    describe: (message, secrets = []) => {
      const detail = redactText(buffer, secrets).trim().slice(-STDERR_DETAIL_CHARS);
      return detail ? `${message}\nClaude CLI stderr: ${detail}` : message;
    },
  };
}

export function buildTurnUserPrompt(text, attachments = [], { sessionId = "", uuid = "", fsPort = fs, signal = null } = {}) {
  const userMessage = buildTurnUserMessage(text, attachments, { sessionId, uuid, fsPort });
  const channel = createTurnPromptChannel({ signal });
  channel.push(userMessage);
  return { prompt: channel.prompt, userMessage, release: channel.close };
}

export function summarizeToolCall(toolName, input) {
  const name = typeof toolName === "string" ? toolName : "tool";
  const obj = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const lower = name.toLowerCase();

  let toolKind = "generic";
  let permissionAction = "other";
  if (["read", "glob", "grep", "ls", "webfetch", "websearch", "notebookread"].includes(lower)) {
    toolKind = "read";
    permissionAction = "read";
  } else if (["edit", "write", "multiedit", "notebookedit"].includes(lower)) {
    toolKind = "edit";
    permissionAction = "write";
  } else if (["bash", "bashoutput", "killshell"].includes(lower)) {
    toolKind = "command";
    permissionAction = "command";
  } else if (["agent", "task"].includes(lower)) {
    toolKind = "agent";
    permissionAction = "other";
  }

  const argCandidate =
    typeof obj.command === "string" ? obj.command
    : typeof obj.file_path === "string" ? obj.file_path
    : typeof obj.path === "string" ? obj.path
    : typeof obj.pattern === "string" ? obj.pattern
    : typeof obj.url === "string" ? obj.url
    : typeof obj.query === "string" ? obj.query
    : typeof obj.description === "string" ? obj.description
    : "";

  const toolArgs = argCandidate ? argCandidate.slice(0, 512) : undefined;
  return { toolKind, permissionAction, toolArgs };
}

function buildDiffFromPair(filePath, oldText, newText, kind) {
  const oldLines = oldText === "" ? [] : String(oldText).replace(/\r\n/g, "\n").split("\n");
  const newLines = newText === "" ? [] : String(newText).replace(/\r\n/g, "\n").split("\n");
  const lines = [
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  return {
    path: filePath,
    kind,
    additions: newLines.length,
    deletions: oldLines.length,
    hunks: lines.length
      ? [{
          oldStart: 1,
          oldLines: oldLines.length,
          newStart: 1,
          newLines: newLines.length,
          lines,
        }]
      : [],
  };
}

export function computeToolDiffs(toolName, input, toolUseResult) {
  const obj = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const resultObj = toolUseResult && typeof toolUseResult === "object" && !Array.isArray(toolUseResult)
    ? toolUseResult
    : null;
  const filePath =
    (typeof resultObj?.filePath === "string" && resultObj.filePath)
    || (typeof obj.file_path === "string" && obj.file_path)
    || (typeof obj.path === "string" && obj.path)
    || "";

  if (resultObj && Array.isArray(resultObj.structuredPatch) && resultObj.structuredPatch.length > 0 && filePath) {
    let additions = 0;
    let deletions = 0;
    const hunks = resultObj.structuredPatch.map((hunk) => {
      const hunkLines = Array.isArray(hunk?.lines) ? hunk.lines.map(String) : [];
      for (const line of hunkLines) {
        if (line.startsWith("+")) additions++;
        else if (line.startsWith("-")) deletions++;
      }
      return {
        oldStart: Number(hunk?.oldStart) || 1,
        oldLines: Number(hunk?.oldLines) || 0,
        newStart: Number(hunk?.newStart) || 1,
        newLines: Number(hunk?.newLines) || 0,
        lines: hunkLines,
      };
    });
    const kind = resultObj.type === "create" ? "add" : "modify";
    return [{ path: filePath, kind, additions, deletions, hunks }];
  }

  if (!filePath) return undefined;
  const lower = String(toolName || "").toLowerCase();
  if (lower === "edit" && (typeof obj.old_string === "string" || typeof obj.new_string === "string")) {
    return [buildDiffFromPair(filePath, obj.old_string ?? "", obj.new_string ?? "", "modify")];
  }
  if (lower === "write" && typeof obj.content === "string") {
    return [buildDiffFromPair(filePath, "", obj.content, "add")];
  }
  if (lower === "multiedit" && Array.isArray(obj.edits) && obj.edits.length > 0) {
    const hunks = [];
    let additions = 0;
    let deletions = 0;
    for (const edit of obj.edits) {
      if (!edit || typeof edit !== "object") continue;
      const oldLines = edit.old_string ? String(edit.old_string).replace(/\r\n/g, "\n").split("\n") : [];
      const newLines = edit.new_string ? String(edit.new_string).replace(/\r\n/g, "\n").split("\n") : [];
      deletions += oldLines.length;
      additions += newLines.length;
      hunks.push({
        oldStart: 1,
        oldLines: oldLines.length,
        newStart: 1,
        newLines: newLines.length,
        lines: [...oldLines.map((l) => `-${l}`), ...newLines.map((l) => `+${l}`)],
      });
    }
    if (hunks.length > 0) {
      return [{ path: filePath, kind: "modify", additions, deletions, hunks }];
    }
  }
  return undefined;
}

export function extractToolResultText(content, secrets = []) {
  if (typeof content === "string") {
    return redactText(content, secrets).slice(0, MAX_TOOL_RESULT_CHARS);
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && !isImageDisplayMetadata(block.text)) {
        parts.push(block.text);
      }
    }
    return redactText(parts.join("\n"), secrets).slice(0, MAX_TOOL_RESULT_CHARS);
  }
  if (content && typeof content === "object") {
    try {
      return redactText(JSON.stringify(content), secrets).slice(0, MAX_TOOL_RESULT_CHARS);
    } catch {
      return "";
    }
  }
  return "";
}

export function extractContextTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const cacheCreate = typeof usage.cache_creation_input_tokens === "number" && Number.isFinite(usage.cache_creation_input_tokens)
    ? usage.cache_creation_input_tokens
    : 0;
  const cacheRead = typeof usage.cache_read_input_tokens === "number" && Number.isFinite(usage.cache_read_input_tokens)
    ? usage.cache_read_input_tokens
    : 0;
  return Math.max(0, Math.round(input + cacheCreate + cacheRead));
}

// A five-minute write bounds the whole prompt; a pure read renews the lifetime written before it.
export function promptCacheTtlMs(usage, previousTtlMs = null) {
  const written = usage?.cache_creation;
  if (Number(written?.ephemeral_5m_input_tokens) > 0) return 5 * 60_000;
  if (Number(written?.ephemeral_1h_input_tokens) > 0) return 60 * 60_000;
  if (Number(usage?.cache_creation_input_tokens) > 0) return null;
  return Number(usage?.cache_read_input_tokens) > 0 ? previousTtlMs : null;
}

export function extractModelUsageTotals(modelUsage, fallbackUsage, totalCostUsd) {
  const byModel = modelUsage && typeof modelUsage === "object" && !Array.isArray(modelUsage)
    ? Object.entries(modelUsage)
    : [];
  let rawInput = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let modelCost = 0;
  let sawModelCost = false;
  let windowTokens = 0;

  if (byModel.length > 0) {
    for (const [, entry] of byModel) {
      if (!entry || typeof entry !== "object") continue;
      rawInput += Number(entry.inputTokens) || 0;
      output += Number(entry.outputTokens) || 0;
      cacheRead += Number(entry.cacheReadInputTokens) || 0;
      cacheWrite += Number(entry.cacheCreationInputTokens) || 0;
      if (typeof entry.costUSD === "number" && Number.isFinite(entry.costUSD) && entry.costUSD >= 0) {
        modelCost += entry.costUSD;
        sawModelCost = true;
      }
      if (typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > windowTokens) {
        windowTokens = Math.round(entry.contextWindow);
      }
    }
  } else if (fallbackUsage && typeof fallbackUsage === "object") {
    rawInput = Number(fallbackUsage.input_tokens) || 0;
    output = Number(fallbackUsage.output_tokens) || 0;
    cacheRead = Number(fallbackUsage.cache_read_input_tokens) || 0;
    cacheWrite = Number(fallbackUsage.cache_creation_input_tokens) || 0;
  } else {
    return null;
  }

  const totalInput = Math.max(0, Math.round(rawInput + cacheRead + cacheWrite));
  const costUsd = typeof totalCostUsd === "number" && Number.isFinite(totalCostUsd) && totalCostUsd >= 0
    ? totalCostUsd
    : sawModelCost
      ? modelCost
      : undefined;

  return {
    input_tokens: totalInput,
    output_tokens: Math.max(0, Math.round(output)),
    cache_read_tokens: Math.max(0, Math.round(cacheRead)),
    cache_write_tokens: Math.max(0, Math.round(cacheWrite)),
    ...(costUsd !== undefined ? { cost_micros: Math.round(costUsd * 1e6) } : {}),
    ...(windowTokens > 0 ? { window_tokens: windowTokens } : {}),
  };
}

export function compactionThresholdFromWindow(autoCompactWindow, windowTokens) {
  const autoWin = Number(autoCompactWindow);
  if (!Number.isFinite(autoWin) || autoWin <= COMPACTION_BUFFER_TOKENS) return undefined;
  const threshold = Math.round(autoWin - COMPACTION_BUFFER_TOKENS);
  if (windowTokens > 0 && threshold >= windowTokens) return undefined;
  return threshold;
}

/** Reads Claude Code's reported auto-compact window and threshold from Query.getContextUsage(); never guesses. */
export function extractAutoCompactInfo(contextUsage) {
  if (!contextUsage || typeof contextUsage !== "object") return null;
  if (contextUsage.isAutoCompactEnabled === false) {
    return { enabled: false, autoCompactWindow: null, compactionThreshold: null };
  }
  const threshold = typeof contextUsage.autoCompactThreshold === "number"
    && Number.isFinite(contextUsage.autoCompactThreshold) && contextUsage.autoCompactThreshold > 0
    ? Math.round(contextUsage.autoCompactThreshold)
    : null;
  const rawWindow = typeof contextUsage.rawMaxTokens === "number"
    && Number.isFinite(contextUsage.rawMaxTokens) && contextUsage.rawMaxTokens > 0
    ? Math.round(contextUsage.rawMaxTokens)
    : typeof contextUsage.maxTokens === "number"
      && Number.isFinite(contextUsage.maxTokens) && contextUsage.maxTokens > 0
      ? Math.round(contextUsage.maxTokens)
      : null;
  if (threshold === null && rawWindow === null) return null;
  return {
    enabled: true,
    autoCompactWindow: rawWindow ?? (threshold + COMPACTION_BUFFER_TOKENS),
    compactionThreshold: threshold,
  };
}

export function resolveSessionCompactionThreshold(session, windowTokens) {
  if (!session) return undefined;
  if (typeof session.lastCompactionThreshold === "number"
    && Number.isFinite(session.lastCompactionThreshold)
    && session.lastCompactionThreshold > 0) {
    const threshold = Math.round(session.lastCompactionThreshold);
    return windowTokens > 0 && threshold >= windowTokens ? undefined : threshold;
  }
  return session.lastAutoCompactWindow
    ? compactionThresholdFromWindow(session.lastAutoCompactWindow, windowTokens)
    : undefined;
}

export function mapRateLimitEvent(info) {
  if (!info || typeof info !== "object") return null;
  const type = typeof info.rateLimitType === "string" ? info.rateLimitType : "";
  const rawUtil = typeof info.utilization === "number" && Number.isFinite(info.utilization)
    ? info.utilization
    : null;
  const status = typeof info.status === "string" ? info.status : "unknown";
  const resetsAtSec = typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) && info.resetsAt > 0
    ? info.resetsAt
    : null;
  const resetsAt = resetsAtSec !== null
    ? (resetsAtSec > 1e12 ? Math.round(resetsAtSec) : Math.round(resetsAtSec * 1000))
    : undefined;

  let window = null;
  let windowMinutes;
  if (type === "five_hour") {
    window = "primary";
    windowMinutes = 300;
  } else if (type === "seven_day" || type === "seven_day_opus" || type === "seven_day_sonnet") {
    window = { seven_day: "secondary", seven_day_opus: "model:Opus", seven_day_sonnet: "model:Sonnet" }[type];
    windowMinutes = 10080;
  } else if (type) {
    window = type.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  }

  const usedPercent = rawUtil !== null
    ? Math.max(0, Math.min(100, rawUtil <= 1 ? rawUtil * 100 : rawUtil))
    : status === "rejected"
      ? 100
      : null;

  const rateLimits = window && usedPercent !== null
    ? [{
        window,
        usedPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(windowMinutes !== undefined ? { windowMinutes } : {}),
      }]
    : [];

  return {
    rateLimits,
    status,
    resetsAt,
    rateLimitType: type || null,
  };
}

export function mapHistoryMessages(
  rawMessages,
  { isSubagent = false, secrets = [], expectedSessionId = null, mayStillEnd = () => true } = {},
) {
  if (!Array.isArray(rawMessages)) return [];
  const unanswered = new Map();
  const eligibleCursors = computeHistoryEligibleAssistantCursors(rawMessages, {
    isSubagent,
    expectedSessionId,
  });
  const rows = [];
  const toolRowsById = new Map();
  const blockCursorByMsgId = new Map();
  const seenUuidBlockByMsgId = new Map();
  let seq = 0;
  let childOrdinal = 0;

  for (let i = 0; i < rawMessages.length; i++) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== "object") continue;
    const baseId = typeof raw.uuid === "string" && raw.uuid ? raw.uuid : `hist-${i + 1}`;
    const timestamp = typeof raw.timestamp === "string" ? raw.timestamp : undefined;

    if (raw.type === "oversized_record") {
      // It may hold the result of any call before it.
      unanswered.clear();
      rows.push({
        id: baseId,
        seq: ++seq,
        type: "system",
        content: "[content truncated: history item exceeds display budget]",
        ...(timestamp ? { timestamp } : {}),
      });
      continue;
    }

    if (raw.type === "system") {
      if (raw.subtype === "compact_boundary") {
        rows.push({
          id: baseId,
          seq: ++seq,
          type: "system",
          systemSubtype: "compact_boundary",
          content: "Context compacted",
          ...(timestamp ? { timestamp } : {}),
        });
      } else if (raw.subtype === "api_error" && typeof raw.error === "string") {
        rows.push({
          id: baseId,
          seq: ++seq,
          type: "system",
          systemSubtype: "api_error",
          content: redactText(raw.error, secrets),
          ...(timestamp ? { timestamp } : {}),
        });
      }
      continue;
    }

    if (raw.type === "user") {
      const msg = raw.message && typeof raw.message === "object" ? raw.message : raw;
      if (raw.isCompactSummary === true || raw.is_compact_summary === true) {
        const text = typeof msg.content === "string" ? msg.content : "";
        if (text.trim()) {
          rows.push({
            id: baseId,
            seq: ++seq,
            type: "system",
            systemSubtype: "compact_summary",
            content: redactText(text, secrets),
            collapsed: true,
            ...(timestamp ? { timestamp } : {}),
          });
        }
        continue;
      }

      const notice = storedNotice(raw, msg.content, baseId, timestamp);
      if (notice.row) {
        rows.push({ ...notice.row, seq: ++seq });
        continue;
      }
      if (typeof msg.content === "string") {
        if (!msg.content || isImageDisplayMetadata(msg.content)) continue;
        rows.push({
          id: baseId,
          seq: ++seq,
          type: "user",
          content: msg.content,
          ...(timestamp ? { timestamp } : {}),
        });
        continue;
      }

      if (!Array.isArray(msg.content)) continue;
      const textParts = [];
      const attachments = [];
      const userParts = [];
      let imageIndex = 0;

      for (const [index, block] of msg.content.entries()) {
        if (!block || typeof block !== "object" || index === notice.skipIndex) continue;
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          const target = toolRowsById.get(block.tool_use_id);
          if (target) {
            unanswered.delete(block.tool_use_id);
            Object.assign(target, toolResultOutcome(raw, block, extractToolResultText(block.content, secrets)));
            const diffs = computeToolDiffs(target.toolName, target.toolInput, raw.tool_use_result ?? raw.toolUseResult);
            if (diffs?.length) target.fileDiffs = diffs;
          }
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          if (!isImageDisplayMetadata(block.text)) {
            textParts.push(block.text);
            userParts.push({ kind: "text", text: block.text });
          }
        } else if (block.type === "image") {
          imageIndex++;
          const mimeType = typeof block.source?.media_type === "string" ? block.source.media_type : "image/png";
          attachments.push({ id: `${baseId}:img:${imageIndex}`, mimeType });
          userParts.push({ kind: "attachment", tag: "img", mimeType });
        } else if (block.type === "document") {
          imageIndex++;
          const mimeType = typeof block.source?.media_type === "string" ? block.source.media_type : "application/pdf";
          attachments.push({ id: `${baseId}:doc:${imageIndex}`, mimeType });
          userParts.push({ kind: "attachment", tag: "doc", mimeType });
        }
      }

      const splitRows = splitMergedUserBlocks(raw, baseId, userParts);
      if (splitRows) {
        for (const entry of splitRows) {
          rows.push({
            id: entry.id,
            seq: ++seq,
            type: "user",
            content: entry.content,
            ...(entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
            ...(timestamp ? { timestamp } : {}),
          });
        }
      } else {
        const content = textParts.join("\n").trim();
        if (content || attachments.length > 0) {
          rows.push({
            id: baseId,
            seq: ++seq,
            type: "user",
            content,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(timestamp ? { timestamp } : {}),
          });
        }
      }
      if (notice.after) rows.push({ ...notice.after, seq: ++seq });
      continue;
    }

    if (raw.type === "assistant") {
      const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
        ? raw.message
        : null;
      const msg = rawMsg || raw;
      const msgId = typeof rawMsg?.id === "string" && rawMsg.id.trim() ? rawMsg.id.trim() : null;
      const rawUuid = typeof raw.uuid === "string" && raw.uuid.trim() ? raw.uuid.trim() : null;
      const cursorInfo = eligibleCursors.get(i);
      if (typeof msg.content === "string") {
        if (!msg.content) continue;
        rows.push({
          id: msgId ? `${msgId}:text:0` : baseId,
          seq: ++seq,
          type: "assistant",
          content: msg.content,
          ...(cursorInfo ? { forkCursor: cursorInfo.uuid } : {}),
          ...(timestamp ? { timestamp } : {}),
        });
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      let singleBlockIdx = null;
      if (msgId) {
        if (msg.content.length === 1) {
          const apiIdx = typeof raw.apiBlockIndex === "number"
            && Number.isSafeInteger(raw.apiBlockIndex)
            && raw.apiBlockIndex >= 0
            ? raw.apiBlockIndex
            : null;
          const uuidKey = rawUuid ? `${msgId}:${rawUuid}` : null;
          if (apiIdx !== null) {
            singleBlockIdx = apiIdx;
          } else if (uuidKey && seenUuidBlockByMsgId.has(uuidKey)) {
            singleBlockIdx = seenUuidBlockByMsgId.get(uuidKey);
          } else {
            singleBlockIdx = blockCursorByMsgId.get(msgId) ?? 0;
          }
          if (uuidKey) seenUuidBlockByMsgId.set(uuidKey, singleBlockIdx);
          blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, singleBlockIdx + 1));
        } else if (msg.content.length > 1) {
          blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, msg.content.length));
        }
      }
      for (let b = 0; b < msg.content.length; b++) {
        const block = msg.content[b];
        if (!block || typeof block !== "object") continue;
        const blockIdx = singleBlockIdx !== null ? singleBlockIdx : b;
        if (block.type === "thinking") {
          const thought = typeof block.thinking === "string" ? block.thinking : (typeof block.text === "string" ? block.text : "");
          if (!thought) continue;
          rows.push({
            id: msgId ? `${msgId}:thinking:${blockIdx}` : `${baseId}:thinking:${b}`,
            seq: ++seq,
            type: "thinking",
            content: thought,
            collapsed: true,
            ...(timestamp ? { timestamp } : {}),
          });
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          const forkCursor = cursorInfo && cursorInfo.lastTextBlockIndex === b ? cursorInfo.uuid : undefined;
          rows.push({
            id: msgId
              ? `${msgId}:text:${blockIdx}`
              : (b === 0 && msg.content.length === 1 ? baseId : `${baseId}:text:${b}`),
            seq: ++seq,
            type: "assistant",
            content: block.text,
            ...(forkCursor ? { forkCursor } : {}),
            ...(timestamp ? { timestamp } : {}),
          });
        } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          const { toolKind, toolArgs } = summarizeToolCall(block.name, block.input);
          const isAgent = toolKind === "agent" && !isSubagent;
          const diffs = computeToolDiffs(block.name, block.input, null);
          const inputObj = block.input && typeof block.input === "object" ? block.input : {};
          const row = isAgent
            ? {
                id: block.id,
                seq: ++seq,
                type: "tool_call",
                content: "",
                toolId: block.id,
                toolKind: "agent",
                toolName: "agent_activity",
                toolStatus: "completed",
                ...(toolArgs ? { toolArgs } : {}),
                // Historical child rows never carry live binding markers so replay cannot invent active work.
                toolInput: {
                  agent_ordinal: ++childOrdinal,
                  agent_state: "completed",
                  ...(typeof inputObj.description === "string" ? { agent_description: inputObj.description } : {}),
                  ...(typeof inputObj.model === "string" ? { agent_model: inputObj.model } : {}),
                },
                collapsed: true,
                ...(timestamp ? { timestamp } : {}),
              }
            : {
                id: block.id,
                seq: ++seq,
                type: "tool_call",
                content: "",
                toolId: block.id,
                toolKind,
                toolName: block.name,
                toolStatus: "completed",
                ...(toolArgs ? { toolArgs } : {}),
                toolInput: inputObj,
                ...(diffs?.length ? { fileDiffs: diffs } : {}),
                collapsed: true,
                ...(timestamp ? { timestamp } : {}),
              };
          toolRowsById.set(block.id, row);
          if (!isAgent) unanswered.set(block.id, row);
          rows.push(row);
        }
      }
    }
  }
  // The CLI records the result of a call its process took down only when the session next runs.
  for (const [id, row] of unanswered) {
    if (!mayStillEnd(id)) Object.assign(row, { toolStatus: "interrupted", toolInterrupted: true });
  }
  return rows;
}

export function extractMsgSessionId(msg) {
  return typeof msg?.session_id === "string" && msg.session_id.trim()
    ? msg.session_id.trim()
    : null;
}

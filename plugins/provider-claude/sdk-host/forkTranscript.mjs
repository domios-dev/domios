import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WINDOW_BYTES, findTranscript, lineStart, parse, readRange, readWindow } from "./transcriptWindow.mjs";

/** The largest single record a fork parses; it bounds the copy's memory, whatever the transcript's size. */
export const MAX_FORK_RECORD_BYTES = 64 * 1024 * 1024;
/** Below the daemon's own limit for a fork, so an abandoned copy never appears later. */
export const FORK_TIME_LIMIT_MS = 50_000;
const UNFINISHED_COPY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl\.partial$/;
const ABANDONED_COPY_MS = 24 * 60 * 60 * 1000;
const NEWLINE = 10;
const COPIED = new Set(["user", "assistant", "attachment", "system", "progress"]);
/** What these fields name belongs to the source session only. */
const SOURCE_ONLY = [
  "session_id", "teamName", "agentName", "sessionKind", "slug", "sourceToolAssistantUUID",
  "summarizedTurnPromptUuids", "droppedPromptUuids", "turnAttributionKey",
];

export class ForkRefused extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/** Complete lines of `[0, end)` in order, holding one read window plus at most one record. */
async function* linesForward(handle, end, checkTime) {
  let parts = [];
  let held = 0;
  let offset = 0;
  for (let from = 0; from < end;) {
    checkTime();
    const buffer = await readRange(handle, from, Math.min(end, from + WINDOW_BYTES));
    for (let at = 0; at < buffer.length;) {
      const newline = buffer.indexOf(NEWLINE, at);
      const piece = buffer.subarray(at, newline < 0 ? buffer.length : newline + 1);
      held += piece.length;
      if (held > MAX_FORK_RECORD_BYTES) {
        throw new ForkRefused("too_large", `This chat cannot be branched: one of its stored messages is larger than ${MAX_FORK_RECORD_BYTES / 1024 / 1024} MB`);
      }
      at += piece.length;
      parts.push(piece);
      if (newline < 0) continue;
      yield { offset, text: (parts.length === 1 ? piece : Buffer.concat(parts)).toString("utf8") };
      offset += held;
      parts = [];
      held = 0;
    }
    from += buffer.length;
  }
}

/** Offset just past the newest line before `end` that contains `needle`, with its record; null when none does. */
async function findBackward(handle, end, needle, checkTime) {
  for (let to = end; to > 0;) {
    checkTime();
    const from = Math.max(0, to - WINDOW_BYTES);
    const at = (await readRange(handle, from, to)).lastIndexOf(needle);
    if (at < 0) {
      to = from > 0 ? from + needle.length - 1 : 0;
      continue;
    }
    const start = await lineStart(handle, from + at);
    const lineEnd = await nextLine(handle, from + at, end);
    if (lineEnd - start <= MAX_FORK_RECORD_BYTES) {
      const record = parse((await readRange(handle, start, lineEnd)).toString("utf8"));
      return { start, end: lineEnd, record };
    }
    return { start, end: lineEnd, record: null };
  }
  return null;
}

async function nextLine(handle, position, end) {
  for (let from = position; from < end; from += WINDOW_BYTES) {
    const at = (await readRange(handle, from, Math.min(end, from + WINDOW_BYTES))).indexOf(NEWLINE);
    if (at >= 0) return from + at + 1;
  }
  return end;
}

/** The newest record before `end` whose own uuid this is; another record may only mention it. */
async function findRecord(handle, end, uuid, checkTime) {
  const needle = Buffer.from(`"uuid":"${uuid}"`);
  for (let before = end; before > 0;) {
    const found = await findBackward(handle, before, needle, checkTime);
    if (!found) return null;
    if (found.record?.uuid === uuid) return found;
    before = found.start;
  }
  return null;
}

function keptThrough(boundary) {
  const { preservedMessages, preservedSegment } = boundary.compactMetadata ?? {};
  return new Set([
    ...(Array.isArray(preservedMessages?.uuids) ? preservedMessages.uuids : []),
    preservedSegment?.headUuid,
    preservedSegment?.tailUuid,
  ]);
}

/**
 * Compactions before `leaf` that its own conversation never went through, left by a branch it abandoned.
 * The CLI starts reading at the newest compaction, so copying one of these would replace the conversation.
 */
async function abandonedCompactions(handle, leaf, checkTime) {
  const abandoned = new Set();
  if (!(await findBackward(handle, leaf.end, Buffer.from('"subtype":"compact_boundary"'), checkTime))) return abandoned;
  let wanted = leaf.record.uuid;
  let passed = [];
  for (let before = leaf.end; before > 0;) {
    checkTime();
    const window = await readWindow(handle, before);
    for (const { record } of window.records.reverse()) {
      const compaction = record.type === "system" && record.subtype === "compact_boundary";
      if (record.uuid === wanted) {
        for (const uuid of passed) abandoned.add(uuid);
        passed = [];
        wanted = record.parentUuid;
        if (compaction || typeof wanted !== "string") return abandoned;
      } else if (compaction) {
        if (keptThrough(record).has(wanted)) return abandoned;
        passed.push(record.uuid);
      }
    }
    before = window.start;
  }
  return abandoned;
}

function childRecord(record, sourceId, childId) {
  const copy = { ...record, sessionId: childId, isSidechain: false };
  for (const field of SOURCE_ONLY) delete copy[field];
  if (copy.compactMetadata?.runningTurnSends !== undefined) {
    const { runningTurnSends: _, ...metadata } = copy.compactMetadata;
    copy.compactMetadata = metadata;
  }
  if (record.type === "system" && record.subtype === "model_refusal_fallback") copy.neutralizedByFork = true;
  copy.forkedFrom = { sessionId: sourceId, messageUuid: record.uuid };
  return copy;
}

/** Session state the CLI keeps beside the messages; the newest of each kind holds for the whole session. */
function createSessionState(sourceId, childId) {
  const state = { title: null, generated: null, latest: new Map(), replacements: [], suppressed: false };
  return {
    note: (record) => {
      if (record.type === "history-suppression") state.suppressed = true;
      if (record.sessionId !== sourceId) return;
      if (record.type === "custom-title" && record.customTitle) state.title = record.customTitle;
      if (record.type === "ai-title" && record.aiTitle) state.generated = record.aiTitle;
      if (["atis-latch", "tools-used", "relocated"].includes(record.type)) state.latest.set(record.type, record);
      if (record.type === "content-replacement" && Array.isArray(record.replacements)) state.replacements.push(...record.replacements);
    },
    records: () => {
      const timestamp = new Date().toISOString();
      return [
        ...(state.suppressed ? [{ type: "history-suppression", sessionId: childId, cause: "fork_inherit", ts: timestamp }] : []),
        ...(state.replacements.length
          ? [{ type: "content-replacement", sessionId: childId, replacements: state.replacements, uuid: crypto.randomUUID(), timestamp }]
          : []),
        ...[...state.latest.values()].map((record) => ({ ...record, sessionId: childId })),
        {
          type: "custom-title", sessionId: childId, uuid: crypto.randomUUID(), timestamp,
          customTitle: `${state.title ?? state.generated ?? "Forked session"} (fork)`,
        },
      ];
    },
  };
}

function ownerOf(record) {
  return record.sessionId ?? record.session_id;
}

/** Reads on from the fork point until its message is certainly complete, then asks `accepts` about it. */
function createBoundaryCheck(uuid, accepts) {
  let group = [];
  let state = "before";
  const decide = () => {
    state = "decided";
    if (!accepts(group, group.findIndex((record) => record.uuid === uuid))) {
      throw new ForkRefused("invalid_point", `Selected cursor '${uuid}' is not an eligible complete assistant boundary`);
    }
    group = [];
  };
  return {
    note: (record) => {
      if (state === "decided" || (record.type !== "user" && record.type !== "assistant") || record.isSidechain === true) return;
      const answer = record.type === "assistant" ? record.message?.id ?? record.uuid : null;
      const open = group.find((entry) => entry.type === "assistant")?.message?.id;
      if (state === "before" && answer !== null && answer !== open) group = [];
      if (state === "after" && answer !== open && record.isMeta !== true && record.is_meta !== true) {
        group.push(record);
        decide();
        return;
      }
      if (group.length || answer !== null) group.push(record);
      if (record.uuid === uuid) state = "after";
    },
    finish: () => { if (state !== "decided") decide(); },
  };
}

/** A killed host leaves its unfinished copy behind, as large as the chat. Only those exact names are ours. */
async function removeAbandonedCopies(folder) {
  const names = await fs.promises.readdir(folder).catch(() => []);
  for (const name of names.filter((entry) => UNFINISHED_COPY.test(entry))) {
    const copy = path.join(folder, name);
    try {
      const stat = await fs.promises.lstat(copy);
      if (stat.isFile() && Date.now() - stat.mtimeMs > ABANDONED_COPY_MS) await fs.promises.unlink(copy);
    } catch {
      // Another host may have removed it; a leftover never stops a fork.
    }
  }
}

/**
 * Writes a new session that holds the source up to and including `upTo`, or all of it.
 *
 * A transcript only grows, so its beginning is a state the session once had, and stays valid under a new
 * session id. Message ids are kept, as the CLI's own fork keeps them, so every link between records holds.
 */
export async function copyTranscript(env, { cwd, sourceId, childId, upTo = null, accepts = () => true, timeLimitMs = FORK_TIME_LIMIT_MS }) {
  const file = await findTranscript(env, { cwd, sessionId: sourceId });
  if (!file) throw new ForkRefused("missing", `No persisted Claude transcript found for source session '${sourceId}'`);
  const deadline = performance.now() + timeLimitMs;
  const checkTime = () => {
    if (performance.now() > deadline) throw new ForkRefused("too_slow", "This chat is too large to branch: copying its history took too long");
  };
  const target = path.join(path.dirname(file), `${childId}.jsonl`);
  const unfinished = `${target}.partial`;
  await removeAbandonedCopies(path.dirname(file));
  const source = await fs.promises.open(file, "r");
  let output = null;
  try {
    const end = await lineStart(source, (await source.stat()).size);
    const point = upTo === null ? null : await findRecord(source, end, upTo, checkTime);
    if (upTo !== null && !point) {
      throw new ForkRefused("invalid_point", `Selected assistant message cursor '${upTo}' was not found in source session '${sourceId}'`);
    }
    const left = point ? await abandonedCompactions(source, point, checkTime) : new Set();
    const boundary = point ? createBoundaryCheck(upTo, accepts) : null;
    const session = createSessionState(sourceId, childId);
    output = await fs.promises.open(unfinished, "wx");
    let batch = [];
    let batched = 0;
    let copied = 0;
    const flush = async () => {
      await output.writeFile(batch.join(""));
      batch = [];
      batched = 0;
    };
    for await (const { offset, text } of linesForward(source, end, checkTime)) {
      const record = parse(text);
      if (!record) continue;
      if (!COPIED.has(record.type) || typeof record.uuid !== "string") {
        session.note(record);
        continue;
      }
      if (point && (record.type === "user" || record.type === "assistant") && ownerOf(record) !== sourceId) {
        throw new ForkRefused("foreign", `Source transcript entry lacks exact source session ownership for '${sourceId}'`);
      }
      if (point && record.uuid === upTo && offset !== point.start) {
        throw new ForkRefused("invalid_point", `Selected assistant message cursor '${upTo}' is ambiguous in source session '${sourceId}'`);
      }
      boundary?.note(record);
      if ((point && offset > point.start) || record.isSidechain === true) continue;
      if (left.has(record.uuid) || left.has(record.parentUuid)) {
        left.add(record.uuid);
        continue;
      }
      const line = `${JSON.stringify(childRecord(record, sourceId, childId))}\n`;
      batch.push(line);
      batched += line.length;
      copied += 1;
      if (batched >= WINDOW_BYTES) await flush();
    }
    boundary?.finish();
    if (copied === 0) throw new ForkRefused("missing", `Session ${sourceId} has no messages to fork`);
    batch.push(...session.records().map((record) => `${JSON.stringify(record)}\n`));
    await flush();
    await output.close();
    output = null;
    await fs.promises.rename(unfinished, target);
  } catch (error) {
    await output?.close();
    await fs.promises.rm(unfinished, { force: true });
    throw error;
  } finally {
    await source.close();
  }
}

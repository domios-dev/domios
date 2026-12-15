import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unansweredTurnReplies, userMessageUuids, withQueuedPrompt } from "./transcriptRecords.mjs";

export const WINDOW_BYTES = 1024 * 1024;
/** A larger record is reported by its identity only. */
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;
/** More than this written since a message was sent is not searched for it. */
export const MAX_SEARCH_BYTES = 64 * 1024 * 1024;
const SCAN_BYTES = 64 * 1024;
const ANCHOR_BYTES = 4096;
const NEWLINE = 10;
const SESSION_ID = /^[0-9a-zA-Z][0-9a-zA-Z_-]*$/;

export class StaleHistoryCursor extends Error {
  constructor() {
    super("Invalid history cursor");
  }
}

async function isFile(file) {
  try {
    return (await fs.promises.stat(file)).isFile();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

/** Path of exactly this session's transcript, or of one of its sub-agents; null when the store has none. */
export async function findTranscript(env, { cwd, sessionId, agentId = null }) {
  if (!SESSION_ID.test(sessionId) || (agentId !== null && !SESSION_ID.test(agentId))) return null;
  const configDir = (env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude")).normalize("NFC");
  const projects = path.join(configDir, "projects");
  const name = agentId === null
    ? `${sessionId}.jsonl`
    : path.join(sessionId, "subagents", `agent-${agentId}.jsonl`);
  const own = path.join(projects, cwd.replace(/[^a-zA-Z0-9]/g, "-"), name);
  if (await isFile(own)) return own;
  let folders;
  try {
    folders = await fs.promises.readdir(projects);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  for (const folder of folders) {
    const file = path.join(projects, folder, name);
    if (await isFile(file)) return file;
  }
  return null;
}

export async function readRange(handle, start, end) {
  const buffer = Buffer.allocUnsafe(end - start);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
    if (bytesRead === 0) throw new StaleHistoryCursor();
    filled += bytesRead;
  }
  return buffer;
}

/** Start of the line that contains the byte before `end`, or `end` itself when a newline is right before it. */
export async function lineStart(handle, end) {
  let position = end;
  while (position > 0) {
    const from = Math.max(0, position - SCAN_BYTES);
    const at = (await readRange(handle, from, position)).lastIndexOf(NEWLINE);
    if (at >= 0) return from + at + 1;
    position = from;
  }
  return 0;
}

export function parse(line) {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function readIdentity(handle, start, end) {
  const text = [
    (await readRange(handle, start, start + SCAN_BYTES)).toString("utf8"),
    (await readRange(handle, end - SCAN_BYTES, end)).toString("utf8"),
  ].join("\n");
  const last = (key) => [...text.matchAll(new RegExp(`"${key}":"([^"\\\\]*)"`, "g"))].at(-1)?.[1];
  const fields = ["uuid", "sessionId", "timestamp", "parentUuid"].map((key) => [key, last(key)]);
  return {
    type: "oversized_record",
    ...Object.fromEntries(fields.filter(([, value]) => value !== undefined)),
    isSidechain: /"isSidechain":true/.test(text),
  };
}

/** One window of complete records that ends at `before`, or at the newest complete record. */
export async function readWindow(handle, before) {
  const end = before ?? await lineStart(handle, (await handle.stat()).size);
  const from = Math.max(0, end - WINDOW_BYTES);
  const buffer = await readRange(handle, from, end);
  let at = 0;
  if (from > 0) {
    const previous = await readRange(handle, from - 1, from);
    at = previous[0] === NEWLINE ? 0 : buffer.indexOf(NEWLINE) + 1;
  }
  if (from > 0 && from + at >= end) {
    const start = await lineStart(handle, end - 1);
    const record = end - start <= MAX_RECORD_BYTES
      ? parse((await readRange(handle, start, end)).toString("utf8"))
      : await readIdentity(handle, start, end);
    return { start, end, records: record ? [{ offset: start, record }] : [] };
  }
  const records = [];
  const start = from + at;
  while (at < buffer.length) {
    const next = buffer.indexOf(NEWLINE, at);
    const record = parse(buffer.toString("utf8", at, next));
    if (record) records.push({ offset: from + at, record });
    at = next + 1;
  }
  return { start, end, records };
}

function isPrompt(record) {
  if (record.type !== "user" || record.isMeta === true || record.isCompactSummary === true) return false;
  const content = record.message?.content;
  return typeof content === "string" || (Array.isArray(content) && !content.some((block) => block?.type === "tool_result"));
}

/** Drops branches the conversation left: what lies between a prompt and its parent, if it holds another prompt.
 *  `parent` carries an unfinished search into the next older window; `absent` parents are in no record. */
function dropAbandonedBranches(records, parent, absent) {
  const kept = [];
  let span = [];
  let abandoned = false;
  const settle = (found) => {
    if (!abandoned) kept.push(...span);
    span = [];
    abandoned = false;
    if (found) parent = null;
  };
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const entry = records[index];
    const { record } = entry;
    // Messages kept through a compaction are linked across its boundary; that is no branch.
    if (parent && (record.uuid === parent || record.subtype === "compact_boundary")) settle(true);
    if (parent) {
      abandoned ||= isPrompt(record);
      span.push(entry);
      continue;
    }
    kept.push(entry);
    if (isPrompt(record) && typeof record.parentUuid === "string" && !absent.has(record.parentUuid)) parent = record.parentUuid;
  }
  settle(false);
  return { records: kept.reverse(), parent };
}

async function holdsRecordBefore(handle, end, uuid) {
  const needle = Buffer.from(`"uuid":"${uuid}"`);
  for (let to = end; to > 0;) {
    const from = Math.max(0, to - WINDOW_BYTES);
    if ((await readRange(handle, from, to)).includes(needle)) return true;
    to = from > 0 ? from + needle.length - 1 : 0;
  }
  return false;
}

/** History is left out only for a parent that is really there; a missing one hides nothing. */
async function currentBranch(handle, start, records, carried) {
  const absent = new Set();
  for (;;) {
    const page = dropAbandonedBranches(records, carried, absent);
    if (!page.parent || page.parent === carried || await holdsRecordBefore(handle, start, page.parent)) return page;
    absent.add(page.parent);
  }
}

/** Starts the page at a prompt, so a turn keeps its tool results and block numbering; `rows` is a soft target. */
function pageStart(window, rows) {
  let count = 0;
  let start = window.start;
  for (let index = window.records.length - 1; index >= 0; index -= 1) {
    const { offset, record } = window.records[index];
    const content = record.message?.content;
    count += Array.isArray(content) ? content.length : 1;
    if (!isPrompt(record)) continue;
    start = offset;
    if (count >= rows) break;
  }
  return start;
}

async function anchorAt(handle, offset, size) {
  const head = await readRange(handle, offset, Math.min(size, offset + ANCHOR_BYTES));
  const end = head.indexOf(NEWLINE);
  return crypto.createHash("sha256").update(end < 0 ? head : head.subarray(0, end)).digest("hex").slice(0, 16);
}

/** A cursor names a byte offset and the record there, so appends keep it valid and a replaced file refuses it. */
async function openCursor(handle, cursor) {
  if (cursor == null || cursor === "") return { before: null, parent: null };
  const match = /^(\d+)\.([0-9a-f]{16})(?:\.([0-9a-zA-Z-]+))?$/.exec(String(cursor));
  const before = match ? Number(match[1]) : 0;
  const { size } = await handle.stat();
  if (!Number.isSafeInteger(before) || before <= 0 || before >= size || await anchorAt(handle, before, size) !== match[2]) {
    throw new StaleHistoryCursor();
  }
  return { before, parent: match[3] ?? null };
}

function belongsTo(record, sessionId, agentId) {
  const owner = record.sessionId ?? record.session_id;
  if (owner !== undefined && owner !== sessionId) return false;
  if (agentId === null && record.isSidechain === true) return false;
  return record.isMeta !== true || record.isCompactSummary === true;
}

/** The stored records before `cursor`, oldest first inside the page. Reads one window whatever the file size. */
export async function readHistoryPage(env, { cwd, sessionId, agentId = null, cursor = null, rows }) {
  const file = await findTranscript(env, { cwd, sessionId, agentId });
  if (!file) {
    if (cursor) throw new StaleHistoryCursor();
    return { records: [], nextCursor: null };
  }
  const handle = await fs.promises.open(file, "r");
  try {
    const { before, parent } = await openCursor(handle, cursor);
    const window = await readWindow(handle, before);
    const start = pageStart(window, rows);
    const page = await currentBranch(handle, start, window.records.filter((entry) => entry.offset >= start), parent);
    const isUnanswered = unansweredTurnReplies();
    const records = page.records
      .map(({ record }) => withQueuedPrompt(record))
      .filter((record) => belongsTo(record, sessionId, agentId) && !isUnanswered(record));
    const suffix = page.parent ? `.${page.parent}` : "";
    const nextCursor = start > 0
      ? `${start}.${await anchorAt(handle, start, (await handle.stat()).size)}${suffix}`
      : null;
    return { records, nextCursor };
  } finally {
    await handle.close();
  }
}

/** Whether any record matches, newest first. Holds one window at a time, so only time grows with the distance. */
async function transcriptHolds(env, { cwd, sessionId }, matches) {
  const file = await findTranscript(env, { cwd, sessionId });
  if (!file) return false;
  const handle = await fs.promises.open(file, "r");
  try {
    let before = null;
    do {
      const window = await readWindow(handle, before);
      const found = window.records.some(({ record }) =>
        belongsTo(record, sessionId, null) && matches(withQueuedPrompt(record)));
      if (found) return true;
      before = window.start;
    } while (before > 0);
    return false;
  } finally {
    await handle.close();
  }
}

export function holdsConversation(env, session) {
  return transcriptHolds(env, session, ({ type }) => type === "user" || type === "assistant" || type === "oversized_record");
}

export function holdsUserMessage(env, session, uuid) {
  return transcriptHolds(env, session, (record) => record.type === "user" && userMessageUuids(record).includes(uuid));
}

/** Where the transcript ends now. Taken before a message is written, its record can only come after this. */
export async function markTranscript(env, { cwd, sessionId, persisted = false }) {
  const file = await findTranscript(env, { cwd, sessionId });
  return file
    ? { file, offset: (await fs.promises.stat(file)).size, persisted: true }
    : { file: null, offset: 0, persisted: Boolean(persisted) };
}

/** The given user messages recorded after `mark`; null when the records there do not settle the question. */
export async function userMessagesSince(env, { cwd, sessionId, persisted = false }, mark, uuids) {
  const file = await findTranscript(env, { cwd, sessionId });
  if (!file) return !mark.file && !mark.persisted && !persisted ? new Set() : null;
  if (mark.file && mark.file !== file) return null;
  const handle = await fs.promises.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size < mark.offset || size - mark.offset > MAX_SEARCH_BYTES) return null;
    if (size === mark.offset) return new Set();
    if (await lineStart(handle, size) !== size) return null;
    const found = new Set();
    for (let before = size; before > mark.offset;) {
      const window = await readWindow(handle, before);
      for (const { record } of window.records) {
        if (record.type === "oversized_record") return null;
        const normalized = withQueuedPrompt(record);
        if (normalized.type === "user") {
          for (const uuid of userMessageUuids(normalized)) {
            if (uuids.includes(uuid)) found.add(uuid);
          }
        }
      }
      before = window.start;
    }
    return found;
  } finally {
    await handle.close();
  }
}

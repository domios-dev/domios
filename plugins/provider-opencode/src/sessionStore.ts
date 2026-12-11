import type { HostIoSteps, SessionModelTranscriptBoundary } from "@codeterm/plugin-sdk";
import {
  ASSISTANT_MESSAGE_MAX_BYTES,
  MESSAGE_ROLE_MAX_BYTES,
  normalizeSessionDirectory,
  safeJson,
  sessionModelIdentity,
  type OpencodeSessionRow,
} from "./helpers";
import { v2History } from "./runtimeV2Projection";
import { sessionObservations } from "./turnErrors";

export type OpencodeV2MessageRow = {
  id: string | number;
  type?: string;
  seq?: number;
  ts_created?: number;
  ts_updated?: number;
  data?: string;
};

const SESSION_V2_COLUMNS = "id, directory, title, time_created, time_updated";

function* queryNullable<T>(
  db: string,
  sql: string,
  params: unknown[],
): HostIoSteps<T[] | null> {
  try {
    return (yield* host.io.fs.sqliteQueryNullable<T>(db, sql, params));
  } catch {
    return null;
  }
}

export function* findSessionRowInDb(
  db: string,
  sessionId: string,
): HostIoSteps<OpencodeSessionRow | null> {
  const v2 = yield* queryNullable<OpencodeSessionRow>(
    db,
    `SELECT ${SESSION_V2_COLUMNS} FROM session_v2 WHERE id = ?1 LIMIT 1`,
    [sessionId],
  );
  const v2Match = v2?.find((row) => row?.id === sessionId);
  if (v2Match) return v2Match;
  const v1 = yield* queryNullable<OpencodeSessionRow>(
    db,
    `SELECT ${SESSION_V2_COLUMNS} FROM session WHERE id = ?1 LIMIT 1`,
    [sessionId],
  );
  return v1?.find((row) => row?.id === sessionId) ?? null;
}

export function* sessionExistsInDb(
  db: string,
  sessionId: string,
): HostIoSteps<boolean | null> {
  let sawValidTable = false;
  const v2 = yield* queryNullable<{ id?: string }>(
    db,
    "SELECT id FROM session_v2 WHERE id = ?1 LIMIT 1",
    [sessionId],
  );
  if (Array.isArray(v2)) {
    sawValidTable = true;
    if (v2.some((row) => row?.id === sessionId)) return true;
  }
  const v1 = yield* queryNullable<{ id?: string }>(
    db,
    "SELECT id FROM session WHERE id = ?1 LIMIT 1",
    [sessionId],
  );
  if (Array.isArray(v1)) {
    sawValidTable = true;
    if (v1.some((row) => row?.id === sessionId)) return true;
  }
  return sawValidTable ? false : null;
}

export function* enumerateSessionRowsInDb(
  db: string,
): HostIoSteps<OpencodeSessionRow[]> {
  const v2 = yield* queryNullable<OpencodeSessionRow>(
    db,
    `SELECT ${SESSION_V2_COLUMNS} FROM session_v2 ORDER BY time_updated DESC`,
    [],
  );
  const v1 = yield* queryNullable<OpencodeSessionRow>(
    db,
    `SELECT ${SESSION_V2_COLUMNS} FROM session ORDER BY time_updated DESC`,
    [],
  );
  const seen = new Set<string>();
  const combined: OpencodeSessionRow[] = [];
  for (const list of [v2 ?? [], v1 ?? []]) {
    for (const row of list) {
      if (typeof row?.id !== "string" || !row.id.startsWith("ses_")) continue;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      combined.push(row);
    }
  }
  combined.sort((a, b) => (Number(b.time_updated) || 0) - (Number(a.time_updated) || 0));
  return combined;
}

export function* detectRecentSessionIdInDb(
  db: string,
  targetDirectory: string,
  windowMs: number,
  excludeList: string[],
): HostIoSteps<string | null> {
  const directoryAliases = targetDirectory.endsWith("/")
    ? [targetDirectory, targetDirectory]
    : [targetDirectory, targetDirectory + "/"];
  const directoryExpression = host.platform() === "windows"
    ? "lower(replace(directory, char(92), '/'))"
    : "directory";
  const excludeSql = excludeList.length
    ? " AND id NOT IN (" + excludeList.map((_, index) => "?" + String(index + 4)).join(", ") + ")"
    : "";
  const params = [windowMs, ...directoryAliases, ...excludeList];
  for (const table of ["session_v2", "session"] as const) {
    const rows = yield* queryNullable<{ id?: string; directory?: string }>(
      db,
      `SELECT id, directory FROM ${table} WHERE time_created > (strftime('%s','now') * 1000 - ?1) ` +
        `AND ${directoryExpression} IN (?2, ?3)${excludeSql} ORDER BY time_created DESC LIMIT 20`,
      params,
    );
    if (!rows) continue;
    for (let i = 0; i < rows.length; i++) {
      const id = rows[i].id;
      if (typeof id !== "string" || !id.startsWith("ses_")) continue;
      if (normalizeSessionDirectory(rows[i].directory) !== targetDirectory) continue;
      if (excludeList.indexOf(id) !== -1) continue;
      return id;
    }
  }
  return null;
}

export function* sessionCreatedMsInDb(
  db: string,
  sessionId: string,
): HostIoSteps<number | null> {
  for (const table of ["session_v2", "session"] as const) {
    const rows = yield* queryNullable<{ time_created?: number }>(
      db,
      `SELECT time_created FROM ${table} WHERE id = ?1 LIMIT 1`,
      [sessionId],
    );
    if (rows && rows.length > 0 && typeof rows[0].time_created === "number") {
      return rows[0].time_created;
    }
  }
  return null;
}

export function* scanSessionDirectoryInDb(
  db: string,
  sessionId: string,
): HostIoSteps<string | null> {
  for (const table of ["session_v2", "session"] as const) {
    try {
      const rows = yield* queryNullable<{ id?: string; directory?: string }>(
        db,
        `SELECT id, directory FROM ${table} WHERE id = ?1 LIMIT 1`,
        [sessionId],
      );
      const session = rows?.find((row) => row.id === sessionId);
      if (typeof session?.directory === "string" && session.directory.trim()) {
        return session.directory;
      }
    } catch (_) {
    }
  }
  return null;
}

export function* scanSessionModelInDb(
  db: string,
  sessionId: string,
): HostIoSteps<string | null> {
  for (const table of ["session_v2", "session"] as const) {
    const rows = yield* queryNullable<{ id?: string; model?: string }>(
      db,
      `SELECT id, model FROM ${table} WHERE id = ?1 AND octet_length(model) <= ?2 LIMIT 1`,
      [sessionId, MESSAGE_ROLE_MAX_BYTES],
    );
    const session = rows?.find((row) => row.id === sessionId);
    const model = session?.model
      ? (safeJson(session.model) as { providerID?: unknown; id?: unknown } | null)
      : null;
    const identity = sessionModelIdentity({
      role: "assistant",
      providerID: model?.providerID,
      modelID: model?.id,
    });
    if (identity) return identity;
  }
  return null;
}

function modelFromMessageRows(rows: Array<{ data?: string }> | null, defaultType?: string): string | null {
  if (!rows) return null;
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i].data;
    if (!raw) continue;
    const parsed = safeJson(raw);
    if (!parsed || typeof parsed !== "object") continue;
    const model = sessionModelIdentity(
      defaultType ? { type: defaultType, ...(parsed as Record<string, unknown>) } : parsed,
    );
    if (model) return model;
  }
  return null;
}

export function* scanSessionMessageModelInDb(
  db: string,
  sessionId: string,
): HostIoSteps<string | null> {
  const v2 = yield* queryNullable<{ data?: string }>(
    db,
    "SELECT data FROM session_message WHERE session_id = ?1 AND type = 'assistant' " +
      "AND octet_length(data) <= ?2 ORDER BY time_created DESC, seq DESC LIMIT 20",
    [sessionId, ASSISTANT_MESSAGE_MAX_BYTES],
  );
  const v2Model = modelFromMessageRows(v2, "assistant");
  if (v2Model) return v2Model;
  const v1 = yield* queryNullable<{ data?: string }>(
    db,
    "SELECT data FROM message WHERE session_id = ?1 AND octet_length(data) <= ?2 " +
      "ORDER BY time_created DESC LIMIT 20",
    [sessionId, ASSISTANT_MESSAGE_MAX_BYTES],
  );
  return modelFromMessageRows(v1);
}

export function* modelSwitchBoundaryInDb(
  db: string,
  sessionId: string,
): HostIoSteps<SessionModelTranscriptBoundary> {
  const v2 = yield* queryNullable<{ id: string; time_created: number }>(
    db,
    "SELECT id, time_created FROM session_message WHERE session_id = ?1 ORDER BY time_created DESC, seq DESC, id DESC LIMIT 1",
    [sessionId],
  );
  if (v2 && v2.length > 0) {
    return {
      lastEntryUuid: v2[0].id ?? null,
      lastEntryTimestamp: String(v2[0].time_created ?? 0),
      lastEntryType: null,
      boundaryFound: true,
    };
  }
  const v1 = yield* queryNullable<{ id: string; time_created: number }>(
    db,
    "SELECT id, time_created FROM message WHERE session_id = ?1 ORDER BY time_created DESC, id DESC LIMIT 1",
    [sessionId],
  );
  const last = v1?.[0];
  return {
    lastEntryUuid: last?.id ?? null,
    lastEntryTimestamp: String(last?.time_created ?? 0),
    lastEntryType: null,
    boundaryFound: true,
  };
}

export function* detectSessionModelAfterBoundaryInDb(
  db: string,
  sessionId: string,
  timestamp: number,
  lastEntryUuid: string,
): HostIoSteps<string | null> {
  const v2 = yield* queryNullable<{ data: string }>(
    db,
    "SELECT data FROM session_message WHERE session_id = ?1 AND type = 'assistant' " +
      "AND (time_created > ?2 OR (time_created = ?2 AND id > ?3)) " +
      "AND octet_length(data) <= ?4 ORDER BY time_created ASC, seq ASC, id ASC LIMIT 128",
    [sessionId, timestamp, lastEntryUuid, ASSISTANT_MESSAGE_MAX_BYTES],
  );
  if (v2) {
    for (const row of v2) {
      const parsed = safeJson(row.data) as { model?: { providerID?: unknown; id?: unknown } } | null;
      const model = sessionModelIdentity({ type: "assistant", model: parsed?.model });
      if (model) return model;
    }
  }
  const v1 = yield* queryNullable<{ data: string }>(
    db,
    "SELECT data FROM message WHERE session_id = ?1 AND (time_created > ?2 OR (time_created = ?2 AND id > ?3)) " +
      "AND octet_length(data) <= ?4 ORDER BY time_created ASC, id ASC LIMIT 128",
    [sessionId, timestamp, lastEntryUuid, ASSISTANT_MESSAGE_MAX_BYTES],
  );
  if (v1) {
    for (const row of v1) {
      const message = safeJson(row.data) as { role?: string; providerID?: string; modelID?: string; parentID?: string } | null;
      if (message?.role === "assistant" && message.providerID && message.modelID && message.parentID) {
        return `${message.providerID}/${message.modelID}`;
      }
    }
  }
  return null;
}

export function* readV2StructuredChatInDb(
  db: string,
  sessionId: string,
  sinceMs: number,
  seenAtSinceMs: string[],
): HostIoSteps<{ messages: unknown[]; observations: unknown[]; cursor: string } | null> {
  const rows = yield* queryNullable<OpencodeV2MessageRow>(
    db,
    "SELECT id, type, seq, time_created AS ts_created, time_updated AS ts_updated, data " +
      "FROM session_message WHERE session_id = ?1 AND time_updated >= ?2 AND octet_length(data) <= ?3 " +
      "ORDER BY ts_updated ASC, seq ASC, id ASC",
    [sessionId, sinceMs, MESSAGE_ROLE_MAX_BYTES],
  );
  if (!rows) return null;
  const messages: unknown[] = [];
  const observations: unknown[] = [];
  let lastTs = sinceMs;
  let seenAtLastTs = seenAtSinceMs.slice();
  for (let i = 0; i < rows.length; i++) {
    const updated = Number(rows[i].ts_updated) || 0;
    const created = Number(rows[i].ts_created) || updated;
    const id = String(rows[i].id);
    if (updated > lastTs) {
      lastTs = updated;
      seenAtLastTs = [];
    }
    if (seenAtLastTs.indexOf(id) !== -1) continue;
    seenAtLastTs.push(id);
    const parsed = safeJson(rows[i].data);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const type = typeof rows[i].type === "string" && rows[i].type ? rows[i].type : String(record.type || "");
    if (!type || type === "idle") continue;
    const entry = {
      ...record,
      id,
      type,
      time: record.time && typeof record.time === "object"
        ? record.time
        : { created },
    };
    const observation = sessionObservations(entry);
    if (observation) {
      observations.push({ role: "assistant", provider_session_id: sessionId, provider_observations: observation });
    }
    try {
      const projected = v2History([entry], "asc");
      for (const msg of projected) messages.push(msg);
    } catch (_) {
    }
  }
  seenAtLastTs.sort();
  return { messages, observations, cursor: JSON.stringify([lastTs, seenAtLastTs]) };
}

import { type HostIoSteps, type AgentProvider } from "@codeterm/plugin-sdk";
import { safeJson, OpencodePart } from "./helpers";

export type SessionContentQuery = Partial<Parameters<NonNullable<AgentProvider["readSessionContent"]>>[1]>;
export type SessionContentReply = NonNullable<ReturnType<NonNullable<AgentProvider["readSessionContent"]>>>;

interface ContentRow {
  ts?: number;
  part?: string;
  msg?: string;
}

interface V2ContentRow {
  ts?: number;
  role?: string;
  data?: string;
}

// The budget CTE reads only ids and byte lengths, so rows past the newest
// `maxBytes` are never loaded; hint LIKEs then run on the bounded set.
const CONTENT_SQL_HEAD =
  "WITH budget AS (" +
  "SELECT id, SUM(octet_length(data)) OVER (ORDER BY time_created DESC, id DESC) AS running " +
  "FROM part WHERE session_id = ?1) " +
  "SELECT p.time_created AS ts, p.data AS part, m.data AS msg " +
  "FROM budget b JOIN part p ON p.id = b.id JOIN message m ON m.id = p.message_id " +
  "WHERE b.running <= ?2";
const CONTENT_SQL_TAIL = " ORDER BY p.time_created ASC, p.id ASC";
const TOTAL_SQL = "SELECT SUM(octet_length(data)) AS total FROM part WHERE session_id = ?1";

const V2_CONTENT_SQL_HEAD =
  "WITH budget AS (" +
  "SELECT id, SUM(octet_length(data)) OVER (ORDER BY time_created DESC, seq DESC, id DESC) AS running " +
  "FROM session_message WHERE session_id = ?1 AND type IN ('user', 'assistant')) " +
  "SELECT m.time_created AS ts, m.type AS role, m.data AS data " +
  "FROM budget b JOIN session_message m ON m.id = b.id " +
  "WHERE b.running <= ?2";
const V2_CONTENT_SQL_TAIL = " ORDER BY m.time_created ASC, m.seq ASC, m.id ASC";
const V2_TOTAL_SQL =
  "SELECT SUM(octet_length(data)) AS total FROM session_message WHERE session_id = ?1 AND type IN ('user', 'assistant')";

function* queryRows<T>(db: string, sql: string, params: unknown[]): HostIoSteps<T[] | null> {
  try {
    return (yield* host.io.fs.sqliteQueryNullable<T>(db, sql, params));
  } catch {
    return null;
  }
}

function likePattern(term: string): string {
  return "%" + term.replace(/[\\%_]/g, "\\$&") + "%";
}

function* readV2SessionContent(
  db: string,
  sessionId: string,
  maxBytes: number,
  hints: string[],
): HostIoSteps<SessionContentReply | null> {
  const totals = yield* queryRows<{ total?: number | null }>(db, V2_TOTAL_SQL, [sessionId]);
  if (!totals) return null;
  const total = Number(totals.length > 0 ? totals[0].total : 0) || 0;

  const params: unknown[] = [sessionId, maxBytes];
  let hintSql = "";
  for (let i = 0; i < hints.length; i++) {
    params.push(likePattern(hints[i]));
    hintSql += " AND m.data LIKE ?" + String(params.length) + " ESCAPE '\\'";
  }
  const rows = yield* queryRows<V2ContentRow>(db, V2_CONTENT_SQL_HEAD + hintSql + V2_CONTENT_SQL_TAIL, params);
  if (!rows) return null;

  const messages: SessionContentReply["messages"] = [];
  for (let i = 0; i < rows.length; i++) {
    const parsed = safeJson(rows[i].data) as {
      text?: unknown;
      content?: Array<{ type?: unknown; text?: unknown }>;
    } | null;
    if (!parsed || typeof parsed !== "object") continue;
    const rawTs = rows[i].ts;
    const ts = typeof rawTs === "number" ? Math.floor(rawTs / 1000) : null;
    const role = rows[i].role === "user" ? "user" : "assistant";
    if (role === "user") {
      if (typeof parsed.text === "string" && parsed.text.trim()) {
        messages.push({ role: "user", text: parsed.text, ts, isMeta: false });
      }
      continue;
    }
    const content = Array.isArray(parsed.content) ? parsed.content : [];
    for (let j = 0; j < content.length; j++) {
      const part = content[j];
      if (!part || part.type !== "text" || typeof part.text !== "string" || !part.text.trim()) continue;
      messages.push({ role: "assistant", text: part.text, ts, isMeta: false });
    }
  }
  return { messages, truncated: total > maxBytes };
}

export function* readOpencodeSessionContent(db: string, sessionId: string, query: SessionContentQuery | null | undefined): HostIoSteps<SessionContentReply | null> {
  const maxBytes = Math.max(0, Math.floor(Number(query && query.maxBytes) || 0));
  const hints = query && Array.isArray(query.hintTerms)
    ? query.hintTerms.filter((term) => typeof term === "string" && term.length > 0)
    : [];
  const totals = (yield* queryRows<{ total?: number | null }>(db, TOTAL_SQL, [sessionId]));
  const v1Total = totals ? Number(totals.length > 0 ? totals[0].total : 0) || 0 : 0;
  if (!totals || v1Total === 0) {
    const v2 = yield* readV2SessionContent(db, sessionId, maxBytes, hints);
    if (v2 && (!totals || v2.messages.length > 0 || v2.truncated)) return v2;
    if (!totals) return null;
  }

  const params: unknown[] = [sessionId, maxBytes];
  let hintSql = "";
  for (let i = 0; i < hints.length; i++) {
    params.push(likePattern(hints[i]));
    hintSql += " AND p.data LIKE ?" + String(params.length) + " ESCAPE '\\'";
  }
  const rows = (yield* queryRows<ContentRow>(db, CONTENT_SQL_HEAD + hintSql + CONTENT_SQL_TAIL, params));
  if (!rows) return null;

  const messages: SessionContentReply["messages"] = [];
  for (let i = 0; i < rows.length; i++) {
    const part = safeJson(rows[i].part) as (OpencodePart & { synthetic?: boolean; ignored?: boolean }) | null;
    if (!part || part.type !== "text" || typeof part.text !== "string" || !part.text.trim()) continue;
    const msg = safeJson(rows[i].msg) as { role?: string } | null;
    const ts = rows[i].ts;
    messages.push({
      role: msg && typeof msg.role === "string" ? msg.role : "assistant",
      text: part.text,
      ts: typeof ts === "number" ? Math.floor(ts / 1000) : null,
      isMeta: part.synthetic === true || part.ignored === true,
    });
  }
  return { messages: messages, truncated: v1Total > maxBytes };
}

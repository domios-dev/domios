export type ForkCursorMode = "turn" | "assistant-cursor";

export type ForkRow = {
  id: string;
  type?: string;
  content?: string;
  toolFlowId?: string | null;
  forkCursor?: string | null;
  sourceSessionId?: string | null;
  inheritedFromSessionId?: string | null;
  systemSubtype?: string | null;
  isCompactSummary?: boolean;
  parsePending?: boolean;
  toolStatus?: string | null;
};

export interface ForkableTurnOptions {
  mode?: ForkCursorMode;
  expectedSessionId?: string | null;
  streamingId?: string | null;
  turnActive?: boolean;
  readOnly?: boolean;
}

const ACP_TURN_ID = /^(.+:turn:\d+)(?::|$)/;
const NATIVE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isNativeAssistantUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length === 36 && NATIVE_UUID_RE.test(value);
}

export function messageTurnId(row: ForkRow): string | undefined {
  if (row.toolFlowId) return row.toolFlowId;
  return ACP_TURN_ID.exec(row.id)?.[1];
}

export function messageForkCursor(
  row: ForkRow,
  mode: ForkCursorMode = "turn",
  expectedSessionId?: string | null,
): string | undefined {
  if (mode === "turn") return messageTurnId(row);
  if (row.type !== "assistant") return undefined;
  if (row.inheritedFromSessionId != null && row.inheritedFromSessionId !== "") return undefined;
  if (row.systemSubtype || row.isCompactSummary || row.parsePending) return undefined;
  if (typeof row.content !== "string" || row.content.length === 0) return undefined;
  // Assistant-cursor mode strictly requires exact own-session proof; missing sourceSessionId fails closed.
  if (typeof expectedSessionId !== "string" || !expectedSessionId.trim()) return undefined;
  if (row.sourceSessionId !== expectedSessionId) return undefined;
  // Read only the dedicated verified forkCursor field; never guess from row.id or overload toolFlowId.
  return isNativeAssistantUuid(row.forkCursor) ? row.forkCursor : undefined;
}

export function forkableTurnEnds(
  rows: readonly ForkRow[],
  supportsTurnFork: boolean,
  hasNewerRows = false,
  options?: ForkableTurnOptions,
): Set<string> {
  const result = new Set<string>();
  if (!supportsTurnFork || hasNewerRows || options?.readOnly) return result;
  const mode = options?.mode ?? "turn";
  if (mode === "assistant-cursor") {
    if (options?.turnActive) return result;
    const expectedSessionId = options?.expectedSessionId;
    if (typeof expectedSessionId !== "string" || !expectedSessionId.trim()) return result;

    const cursorCounts = new Map<string, number>();
    for (const row of rows) {
      if (isNativeAssistantUuid(row.forkCursor)) {
        cursorCounts.set(row.forkCursor, (cursorCounts.get(row.forkCursor) ?? 0) + 1);
      }
    }

    for (const row of rows) {
      if (options?.streamingId && row.id === options.streamingId) continue;
      const cursor = messageForkCursor(row, "assistant-cursor", expectedSessionId);
      if (!cursor) continue;
      if (cursorCounts.get(cursor) !== 1) continue;
      result.add(row.id);
    }
    return result;
  }

  const turns = new Set<string>();
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    const turnId = messageTurnId(row);
    if (!turnId || turns.has(turnId)) continue;
    turns.add(turnId);
    result.add(row.id);
  }
  return result;
}

export function validateMessageForkRequest(
  rows: readonly ForkRow[],
  forkableMessages: ReadonlySet<string>,
  turnId: string,
  options: {
    mode: ForkCursorMode;
    expectedSessionId?: string | null;
    turnActive?: boolean;
    readOnly?: boolean;
  },
): string | null {
  if (options.readOnly) return "Forking is unavailable for this tab";
  if (options.mode !== "assistant-cursor") return null;
  if (options.turnActive) return "Wait for the current response to finish before branching";
  if (typeof options.expectedSessionId !== "string" || !options.expectedSessionId.trim()) {
    return "Session identity is unavailable for branching";
  }
  if (!isNativeAssistantUuid(turnId)) return "Cannot branch without a verified assistant message cursor";
  const matches = rows.filter((row) => messageForkCursor(row, "assistant-cursor", options.expectedSessionId) === turnId);
  if (matches.length !== 1 || !forkableMessages.has(matches[0].id)) {
    return "Selected message cursor is no longer eligible to branch";
  }
  return null;
}

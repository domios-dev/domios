import type { ChatMsg, ParsedSessionRecord } from "@codeterm/plugin-sdk";
import { boundHistoryRows, historyItem } from "./runtimeHistoryBounds";
import { isLegacyRecord, legacyItem, legacyOutputRow } from "./runtimeLegacyHistory";
import { json, runtimeItems } from "./runtimeMessages";
import { object, text } from "./runtimeProtocol";
import { durationMilliseconds } from "./activity";
import { commandText } from "./execWrapper";
import { findingsRow, saidStart } from "./runtimeReview";
import { windowsStoreShellWarningRow } from "./runtimeWarnings";

export function storedHistoryAvailable(sessionId: string, head: string | null): boolean {
  if (!sessionId || !head) return false;
  try {
    const record = object(JSON.parse(head.split("\n", 1)[0]));
    const payload = object(record.payload);
    return record.type === "session_meta" && payload.id === sessionId && payload.history_base == null;
  } catch {
    return false;
  }
}

export function interruptedTurnRow(turn: string, seq: number, timestamp?: string): ChatMsg {
  return {
    id: `turn-interrupted:${turn}`,
    seq,
    type: "system",
    systemSubtype: "turn_interrupted",
    content: "",
    toolFlowId: turn,
    ...(timestamp ? { timestamp } : {}),
  };
}

export function projectHistoryItem(raw: unknown, seq: number, turn: string | undefined, timestamp: unknown, parent?: string, next?: string): ChatMsg[] {
  const source = object(raw);
  const found = findingsRow(source,seq,next);
  const rows:ChatMsg[] = source.historyTruncated === true
    ? [{id:String(source.id),seq,type:"system",content:"[content truncated: history item exceeds display budget]"}]
    : boundHistoryRows([...runtimeItems(historyItem(raw), seq),...(found ? [found] : [])]);
  for (const row of rows) {
    const spawn = source.type === "collabAgentToolCall" && source.tool === "spawnAgent" && source.senderThreadId === parent;
    const started = source.type === "subAgentActivity" && source.kind === "started"
      && (source.senderThreadId == null || source.senderThreadId === parent);
    if (parent && (spawn || started) && row.toolKind === "agent") {
      const input=object(row.toolInput);
      row.toolInput = json({...input, agent_parent_thread_id: parent, agent_ordinal:input.agent_ordinal ?? 1});
    }
    if (turn) row.toolFlowId = turn;
    if (typeof timestamp === "number" && Number.isFinite(timestamp)) row.timestamp = new Date(timestamp).toISOString();
  }
  return rows;
}

function recordedItem(raw: unknown): Record<string, unknown> {
  const item = Object.fromEntries(Object.entries(object(raw)).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()), value,
  ]));
  if (typeof item.type === "string") item.type = item.type.replace(/^./, letter => letter.toLowerCase());
  if (item.type === "commandExecution") {
    item.command = commandText(item.command);
    item.aggregatedOutput ??= [item.stdout, item.stderr].filter(value => typeof value === "string" && value).join("\n");
    item.durationMs ??= durationMilliseconds({duration:item.duration, duration_ms:item.durationMs});
  }
  if (Array.isArray(item.changes)) item.changes = item.changes.map(change => {
    const value = object(change), kind = object(value.kind);
    return {...value, kind:{...kind, ...(typeof kind.type === "string" ? {type:kind.type.toLowerCase()} : {})}};
  });
  if (Array.isArray(item.content)) item.content = item.content.map(part => {
    const value = object(part);
    return {...value, ...(typeof value.type === "string" ? {type:value.type.replace(/^./, letter => letter.toLowerCase())} : {})};
  });
  if (item.type === "agentMessage" && typeof item.text !== "string" && Array.isArray(item.content)) {
    item.text = item.content.map(object).filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
  }
  return item;
}

export function storedRecordType(line: string): string | undefined {
  const tokens = /"type"\s*:\s*"([^"\\]*)"|"(?:\\.|[^"\\])*"|[\{\[]/g;
  const opening = tokens.exec(line);
  if (opening?.[0] !== "{") return undefined;
  for (let token = tokens.exec(line); token; token = tokens.exec(line)) {
    if (token[1] !== undefined) return token[1];
    if (token[0] === "{" || token[0] === "[") return undefined;
  }
  return undefined;
}

export function runtimeStoredHistory(sessionId: string, records: string): ChatMsg[] {
  return projectStoredRecords(sessionId, textRecords(records), true);
}

function* textRecords(records: string): Generator<{value: unknown; offset?: number}> {
  for (const line of records.split("\n")) {
    if (!line.trim()) continue;
    const type = storedRecordType(line);
    if (type !== undefined && type !== "event_msg" && type !== "session_meta" && type !== "response_item") continue;
    yield {value: JSON.parse(line)};
  }
}

export function runtimeStoredRecords(sessionId: string, records: readonly ParsedSessionRecord[]): ChatMsg[] {
  return projectStoredRecords(sessionId, records.map(record => {
    if (!record.oversized) return {value: record.value, offset: record.offset};
    const value = object(record.value), payload = object(value.payload);
    return {offset:record.offset,value:{...value,payload:{...payload,historyTruncated:true,item:{...object(payload.item),historyTruncated:true}}}};
  }), records[0]?.offset === 0);
}

function unreadableNotice(sessionId: string, turn: string): ChatMsg {
  return {id:`unreadable:${turn}`,seq:0,type:"system",
    content:`Some messages here were saved by Codex in a form Domios cannot show. They are still in the chat's file. To read them, run "codex resume ${sessionId}" in a terminal.`};
}

function projectStoredRecords(sessionId: string, records: Iterable<{value: unknown; offset?: number}>, fromStart: boolean): ChatMsg[] {
  const rows = new Map<string, ChatMsg>();
  let review: Record<string, unknown> | undefined;
  let turn: string | undefined, started: {turn: string; rows: number} | undefined, unreadable = false, storeShellWarned = false, first = fromStart;
  let offset: number | undefined, ordinal = 0;
  const add = (projected: ChatMsg[]) => {
    for (const row of projected) {
      const previous = rows.get(row.id);
      if (previous?.sourceRecord) row.sourceRecord = previous.sourceRecord;
      else if (offset !== undefined) row.sourceRecord = {kind:"jsonl",incarnation:"",record_start:offset,record_row:ordinal};
      ordinal++;
      row.seq = previous?.seq ?? rows.size;
      rows.set(row.id, row);
    }
  };
  for (const entry of records) {
    offset = entry.offset; ordinal = 0;
    const record = object(entry.value), payload = object(record.payload), legacy = isLegacyRecord(record);
    // The file's first record names its chat; a legacy fork also keeps its parent's header further on.
    if (record.type === "session_meta" && (first || !legacy) && text(payload.id) !== sessionId) throw new Error("Stored session identity differs");
    first = false;
    if (record.type === "event_msg" && payload.type === "task_started") {
      turn = text(payload.turn_id);
      started = turn ? {turn,rows:rows.size} : undefined;
    } else if (record.type === "event_msg" && payload.type === "task_complete") {
      if (started && started.turn === payload.turn_id && started.rows === rows.size && !unreadable) {
        unreadable = true;
        add([unreadableNotice(sessionId,started.turn)]);
      }
      turn = started = undefined;
    } else if (record.type === "event_msg" && payload.type === "turn_aborted") {
      if (payload.reason === "interrupted") {
        const abortedTurn = text(payload.turn_id) ?? text(payload.root_turn_id) ?? turn;
        if (abortedTurn) add([interruptedTurnRow(abortedTurn, rows.size, text(record.timestamp))]);
      }
      turn = started = undefined;
    } else if (record.type === "event_msg" && payload.type === "item_completed" && payload.thread_id === sessionId) {
      const itemTurn = text(payload.turn_id);
      if (!itemTurn || !text(object(payload.item).id)) throw new Error("Stored runtime item identity missing");
      const item = recordedItem(payload.item), said = saidStart(item);
      const projected = projectHistoryItem(item, rows.size, itemTurn, payload.started_at_ms ?? payload.completed_at_ms, sessionId);
      if (!storeShellWarned) {
        const storeWarning = windowsStoreShellWarningRow(item, sessionId, rows.size + projected.length);
        if (storeWarning) {
          storeShellWarned = true;
          storeWarning.toolFlowId = itemTurn;
          const timestamp = payload.started_at_ms ?? payload.completed_at_ms;
          if (typeof timestamp === "number" && Number.isFinite(timestamp)) storeWarning.timestamp = new Date(timestamp).toISOString();
          projected.push(storeWarning);
        }
      }
      const found = review && said && `${review.id}:findings`;
      if (found && rows.get(found)?.toolFlowId === itemTurn && !findingsRow(review!,0,said)) rows.delete(found);
      review = item;
      add(projected);
    } else if (legacy) {
      const at = Date.parse(String(record.timestamp)), output = legacyOutputRow(record), item = legacyItem(record);
      if (output) add(boundHistoryRows([output]).map(row => ({...row,...(turn ? {toolFlowId:turn} : {})})));
      else if (item) add(projectHistoryItem({...item,...(payload.historyTruncated === true ? {historyTruncated:true} : {})},
        rows.size, turn, at, sessionId));
    }
  }
  return [...rows.values()];
}

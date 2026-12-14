import type { ChatMsg } from "@codeterm/plugin-sdk";
import type { RuntimeItem } from "./runtimeAbandonedTurns";
import { utf8Bytes } from "./runtimeHistoryBounds";

// The host closes the app-server, killing the live turn, when reducer state exceeds 256 KiB.
export const STATE_TEXT_CAP = 16 * 1024;
export const STATE_TOTAL_BUDGET = 192 * 1024;
export const EVENT_TEXT_CAP = 256 * 1024;
export const ID_LIST_CAP = 128;
const FINISHED_AGENT_CAP = 32;
const TRUNCATED = "[earlier output truncated]\n";
const HEAVY = ["content","toolResult","toolDetail"] as const;

export interface BudgetState {
  seq: number;
  items: Record<string,RuntimeItem>;
  open?: string[];
  agents?: {rows: Record<string,string>};
  reasoning?: Record<string,{summary:string[]; content:string[]}>;
  completed: string[];
  compacted: string[];
  evidenced: string[];
  questions?: string[];
  abandoned?: string[];
  childCompleted?: string[];
  childActive?: Record<string,string>;
  parents?: Record<string,string>;
}

export function capText(value: string, cap: number): string {
  if (value.length <= cap) return value;
  const body = value.startsWith(TRUNCATED) ? value.slice(TRUNCATED.length) : value;
  return TRUNCATED + body.slice(body.length - (cap - TRUNCATED.length));
}

function capAgentPayload(input: Record<string,unknown>, cap: number): Record<string,unknown> {
  const bounded = {...input};
  const fields = (["agent_result","agent_description"] as const)
    .filter(key => typeof input[key] === "string" && (input[key] as string).length > 0)
    .sort((a,b) => (input[b] as string).length - (input[a] as string).length);
  for (const key of fields) {
    if (utf8Bytes(JSON.stringify(bounded)) <= cap) break;
    const text = bounded[key] as string;
    const body = text.startsWith(TRUNCATED) ? text.slice(TRUNCATED.length) : text;
    const room = cap - utf8Bytes(JSON.stringify({...bounded,[key]:""})) - utf8Bytes(JSON.stringify(TRUNCATED));
    // One UTF-16 unit needs at most six JSON bytes, including escaped control characters.
    const keep = Math.max(0, Math.floor(room / 6));
    let start = Math.max(0, body.length - keep);
    const unit = body.charCodeAt(start), previous = body.charCodeAt(start - 1);
    if (unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) start++;
    bounded[key] = TRUNCATED + body.slice(start);
  }
  // Oldest live steps go first; the latest ones say what the agent is doing now.
  while (Array.isArray(bounded.agent_actions) && bounded.agent_actions.length > 0 && utf8Bytes(JSON.stringify(bounded)) > cap) {
    const rest = bounded.agent_actions.slice(1);
    if (rest.length) bounded.agent_actions = rest; else delete bounded.agent_actions;
  }
  // Required metadata remains counted by the aggregate and host limits, even when it cannot fit a row cap.
  return bounded;
}

export function capRow<T extends ChatMsg>(row: T, cap: number): T {
  let capped: T | undefined;
  for (const key of HEAVY) {
    const value = row[key];
    if (typeof value !== "string" || value.length <= cap) continue;
    capped ??= {...row};
    (capped as ChatMsg)[key] = capText(value, cap);
  }
  if (row.toolInput !== undefined) {
    const serialized = JSON.stringify(row.toolInput);
    const agentInput = row.toolKind === "agent" && row.toolName === "agent_activity"
      && row.toolInput !== null && typeof row.toolInput === "object" && !Array.isArray(row.toolInput);
    if ((agentInput ? utf8Bytes(serialized) : serialized.length) > cap) {
      capped ??= {...row};
      if (agentInput) capped.toolInput = capAgentPayload(row.toolInput as Record<string,unknown>,cap);
      else delete capped.toolInput;
    }
  }
  return capped ?? row;
}

const KEPT = new Set<string>(["id","seq","type","toolInput",...HEAVY]);

/** The copy of a running row: the host keeps every field an update leaves out, so an oversized one is dropped here. */
function capCopy(row: RuntimeItem, cap: number): RuntimeItem {
  const capped = capRow(row,cap);
  const heavy = Object.keys(capped).filter(key => !KEPT.has(key) && size(capped[key as keyof RuntimeItem]) > cap);
  if (!heavy.length) return capped;
  const copy: Record<string,unknown> = {...capped};
  for (const key of heavy) delete copy[key];
  return copy as unknown as RuntimeItem;
}

export function markOpen(state: BudgetState, id: string): void {
  if (!(state.open ??= []).includes(id)) state.open.push(id);
}

export function markClosed(state: BudgetState, id: string): void {
  if (state.open) state.open = state.open.filter(open => open !== id);
  if (state.reasoning) delete state.reasoning[id];
}

/** An update extends a row only while its item runs and this state still holds it; the final item carries everything. */
export function canExtend(state: BudgetState, id: string): boolean {
  return !!state.open?.includes(id) && !!state.items[id];
}

function tail(values: string[] | undefined): string[] | undefined {
  return values && values.length > ID_LIST_CAP ? values.slice(values.length - ID_LIST_CAP) : values;
}

/** Keeps unfinished work only. The host owns finished rows, their order and repeated updates. */
export function compactState(state: BudgetState): void {
  boundAgents(state);
  const agents = new Set(Object.values(state.agents?.rows ?? {}));
  const done = new Set(state.completed);
  const open = new Set((state.open ?? []).filter(id => {
    const row = state.items[id];
    return row && (!row.toolStatus || row.toolStatus === "running") && !(row.toolFlowId && done.has(row.toolFlowId));
  }));
  state.open = [...open];
  for (const [id,row] of Object.entries(state.items)) {
    if (agents.has(id)) continue;
    if (row.toolStatus === "running" || open.has(id)) state.items[id] = capCopy(row,STATE_TEXT_CAP);
    else forget(state,id);
  }
  for (const parts of Object.values(state.reasoning ?? {})) {
    parts.summary = parts.summary.map(part => capText(part,STATE_TEXT_CAP));
    parts.content = parts.content.map(part => capText(part,STATE_TEXT_CAP));
  }
  state.completed = tail(state.completed)!;
  state.compacted = tail(state.compacted)!;
  state.evidenced = tail(state.evidenced)!;
  state.questions = tail(state.questions);
  state.abandoned = tail(state.abandoned);
  state.childCompleted = tail(state.childCompleted);
  const idle = Object.keys(state.parents ?? {}).filter(child => !state.childActive?.[child]);
  for (const child of idle.slice(0,Math.max(0,idle.length - ID_LIST_CAP))) delete state.parents![child];
  fitTotal(state,agents);
}

const MIN_RUNNING_CAP = 1024;
const size = (value: unknown): number => utf8Bytes(JSON.stringify(value) ?? "");

function forget(state: BudgetState, id: string): void {
  delete state.items[id];
  if (state.open) state.open = state.open.filter(open => open !== id);
  if (state.reasoning) delete state.reasoning[id];
}

/** Brings the state under the plugin budget: shorter running texts first, then the largest copies, then the oldest agents. */
function fitTotal(state: BudgetState, agents: ReadonlySet<string>): void {
  if (size(state) <= STATE_TOTAL_BUDGET) return;
  for (let cap = STATE_TEXT_CAP / 2; size(state) > STATE_TOTAL_BUDGET && cap >= MIN_RUNNING_CAP; cap = Math.floor(cap / 2)) {
    for (const [id,row] of Object.entries(state.items)) state.items[id] = capCopy(row,cap);
    for (const parts of Object.values(state.reasoning ?? {})) {
      parts.summary = parts.summary.map(part => capText(part,cap));
      parts.content = parts.content.map(part => capText(part,cap));
    }
  }
  let excess = size(state) - STATE_TOTAL_BUDGET;
  if (excess <= 0) return;
  // Room for the next updates, so a full state is not trimmed again on every one of them.
  excess += STATE_TOTAL_BUDGET / 4;
  // The host still shows a running row whose copy is dropped here, and its final item replaces it.
  const copies = Object.keys(state.items).filter(id => !agents.has(id))
    .map(id => ({id,bytes:size({[id]:state.items[id]}) + size(state.reasoning?.[id] ?? "")}))
    .sort((a,b) => b.bytes - a.bytes);
  for (const {id,bytes} of copies) {
    if (excess <= 0) return;
    forget(state,id);
    excess -= bytes;
  }
  for (const [agent,id] of Object.entries(state.agents?.rows ?? {})) {
    if (excess <= 0) return;
    excess -= size({[id]:state.items[id],[agent]:id});
    forgetAgent(state,agent,id);
  }
}

function forgetAgent(state: BudgetState, agent: string, id: string): void {
  delete state.items[id];
  delete state.agents!.rows[agent];
}

/** A finished agent may still be sent more work, so only the newest of them are kept. */
function boundAgents(state: BudgetState): void {
  const finished = Object.entries(state.agents?.rows ?? {}).filter(([,id]) => ["completed","failed","interrupted","closed"]
    .includes(String((state.items[id]?.toolInput as Record<string,unknown> | undefined)?.agent_state)));
  for (const [agent,id] of finished.slice(0,Math.max(0,finished.length - FINISHED_AGENT_CAP))) forgetAgent(state,agent,id);
}

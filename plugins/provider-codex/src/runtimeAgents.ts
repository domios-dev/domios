import type { ChatMsg } from "@codeterm/plugin-sdk";
import { object, text, list } from "./runtimeProtocol";
import { runtimeItem, runtimeItems } from "./runtimeMessages";
import { clipCodePoints } from "../../provider-shared/textCut";

export interface RuntimeAgents {
  rows: Record<string, string>;
  ordinal: number;
}

const TERMINAL_STATES = ["completed", "failed", "interrupted", "closed"];

function update(previous: ChatMsg, activity: ChatMsg): ChatMsg {
  const input = object(previous.toolInput);
  const patch = Object.fromEntries(Object.entries(object(activity.toolInput)).filter(([, value]) => value != null));
  delete patch.agent_call_id;
  if (!text(patch.agent_state)) delete patch.agent_state;
  if (TERMINAL_STATES.includes(String(input.agent_state)) && !TERMINAL_STATES.includes(String(patch.agent_state))) delete patch.agent_state;
  return {...previous, toolInput: {...input, ...patch}};
}

// Bounds keep a sub-agent's live steps inside the reducer state budget.
const MAX_ACTIONS = 24;
const SUMMARY_CHARS = 160;
const DETAIL_CHARS = 400;

function clip(value: string, limit: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return clipCodePoints(line, limit);
}

function firstLines(value: string | undefined): string {
  const lines = (value ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length ? lines[0] + (lines.length > 1 ? ` +${lines.length - 1}` : "") : "";
}

/** A child thread's own tool item as an action on the agent row that owns the thread; undefined when nothing changed. */
export function recordAgentAction(
  state: RuntimeAgents,
  items: Record<string, ChatMsg>,
  thread: string,
  raw: unknown,
  method: string,
): ChatMsg | undefined {
  const owner = state.rows[thread];
  const previous = owner ? items[owner] : undefined;
  const item = object(raw);
  const id = text(item.id);
  if (!previous || !id) return undefined;
  const row = runtimeItem(item, 0);
  if (!row || row.type !== "tool_call" || !row.toolKind || row.toolKind === "agent") return undefined;
  const summary = clip(row.toolTitle || firstLines(row.toolSummary) || row.toolName || "", SUMMARY_CHARS);
  if (!summary) return undefined;
  const detail = row.toolDetail ? clip(row.toolDetail, DETAIL_CHARS) : "";
  const failed = row.toolError === true || ["failed", "declined", "interrupted"].includes(String(item.status));
  const status = method === "item/started" ? "pending" : failed ? "error" : "success";
  const action = {id, kind: row.toolKind, summary, ...(detail && detail !== summary ? {detail} : {}), status};
  const input = object(previous.toolInput);
  const actions = list(input.agent_actions).map(object);
  const index = actions.findIndex(entry => entry.id === id);
  if (index >= 0 && JSON.stringify(actions[index]) === JSON.stringify(action)) return undefined;
  const next = index >= 0 ? actions.map((entry, at) => at === index ? action : entry) : [...actions, action].slice(-MAX_ACTIONS);
  return {...previous, toolInput: {...input, agent_actions: next} as ChatMsg["toolInput"]};
}

export function reduceRuntimeAgents(
  state: RuntimeAgents,
  items: Record<string, ChatMsg>,
  parents: Record<string, string>,
  parent: string,
  raw: unknown,
  seq: number,
): ChatMsg[] | undefined {
  const item = object(raw);
  if (item.type !== "collabAgentToolCall" && item.type !== "subAgentActivity") return undefined;
  const spawn = item.type === "collabAgentToolCall" && item.tool === "spawnAgent";
  if (spawn && !list(item.receiverThreadIds).length) return [];
  const rows = runtimeItems(item, seq);
  return rows.flatMap(row => {
    const agent = text(object(row.toolInput).agent_id);
    if (!agent) return [row];
    const existing = state.rows[agent];
    const previous = existing ? items[existing] : undefined;
    if (previous) return [update(previous, row)];
    const started = item.type === "subAgentActivity" && item.kind === "started";
    if (!spawn && !started) return [row];
    state.rows[agent] = row.id;
    parents[agent] = parent;
    state.ordinal += 1;
    row.toolInput = {...object(row.toolInput), agent_parent_thread_id: parent, agent_ordinal: state.ordinal};
    return [row];
  });
}

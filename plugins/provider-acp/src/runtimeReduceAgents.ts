import type { ChatMsg, JsonValue } from "@codeterm/plugin-sdk";
import { acpToolKind, acpToolStatus, locationSummary, object, text, validToolCallId } from "./runtimeReduceTools";

// claude-agent-acp names its launch tools in `_meta.claudeCode.toolName` and stamps every call a
// sub-agent makes with `_meta.claudeCode.parentToolUseId`, the launching Agent/Task call.
const AGENT_TOOLS=["Agent","Task"];
const MAX_AGENTS=4;
const MAX_ACTIONS=12;
const MAX_ID_CHARS=128;
const AGENT_STATES:Record<string,string>={running:"running",completed:"completed",failed:"failed",interrupted:"interrupted"};
const ACTION_STATUSES={running:"pending",completed:"success",failed:"error",interrupted:"error"} as const;

export interface AgentAction { id:string; kind:string; summary:string; detail?:string; status:"pending"|"success"|"error" }
export interface AgentRecord { state:string; toolUses:number; actions:AgentAction[]; description?:string; model?:string; result?:string }
export type AgentRecords=Record<string,AgentRecord>;

function clip(value:string|undefined, chars:number):string|undefined {
  const trimmed=value?.trim();
  if (!trimmed) return undefined;
  const characters=Array.from(trimmed);
  return characters.length > chars ? `${characters.slice(0,chars-1).join("")}…` : trimmed;
}

const claudeCodeMeta=(update:Record<string,JsonValue>):Record<string,JsonValue> => object(object(update._meta).claudeCode);
export const trackable=(id:string|undefined):id is string => id !== undefined && id.length <= MAX_ID_CHARS;

export function launchesAgent(update:Record<string,JsonValue>):boolean {
  const name=text(claudeCodeMeta(update).toolName);
  return name !== undefined && AGENT_TOOLS.includes(name);
}

/** The agent row an inner call folds into: the row its link names, or the agent whose steps already hold the
 *  linked call (a nested launch). Undefined when the call is not a sub-agent step or its agent row is gone. */
export function owningAgent(agents:AgentRecords|undefined, items:Record<string,ChatMsg>, update:Record<string,JsonValue>, id:string):string|undefined {
  if (!trackable(id)) return undefined;
  const linked=validToolCallId(claudeCodeMeta(update).parentToolUseId);
  const holder=(step:string) => agents && Object.keys(agents).find(key => agents[key].actions.some(action => action.id === step));
  const owner=linked === undefined ? holder(id) : items[linked] ? linked : holder(linked);
  return trackable(owner) && owner !== id && items[owner]?.type === "tool_call" ? owner : undefined;
}

export function withStep(record:AgentRecord|undefined, update:Record<string,JsonValue>, id:string):AgentRecord {
  const base=record ?? {state:"running",toolUses:0,actions:[]};
  const index=base.actions.findIndex(action => action.id === id);
  const previous=index >= 0 ? base.actions[index] : undefined;
  const status=acpToolStatus(update.status);
  const detail=Array.isArray(update.locations) ? clip(locationSummary(update.locations),160) : previous?.detail;
  const step:AgentAction={
    id,
    kind:typeof update.kind === "string" ? acpToolKind(update.kind) : previous?.kind ?? "generic",
    summary:clip(text(update.title) ?? text(update.name),120) ?? previous?.summary ?? "Tool call",
    ...(detail ? {detail} : {}),
    status:status ? ACTION_STATUSES[status] : previous?.status ?? "pending",
  };
  const actions=index >= 0 ? base.actions.map((action,at) => at === index ? step : action) : [...base.actions,step].slice(-MAX_ACTIONS);
  return {...base,actions,toolUses:index >= 0 ? base.toolUses : base.toolUses+1};
}

export function withLaunch(record:AgentRecord|undefined, row:ChatMsg, update:Record<string,JsonValue>):AgentRecord {
  const base=record ?? {state:"running",toolUses:0,actions:[]};
  const input=object(update.rawInput);
  const description=clip(text(input.description) ?? text(input.subagent_type),200) ?? base.description ?? clip(row.toolTitle,200);
  const model=clip(text(input.model),64) ?? base.model;
  const finished=row.toolStatus === "completed" || row.toolStatus === "failed";
  const result=finished && typeof row.toolResult === "string" ? clip(row.toolResult,1024) ?? base.result : base.result;
  return {
    ...base,
    state:(row.toolStatus && AGENT_STATES[row.toolStatus]) ?? base.state,
    ...(description ? {description} : {}),
    ...(model ? {model} : {}),
    ...(result ? {result} : {}),
  };
}

export function settledAgent(record:AgentRecord):AgentRecord|undefined {
  return record.state === "running" ? {...record,state:"interrupted"} : undefined;
}

/** The neutral agent capability the chat folds into one agent card per launching call. */
export function agentFields(id:string, record:AgentRecord):Pick<ChatMsg,"toolKind"|"toolFlowId"|"toolInput"> {
  const input:Record<string,unknown>={agent_call_id:id,agent_state:record.state};
  if (record.description) input.agent_description=record.description;
  if (record.model) input.agent_model=record.model;
  if (record.result) input.agent_result=record.result;
  if (record.toolUses) input.agent_tool_uses=record.toolUses;
  if (record.actions.length) input.agent_actions=record.actions;
  return {toolKind:"agent",toolFlowId:id,toolInput:input};
}

export function agentRow(row:ChatMsg, id:string, record:AgentRecord):ChatMsg {
  const {toolResult:_result,attachments:_attachments,fileDiffs:_diffs,...rest}=row;
  return {...rest,...agentFields(id,record)};
}

/** Most recent agents first to stay; a finished agent gives way before a running one. */
export function rememberAgent(agents:AgentRecords, id:string, record:AgentRecord):void {
  delete agents[id];
  agents[id]=record;
  while (Object.keys(agents).length > MAX_AGENTS) {
    const keys=Object.keys(agents);
    delete agents[keys.find(key => agents[key].state !== "running") ?? keys[0]];
  }
}

import type {ChatMsg, JsonValue} from "@codeterm/plugin-sdk";
import {canonicalToolFields} from "./helpers";
import {object, text, utf8Length} from "./runtimeProtocol";
import {taskChildSession} from "./subagentActivity";
import {clipCodePoints} from "../../provider-shared/textCut";

// Bounds keep live sub-agent steps inside the reducer state budget.
const MAX_AGENTS = 6;
const MAX_ACTIONS = 24;
const MAX_ROW_BYTES = 12 * 1024;
const SUMMARY_CHARS = 160;
const DETAIL_CHARS = 400;

export interface AgentAction {id:string;kind:string;summary:string;detail?:string;description?:string;status:"pending"|"success"|"error"}
export interface RunningAgent {row:ChatMsg;actions:AgentAction[];child?:string}
export interface AgentState {agents?:Record<string,RunningAgent>;children?:Record<string,string>}

export function copyAgents(state:AgentState):AgentState {
  return {
    ...(state.agents ? {agents:Object.fromEntries(Object.entries(state.agents).map(([id,agent])=>[id,{...agent,actions:agent.actions.map(action=>({...action}))}]))} : {}),
    ...(state.children ? {children:{...state.children}} : {}),
  };
}

function clip(value:string, limit:number):string {
  const line=value.replace(/\s+/g," ").trim();
  return clipCodePoints(line,limit);
}

function withActions(row:ChatMsg, actions:AgentAction[]):ChatMsg {
  if (!actions.length) return row;
  return {...row,toolInput:{...object(row.toolInput),agent_actions:actions as unknown as JsonValue}};
}

function forget(state:AgentState, id:string):void {
  const child=state.agents?.[id]?.child;
  if (state.agents) delete state.agents[id];
  if (!state.children) return;
  for (const [session,owner] of Object.entries(state.children)) if (owner === id || session === child) delete state.children[session];
}

/** Tracks a running task row so its child session's steps can patch it; a finished row stops tracking. */
export function observeTaskRow(state:AgentState, part:Record<string,unknown>, row:ChatMsg):ChatMsg {
  const id=row.id, previous=state.agents?.[id], actions=previous?.actions ?? [];
  const status=text(object(part.state).status);
  const shown=withActions(row,actions);
  if (status !== "pending" && status !== "running") {
    forget(state,id);
    return shown;
  }
  if (utf8Length(JSON.stringify(row)) > MAX_ROW_BYTES) {
    forget(state,id);
    return shown;
  }
  const child=taskChildSession(part as {state?:{metadata?:unknown}});
  state.agents ??= Object.create(null) as Record<string,RunningAgent>;
  state.children ??= Object.create(null) as Record<string,string>;
  state.agents[id]={row,actions,...(child ? {child} : {})};
  if (child) state.children[child]=id;
  const ids=Object.keys(state.agents);
  for (const stale of ids.slice(0,Math.max(0,ids.length-MAX_AGENTS))) forget(state,stale);
  return shown;
}

export function childOwner(state:AgentState, session:string|undefined):string|undefined {
  return session && state.children ? state.children[session] : undefined;
}

function childAction(part:Record<string,unknown>):AgentAction|undefined {
  const id=text(part.id), tool=text(part.tool);
  if (part.type !== "tool" || !id || !tool) return undefined;
  const state=object(part.state), input=object(state.input);
  const canonical=canonicalToolFields(tool,state.input);
  const summary=clip(text(state.title) && canonical.kind === "generic" ? String(state.title) : canonical.summary,SUMMARY_CHARS);
  if (!summary) return undefined;
  const detail=canonical.detail ? clip(canonical.detail,DETAIL_CHARS) : "";
  const description=text(input.description) ? clip(String(input.description),SUMMARY_CHARS) : "";
  const status=state.status === "completed" ? "success" : state.status === "error" ? "error" : "pending";
  return {id,kind:tool.toLowerCase() === "task" ? "task" : canonical.kind,summary,...(detail && detail !== summary ? {detail} : {}),...(description ? {description} : {}),status};
}

/** A child-session tool step as an action on its owning task row; undefined when nothing changed. */
export function childStep(state:AgentState, owner:string, part:Record<string,unknown>):ChatMsg|undefined {
  const agent=state.agents?.[owner];
  const action=childAction(part);
  if (!agent || !action) return undefined;
  const grandchild=text(part.tool)?.toLowerCase() === "task" ? taskChildSession(part as {state?:{metadata?:unknown}}) : undefined;
  if (grandchild && state.children) state.children[grandchild]=owner;
  const index=agent.actions.findIndex(entry=>entry.id === action.id);
  if (index >= 0 && JSON.stringify(agent.actions[index]) === JSON.stringify(action)) return undefined;
  if (index >= 0) agent.actions[index]=action;
  else agent.actions=[...agent.actions,action].slice(-MAX_ACTIONS);
  return withActions(agent.row,agent.actions);
}

import type { AgentEvent, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame, RuntimeReduction, TokenUsage, TurnInput } from "@codeterm/plugin-sdk";
import { object, text, reduceTool, validToolCallId, fileUriToPath } from "./runtimeReduceTools";
import { planRow, contextUsage, usageFromPayload } from "./runtimeReducePlan";
import { headUnits } from "../../provider-shared/textCut";
import { parseStatusLineQuota } from "./limits";
import { methods } from "./runtimeProtocol";
import { classifyLimitMessage, type LimitMessageContract } from "./runtimeQuota";
import { commands, sessionSettings } from "./runtimeControls";
import { copyAccounting, clearEntries, putEntry, removeEntry, mapBytes, mapKeys, utf8Length } from "./runtimeReduceAccounting";
import { evictedMayInclude, recordEvicted } from "./runtimeReduceSeen";
import { boundedOutput, imageAdmission, imageTooLarge, IMAGE_DATA_BUDGET, inlineImage, TOOL_OUTPUT_BUDGET, withoutImages } from "./runtimeOutput";
import { agentFields, agentRow, launchesAgent, owningAgent, rememberAgent, settledAgent, trackable, withLaunch, withStep, type AgentRecord, type AgentRecords } from "./runtimeReduceAgents";

// `unattributed` marks a frame no written prompt owns: it may update rows and controls but never start a turn.
export interface StreamCursor { replay:number; prompt:number; loading:boolean; unattributed?:boolean }
// `row` names the row that continues a message whose earlier offset was evicted.
interface TextCursor { offset:number; chars:number; echo?:string; row?:string }
const OFFSET_BUDGET=16384;
const TOOL_ROW_BUDGET=32768;
interface StreamState {
  epoch:number; nonce:string; sessionId:string; replay:number; prompt:number;
  finalAssistant?:string;
  turn:number; ordinal:number; seq:number; chunk?:TextCursor & {kind:string; id:string}; turnUsage?:TokenUsage;
  items:Record<string,ChatMsg>; offsetById:Record<string,TextCursor>; warnings:Record<string,number>; controls:Record<string,JsonValue>;
  evidenced:string[]; compacted:string[]; seenItems:string[]; evictedMessages?:string; lastTitle?:string; loading:boolean; settled:boolean; started:boolean;
  compacting?:string;
  compactionStatuses?:Record<string,string>;
  agents?:AgentRecords;
  unsettledPrior?:boolean;
}
const MAX_SESSION_TITLE_CHARS=64;
export function sanitizeSessionTitle(value:unknown):string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized=value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g," ").replace(/\s+/g," ").trim();
  if (!normalized.length) return undefined;
  let out="", chars=0, bytes=0;
  for (const character of normalized) {
    const point=character.codePointAt(0)!;
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const size=point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (chars >= MAX_SESSION_TITLE_CHARS || bytes + size > 256) break;
    out+=character;chars++;bytes+=size;
  }
  const trimmed=out.trim();
  return trimmed.length ? trimmed : undefined;
}
const EXPLICIT_ERROR_STOP_REASONS=new Set([
  "error",
  "failed",
  "interrupted",
  "provider_refused",
  "rate_limit",
  "rate_limited",
  "context_length_exceeded",
  "content_filter",
  "timeout",
  "deadline_exceeded",
]);
function stopReasonNotice(
  reason:string,
  detail?:string,
):{reason:string; label:string; detail?:string} | undefined {
  const cleanDetail=typeof detail === "string" && detail.trim() ? boundedText(detail.trim(),1024).value : undefined;
  if (!reason || reason === "end_turn" || reason === "cancelled") return undefined;
  if (reason === "max_tokens") return {reason:"max_tokens",label:"Stopped at output limit",...(cleanDetail ? {detail:cleanDetail} : {})};
  if (reason === "max_turn_requests") return {reason:"max_turn_requests",label:"Stopped at turn limit",...(cleanDetail ? {detail:cleanDetail} : {})};
  if (reason === "refusal") return {reason:"refusal",label:"Agent refused this request",...(cleanDetail ? {detail:cleanDetail} : {})};
  if (!EXPLICIT_ERROR_STOP_REASONS.has(reason)) return undefined;
  return {reason,label:cleanDetail ?? "",...(cleanDetail ? {detail:cleanDetail} : {})};
}
const json=(value:unknown):JsonValue=>value as JsonValue;
function boundedText(value:string,maxBytes:number):{value:string;truncated:boolean} {
  if (utf8Length(value)<=maxBytes) return {value,truncated:false};
  const suffix="…";
  const suffixBytes=utf8Length(suffix);
  let output="",bytes=0;
  for (const character of value) {
    const size=utf8Length(character);
    if (bytes+size+suffixBytes>maxBytes) break;
    output+=character;bytes+=size;
  }
  return {value:output+suffix,truncated:true};
}
const jsonBytes=(value:unknown):number=>utf8Length(JSON.stringify(value));
// The host retains output and attachments across sparse same-ID patches.
function retainedToolRow(row:ChatMsg):ChatMsg {
  const retained:ChatMsg={id:row.id,seq:row.seq,type:row.type,content:"",...(row.toolId ? {toolId:row.toolId} : {}),collapsed:true};
  for (const key of ["toolTitle","toolName"] as const) if (typeof row[key] === "string") retained[key]=boundedText(row[key]!,128).value;
  if (row.toolKind) retained.toolKind=row.toolKind;
  if (row.toolStatus) retained.toolStatus=row.toolStatus;
  if (row.toolError !== undefined) retained.toolError=row.toolError;
  if (row.toolInterrupted !== undefined) retained.toolInterrupted=row.toolInterrupted;
  if (row.toolExitCode !== undefined) retained.toolExitCode=row.toolExitCode;
  if (typeof row.toolBackgroundTaskId === "string") retained.toolBackgroundTaskId=boundedText(row.toolBackgroundTaskId,128).value;
  if (typeof row.toolSummary === "string") retained.toolSummary=boundedText(row.toolSummary,128).value;
  if (typeof row.toolDetail === "string") retained.toolDetail=boundedText(row.toolDetail,192).value;
  if (typeof row.toolArgs === "string") retained.toolArgs=boundedText(row.toolArgs,192).value;
  if (row.toolInput !== undefined && jsonBytes(row.toolInput)<=256) retained.toolInput=row.toolInput;
  if (row.fileDiffs !== undefined && jsonBytes(row.fileDiffs)<=384) retained.fileDiffs=row.fileDiffs;
  const locs=(row as Record<string,unknown>).toolLocations;
  if (locs !== undefined && jsonBytes(locs)<=384) (retained as Record<string,unknown>).toolLocations=locs;
  for (const key of ["toolInput","toolArgs","toolDetail","fileDiffs","toolLocations","toolSummary"] as const) {
    if (jsonBytes(retained)<=1024) break;
    delete (retained as Record<string,unknown>)[key];
  }
  return retained;
}
function boundedToolRow(row:ChatMsg):ChatMsg {
  if (typeof row.toolResult === "string") row.toolResult=boundedOutput(row.toolResult,TOOL_OUTPUT_BUDGET);
  if (jsonBytes(withoutImages(row))<=TOOL_ROW_BUDGET) return row;
  const result:ChatMsg={id:row.id,seq:row.seq,type:row.type,content:"",...(row.toolId ? {toolId:row.toolId} : {}),collapsed:true};
  let truncated=false;
  for (const key of ["toolTitle","toolName"] as const) if (typeof row[key] === "string") {
    const bounded=boundedText(row[key]!,256);result[key]=bounded.value;truncated ||= bounded.truncated;
  }
  if (row.toolKind) result.toolKind=row.toolKind;
  if (row.toolStatus) result.toolStatus=row.toolStatus;
  if (row.toolError !== undefined) result.toolError=row.toolError;
  if (row.toolInterrupted !== undefined) result.toolInterrupted=row.toolInterrupted;
  if (row.toolExitCode !== undefined) result.toolExitCode=row.toolExitCode;
  if (typeof row.toolBackgroundTaskId === "string") result.toolBackgroundTaskId=boundedText(row.toolBackgroundTaskId,128).value;
  if (typeof row.toolSummary === "string") {
    const bounded=boundedText(row.toolSummary,256);result.toolSummary=bounded.value;truncated ||= bounded.truncated;
  }
  if (typeof row.toolDetail === "string") {
    const bounded=boundedText(row.toolDetail,768);result.toolDetail=bounded.value;truncated ||= bounded.truncated;
  }
  if (row.toolResult !== undefined) result.toolResult=row.toolResult;
  if (row.attachments) result.attachments=row.attachments;
  if (typeof row.toolArgs === "string") {
    const bounded=boundedText(row.toolArgs,384);result.toolArgs=bounded.value;truncated ||= bounded.truncated;
  }
  if (row.toolInput !== undefined) {
    if (jsonBytes(row.toolInput)<=2048) result.toolInput=row.toolInput;
    else truncated=true;
  }
  if (row.fileDiffs !== undefined) {
    if (jsonBytes(row.fileDiffs)<=12288) result.fileDiffs=row.fileDiffs;
    else truncated=true;
  }
  const locs=(row as Record<string,unknown>).toolLocations;
  if (locs !== undefined) {
    if (jsonBytes(locs)<=2048) (result as Record<string,unknown>).toolLocations=locs;
    else truncated=true;
  }
  const note="ACP tool details were shortened to fit the display budget.";
  if (truncated) {
    result.toolDetail=[result.toolDetail,note].filter(Boolean).join("\n");
  }
  for (const key of ["toolInput","toolArgs","toolDetail","toolSummary","toolLocations","fileDiffs"] as const) {
    if (jsonBytes(withoutImages(result))<=TOOL_ROW_BUDGET) break;
    delete (result as Record<string,unknown>)[key];
    if (!result.toolDetail?.includes(note)) result.toolDetail=[result.toolDetail,note].filter(Boolean).join("\n");
  }
  return result;
}
function toolPatch(row:ChatMsg, previous:ChatMsg|undefined):ChatMsg {
  const patch:ChatMsg={id:row.id,seq:row.seq,type:row.type,content:"",...(row.toolId ? {toolId:row.toolId} : {})};
  if (!previous) return {...row};
  for (const key of Object.keys(row) as (keyof ChatMsg)[]) {
    if (["id","seq","type","content","toolId"].includes(key)) continue;
    const value=row[key];
    const old=previous[key];
    if (value !== undefined && value !== old && (old === undefined || JSON.stringify(value)!==JSON.stringify(old)))
      (patch as Record<string,unknown>)[key]=value;
  }
  return patch;
}
function hasRunningTool(items:Record<string,ChatMsg>|undefined):boolean {
  if (!items) return false;
  for (const row of Object.values(items)) if (row?.toolStatus === "running") return true;
  return false;
}
function cloneStreamState(source:Record<string,JsonValue>):StreamState {
  const state=source as unknown as StreamState;
  const next:StreamState={
    ...state,
    items:Object.assign(Object.create(null),object(source.items)),
    offsetById:Object.assign(Object.create(null),object(source.offsetById)),
    warnings:Object.assign(Object.create(null),object(source.warnings)),
    controls:{...object(source.controls)},
    evidenced:Array.isArray(state.evidenced) ? [...state.evidenced] : [],
    compacted:Array.isArray(state.compacted) ? [...state.compacted] : [],
    seenItems:Array.isArray(state.seenItems) ? [...state.seenItems] : [],
    ...(state.compactionStatuses ? {compactionStatuses:Object.assign(Object.create(null),state.compactionStatuses)} : {}),
    ...(state.agents ? {agents:Object.assign(Object.create(null),state.agents)} : {}),
    ...(state.chunk ? {chunk:{...state.chunk}} : {}),
    ...(state.turnUsage ? {turnUsage:{...state.turnUsage}} : {}),
  };
  if (mapKeys.every(key=>state[key] && typeof state[key] === "object")) copyAccounting(state,next);
  return next;
}
function interruptRunningTools(state:StreamState, events:AgentEvent[]):void {
  for (const row of Object.values(state.items)) if (row.toolStatus === "running") {
    const agent=state.agents?.[row.id] && settledAgent(state.agents[row.id]);
    if (agent) state.agents![row.id]=agent;
    emit(state,events,{id:row.id,seq:row.seq,type:row.type,content:"",...(row.toolId ? {toolId:row.toolId} : {}),toolStatus:"interrupted",toolInterrupted:true,
      ...(agent ? agentFields(row.id,agent) : {})},true);
  }
}
/** A partial update needs the finished call it continues, but only until the next turn; an interrupted call may still end later. */
function forgetFinished(state:StreamState):void {
  for (const [id,row] of Object.entries(state.items))
    if (row.toolStatus !== "running" && row.toolStatus !== "interrupted" && !state.agents?.[id]) removeEntry(state,"items",id);
}
function initial(ctx:RuntimeContext, raw:JsonValue, cursor:StreamCursor):StreamState {
  const previous=object(raw);
  if (previous.epoch !== ctx.epoch || previous.nonce !== ctx.bindingNonce || previous.sessionId !== ctx.threadId) {
    const fresh:StreamState={epoch:ctx.epoch,nonce:ctx.bindingNonce,sessionId:ctx.threadId!,replay:cursor.replay,prompt:cursor.prompt,
      turn:cursor.prompt || 1,ordinal:0,seq:0,items:Object.create(null),offsetById:Object.create(null),warnings:Object.create(null),controls:Object.create(null),evidenced:[],compacted:[],seenItems:[],loading:cursor.loading,settled:false,started:false};
    if (previous.sessionId === ctx.threadId) {
      const priorItems=object(previous.items);
      const priorAgents=object(previous.agents);
      for (const [id,entry] of Object.entries(priorItems)) {
        if (object(entry).toolStatus !== "running") continue;
        putEntry(fresh,"items",id,{...(entry as unknown as ChatMsg)});
        const agent=priorAgents[id];
        if (agent && typeof agent === "object" && !Array.isArray(agent)) {
          const record=agent as unknown as AgentRecord;
          (fresh.agents ??= Object.create(null) as AgentRecords)[id]={...record,actions:Array.isArray(record.actions) ? [...record.actions] : []};
        }
        fresh.unsettledPrior=true;
      }
    }
    return fresh;
  }
  const copy=cloneStreamState(previous);
  if (copy.replay !== cursor.replay) {
    forgetFinished(copy);copy.replay=cursor.replay;copy.turn=1;copy.ordinal=0;copy.seenItems=[];clearEntries(copy,"offsetById");delete copy.evictedMessages;delete copy.chunk;delete copy.turnUsage;delete copy.finalAssistant;copy.settled=false;copy.started=false;
    if (hasRunningTool(copy.items)) copy.unsettledPrior=true;
  } else if (copy.prompt !== cursor.prompt) {
    forgetFinished(copy);copy.turn=Math.max(copy.turn+1,cursor.prompt);copy.ordinal=0;copy.seenItems=[];clearEntries(copy,"offsetById");delete copy.evictedMessages;delete copy.chunk;delete copy.turnUsage;delete copy.finalAssistant;copy.settled=false;copy.started=false;
    if (!cursor.loading && hasRunningTool(copy.items)) copy.unsettledPrior=true;
  } else if (copy.loading && !cursor.loading && hasRunningTool(copy.items)) {
    copy.unsettledPrior=true;
  }
  copy.prompt=cursor.prompt;copy.loading=cursor.loading;
  return copy;
}
function emit(state:StreamState, events:AgentEvent[], row:ChatMsg, patch=false):void {
  const previous=state.items[row.id];
  row.seq=previous?.seq ?? ++state.seq;
  if (row.type === "tool_call") row=boundedToolRow(row);
  else if (row.type !== "image" && jsonBytes(row) > TOOL_ROW_BUDGET) {
    row={id:row.id,seq:row.seq,type:row.type,content:"[ACP row truncated: update exceeded the display budget]",
      ...(row.toolStatus ? {toolStatus:row.toolStatus} : {}),...(row.toolId ? {toolId:row.toolId} : {})};
  }
  const retained=row.type === "tool_call" ? retainedToolRow(row) : {...previous,id:row.id,seq:row.seq,type:row.type,content:"",
    ...(row.toolId ? {toolId:row.toolId} : {}),
    ...(row.toolTitle ? {toolTitle:Array.from(row.toolTitle).slice(0,256).join("")} : {}),
    ...(row.toolName ? {toolName:Array.from(row.toolName).slice(0,256).join("")} : {}),
    ...(row.toolKind ? {toolKind:row.toolKind} : {}),...(row.toolStatus ? {toolStatus:row.toolStatus} : {})};
  if (row.toolStatus === "running" && !previous && !admitToolIdentity(state,{id:row.id,seq:row.seq,type:row.type,content:"",
    ...(row.toolId ? {toolId:row.toolId} : {}),...(row.toolTitle ? {toolTitle:row.toolTitle} : {}),
    ...(row.toolName ? {toolName:row.toolName} : {}),...(row.toolKind ? {toolKind:row.toolKind} : {}),toolStatus:row.toolStatus})) {
    // No room to follow this call here; its updates reach the host as patches of the row shown now.
    noteEvictedCalls(state,[row.id]);
    events.push({kind:"chatItem",threadId:state.sessionId,item:row});
    return;
  }
  putEntry(state,"items",row.id,retained);
  if (patch) {
    const update=toolPatch(row,previous);
    if (Object.keys(update).some(key=>!(["id","seq","type","content","toolId"].includes(key))))
      events.push({kind:"chatItemPatch",threadId:state.sessionId,item:update});
  } else events.push({kind:"chatItem",threadId:state.sessionId,item:row});
}
/** A sub-agent's own call is a step of its agent row, never a row of the parent conversation. */
function foldAgentStep(state:StreamState, events:AgentEvent[], owner:string, update:Record<string,JsonValue>, id:string):void {
  const record=withStep(state.agents?.[owner] ?? withLaunch(undefined,state.items[owner],{}),update,id);
  rememberAgent(state.agents ??= Object.create(null) as AgentRecords,owner,record);
  emit(state,events,agentRow({...state.items[owner]},owner,record),true);
}
function emitImage(state:StreamState, events:AgentEvent[], image:{mimeType:string;data:string}, admitImage:(bytes:number)=>boolean):void {
  const id=`${state.sessionId}:turn:${state.turn}:item:${++state.ordinal}`;
  emit(state,events,image.data.length > IMAGE_DATA_BUDGET || !admitImage(image.data.length)
    ? {id,seq:0,type:"assistant",content:imageTooLarge(image.data)}
    : {id,seq:0,type:"image",content:"",imageData:image.data,imageMimeType:image.mimeType});
}
const toolKey=(id:string):string => `tool:${id}`;
function noteEvictedCalls(state:StreamState, ids:readonly string[]):void {
  const filter=recordEvicted(state.evictedMessages,ids.map(toolKey));
  if (filter !== undefined) state.evictedMessages=filter;
}
function admitToolIdentity(state:StreamState, retained:ChatMsg):boolean {
  let bytes=mapBytes(state,"items")+utf8Length(JSON.stringify({[retained.id]:retained}))-1;
  const submittedId=`${state.sessionId}:turn:${state.turn}:item:1`;
  const evicted:string[]=[];
  for (const [id,row] of Object.entries(state.items)) {
    if (bytes <= 16384) break;
    if (row.toolStatus === "running" || id === state.chunk?.id || id === submittedId) continue;
    if (row.type === "tool_call") evicted.push(id);
    bytes+=removeEntry(state,"items",id);
  }
  noteEvictedCalls(state,evicted);
  return bytes <= 16384;
}
/** Offsets belong to the active turn; older messages give way least recently used first, so a new message always keeps its identity. */
function rememberOffset(state:StreamState, base:string, cursor:TextCursor):void {
  removeEntry(state,"offsetById",base);
  const entry=utf8Length(JSON.stringify({[base]:cursor}));
  if (entry > OFFSET_BUDGET) return;
  let bytes=mapBytes(state,"offsetById")+entry;
  const evicted:string[]=[];
  for (const known of Object.keys(state.offsetById)) {
    if (bytes <= OFFSET_BUDGET) break;
    bytes+=removeEntry(state,"offsetById",known);
    evicted.push(known);
  }
  const filter=recordEvicted(state.evictedMessages,evicted);
  if (filter !== undefined) state.evictedMessages=filter;
  putEntry(state,"offsetById",base,cursor);
}
function rememberControl(state:StreamState, kind:string, update:Record<string,JsonValue>):void {
  const encoded=JSON.stringify(update);
  if (encoded.length <= 16384) putEntry(state,"controls",kind,JSON.parse(encoded) as JsonValue);
}
function warnInvalidToolCallId(state:StreamState, events:AgentEvent[]):void {
  const key="invalid_tool_call_id";
  if (!Object.prototype.hasOwnProperty.call(state.warnings,key) && Object.keys(state.warnings).length >= 32) return;
  const count=state.warnings[key] ?? 0;
  putEntry(state,"warnings",key,Math.min(count+1,Number.MAX_SAFE_INTEGER));
  if (!count) events.push({kind:"notice",threadId:state.sessionId,message:"Refused ACP tool update with invalid or oversized toolCallId"});
}
function warn(state:StreamState, events:AgentEvent[], rawKind:string):void {
  const kind=headUnits(rawKind,128);
  if (!Object.prototype.hasOwnProperty.call(state.warnings,kind) && Object.keys(state.warnings).length >= 32) return;
  const count=state.warnings[kind] ?? 0;
  putEntry(state,"warnings",kind,Math.min(count+1,Number.MAX_SAFE_INTEGER));
  if (!count) events.push({kind:"notice",threadId:state.sessionId,message:`Ignored unknown ACP session update: ${kind}`});

}
function closeChunk(ctx:RuntimeContext, state:StreamState, events:AgentEvent[]):void {
  const chunk=state.chunk;
  if (chunk?.kind === "user_message_chunk" && !state.loading) {
    const claim=ctx.claimedSends.find(claim=>claim.sendId === chunk.echo && claim.threadId === ctx.threadId
      && !state.evidenced.includes(claim.sendId) && claim.input.attachments.length === 0 && claim.input.text.length === chunk.chars);
    if (claim) {
      if (!events.some(event=>event.kind === "chatItem" && event.item.id === chunk.id))
        events.push({kind:"chatItem",threadId:state.sessionId,item:{...state.items[chunk.id],content:claim.input.text}});
      state.evidenced.push(claim.sendId);
      events.push({kind:"sendEvidence",threadId:state.sessionId,sendId:claim.sendId,turnId:ctx.activeTurnId ?? `${state.sessionId}:turn:${state.turn}`,itemId:chunk.id});
    }
  }
  delete state.chunk;
}
export function streamTurnUsage(raw:JsonValue):TokenUsage|undefined {
  const value=object(object(raw).turnUsage);
  return typeof value.input_tokens === "number" && typeof value.output_tokens === "number"
    ? value as unknown as TokenUsage : undefined;
}
export function settleResumedStream(ctx:RuntimeContext, raw:JsonValue):RuntimeReduction {
  const source=object(raw);
  if (!ctx.threadId || source.sessionId !== ctx.threadId) return {state:raw,events:[]};
  if (!hasRunningTool(object(source.items) as unknown as Record<string,ChatMsg>)) return {state:raw,events:[]};
  const next=cloneStreamState(source);
  delete next.unsettledPrior;
  const events:AgentEvent[]=[];
  interruptRunningTools(next,events);
  boundState(next);
  return {state:json(next),events};
}
export function settleStream(
  ctx:RuntimeContext,
  raw:JsonValue,
  reason:string,
  apiError?:{content:string; toolInput:JsonValue},
  nowMs?:number,
  stopDetail?:string,
):RuntimeReduction {
  const source=object(raw);
  if (!ctx.threadId) return {state:raw,events:[]};
  let detail=reason === "cancelled" ? {detail:"interrupted" as const} : reason === "failed" || reason === "error" ? {detail:"failed" as const} : {};
  if (source.sessionId !== ctx.threadId)
    return {state:raw,events:[{kind:"turnState",threadId:ctx.threadId,state:"idle",...detail}]};
  if (source.epoch !== ctx.epoch || source.nonce !== ctx.bindingNonce) {
    const settled=settleResumedStream(ctx,raw);
    return {state:settled.state,events:[...settled.events,{kind:"turnState",threadId:ctx.threadId,state:"idle",...detail}]};
  }
  const state=source as unknown as StreamState;
  if (state.settled) return {state:raw,events:[]};
  const next=cloneStreamState(source);
  next.settled=true;
  delete next.turnUsage;
  delete next.unsettledPrior;
  const events:AgentEvent[]=[];
  closeChunk(ctx,next,events);
  interruptRunningTools(next,events);
  const turnId=`${state.sessionId}:turn:${state.turn}`;
  const contract=object(ctx.providerSettings).limitMessage as unknown as LimitMessageContract | undefined;
  const signal=reason === "end_turn" && typeof next.finalAssistant === "string"
    ? classifyLimitMessage(next.finalAssistant,contract,nowMs) : null;
  delete next.finalAssistant;
  if (!apiError && signal) {
    apiError={content:state.finalAssistant ?? "Rate limit reached",toolInput:signal as unknown as JsonValue};
    detail={detail:"failed"};
  }
  if (apiError) {
    emit(next,events,{
      id:`${turnId}:error`,
      seq:0,
      type:"system",
      systemSubtype:"api_error",
      toolFlowId:turnId,
      content:boundedText(apiError.content || "Provider request failed",4096).value,
      toolInput:apiError.toolInput,
    });
  } else {
    const stopNotice=stopReasonNotice(reason,stopDetail);
    if (stopNotice) {
      emit(next,events,{
        id:`${turnId}:stop_reason`,
        seq:0,
        type:"system",
        systemSubtype:"turn_stop_reason",
        toolFlowId:turnId,
        toolInput:{stopReason:stopNotice.reason,...(stopNotice.detail ? {reason:stopNotice.detail} : {})},
        content:stopNotice.label,
      });
    }
  }
  events.push({kind:"turnState",threadId:ctx.threadId,turnId,state:"idle",...detail});
  boundState(next);
  return {state:json(next),events};
}
export function clientRequest(method:string):boolean {
  return [methods.requestPermission,methods.elicitation,"fs/read_text_file","fs/write_text_file","terminal/create","terminal/output","terminal/wait_for_exit","terminal/kill","terminal/release"].includes(method);
}
function startTurn(ctx:RuntimeContext, state:StreamState, events:AgentEvent[]):void {
  if (!state.loading && !state.settled && state.prompt > 0 && !state.started && !ctx.activeTurnId) {
    state.started=true;
    events.push({kind:"turnState",threadId:state.sessionId,turnId:`${state.sessionId}:turn:${state.turn}`,state:"working"});
  }
}
function submittedRow(state:StreamState, events:AgentEvent[], submitted:{sendId:string;input:TurnInput}, evidenced:boolean):void {
  const id=`${state.sessionId}:turn:${state.turn}:item:1`;
  if (!state.items[id]) {
    state.ordinal=Math.max(state.ordinal,1);
    emit(state,events,{id,seq:0,type:"user",content:submitted.input.text});
  }
  if (evidenced && !state.evidenced.includes(submitted.sendId)) {
    if (!events.some(event=>event.kind === "chatItem" && event.item.id === id))
      events.push({kind:"chatItem",threadId:state.sessionId,item:{...state.items[id],content:submitted.input.text}});
    state.evidenced.push(submitted.sendId);
    events.push({kind:"sendEvidence",threadId:state.sessionId,sendId:submitted.sendId,turnId:`${state.sessionId}:turn:${state.turn}`,itemId:id});
  }
  if (submitted.input.attachments.length) {
    for (const event of events) if (event.kind === "chatItem" && event.item.id === id)
      event.item.attachments=[...submitted.input.attachments];
  }
}
const MODE_MARKER=/^\[MODE_UPDATE\] ([A-Za-z][\w-]*)$/;
function compactionUpdate(state:StreamState, events:AgentEvent[], update:Record<string,JsonValue>):void {
  const id=validToolCallId(update.compactionId ?? update.messageId ?? update.id);
  const status=update.status;
  if (!id || !["in_progress","started","completed","failed","cancelled"].includes(String(status))) return;
  const previous=state.compactionStatuses?.[id];
  if (state.compacted.includes(id) || previous && !["in_progress","started"].includes(previous)) return;
  if (status === "in_progress" || status === "started") {
    if (state.compacting === id) return;
    state.compacting=id;
    if (!state.loading) events.push({kind:"turnState",threadId:state.sessionId,state:"working",detail:"compacting"});
    return;
  }
  const active=state.compacting === id;
  if (active) delete state.compacting;
  const statuses=state.compactionStatuses ??= Object.create(null) as Record<string,string>;
  statuses[id]=String(status);
  let retainedBytes=2, retained=0;
  for (const key of Object.keys(statuses).reverse()) {
    const bytes=utf8Length(JSON.stringify(key))+utf8Length(JSON.stringify(statuses[key]))+2;
    if (++retained > 32 || retainedBytes+bytes > 8192) delete statuses[key];
    else retainedBytes+=bytes;
  }
  if (status === "completed") {
    state.compacted.push(id);
    events.push({kind:"contextCompacted",threadId:state.sessionId,itemId:id});
    if (active && !state.loading) events.push({kind:"turnState",threadId:state.sessionId,state:"idle"});
  } else if (!state.loading) events.push({kind:"turnState",threadId:state.sessionId,state:"idle",detail:status === "cancelled" ? "interrupted" : "failed"});
}

/** Gemini CLI reports an approval-mode change as one whole unidentified message chunk instead of current_mode_update. */
export function sessionUpdate(raw:JsonValue|undefined):Record<string,JsonValue> {
  const update=object(raw);
  const content=object(update.content);
  if (update.sessionUpdate !== "agent_message_chunk" || update.messageId != null || content.type !== "text" || typeof content.text !== "string") return update;
  const marker=MODE_MARKER.exec(content.text);
  return marker ? {sessionUpdate:"current_mode_update",currentModeId:marker[1]} : update;
}
export function reduceStream(ctx:RuntimeContext, raw:JsonValue, frames:readonly RuntimeFrame[], cursor:StreamCursor, submitted?:{sendId:string;input:TurnInput}, retainSubmitted=false, admitImage=imageAdmission()):RuntimeReduction {
  if (!ctx.threadId) return {state:raw,events:[]};
  const state=initial(ctx,raw,cursor);
  const events:AgentEvent[]=[];
  if (state.unsettledPrior && !state.loading && !cursor.unattributed) {
    delete state.unsettledPrior;
    interruptRunningTools(state,events);
  }
  const ownSubmitted=submitted && ctx.claimedSends.some(claim=>claim.sendId === submitted.sendId && claim.threadId === state.sessionId) ? submitted : undefined;
  if (retainSubmitted && ownSubmitted && !state.loading && !state.settled) submittedRow(state,events,ownSubmitted,false);
  let bounded=false;
  for (const frame of frames) {
    const params=object(frame.params);
    if (params.sessionId !== ctx.threadId) continue;
    try {
      if (frame.kind === "notification" && frame.method === methods.extensionUpdate) {
        const update=object(params.update);
        if (text(update.sessionUpdate) === "turn_completed") {
          const context=contextUsage(ctx.threadId,update);
          if (context) events.push(context);
          const tokens=usageFromPayload(update);
          if (tokens && !state.loading && !cursor.unattributed) state.turnUsage=tokens;
        }
        continue;
      }
      if (ownSubmitted && !state.loading && !state.settled) submittedRow(state,events,ownSubmitted,false);
      if (frame.kind === "request" && clientRequest(frame.method)) { if (!cursor.unattributed) startTurn(ctx,state,events);continue; }
      if (frame.kind !== "notification" || frame.method !== "session/update") continue;
      const update=sessionUpdate(params.update);
      const kind=text(update.sessionUpdate);
      if (!kind) continue;
      if (!cursor.unattributed) startTurn(ctx,state,events);
      if (ownSubmitted && !state.loading && !state.settled) submittedRow(state,events,ownSubmitted,true);
      if (kind === "user_message_chunk" || kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        if (state.settled && !state.loading) continue;
        const content=object(update.content);
        let chunkText:string|undefined;
        if (content.type === "text" && typeof content.text === "string") {
          chunkText=content.text;
        } else if (kind === "agent_message_chunk" && content.type === "image") {
          const image=inlineImage(content.mimeType,content.data);
          if (image) {
            delete state.finalAssistant;
            closeChunk(ctx,state,events);
            emitImage(state,events,image,admitImage);
            if (!cursor.unattributed && !state.loading && !state.started)
              events.push({kind:"turnState",threadId:ctx.threadId,turnId:ctx.activeTurnId ?? `${ctx.threadId}:turn:${state.turn}`,state:"working"});
          }
          continue;
        } else if (kind === "agent_message_chunk" && content.type === "resource_link") {
          const uri=text(content.uri);
          if (!uri) continue;
          const filePath=fileUriToPath(uri);
          const target=filePath ?? uri;
          const label=(text(content.title) ?? text(content.name) ?? target).replace(/[\[\]]/g,"");
          chunkText=`[${label}](${target})`;
        } else if (kind === "agent_message_chunk" && content.type === "resource") {
          const resource=object(content.resource);
          const image=inlineImage(resource.mimeType,resource.blob);
          if (image) {
            delete state.finalAssistant;
            closeChunk(ctx,state,events);
            emitImage(state,events,image,admitImage);
            continue;
          }
          const uri=text(resource.uri);
          const filePath=uri ? fileUriToPath(uri) : undefined;
          const target=filePath ?? uri;
          const body=typeof resource.text === "string" ? resource.text : undefined;
          if (body && target) chunkText=`[${target}](${target})\n\n${body}`;
          else if (body) chunkText=body;
          else if (target) chunkText=`[${target}](${target})`;
          else continue;
        } else if (kind === "agent_message_chunk" && content.type === "audio") {
          chunkText=`[Audio (${text(content.mimeType) ?? "audio"})]`;
        } else {
          continue;
        }
        if (kind === "user_message_chunk" && submitted && state.evidenced.includes(submitted.sendId)) continue;
        const messageId=text(update.messageId);
        const explicit=messageId ? `${kind}:${messageId}` : undefined;
        const base=explicit ? `${state.sessionId}:turn:${state.turn}:message:${explicit}` : undefined;
        if (!state.chunk || state.chunk.kind !== kind || base && state.chunk.id !== (state.offsetById[base]?.row ?? base)) {
          delete state.finalAssistant;
          closeChunk(ctx,state,events);
          if (kind === "user_message_chunk" && state.loading && state.ordinal > 0) {
            // Message identities embed the turn, so a replayed turn's offsets can never match again.
            state.turn++;state.ordinal=0;state.seenItems=[];clearEntries(state,"offsetById");delete state.evictedMessages;
          }
          state.ordinal++;
          const key=explicit ? `${state.sessionId}:turn:${state.turn}:message:${explicit}` : undefined;
          const known=key ? state.offsetById[key] : undefined;
          const resumed=key !== undefined && !known && evictedMayInclude(state.evictedMessages,key);
          const id=!key ? `${ctx.threadId}:turn:${state.turn}:item:${state.ordinal}`
            : known?.row ?? (resumed ? `${key}:continued:${state.seq+1}` : key);
          state.chunk={kind,id,offset:known?.offset ?? 0,chars:known?.chars ?? 0,...(known?.echo ? {echo:known.echo} : {})};
        }
        const chunk=state.chunk;
        if (kind === "agent_message_chunk" && !state.loading && !cursor.unattributed && object(ctx.providerSettings).limitMessage) {
          const previous=state.finalAssistant ?? "";
          state.finalAssistant=previous.length + chunkText.length <= 8192 ? previous+chunkText : "\u0000";
        }
        if (kind === "user_message_chunk" && !state.loading) {
          const claim=ctx.claimedSends.find(claim=>claim.threadId === ctx.threadId && !state.evidenced.includes(claim.sendId)
            && claim.input.attachments.length === 0 && (chunk.chars === 0 || claim.sendId === chunk.echo)
            && claim.input.text.slice(chunk.chars,chunk.chars+chunkText.length) === chunkText);
          if (claim) chunk.echo=claim.sendId;
          else delete chunk.echo;
        }
        chunk.chars+=chunkText.length;
        const type=kind === "user_message_chunk" ? "user" : kind === "agent_thought_chunk" ? "thinking" : "assistant";
        const previous=state.items[chunk.id];
        const row:ChatMsg={id:chunk.id,seq:previous?.seq ?? ++state.seq,type,content:"",...(type === "thinking" ? {collapsed:true} : {})};
        events.push(chunk.offset ? {kind:"chatItemAppend",threadId:state.sessionId,itemId:row.id,content:chunkText,offset:chunk.offset}
          : {kind:"chatItem",threadId:state.sessionId,item:{...row,content:chunkText}});
        chunk.offset+=utf8Length(chunkText);
        putEntry(state,"items",row.id,row);
        const key=explicit ? `${state.sessionId}:turn:${state.turn}:message:${explicit}` : undefined;
        if (key) rememberOffset(state,key,{offset:chunk.offset,chars:chunk.chars,...(chunk.echo ? {echo:chunk.echo} : {}),...(chunk.id !== key ? {row:chunk.id} : {})});
        if (!cursor.unattributed && !state.loading && !state.started && kind === "agent_message_chunk") events.push({kind:"turnState",threadId:ctx.threadId,turnId:ctx.activeTurnId ?? `${ctx.threadId}:turn:${state.turn}`,state:"working"});
        continue;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        delete state.finalAssistant;
        if (state.settled && !state.loading) continue;
        closeChunk(ctx,state,events);
        const rawId=text(update.toolCallId);
        const id=validToolCallId(rawId);
        if (!id) {
          if (rawId) warnInvalidToolCallId(state,events);
          continue;
        }
        const previous=state.items[id];
        const owner=previous ? undefined : owningAgent(state.agents,state.items,update,id);
        if (owner) {
          foldAgentStep(state,events,owner,update,id);
          continue;
        }
        if (!state.seenItems.includes(id)) {state.ordinal++;state.seenItems.push(id);}
        const imageNotices:string[]=[];
        let row=reduceTool(update,previous,state.seq+1,imageNotices,admitImage);
        if (row && !previous && kind === "tool_call_update") {
          if (evictedMayInclude(state.evictedMessages,toolKey(id))) events.push({kind:"chatItemPatch",threadId:state.sessionId,item:boundedToolRow(row)});
        } else if (row) {
          if (previous?.toolInterrupted && row.toolStatus && row.toolStatus !== "interrupted") row.toolInterrupted=false;
          if (trackable(id) && (launchesAgent(update) || state.agents?.[id] || previous?.toolKind === "agent")) {
            const record=withLaunch(state.agents?.[id],row,update);
            rememberAgent(state.agents ??= Object.create(null) as AgentRecords,id,record);
            row=agentRow(row,id,record);
          }
          emit(state,events,row,kind === "tool_call_update");
          if (imageNotices.length) {
            const noticeId=`${state.sessionId}:turn:${state.turn}:item:${++state.ordinal}`;
            emit(state,events,{id:noticeId,seq:0,type:"assistant",content:imageNotices.join("\n")});
          }
        }
      } else if (kind === "plan") {
        closeChunk(ctx,state,events);
        const id=`${ctx.threadId}:plan`;
        if (!state.seenItems.includes(id)) {state.ordinal++;state.seenItems.push(id);}
        emit(state,events,planRow(ctx.threadId,update,state.items[id],state.seq+1));
      } else if (["available_commands_update","config_option_update","session_info_update","current_mode_update"].includes(kind)) {
        rememberControl(state,kind,update);
        if (kind === "available_commands_update" && Array.isArray(update.availableCommands))
          events.push({kind:"controlsConfirmed",threadId:ctx.threadId,settings:{commands:commands(update.availableCommands)}});
        if (kind === "config_option_update" && Array.isArray(update.configOptions))
          events.push({kind:"controlsConfirmed",threadId:ctx.threadId,settings:sessionSettings(update)});
        if (kind === "current_mode_update" && typeof update.currentModeId === "string")
          events.push({kind:"controlsConfirmed",threadId:ctx.threadId,settings:{mode:update.currentModeId}});
        if (kind === "session_info_update") {
          const title=sanitizeSessionTitle(update.title);
          if (title && title !== state.lastTitle) {
            state.lastTitle=title;
            events.push({kind:"sessionTitle",threadId:ctx.threadId,title});
          }
          const compaction=object(object(update._meta)["opencode/compaction"]);
          if (!Object.keys(compaction).length) continue;
          compactionUpdate(state,events,compaction);
        }
      } else if (kind === "usage_update" || kind === "turn_completed" || kind === "quota_update") {
        const mapped=contextUsage(ctx.threadId,update);
        if (mapped) events.push(mapped);
        const tokens=usageFromPayload(update);
        if (tokens && !state.loading && !cursor.unattributed) state.turnUsage=tokens;
        const quotaPayload=update.quota !== undefined ? update : object(update._meta).quota !== undefined ? object(update._meta) : null;
        if (quotaPayload) {
          const parsedQuota=parseStatusLineQuota(quotaPayload,Date.now());
          if (parsedQuota && parsedQuota.limits.length) {
            const rateLimits=parsedQuota.limits.slice(0,4)
              .map(limit=>({
                window:limit.label.toLowerCase().replace(/\s+/g,"-"),
                usedPercent:limit.used_percent,
                ...(limit.resets_at !== null && limit.resets_at >= 0 ? {resetsAt:limit.resets_at} : {}),
              }))
              .filter(limit=>limit.window.length > 0 && limit.window.length <= 128);
            if (rateLimits.length) events.push({kind:"rateLimits",threadId:ctx.threadId,rateLimits});
          }
        }
      } else if (kind === "compaction_update") {
        compactionUpdate(state,events,update);
      } else if (kind === "compaction_summary_chunk") {
        continue;
      } else if (kind === "agent_notice") {
        if (typeof update.message === "string" && update.message.length)
          events.push({kind:"notice",threadId:ctx.threadId,message:headUnits(update.message,4096)});
      }
      else warn(state,events,kind);
    } finally {
      boundState(state);
      bounded=true;
    }
  }
  if (!bounded) boundState(state);
  return {state:json(state),events};
}

function boundState(state:StreamState):void {
  for (const key of ["evidenced","compacted","seenItems"] as const) state[key]=state[key].slice(-32);
  let bytes=utf8Length(JSON.stringify({...state,items:{},controls:{},warnings:{},offsetById:{}}));
  for (const key of mapKeys) bytes+=mapBytes(state,key)-2;
  const evicted:string[]=[];
  for (const key of ["items","controls","warnings"] as const) {
    for (const id of Object.keys(state[key])) {
      if (bytes <= 47000) break;
      const value=state[key][id];
      if (id === state.chunk?.id || key === "items" && object(value).toolStatus === "running") continue;
      if (key === "items" && object(value).type === "tool_call") evicted.push(id);
      bytes+=removeEntry(state,key,id);
    }
  }
  noteEvictedCalls(state,evicted);
  for (const key of ["evidenced","compacted","seenItems"] as const) {
    while (bytes > 47000 && state[key].length) {
      const count=state[key].length;
      const removed=state[key].shift()!;
      bytes-=utf8Length(JSON.stringify(removed))+(count>1 ? 1 : 0);
    }
  }
}

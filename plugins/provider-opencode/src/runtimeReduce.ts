import type {AgentEvent, JsonValue, RuntimeContext, RuntimeFrame, RuntimeReduction} from "@codeterm/plugin-sdk";
import {attachmentUrl, json, object, text, utf8Length} from "./runtimeProtocol";
import {partRow} from "./runtimeProjection";
import {requestPrompt} from "./runtimeRequests";
import {binding, modelContextLimit} from "./runtimeState";
import {parseUsageRecord} from "./usageRecord";
import {count} from "../../provider-shared/usageRecord";
import {v2Reduce} from "./runtimeV2Reduce";
import {classifiedTurnError, runtimeTurnErrorEvents} from "./turnErrors";
import {omissionNotice, transmittedAttachments} from "./runtimeAttachments";
import {childOwner, childStep, copyAgents, observeTaskRow, type AgentState} from "./runtimeAgents";
import {retryStatusLine, todoPlanRow} from "./runtimeLiveWork";

interface Part {seq:number;bytes:number}
interface Echo {text:boolean;files:{id:string;index:number}[];itemId?:string}
interface State extends AgentState {
  epoch:number;nonce:string;thread:string;seq:number;turn?:string;
  messages:Record<string,Record<string,unknown>>;parts:Record<string,Part>;echoes:Record<string,Echo>;
  evidenced:string[];completed:string[];usage:string[];errors:string[];
  compacting?:boolean;
  compactionId?:string;
  compactionCompletionPending?:boolean;
}
function stateFor(ctx:RuntimeContext, raw:JsonValue):State {
  const previous=object(raw);
  if (previous.epoch !== ctx.epoch || previous.nonce !== ctx.bindingNonce || previous.thread !== ctx.threadId)
    return {epoch:ctx.epoch,nonce:ctx.bindingNonce,thread:ctx.threadId!,seq:ctx.restoredRowOrdinal ?? 0,messages:Object.create(null),parts:Object.create(null),echoes:Object.create(null),evidenced:[],completed:[],usage:[],errors:[]};
  const state=previous as unknown as State;
  return {...state,...copyAgents(state),messages:Object.assign(Object.create(null),state.messages),parts:Object.fromEntries(Object.entries(state.parts).map(([id,part])=>[id,{...part}])),echoes:Object.fromEntries(Object.entries(state.echoes).map(([id,echo])=>[id,{...echo,files:echo.files.map(file=>({...file}))}])),evidenced:[...state.evidenced],completed:[...state.completed],usage:[...state.usage],errors:[...(state.errors ?? [])]};
}
function bounded<T>(map:Record<string,T>, limit:number):void {
  const keys=Object.keys(map);
  for (const key of keys.slice(0,Math.max(0,keys.length-limit))) delete map[key];
}
function ownSession(event:Record<string,unknown>):string|undefined {
  const params=object(event.properties);
  return text(params.sessionID) ?? text(object(params.part).sessionID) ?? text(object(params.info).sessionID)
    ?? (String(event.type).startsWith("session.") ? text(object(params.info).id) : undefined);
}
function admitted(state:State, request:{sendId:string;written?:boolean;handedOff?:boolean}):boolean {
  return request.written === true || request.handedOff === true && state.evidenced.includes(request.sendId);
}
function currentTurn(ctx:RuntimeContext, state:State, index:number):string|undefined {
  const sequence=ctx.streamWindow?.frameSequences?.[index];
  return state.turn ?? ctx.activeTurnId ?? ctx.streamWindow?.turnRequests?.find(request=>admitted(state,request) && request.afterSequence !== undefined && sequence !== undefined && sequence > request.afterSequence)?.turnId;
}
function failTurn(ctx:RuntimeContext, state:State, turn:string|undefined, error:Record<string,unknown>, fallback:string, events:AgentEvent[]):void {
  const interrupted=error.name === "MessageAbortedError";
  if (!interrupted) {
    const {content,remediation}=classifiedTurnError(error,ctx.settings.model,fallback);
    events.push(...runtimeTurnErrorEvents(ctx.threadId!,turn,state.completed[state.completed.length-1],++state.seq,content,remediation));
  }
  if (turn) completeTurn(state,turn);
  events.push({kind:"turnState",threadId:ctx.threadId!,...(turn ? {turnId:turn} : {}),state:"idle",detail:interrupted ? "interrupted" : "failed"});
  if (error.name === "ProviderAuthError") events.push({kind:"auth",state:"signedOut"},{kind:"authentication",authentication:{state:"needs_auth",methods:binding(ctx).methods}});
}
function completeTurn(state:State, turn:string):void {
  state.completed.push(turn);state.completed=state.completed.slice(-256);
  delete state.turn;
}
function finishCompaction(state:State, events:AgentEvent[]):void {
  const id=state.compactionId;
  if (!state.compactionCompletionPending || !id || state.parts[id]) return;
  state.compactionCompletionPending=false;
  const seq=++state.seq;
  state.parts[id]={seq,bytes:0};bounded(state.parts,512);
  events.push({kind:"chatItem",threadId:state.thread,item:{id,seq,type:"system",content:"",timelineMarker:{kind:"context_compaction"}}});
}
function evidence(ctx:RuntimeContext, state:State, part:Record<string,unknown>, sequence:number|undefined, events:AgentEvent[]):void {
  const messageId=text(part.messageID), planned=binding(ctx).sends.find(send=>send.messageId === messageId);
  if (!planned || state.evidenced.includes(planned.sendId)) return;
  const claim=ctx.claimedSends.find(claim=>claim.sendId === planned.sendId && claim.threadId === ctx.threadId);
  const witness=ctx.streamWindow?.turnRequests?.find(request=>request.sendId === planned.sendId);
  if (!claim || !witness || !witness.written && witness.handedOff !== true || witness.afterSequence === undefined || sequence === undefined || sequence <= witness.afterSequence) return;
  const echo=state.echoes[planned.sendId] ?? {text:false,files:[]};
  const attachments=transmittedAttachments(planned,claim.input.attachments);
  const partId=text(part.id);
  if (!partId) return;
  echo.files=echo.files.filter(file=>file.id !== partId);
  if (part.type === "text" && part.text === claim.input.text && part.synthetic !== true) {echo.text=true;echo.itemId=String(part.id);}
  if (part.type === "file") {
    const index=attachments.findIndex((attachment,index)=>!echo.files.some(file=>file.index === index) && attachment.mimeType === part.mime && attachmentUrl(attachment) === part.url);
    if (index >= 0) echo.files.push({id:partId,index});
  }
  state.echoes[planned.sendId]=echo;
  if (!echo.text || echo.files.length !== attachments.length) return;
  state.evidenced.push(planned.sendId);
  state.evidenced=state.evidenced.slice(-256);
  delete state.echoes[planned.sendId];
  events.push({kind:"chatItem",threadId:ctx.threadId!,item:{id:planned.messageId,seq:++state.seq,type:"user",content:claim.input.text,attachments:claim.input.attachments.map(attachment=>({id:attachment.id,mimeType:attachment.mimeType,url:attachmentUrl(attachment)}))}},
    {kind:"sendEvidence",threadId:ctx.threadId!,sendId:planned.sendId,turnId:witness.turnId,itemId:planned.messageId});
  if (attachments.length !== claim.input.attachments.length) events.push(...omissionNotice(ctx,planned,claim.input.attachments,++state.seq));
}
export function runtimeReduce(ctx:RuntimeContext, raw:JsonValue, frames:readonly RuntimeFrame[]):RuntimeReduction {
  const protocol=binding(ctx).protocol;
  if (protocol === "v2" || !protocol && object(raw).protocol === "v2") return v2Reduce(ctx,raw,frames);
  if (!protocol) return {state:raw,events:[]};
  if (!ctx.threadId) return {state:raw,events:[]};
  const state=stateFor(ctx,raw), events:AgentEvent[]=[];
  for (let index=0;index<frames.length;index++) {
    const frame=frames[index], event=object(frame.params), session=ownSession(event);
    if (session !== ctx.threadId) {
      const owner=childOwner(state,session);
      if (owner && frame.kind !== "request" && event.type === "message.part.updated") {
        const row=childStep(state,owner,object(object(event.properties).part));
        if (row) events.push({kind:"chatItemPatch",threadId:ctx.threadId,item:row});
      }
      continue;
    }
    const params=object(event.properties), type=event.type;
    if (type === "todo.updated") {
      const turn=currentTurn(ctx,state,index), id=`${turn ?? ctx.threadId}:todos`, known=state.parts[id];
      const seq=known?.seq ?? ++state.seq;
      state.parts[id]={seq,bytes:0};bounded(state.parts,512);
      events.push({kind:known ? "chatItemPatch" : "chatItem",threadId:ctx.threadId,item:todoPlanRow(id,seq,params.todos)});
      continue;
    }
    if (type === "session.compacted") {
      if (state.compactionCompletionPending || state.compactionId && state.parts[state.compactionId]) continue;
      state.compactionCompletionPending=true;
      finishCompaction(state,events);
      state.compacting=false;
      events.push({kind:"turnState",threadId:ctx.threadId,state:"idle"});
      continue;
    }
    if (frame.kind === "request") {
      const prompt=requestPrompt(ctx,frame);
      const turn=state.turn ?? ctx.activeTurnId;
      if (prompt) events.push(prompt,{kind:"turnState",threadId:ctx.threadId,...(turn ? {turnId:turn} : {}),state:"needs_input",detail:frame.method === "permission.asked" ? "awaitingApproval" : "awaitingInput"});
      continue;
    }
    if (type === "message.updated") {
      const info=object(params.info), id=text(info.id);
      if (!id || (info.role !== "user" && info.role !== "assistant")) continue;
      state.messages[id]={id,role:info.role,...(info.summary === true ? {summary:true} : {}),...(info.time ? {time:info.time} : {}),...(text(info.parentID) ? {parentID:info.parentID} : {})};
      bounded(state.messages,128);
      if (info.role === "assistant") {
        if (info.summary === true && !state.parts[`${id}:compaction`]) {
          state.compactionId=`${id}:compaction`;
          finishCompaction(state,events);
        }
        const tokens=object(info.tokens), cache=object(tokens.cache), completed=count(object(info.time).completed), usage=completed === undefined ? null : parseUsageRecord(info,Math.floor(completed/1000));
        const model=typeof info.modelID === "string" && typeof info.providerID === "string" ? `${info.providerID}/${info.modelID}` : undefined;
        if (completed !== undefined && info.summary === true && !state.usage.includes(id)) {
          const output=count(tokens.output);
          if (output !== undefined) {
            state.usage.push(id);state.usage=state.usage.slice(-256);
            const limit=modelContextLimit(ctx,model);
            events.push({kind:"context",threadId:ctx.threadId,used_tokens:output,window_tokens:limit.window,...(limit.compactionThreshold !== undefined ? {compaction_threshold_tokens:limit.compactionThreshold} : {})});
          }
        } else if (completed !== undefined && !state.usage.includes(id) && usage?.kind === "response") {
          state.usage.push(id);state.usage=state.usage.slice(-256);
          const limit=modelContextLimit(ctx,model);
          events.push({kind:"usage",threadId:ctx.threadId,usage:{response_id:id,input_tokens:usage.tokens.input,output_tokens:usage.tokens.output,...(count(cache.read) !== undefined ? {cache_read_tokens:Number(cache.read)} : {}),...(count(cache.write) !== undefined ? {cache_write_tokens:Number(cache.write)} : {}),used_tokens:usage.tokens.input,window_tokens:limit.window,...(limit.compactionThreshold !== undefined ? {compaction_threshold_tokens:limit.compactionThreshold} : {}),...(typeof info.cost === "number" && Number.isFinite(info.cost) && info.cost >= 0 ? {cost_micros:Math.round(info.cost*1e6)} : {})}});
        }
        if (model) events.push({kind:"controlsConfirmed",threadId:ctx.threadId,settings:{model}});
        const error=object(info.error);
        if (Object.keys(error).length && !state.errors.includes(id)) {
          const turn=currentTurn(ctx,state,index);
          if (turn && state.completed.includes(turn)) continue;
          state.errors.push(id);state.errors=state.errors.slice(-64);
          failTurn(ctx,state,turn,error,"OpenCode reported a model error",events);
        }
      }
      continue;
    }
    if (type === "message.part.updated") {
      const part=object(params.part), id=text(part.id), info=state.messages[String(part.messageID)];
      if (id && info?.role === "user" && info.summary !== true)
        evidence(ctx,state,part,ctx.streamWindow?.frameSequences?.[index],events);
      if (part.type === "compaction" && id && !state.parts[id]) {
        state.parts[id]={seq:++state.seq,bytes:0};state.compacting=true;state.compactionCompletionPending=false;delete state.compactionId;
        events.push({kind:"turnState",threadId:ctx.threadId,state:"working",detail:"compacting"});
        continue;
      }
      if (!id || !info) continue;
      if (info.summary === true) continue;
      if (info.role === "user") {
        if (!binding(ctx).sends.some(send=>send.messageId === part.messageID) && part.type === "text" && typeof part.text === "string" && part.synthetic !== true)
          events.push({kind:"chatItemPatch",threadId:ctx.threadId,item:{id:String(part.messageID),seq:++state.seq,type:"user",content:part.text}});
        continue;
      }
      const known=state.parts[id], seq=known?.seq ?? ++state.seq;
      const projected=partRow(part,info,seq);
      if (!projected) continue;
      const row=projected.toolKind === "agent" ? observeTaskRow(state,part,projected) : projected;
      state.parts[id]={seq,bytes:utf8Length(row.content)};bounded(state.parts,512);
      events.push({kind:known ? "chatItemPatch" : "chatItem",threadId:ctx.threadId,item:row});
      continue;
    }
    if (type === "message.part.delta") {
      const id=text(params.partID), known=id ? state.parts[id] : undefined;
      if (!id || !known || params.field !== "text" || typeof params.delta !== "string") continue;
      events.push({kind:"chatItemAppend",threadId:ctx.threadId,itemId:id,content:params.delta,offset:known.bytes});
      known.bytes+=utf8Length(params.delta);continue;
    }
    if (type === "permission.replied" || type === "question.replied" || type === "question.rejected") {
      const id=text(params.requestID);
      if (id) events.push({kind:"promptResolved",threadId:ctx.threadId,requestId:id});
      continue;
    }
    if (type === "session.status" || type === "session.idle") {
      if (state.compacting) continue;
      const status=type === "session.idle" ? "idle" : object(params.status).type;
      const turn=currentTurn(ctx,state,index);
      if (status === "busy" || status === "retry") {
        if (!turn || state.completed.includes(turn)) continue;
        const retry=status === "retry" ? retryStatusLine(object(params.status)) : undefined;
        state.turn=turn;events.push({kind:"turnState",threadId:ctx.threadId,turnId:turn,state:"working",...(retry ? {statusLine:retry} : {})});
      } else if (status === "idle" && turn && !state.completed.includes(turn)) {
        completeTurn(state,turn);
        events.push({kind:"turnState",threadId:ctx.threadId,turnId:turn,state:"idle"});
      }
      continue;
    }
    if (type === "session.error") {
      const error=object(params.error), turn=currentTurn(ctx,state,index);
      if (turn && state.completed.includes(turn)) continue;
      failTurn(ctx,state,turn,error,"OpenCode reported a session error",events);
    }
  }
  bounded(state.echoes,32);
  // Copies of running sub-agents are the only large entries; without them a child's steps stop updating its row.
  if (utf8Length(JSON.stringify(state)) > 192*1024) {delete state.agents;delete state.children;}
  return {state:json(state),events};
}

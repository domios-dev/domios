import type {AgentEvent, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame, RuntimeReduction} from "@codeterm/plugin-sdk";
import {fail, json, object, text, utf8Length} from "./runtimeProtocol";
import {binding, modelContextLimit} from "./runtimeState";
import {contentId, toolId, v2Content} from "./runtimeV2Projection";
import {partialJsonObject} from "./runtimeLiveWork";
import {v2Prompt} from "./runtimeV2Requests";
import {tailUnits} from "../../provider-shared/textCut";
import {v2LoginEvents} from "./runtimeV2Auth";
import {classifiedTurnError, runtimeTurnErrorEvents} from "./turnErrors";
import {durableSequence, exactInput, executionEnded, executionStarted, inputEvents, inputState, inputWitness, joinedInput, observeDurable, promotedInputs, type V2InputState} from "./runtimeV2Input";

// `raw` is the streamed argument text of a tool whose call has not started yet.
interface Part {seq:number;bytes:number;turn?:string;timestamp?:number;finished:boolean;part:Record<string,unknown>;shell?:{id:string;message:string};raw?:string}
interface RetryState {statusLine:string;seq?:number}
const RAW_INPUT_BYTES=64*1024;
const STATE_OUTPUT_CHARS=16*1024;
interface State {protocol:"v2";epoch:number;nonce:string;thread:string;seq:number;seen:string[];evidenced:string[];completed:string[];pendingPrompts:string[];turn?:string;model?:string;compacting?:boolean;compactionId?:string;compactionExecution?:string;retry?:RetryState;retryFloor?:number;parts:Record<string,Part>;inputs:V2InputState}
function current(ctx:RuntimeContext, raw:JsonValue):State {
  const old=object(raw);
  if (old.protocol !== "v2" || old.epoch !== ctx.epoch || old.nonce !== ctx.bindingNonce || old.thread !== ctx.threadId) return {protocol:"v2",epoch:ctx.epoch,nonce:ctx.bindingNonce,thread:ctx.threadId!,seq:ctx.restoredRowOrdinal ?? 0,seen:[],evidenced:[],completed:[],pendingPrompts:[],parts:Object.create(null),inputs:inputState()};
  const state=old as unknown as State;
  return {...state,...(state.retry ? {retry:{...state.retry}} : {}),inputs:inputState(state.inputs),seen:[...state.seen],evidenced:[...state.evidenced],completed:[...state.completed],pendingPrompts:[...(state.pendingPrompts ?? [])],parts:Object.fromEntries(Object.entries(state.parts).map(([id,part])=>[id,{...part,part:{...part.part}}]))};
}
function retryStatusLineV2(data:Record<string,unknown>):string {
  const attempt=typeof data.attempt === "number" && Number.isSafeInteger(data.attempt) && data.attempt > 0 ? ` (attempt ${data.attempt})` : "";
  return `Retrying${attempt}`;
}
function activeExecutionTurn(ctx:RuntimeContext, state:State):string|undefined {
  if (state.compacting || state.pendingPrompts.length > 0) return undefined;
  if (state.compactionExecution && state.turn === state.compactionExecution) return undefined;
  if (state.inputs.lifecycle !== undefined) {
    if (!state.turn || state.completed.includes(state.turn)) return undefined;
    const execution=state.inputs.executions.find(entry=>entry.turn === state.turn);
    return execution && execution.end === undefined ? state.turn : undefined;
  }
  const candidate=state.turn ?? ctx.activeTurnId;
  return candidate && !state.completed.includes(candidate) ? candidate : undefined;
}
function resetRetry(state:State):void {
  delete state.retry;
  delete state.retryFloor;
}
function noteProgress(ctx:RuntimeContext, state:State, activeTurn:string|undefined, durable:number|undefined, hasDurableField:boolean, requireDurable:boolean, events:AgentEvent[]):void {
  if (!activeTurn) return;
  if (hasDurableField && durable === undefined) return;
  if (durable !== undefined) {
    if (state.inputs.lifecycle !== undefined && durable <= state.inputs.lifecycle) return;
    state.retryFloor=Math.max(state.retryFloor ?? 0,durable);
  }
  if (!state.retry) return;
  if (requireDurable && (state.inputs.lifecycle !== undefined || state.retry.seq !== undefined) && durable === undefined) return;
  if (state.retry.seq !== undefined && durable !== undefined && durable <= state.retry.seq) return;
  delete state.retry;
  events.push({kind:"turnState",threadId:ctx.threadId!,turnId:activeTurn,state:"working"});
}
function echoed(ctx:RuntimeContext, state:State, data:Record<string,unknown>, sequence:number|undefined, created:number|undefined, events:AgentEvent[]):void {
  const id=text(data.inboxID), item=object(data.item), payload=object(item.payload);
  const planned=binding(ctx).sends.find(send=>send.messageId === id);
  if (!planned || planned.joinedTurnId || item.type !== "user" || state.evidenced.includes(planned.sendId)) return;
  const proof=inputWitness(ctx,sequence,planned.sendId);
  if (!proof || !exactInput(ctx,planned,payload)) return;
  state.evidenced.push(planned.sendId);
  events.push(...inputEvents(ctx,planned,proof.turnId,()=>++state.seq,created));
}
function toolRow(message:string, part:Record<string,unknown>, seq:number, finished:boolean, timestamp?:number):ChatMsg|undefined {
  const row=v2Content(message,part,0,seq,timestamp);
  const deadline=object(part.time).deadline;
  if (row && !finished && typeof deadline === "number") {
    row.toolKind="command";
    row.toolInput={...object(row.toolInput),deadlineAtMs:deadline};
  }
  return row;
}
// Running output is re-sent whole by each progress event; state keeps only its tail.
function storedPart(part:Record<string,unknown>):Record<string,unknown> {
  const state=object(part.state), metadata=object(state.metadata);
  if (typeof metadata.output !== "string" || metadata.output.length <= STATE_OUTPUT_CHARS) return part;
  return {...part,state:{...state,metadata:{...metadata,output:tailUnits(metadata.output,STATE_OUTPUT_CHARS)}}};
}
export function v2Reduce(ctx:RuntimeContext, raw:JsonValue, frames:readonly RuntimeFrame[]):RuntimeReduction {
  const loginEvents=v2LoginEvents(ctx,frames);
  if (!ctx.threadId) return {state:raw,events:loginEvents};
  const state=current(ctx,raw), events:AgentEvent[]=[...loginEvents];
  const emit=(row:ChatMsg)=>events.push({kind:"chatItem",threadId:ctx.threadId!,item:row});
  const streamedInputs=new Map<string,string>();
  for (let index=0;index<frames.length;index++) {
    const frame=frames[index], event=object(frame.params), data=object(event.data), type=String(event.type), id=text(event.id);
    if (event.location && text(object(event.location).directory)?.replace(/\\/g,"/").replace(/\/$/,"") !== ctx.cwd.replace(/\\/g,"/").replace(/\/$/,"")) continue;
    if (type === "shell.exited") {
      const shellId=text(data.id), exitedAt=event.created;
      if (!event.location || !shellId || typeof exitedAt !== "number" || !Number.isSafeInteger(exitedAt)) continue;
      const known=Object.values(state.parts).find(entry=>entry.shell?.id === shellId);
      if (!known?.shell) continue;
      const time=object(known.part.time), deadline=time.deadline;
      if (typeof deadline === "number" && deadline <= exitedAt) continue;
      known.part.time={...time,deadline:exitedAt};
      const row=toolRow(known.shell.message,known.part,known.seq,false,known.timestamp);
      if (row) emit(row);
      continue;
    }
    if ((text(data.sessionID) ?? text(object(data.form).sessionID)) !== ctx.threadId) continue;
    if (!id || state.seen.includes(id)) continue;
    state.seen.push(id);state.seen=state.seen.slice(-512);
    const sequence=ctx.streamWindow?.frameSequences?.[index];
    const turn=state.turn ?? ctx.activeTurnId ?? inputWitness(ctx,sequence)?.turnId;
    const durable=durableSequence(event,ctx.threadId);
    const deferredExecution=state.compacting && ["session.execution.started","session.execution.succeeded"].includes(type);
    if (durable !== undefined && !deferredExecution) observeDurable(state.inputs,durable);
    if (type === "session.compaction.started") {
      resetRetry(state);
      state.compacting=true;
      state.compactionId=text(data.inputID) ?? id.replace(/^evt_/,"msg_");
      if (state.turn?.startsWith(`${ctx.threadId}:execution:`)) state.compactionExecution=state.turn;
      events.push({kind:"turnState",threadId:ctx.threadId,state:"working",detail:"compacting"});
      continue;
    }
    if (type === "session.compaction.ended") {
      resetRetry(state);
      state.compacting=false;
      const model=object(data.model);
      if (text(model.providerID) && text(model.id)) state.model=`${model.providerID}/${model.id}`;
      const tokens=object(data.tokens);
      const postTokens=tokens.output;
      if (typeof postTokens === "number" && Number.isSafeInteger(postTokens) && postTokens >= 0) {
        const limit=modelContextLimit(ctx,state.model);
        events.push({kind:"context",threadId:ctx.threadId,used_tokens:postTokens,window_tokens:limit.window,...(limit.compactionThreshold !== undefined ? {compaction_threshold_tokens:limit.compactionThreshold} : {})});
      }
      events.push({kind:"chatItem",threadId:ctx.threadId,item:{id:state.compactionId ?? id,seq:++state.seq,type:"system",content:"",timelineMarker:{kind:"context_compaction"}}},
        {kind:"turnState",threadId:ctx.threadId,state:"idle"});
      delete state.compactionId;
      continue;
    }
    if (type === "session.compaction.failed") {
      resetRetry(state);
      state.compacting=false;
      const errorMessage=text(object(data.error).message) ?? "Context compaction failed";
      const itemId=state.compactionId ?? text(data.inputID) ?? id;
      const timestamp=typeof event.created === "number" ? {timestamp:new Date(event.created).toISOString()} : {};
      events.push({kind:"chatItem",threadId:ctx.threadId,item:{id:itemId,seq:++state.seq,type:"system",content:errorMessage,systemSubtype:"api_error",...timestamp}},
        {kind:"turnState",threadId:ctx.threadId,state:"idle",detail:"failed"});
      delete state.compactionId;
      continue;
    }
    if (frame.kind === "request") {
      const prompt=v2Prompt(ctx,frame);
      if (prompt) {
        delete state.retry;
        state.pendingPrompts.push(String(frame.requestId));
        events.push(prompt,{kind:"turnState",threadId:ctx.threadId,...(turn ? {turnId:turn} : {}),state:"needs_input",detail:frame.method === "permission.asked" ? "awaitingApproval" : "awaitingInput"});
      }
      continue;
    }
    if (type === "session.inbox.enqueued" || type === "session.inbox.delivered") {
      joinedInput(ctx,state.inputs,event,sequence);
      if (type === "session.inbox.enqueued") echoed(ctx,state,data,sequence,typeof event.created === "number" ? event.created : undefined,events);
      events.push(...promotedInputs(ctx,state.inputs,state.evidenced,()=>++state.seq));
      continue;
    }
    if (type === "session.execution.started") {
      if (state.compacting) continue;
      delete state.compactionExecution;
      if (state.inputs.lifecycle !== undefined && durable === undefined) continue;
      const previous=state.inputs.executions[state.inputs.executions.length-1];
      const candidate=previous && ctx.activeTurnId && ctx.activeTurnId !== previous.turn ? ctx.activeTurnId : turn;
      const actual=!(durable !== undefined && state.inputs.lifecycle !== undefined && durable <= state.inputs.lifecycle) && candidate && !state.completed.includes(candidate) && candidate !== previous?.turn ? candidate : `${ctx.threadId}:execution:${id}`;
      if (durable !== undefined && !executionStarted(state.inputs,durable,actual)) continue;
      if (previous && previous.turn !== actual && !state.completed.includes(previous.turn)) state.completed.push(previous.turn);
      if (durable !== undefined || turn && !state.completed.includes(turn)) {resetRetry(state);state.turn=actual;events.push({kind:"turnState",threadId:ctx.threadId,turnId:actual,state:"working"});}
      events.push(...promotedInputs(ctx,state.inputs,state.evidenced,()=>++state.seq));
      continue;
    }
    if (["session.execution.succeeded","session.execution.failed","session.execution.interrupted","session.error"].includes(type)) {
      if (state.compacting && type === "session.execution.succeeded") continue;
      if (state.inputs.lifecycle !== undefined && durable === undefined) continue;
      if (durable !== undefined && !executionEnded(state.inputs,durable)) continue;
      if (type === "session.execution.succeeded" && state.compactionExecution && state.turn === state.compactionExecution) {
        if (!state.completed.includes(state.turn)) state.completed.push(state.turn);
        resetRetry(state);
        delete state.turn;
        delete state.compactionExecution;
        continue;
      }
      delete state.compactionExecution;
      if (!turn || !state.completed.includes(turn)) {
        if (turn) state.completed.push(turn);
        resetRetry(state);
        state.pendingPrompts=[];
        const detail=type === "session.execution.failed" || type === "session.error" ? "failed" : type === "session.execution.interrupted" ? "interrupted" : undefined;
        if (detail === "failed") {
          const {content,remediation}=classifiedTurnError(object(data.error),ctx.settings.model,"OpenCode execution failed");
          events.push(...runtimeTurnErrorEvents(ctx.threadId,turn,turn ? ++state.seq : state.seq,content,remediation));
        }
        events.push({kind:"turnState",threadId:ctx.threadId,...(turn ? {turnId:turn} : {}),state:"idle",...(detail ? {detail} : {})});delete state.turn;
      }
      continue;
    }
    if (type === "session.retry.scheduled") {
      if (text(data.sessionID) !== ctx.threadId) continue;
      if (data.assistantMessageID !== undefined && !text(data.assistantMessageID)) continue;
      if (event.durable !== undefined && durable === undefined) continue;
      const activeTurn=activeExecutionTurn(ctx,state);
      if (!activeTurn) continue;
      if (state.inputs.lifecycle !== undefined && (durable === undefined || durable <= state.inputs.lifecycle)) continue;
      if (state.retryFloor !== undefined && (durable === undefined || durable <= state.retryFloor)) continue;
      const statusLine=retryStatusLineV2(data);
      const previousLine=state.retry?.statusLine;
      state.retry={statusLine,...(durable !== undefined ? {seq:durable} : {})};
      if (durable !== undefined) state.retryFloor=durable;
      if (previousLine !== statusLine) {
        events.push({kind:"turnState",threadId:ctx.threadId,turnId:activeTurn,state:"working",statusLine});
      }
      continue;
    }
    if (["permission.replied","form.replied","form.cancelled"].includes(type)) {
      const request=text(data.requestID) ?? text(data.formID) ?? text(data.id);
      if (request) {
        events.push({kind:"promptResolved",threadId:ctx.threadId,requestId:request});
        const pending=state.pendingPrompts.indexOf(request);
        if (pending >= 0) {
          state.pendingPrompts.splice(pending,1);
          if (!state.pendingPrompts.length && turn && !state.completed.includes(turn)) {
            events.push({kind:"turnState",threadId:ctx.threadId,turnId:turn,state:"working"});
          }
        }
      }
      continue;
    }
    const message=text(data.assistantMessageID);
    if (!message) continue;
    const activeTurn=activeExecutionTurn(ctx,state);
    const hasDurable=event.durable !== undefined;
    if (type === "session.step.started") {
      noteProgress(ctx,state,activeTurn,durable,hasDurable,true,events);
      delete state.compactionExecution;
      const model=object(data.model);
      if (text(model.providerID) && text(model.id)) {
        state.model=`${model.providerID}/${model.id}`;
        events.push({kind:"controlsConfirmed",threadId:ctx.threadId,settings:{model:state.model,...(text(model.variant) ? {effort:String(model.variant)} : {})}});
      }
      continue;
    }
    if (type === "session.step.first-token" || type === "session.step.streamed") {
      noteProgress(ctx,state,activeTurn,durable,hasDurable,true,events);
      continue;
    }
    if (type === "session.step.ended") {
      noteProgress(ctx,state,activeTurn,durable,hasDurable,true,events);
      const tokens=object(data.tokens), cache=object(tokens.cache);
      const counts=[tokens.input,tokens.output,tokens.reasoning,cache.read,cache.write];
      if (counts.every(value=>typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
        const occupancy=Number(tokens.input)+Number(cache.read)+Number(cache.write);
        const limit=modelContextLimit(ctx,state.model);
        events.push({kind:"usage",threadId:ctx.threadId,usage:{response_id:message,input_tokens:Number(tokens.input)+Number(cache.read),output_tokens:Number(tokens.output)+Number(tokens.reasoning),cache_read_tokens:Number(cache.read),cache_write_tokens:Number(cache.write),used_tokens:occupancy,window_tokens:limit.window,...(limit.compactionThreshold !== undefined ? {compaction_threshold_tokens:limit.compactionThreshold} : {}),...(typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost >= 0 ? {cost_micros:Math.round(data.cost*1e6)} : {})}});
      }
      continue;
    }
    if (/^session\.(text|reasoning)\./.test(type) && Number.isSafeInteger(data.ordinal) && Number(data.ordinal) >= 0) {
      const kind=type.startsWith("session.text.") ? "text" : "reasoning";
      const rowId=contentId(message,kind,Number(data.ordinal)), known=state.parts[rowId];
      if (known?.finished) continue;
      if (type.endsWith(".delta")) {
        if (turn && known?.turn === turn && !state.completed.includes(turn) && typeof data.delta === "string") {
          if (known.turn === activeTurn) noteProgress(ctx,state,activeTurn,durable,hasDurable,false,events);
          events.push({kind:"chatItemAppend",threadId:ctx.threadId,itemId:rowId,content:data.delta,offset:known.bytes});
          known.bytes+=utf8Length(data.delta);
        }
      } else if (type.endsWith(".ended") || type.endsWith(".started") && !known) {
        const finished=type.endsWith(".ended"), seq=known?.seq ?? ++state.seq, content=finished ? String(data.text ?? "") : "";
        const timestamp=known?.timestamp ?? (typeof event.created === "number" ? event.created : undefined);
        const row=v2Content(message,{type:kind,text:content},Number(data.ordinal),seq,timestamp);
        if (row) {noteProgress(ctx,state,activeTurn,durable,hasDurable,true,events);emit(row);state.parts[rowId]={seq,bytes:utf8Length(content),...(turn ? {turn} : {}),...(timestamp !== undefined ? {timestamp} : {}),finished,part:{}};}
      }
      continue;
    }
    if (type.startsWith("session.tool.") && text(data.id)) {
      const rowId=toolId(message,String(data.id)), known=state.parts[rowId];
      const finished=type === "session.tool.success" || type === "session.tool.failed";
      if (known?.finished || !known && !finished && type !== "session.tool.input.started") continue;
      if (type === "session.tool.input.delta" || type === "session.tool.input.ended") {
        const status=object(known?.part.state).status;
        if (!known || status !== "pending" && status !== "streaming") continue;
        const raw=type === "session.tool.input.ended" && typeof data.text === "string" ? data.text
          : (known.raw ?? "")+(typeof data.delta === "string" ? data.delta : "");
        if (utf8Length(raw) > RAW_INPUT_BYTES) {delete known.raw;streamedInputs.delete(rowId);continue;}
        if (type === "session.tool.input.ended") noteProgress(ctx,state,activeTurn,durable,hasDurable,true,events);
        else if (known.turn === activeTurn) noteProgress(ctx,state,activeTurn,durable,hasDurable,false,events);
        known.raw=raw;streamedInputs.set(rowId,message);
        continue;
      }
      streamedInputs.delete(rowId);
      const seq=known?.seq ?? ++state.seq, previous=known?.part ?? {}, previousState=object(previous.state);
      const name=text(data.name) ?? text(previous.name);
      if (!name && !finished) continue;
      const part:Record<string,unknown>={type:"tool",id:data.id,name:name ?? "tool",time:{...object(previous.time)}};
      let shell=known?.shell;
      if (type === "session.tool.input.started" && !known) part.state={status:"pending",input:{}};
      else if (type === "session.tool.called") {
        part.state={status:"running",input:object(data.input)};
        if (typeof event.created === "number") object(part.time).ran=event.created;
      }
      else if (finished) {
        part.state={...previousState,status:type.endsWith("success") ? "completed" : "error",...(data.content ? {content:data.content} : {}),...(data.error ? {error:data.error} : {}),...(data.metadata ? {metadata:data.metadata} : {})};
        if (typeof event.created === "number") object(part.time).completed=event.created;
      } else if (type === "session.tool.progress" && known) {
        part.state={...previousState,
          ...(Object.keys(object(data.metadata)).length ? {metadata:{...object(previousState.metadata),...object(data.metadata)}} : {}),
          ...(Array.isArray(data.content) ? {content:data.content} : {})};
        const input=object(previousState.input), timeout=input.timeout;
        const timing=object(part.time);
        const shellId=text(object(data.metadata).shellID);
        if (name === "shell" && shellId && !shell) {
          shell={id:shellId,message};
          if (typeof event.created === "number" && typeof timeout === "number" && Number.isSafeInteger(timeout) &&
            timeout > 0 && Number.isSafeInteger(event.created+timeout)) timing.deadline=event.created+timeout;
        }
      }
      else continue;
      const timestamp=known?.timestamp ?? (typeof event.created === "number" ? event.created : undefined);
      const row=toolRow(message,part,seq,finished,timestamp);
      if (row) {
        if (type === "session.tool.progress") {
          if (known?.turn === activeTurn) noteProgress(ctx,state,activeTurn,durable,hasDurable,false,events);
        } else {
          noteProgress(ctx,state,activeTurn,durable,hasDurable,true,events);
        }
        if (!name) {delete row.toolName;delete row.toolInput;}
        emit(row);
        const partTurn=known?.turn ?? turn;
        state.parts[rowId]={seq,bytes:0,...(partTurn ? {turn:partTurn} : {}),...(timestamp !== undefined ? {timestamp} : {}),finished,part:finished ? {} : storedPart(part),...(!finished && shell ? {shell} : {})};
      }
    }
  }
  for (const [rowId,message] of streamedInputs) {
    const known=state.parts[rowId], input=known?.raw ? partialJsonObject(known.raw) : undefined;
    if (!known || !input || known.finished) continue;
    known.part={...known.part,state:{status:"streaming",input}};
    const row=toolRow(message,known.part,known.seq,false,known.timestamp);
    if (row) emit(row);
  }
  events.push(...promotedInputs(ctx,state.inputs,state.evidenced,()=>++state.seq));
  state.evidenced=state.evidenced.slice(-256);state.completed=state.completed.slice(-256);
  const keys=Object.keys(state.parts);for (const key of keys.slice(0,Math.max(0,keys.length-256))) delete state.parts[key];
  // Keep identities and offsets when a running tool's arguments exhaust the state budget.
  let bytes=utf8Length(JSON.stringify(state));
  for (const entry of Object.values(state.parts)) {
    if (bytes <= 240*1024) break;
    if (entry.raw !== undefined) {bytes-=utf8Length(JSON.stringify(entry.raw))+8;delete entry.raw;}
    const partState=object(entry.part.state);
    if (partState.input === undefined) continue;
    bytes-=utf8Length(JSON.stringify(partState.input))-2;
    entry.part.state={...partState,input:{}};
  }
  if (bytes > 240*1024) fail("size_limit","OpenCode reducer state exceeds its bounded budget");
  return {state:json(state),events};
}

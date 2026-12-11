import type {AgentEvent, RuntimeContext} from "@codeterm/plugin-sdk";
import {attachmentUrl, list, object, text} from "./runtimeProtocol";
import {binding, type PromptClaim} from "./runtimeState";
import {omissionNotice, transmittedAttachments} from "./runtimeAttachments";

interface Execution {turn:string;start:number;end?:number}
interface Promotion {enqueued?:number;delivered?:number;sequence?:number;created?:number}
export interface V2InputState {executions:Execution[];promotions:Record<string,Promotion>;coverage:{from:number;through:number}[];terminals:number[];lifecycle?:number}
export function inputState(previous?:V2InputState):V2InputState {
  return {executions:(previous?.executions ?? []).map(value=>({...value})),promotions:Object.fromEntries(Object.entries(previous?.promotions ?? {}).map(([id,value])=>[id,{...value}])),coverage:(previous?.coverage ?? []).map(value=>({...value})),terminals:[...(previous?.terminals ?? [])],...(previous?.lifecycle !== undefined ? {lifecycle:previous.lifecycle} : {})};
}
export function observeDurable(state:V2InputState, sequence:number):void {
  const ranges=[...state.coverage,{from:sequence,through:sequence}].sort((a,b)=>a.from-b.from);
  state.coverage=[];
  for (const range of ranges) {
    const previous=state.coverage[state.coverage.length-1];
    if (previous && range.from <= previous.through+1) previous.through=Math.max(previous.through,range.through);
    else state.coverage.push({...range});
  }
  state.coverage=state.coverage.slice(-64);
}
function covered(state:V2InputState, from:number, through:number):boolean {
  // A missing durable sequence could contain a successor start arriving later.
  return state.coverage.some(range=>range.from <= from && range.through >= through);
}
export function durableSequence(event:Record<string,unknown>, session:string):number|undefined {
  const durable=object(event.durable);
  return durable.aggregateID === session && durable.version === 1 && Number.isSafeInteger(durable.seq) && Number(durable.seq) > 0 ? Number(durable.seq) : undefined;
}
function intervals(state:V2InputState):void {
  state.executions.sort((a,b)=>a.start-b.start);
  for (const [index,execution] of state.executions.entries()) {
    const next=state.executions[index+1]?.start;
    const terminal=state.terminals.find(value=>value > execution.start);
    const ends=[execution.end,next,terminal].filter((value):value is number=>value !== undefined);
    if (ends.length) execution.end=Math.min(...ends);
  }
}
export function executionStarted(state:V2InputState, sequence:number, turn:string):boolean {
  if (!state.executions.some(value=>value.start === sequence)) state.executions.push({turn,start:sequence});
  intervals(state);
  state.executions=state.executions.slice(-32);
  if (state.lifecycle !== undefined && sequence <= state.lifecycle) return false;
  state.lifecycle=sequence;
  return true;
}
export function executionEnded(state:V2InputState, sequence:number):boolean {
  if (!state.terminals.includes(sequence)) state.terminals.push(sequence);
  state.terminals.sort((a,b)=>a-b);
  state.terminals=state.terminals.slice(-32);
  intervals(state);
  if (state.lifecycle !== undefined && sequence <= state.lifecycle) return false;
  state.lifecycle=sequence;
  return true;
}
export function inputWitness(ctx:RuntimeContext, sequence:number|undefined, sendId?:string) {
  return ctx.streamWindow?.turnRequests?.find(value=>(sendId ? value.sendId === sendId : binding(ctx).sends.some(send=>send.sendId === value.sendId && !send.joinedTurnId)) && (value.written || value.handedOff) && value.afterSequence !== undefined && sequence !== undefined && sequence > value.afterSequence);
}
export function exactInput(ctx:RuntimeContext, planned:PromptClaim, payload:Record<string,unknown>):boolean {
  const claim=ctx.claimedSends.find(claim=>claim.sendId === planned.sendId && claim.threadId === ctx.threadId);
  if (!claim || payload.text !== claim.input.text) return false;
  const files=list(payload.files).map(object), attachments=transmittedAttachments(planned,claim.input.attachments);
  return files.length === attachments.length && files.every((file,index)=>file.uri === attachmentUrl(attachments[index]));
}
export function inputEvents(ctx:RuntimeContext, planned:PromptClaim, turn:string, nextSeq:()=>number, created?:number):AgentEvent[] {
  const claim=ctx.claimedSends.find(claim=>claim.sendId === planned.sendId && claim.threadId === ctx.threadId);
  if (!claim) return [];
  return [{kind:"chatItem",threadId:ctx.threadId!,item:{id:planned.messageId,seq:nextSeq(),type:"user",content:claim.input.text,...(created !== undefined ? {timestamp:new Date(created).toISOString()} : {}),attachments:claim.input.attachments.map(attachment=>({id:attachment.id,mimeType:attachment.mimeType,url:attachmentUrl(attachment)}))}},
    {kind:"sendEvidence",threadId:ctx.threadId!,sendId:planned.sendId,turnId:turn,itemId:planned.messageId},
    ...(planned.attachmentIndexes.length !== claim.input.attachments.length ? omissionNotice(ctx,planned,claim.input.attachments,nextSeq()) : [])];
}
export function joinedInput(ctx:RuntimeContext, state:V2InputState, event:Record<string,unknown>, sequence:number|undefined):void {
  const data=object(event.data), id=text(data.inboxID), planned=binding(ctx).sends.find(send=>send.messageId === id && send.joinedTurnId);
  const durable=durableSequence(event,ctx.threadId!);
  if (!id || !planned || durable === undefined || !inputWitness(ctx,sequence,planned.sendId)) return;
  const entry=state.promotions[id] ?? {};
  if (event.type === "session.inbox.enqueued") {
    const item=object(data.item);
    if (item.type !== "user" || item.delivery !== "steer" || !exactInput(ctx,planned,object(item.payload))) return;
    entry.enqueued=durable;
    if (typeof event.created === "number") entry.created=event.created;
  } else if (event.type === "session.inbox.delivered") {
    entry.delivered=durable;entry.sequence=sequence;
  }
  state.promotions[id]=entry;
  const keys=Object.keys(state.promotions);
  for (const key of keys.slice(0,Math.max(0,keys.length-32))) delete state.promotions[key];
}
export function promotedInputs(ctx:RuntimeContext, state:V2InputState, evidenced:string[], nextSeq:()=>number):AgentEvent[] {
  const events:AgentEvent[]=[];
  for (const planned of binding(ctx).sends) {
    if (!planned.joinedTurnId || evidenced.includes(planned.sendId)) continue;
    const claimed=ctx.claimedSends.some(claim=>claim.sendId === planned.sendId && claim.threadId === ctx.threadId);
    const witness=ctx.streamWindow?.turnRequests?.find(value=>value.sendId === planned.sendId && (value.written || value.handedOff));
    if (!claimed || !witness) continue;
    const closed=state.executions.some(value=>value.turn === planned.joinedTurnId && value.end !== undefined);
    const barrier=!closed && (ctx.activeTurnId === planned.joinedTurnId || state.executions.some(value=>value.turn === planned.joinedTurnId && value.end === undefined));
    const entry=state.promotions[planned.messageId];
    if (!entry || entry.enqueued === undefined || entry.delivered === undefined || entry.enqueued >= entry.delivered || !inputWitness(ctx,entry.sequence,planned.sendId)) {
      if (barrier) break;
      continue;
    }
    const execution=state.executions.filter(value=>value.start < entry.delivered! && (value.end === undefined || entry.delivered! < value.end)).pop();
    if (!execution || !covered(state,execution.start,entry.delivered)) {
      if (barrier) break;
      continue;
    }
    const accepted=inputEvents(ctx,planned,execution.turn,nextSeq,entry.created);
    if (!accepted.length) continue;
    evidenced.push(planned.sendId);
    events.push(...accepted);
    delete state.promotions[planned.messageId];
  }
  return events;
}

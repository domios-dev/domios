import type {ChatMsg} from "@codeterm/plugin-sdk";
import {object, utf8Length} from "./runtimeProtocol";
import {tailUnits} from "../../provider-shared/textCut";

// `raw` is the streamed argument text of a tool whose call has not started yet.
// `trimmed` marks a running tool whose input was too large to keep; the host still holds it.
export interface V2Part {seq:number;bytes:number;turn?:string;timestamp?:number;finished:boolean;part:Record<string,unknown>;shell?:{id:string;message:string};raw?:string;trimmed?:boolean}

const STATE_OUTPUT_CHARS=16*1024;
const MAX_PARTS=256;
const STATE_BYTES=192*1024;
const TRIMMED_BYTES=144*1024;

// Running output is re-sent whole by each progress event; state keeps only its tail.
export function storedPart(part:Record<string,unknown>):Record<string,unknown> {
  const state=object(part.state), metadata=object(state.metadata);
  if (typeof metadata.output !== "string" || metadata.output.length <= STATE_OUTPUT_CHARS) return part;
  return {...part,state:{...state,metadata:{...metadata,output:tailUnits(metadata.output,STATE_OUTPUT_CHARS)}}};
}

/** What was cut from the state must not look like an empty value; the host keeps every field left out. */
export function withoutTrimmed(row:ChatMsg):ChatMsg {
  const {toolInput:_input,toolSummary:_summary,toolDetail:_detail,toolEdits:_edits,...rest}=row;
  return rest;
}

function trim(entry:V2Part):void {
  const {type,id,name,time,state}=entry.part;
  entry.part={type,id,name,time,state:{status:object(state).status}};
  entry.trimmed=true;
  delete entry.raw;
}

/** Finished parts leave with their turn; until then they refuse the late events of the same part. */
export function boundParts(state:{parts:Record<string,V2Part>;turn?:string;completed:string[]}):void {
  for (const [id,entry] of Object.entries(state.parts))
    if (entry.finished && entry.turn && entry.turn !== state.turn && state.completed.includes(entry.turn)) delete state.parts[id];
  const ids=Object.keys(state.parts), order=[...ids.filter(id=>state.parts[id].finished),...ids.filter(id=>!state.parts[id].finished)];
  for (const id of order.slice(0,Math.max(0,ids.length-MAX_PARTS))) delete state.parts[id];
  let bytes=utf8Length(JSON.stringify(state));
  if (bytes <= STATE_BYTES) return;
  const heavy=Object.values(state.parts).map(entry=>({entry,bytes:utf8Length(JSON.stringify(entry))})).sort((a,b)=>b.bytes-a.bytes);
  for (const item of heavy) {
    if (bytes <= TRIMMED_BYTES) return;
    if (item.entry.finished || item.entry.trimmed) continue;
    trim(item.entry);
    bytes-=item.bytes-utf8Length(JSON.stringify(item.entry));
  }
}

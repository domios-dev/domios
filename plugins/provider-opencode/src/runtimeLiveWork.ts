import type {ChatMsg, JsonValue} from "@codeterm/plugin-sdk";
import {list, object, text} from "./runtimeProtocol";
import {headUnits} from "../../provider-shared/textCut";

const MAX_PLAN_ENTRIES = 64;
const STATUS_LINE_CHARS = 160;

/** OpenCode's todo list as the shared runtime plan row (`update_plan` with `toolInput.plan`). */
export function todoPlanRow(id:string, seq:number, raw:unknown):ChatMsg {
  const plan=list(raw).map(object).flatMap(todo=>{
    const content=text(todo.content);
    if (!content) return [];
    return [{content,status:text(todo.status) ?? "pending",...(text(todo.priority) ? {priority:String(todo.priority)} : {}),...(text(todo.id) ? {id:String(todo.id)} : {})}];
  }).slice(0,MAX_PLAN_ENTRIES);
  return {id,seq,type:"tool_call",content:"",toolName:"update_plan",toolId:id,toolInput:{plan} as JsonValue,
    toolResult:JSON.stringify(plan.map(entry=>({step:entry.content,status:entry.status}))),collapsed:true};
}

/** The attempt and reason OpenCode reports while it waits to retry a failed model request. */
export function retryStatusLine(status:Record<string,unknown>):string {
  const attempt=typeof status.attempt === "number" && Number.isSafeInteger(status.attempt) && status.attempt > 0 ? ` (attempt ${status.attempt})` : "";
  const message=text(status.message)?.replace(/\s+/g," ").trim();
  const line=`Retrying${attempt}${message ? `: ${message}` : ""}`;
  return line.length > STATUS_LINE_CHARS ? `${headUnits(line,STATUS_LINE_CHARS-1)}…` : line;
}

function closed(prefix:string):string {
  let closers="", quoted=false, escaped=false;
  for (const char of prefix) {
    if (quoted) {
      if (escaped) escaped=false;
      else if (char === "\\") escaped=true;
      else if (char === "\"") quoted=false;
      continue;
    }
    if (char === "\"") quoted=true;
    else if (char === "{") closers="}"+closers;
    else if (char === "[") closers="]"+closers;
    else if (char === "}" || char === "]") closers=closers.slice(1);
  }
  let body=prefix;
  if (quoted) body=(escaped ? body.slice(0,-1) : body).replace(/\\u[0-9a-fA-F]{0,3}$/,"")+"\"";
  return body.replace(/[\s,:]+$/,"")+closers;
}

function cuts(source:string):number[] {
  const points:number[]=[];
  let quoted=false, escaped=false;
  for (let index=0;index<source.length;index++) {
    const char=source[index];
    if (quoted) {
      if (escaped) escaped=false;
      else if (char === "\\") escaped=true;
      else if (char === "\"") quoted=false;
    } else if (char === "\"") quoted=true;
    else if (char === ",") points.push(index);
    else if (char === "{" || char === "[") points.push(index+1);
  }
  return points;
}

/** The object a streamed JSON argument prefix already states; later keys may still be missing. */
export function partialJsonObject(source:string):Record<string,unknown>|undefined {
  const parse=(candidate:string)=>{
    try { const value=JSON.parse(candidate); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string,unknown> : undefined; }
    catch (_) { return undefined; }
  };
  const whole=parse(source) ?? parse(closed(source));
  if (whole) return whole;
  const points=cuts(source);
  for (let attempt=0, index=points.length-1;index >= 0 && attempt < 8;index--,attempt++) {
    const value=parse(closed(source.slice(0,points[index])));
    if (value) return value;
  }
  return undefined;
}

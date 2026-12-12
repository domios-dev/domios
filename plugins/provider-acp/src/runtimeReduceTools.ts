import type { ChatMsg, JsonValue } from "@codeterm/plugin-sdk";
import { utf8Length } from "./runtimeReduceAccounting";
import { boundedOutput, imageTooLarge, IMAGE_DATA_BUDGET, inlineImage, TOOL_OUTPUT_BUDGET } from "./runtimeOutput";

export const object = (value:unknown):Record<string,JsonValue> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string,JsonValue> : {};
export const text = (value:unknown):string|undefined => typeof value === "string" && value.length > 0 ? value : undefined;
export const MAX_TOOL_CALL_ID_BYTES = 4096;
export function validToolCallId(value:unknown):string|undefined {
  const id=text(value);
  if (!id || id.includes("\0") || utf8Length(JSON.stringify(id))-2 > MAX_TOOL_CALL_ID_BYTES) return undefined;
  return id;
}

// WHY: hosts decode frames into maps whose key order varies by platform, so provider JSON
// is rendered with sorted keys to keep tool text identical everywhere.
export const canonicalJson = (value:JsonValue):string => JSON.stringify(value, (_key, item:unknown) =>
  item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, (item as Record<string,unknown>)[key]]))
    : item);

const MAX_DIFF_LINES=4096;
const MAX_DIFF_CELLS=40000;
const MAX_CONTENT_PARTS=64;
const MAX_LOCATIONS=8;
const MAX_ENVELOPE_DEPTH=2;

const hasOwn=(record:Record<string,JsonValue>, key:string):boolean =>
  Object.prototype.hasOwnProperty.call(record,key);

type ExitCandidate = { state:"absent" } | { state:"invalid" } | { state:"valid"; value:number };
const ABSENT_EXIT:ExitCandidate = { state:"absent" };
const INVALID_EXIT:ExitCandidate = { state:"invalid" };

function safeExitCode(value:unknown):number|undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  return value === 0 ? 0 : value;
}

function mergeExitCandidates(left:ExitCandidate, right:ExitCandidate):ExitCandidate {
  if (left.state === "invalid" || right.state === "invalid") return INVALID_EXIT;
  if (left.state === "absent") return right;
  if (right.state === "absent") return left;
  return left.value === right.value ? left : INVALID_EXIT;
}

function readDirectExitFields(record:Record<string,JsonValue>):ExitCandidate {
  let candidate:ExitCandidate=ABSENT_EXIT;
  for (const key of ["exitCode","exit_code"] as const) {
    if (!hasOwn(record,key)) continue;
    const raw=record[key];
    if (raw === undefined || raw === null) continue;
    const parsed=safeExitCode(raw);
    if (parsed === undefined) return INVALID_EXIT;
    candidate=mergeExitCandidates(candidate,{state:"valid",value:parsed});
  }
  return candidate;
}

function readExitCandidate(record:Record<string,JsonValue>, includeMetadata=false):ExitCandidate {
  let candidate=readDirectExitFields(record);
  for (const key of ["exitStatus","exit_status"] as const) {
    if (!hasOwn(record,key)) continue;
    const raw=record[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "object" || Array.isArray(raw)) return INVALID_EXIT;
    candidate=mergeExitCandidates(candidate,readDirectExitFields(raw as Record<string,JsonValue>));
  }
  if (includeMetadata && hasOwn(record,"metadata")) {
    const meta=object(record.metadata);
    candidate=mergeExitCandidates(candidate,readExitCandidate(meta,false));
  }
  return candidate;
}

function joinOutputSegments(parts:string[]):string|undefined {
  if (!parts.length) return undefined;
  let joined=parts[0];
  for (let index=1;index<parts.length;index++) {
    joined+=joined.endsWith("\n") ? parts[index] : `\n${parts[index]}`;
  }
  return joined;
}

function readErrorText(record:Record<string,JsonValue>):string|undefined {
  if (hasOwn(record,"error")) {
    const raw=record.error;
    if (typeof raw === "string" && raw.length) return raw;
    const nested=object(raw);
    if (hasOwn(nested,"message") && typeof nested.message === "string" && nested.message.length) return nested.message;
  }
  for (const key of ["errorMessage","error_message"] as const) {
    if (hasOwn(record,key) && typeof record[key] === "string" && (record[key] as string).length) return record[key] as string;
  }
  return undefined;
}

function hasOmissionIndicator(value:string):boolean {
  return /\b(?:omitted|truncated)\b/i.test(value);
}

function appendOmissionIndicator(parts:string[], record:Record<string,JsonValue>):void {
  const joined=parts.join("\n");
  for (const key of ["omittedBytes","omitted_bytes","truncatedBytes","truncated_bytes"] as const) {
    if (!hasOwn(record,key)) continue;
    const count=record[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
      if (!hasOmissionIndicator(joined)) parts.push(`[${count} bytes omitted]`);
      return;
    }
  }
  if (hasOwn(record,"truncated") && record.truncated === true && !hasOmissionIndicator(joined)) {
    parts.push("[output truncated]");
  }
}

function extractInlineContentBlocks(value:JsonValue, depth=0):string|undefined {
  if (typeof value === "string") return value.length ? value : undefined;
  if (!Array.isArray(value)) return undefined;
  const parts:string[]=[];
  for (const item of value.slice(0,MAX_CONTENT_PARTS)) {
    const entry=object(item);
    if (entry.type === "text" && typeof entry.text === "string" && entry.text.length) parts.push(entry.text);
    else if (entry.type === "content") {
      const inner=object(entry.content);
      if (inner.type === "text" && typeof inner.text === "string" && inner.text.length) parts.push(inner.text);
    } else if (entry.type === "terminal" && depth < MAX_ENVELOPE_DEPTH) {
      const termText=extractTerminalPartOutput(entry,depth+1);
      if (termText) parts.push(termText);
    }
  }
  return joinOutputSegments(parts);
}

function extractCommandOutput(record:Record<string,JsonValue>, depth=0):string|undefined {
  const parts:string[]=[];
  const stdout=hasOwn(record,"stdout") && typeof record.stdout === "string" && record.stdout.length ? record.stdout : undefined;
  const stderr=hasOwn(record,"stderr") && typeof record.stderr === "string" && record.stderr.length ? record.stderr : undefined;
  if (stdout) parts.push(stdout);
  if (stderr) parts.push(stderr);

  if (!parts.length) {
    for (const key of ["output","aggregatedOutput","aggregated_output","formattedOutput","formatted_output","combinedOutput","combined_output","text"] as const) {
      if (!hasOwn(record,key)) continue;
      const raw=record[key];
      if (typeof raw === "string" && raw.length) {
        parts.push(raw);
        break;
      }
      if (key === "output" && depth < MAX_ENVELOPE_DEPTH && raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        const nested=extractCommandOutput(raw as Record<string,JsonValue>,depth+1);
        if (nested) {
          parts.push(nested);
          break;
        }
      }
    }
  }

  if (!parts.length && depth < MAX_ENVELOPE_DEPTH && hasOwn(record,"content")) {
    const contentText=extractInlineContentBlocks(record.content,depth+1);
    if (contentText) parts.push(contentText);
  }

  if (!parts.length && depth < MAX_ENVELOPE_DEPTH && hasOwn(record,"result")) {
    const rawResult=record.result;
    if (typeof rawResult === "string" && rawResult.length) parts.push(rawResult);
    else if (rawResult !== null && typeof rawResult === "object" && !Array.isArray(rawResult)) {
      const nested=extractCommandOutput(rawResult as Record<string,JsonValue>,depth+1);
      if (nested) parts.push(nested);
    }
  }

  const errorText=readErrorText(record);
  if (errorText) {
    const current=joinOutputSegments(parts) ?? "";
    if (!current.includes(errorText)) parts.push(errorText);
  } else if (!parts.length && hasOwn(record,"message") && typeof record.message === "string" && record.message.length) {
    parts.push(record.message);
  }

  appendOmissionIndicator(parts,record);
  return joinOutputSegments(parts);
}

function extractTerminalPartOutput(part:Record<string,JsonValue>, depth=0):string|undefined {
  if (hasOwn(part,"output") && typeof part.output === "string" && part.output.length) {
    const parts=[part.output];
    const errorText=readErrorText(part);
    if (errorText && !part.output.includes(errorText)) parts.push(errorText);
    appendOmissionIndicator(parts,part);
    return joinOutputSegments(parts);
  }
  return extractCommandOutput(part,depth);
}

export interface ToolLocationItem {
  path: string;
  line?: number;
}

export function fileUriToPath(uri:string):string|undefined {
  if (!uri.startsWith("file://")) return undefined;
  let rest=uri.slice(7);
  if (rest.startsWith("localhost/")) rest=rest.slice(9);
  const hash=rest.indexOf("#");
  if (hash >= 0) rest=rest.slice(0,hash);
  const query=rest.indexOf("?");
  if (query >= 0) rest=rest.slice(0,query);
  try { rest=decodeURIComponent(rest); } catch { /* keep raw percent sequence */ }
  if (/^\/[A-Za-z]:[\\/]/.test(rest)) rest=rest.slice(1);
  return rest.trim() ? rest : undefined;
}

export function pathToFileUri(rawPath:string):string {
  const normalized=rawPath.replace(/\\/g,"/");
  const prefixed=/^[A-Za-z]:\//.test(normalized) ? `/${normalized}` : normalized.startsWith("/") ? normalized : `/${normalized}`;
  return `file://${encodeURI(prefixed).replace(/#/g,"%23").replace(/\?/g,"%3F")}`;
}

function lines(value:string):string[] {
  if (!value) return [];
  const result=value.split(/\r?\n/);
  if (result[result.length-1] === "") result.pop();
  return result;
}

export function diff(content:Record<string,JsonValue>):{value:JsonValue;omitted:boolean}|undefined {
  if (typeof content.path !== "string" || !content.path.trim() || typeof content.newText !== "string"
    || content.oldText !== null && typeof content.oldText !== "string") return undefined;
  const oldLines=content.oldText === null ? [] : lines(content.oldText);
  const newLines=lines(content.newText);
  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES)
    return {value:{},omitted:true};

  let prefix=0;
  while (prefix<oldLines.length && prefix<newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let oldEnd=oldLines.length,newEnd=newLines.length;
  while (oldEnd>prefix && newEnd>prefix && oldLines[oldEnd-1] === newLines[newEnd-1]) {oldEnd--;newEnd--;}
  const oldCount=oldEnd-prefix,newCount=newEnd-prefix;
  if (!oldCount && !newCount) {
    if (content.oldText === null) return {value:{path:content.path,kind:"add",additions:0,deletions:0,
      hunks:[{oldStart:0,oldLines:0,newStart:0,newLines:0,lines:[]}]},omitted:false};
    return undefined;
  }

  const columns=newCount+1;
  const cells=(oldCount+1)*columns;
  if (cells > MAX_DIFF_CELLS) return {value:{},omitted:true};
  const lcs=new Uint32Array(cells);
  for (let oldIndex=oldCount-1;oldIndex>=0;oldIndex--) {
    for (let newIndex=newCount-1;newIndex>=0;newIndex--) {
      const at=oldIndex*columns+newIndex;
      lcs[at]=oldLines[prefix+oldIndex] === newLines[prefix+newIndex]
        ? lcs[(oldIndex+1)*columns+newIndex+1]+1
        : Math.max(lcs[(oldIndex+1)*columns+newIndex],lcs[at+1]);
    }
  }

  const changed:string[]=[];
  let oldIndex=0,newIndex=0;
  while (oldIndex<oldCount || newIndex<newCount) {
    if (oldIndex<oldCount && newIndex<newCount && oldLines[prefix+oldIndex] === newLines[prefix+newIndex]) {
      changed.push(` ${oldLines[prefix+oldIndex]}`);oldIndex++;newIndex++;
    } else if (newIndex<newCount && (oldIndex===oldCount
      || lcs[oldIndex*columns+newIndex+1] > lcs[(oldIndex+1)*columns+newIndex])) {
      changed.push(`+${newLines[prefix+newIndex]}`);newIndex++;
    } else {
      changed.push(`-${oldLines[prefix+oldIndex]}`);oldIndex++;
    }
  }
  return {value:{path:content.path,kind:content.oldText === null ? "add" : "modify",
    additions:changed.filter(line=>line.startsWith("+")).length,
    deletions:changed.filter(line=>line.startsWith("-")).length,
    hunks:[{oldStart:oldCount ? prefix+1 : prefix,oldLines:oldCount,
      newStart:newCount ? prefix+1 : prefix,newLines:newCount,lines:changed}]},omitted:false};
}

export function extractToolLocations(value:JsonValue):ToolLocationItem[] {
  if (!Array.isArray(value)) return [];
  const result:ToolLocationItem[]=[];
  const seen=new Set<string>();
  for (const raw of value) {
    const location=object(raw);
    if (typeof location.path !== "string" || !location.path.trim()) continue;
    const line=typeof location.line === "number" && Number.isSafeInteger(location.line) && location.line > 0 ? location.line : undefined;
    const key=line !== undefined ? `${location.path}:${line}` : location.path;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(line !== undefined ? {path:location.path,line} : {path:location.path});
    if (result.length >= MAX_LOCATIONS) break;
  }
  return result;
}

export function locationSummary(value:JsonValue):string {
  if (!Array.isArray(value)) return "";
  const locations:string[]=[];
  let count=0;
  for (const raw of value) {
    const location=object(raw);
    if (typeof location.path !== "string" || !location.path.trim()) continue;
    count++;
    if (locations.length<MAX_LOCATIONS) locations.push(typeof location.line === "number" && Number.isSafeInteger(location.line) && location.line > 0
      ? `${location.path}:${location.line}` : location.path);
  }
  if (count>locations.length) locations.push(`+${count-locations.length} more locations`);
  return locations.join(", ");
}

function pushLocation(list:ToolLocationItem[], path:string, line?:number):void {
  if (list.length >= MAX_LOCATIONS || !path.trim()) return;
  if (list.some(entry=>entry.path === path && entry.line === line)) return;
  list.push(line !== undefined ? {path,line} : {path});
}

const TOOL_KINDS:Record<string,string> = {
  execute:"command",
  edit:"edit",
  delete:"edit",
  move:"edit",
  read:"read",
  search:"search",
  fetch:"fetch",
  think:"generic",
  switch_mode:"generic",
};
export const acpToolKind=(kind:string):string => Object.prototype.hasOwnProperty.call(TOOL_KINDS,kind) ? TOOL_KINDS[kind] : "generic";
const ACP_TOOL_STATUSES ={pending:"running",in_progress:"running",completed:"completed",failed:"failed",cancelled:"interrupted"} as const;
export function acpToolStatus(value:unknown):typeof ACP_TOOL_STATUSES[keyof typeof ACP_TOOL_STATUSES]|undefined {
  return Object.prototype.hasOwnProperty.call(ACP_TOOL_STATUSES,String(value)) ? ACP_TOOL_STATUSES[String(value) as keyof typeof ACP_TOOL_STATUSES] : undefined;
}

export function reduceTool(update:Record<string,JsonValue>, previous:ChatMsg|undefined, seq:number, imageNotices:string[]=[], admitImage:(bytes:number)=>boolean=()=>true):ChatMsg|undefined {
  const id = validToolCallId(update.toolCallId);
  if (!id) return undefined;
  const row:ChatMsg = {...previous,id,seq:previous?.seq ?? seq,type:"tool_call",content:"",toolId:id,collapsed:true};
  if (typeof update.title === "string") { row.toolTitle=update.title;row.toolName=update.title; }
  if (typeof update.name === "string") row.toolName=update.name;
  if (typeof update.kind === "string") row.toolKind=acpToolKind(update.kind);
  if (update.rawInput !== undefined && update.rawInput !== null) {
    row.toolInput=update.rawInput as Record<string,unknown>;
    row.toolArgs=typeof update.rawInput === "string" ? update.rawInput : canonicalJson(update.rawInput);
  }
  const status = acpToolStatus(update.status);
  if (status) { row.toolStatus=status; row.toolError=status === "failed"; }
  let locations:ToolLocationItem[]|undefined;
  if (Array.isArray(update.locations)) {
    row.toolSummary=locationSummary(update.locations);
    locations=extractToolLocations(update.locations);
  }
  let terminalExit:ExitCandidate=ABSENT_EXIT;
  let contentResults:string[]|undefined;
  let explicitEmpty=false;
  if (Array.isArray(update.content)) {
    const results:string[]=[];
    const diffs:JsonValue[]=[];
    const images:NonNullable<ChatMsg["attachments"]>=[];
    let imageBytes=0;
    const addImage=(mimeType:unknown,data:unknown):boolean=>{
      const image=inlineImage(mimeType,data);
      if (!image) return false;
      if (imageBytes+image.data.length > IMAGE_DATA_BUDGET || !admitImage(image.data.length))
        imageNotices.push(imageTooLarge(image.data));
      else {
        imageBytes+=image.data.length;
        images.push({id:`image-${images.length+1}`,...image});
      }
      return true;
    };
    let omitted=update.content.length > MAX_CONTENT_PARTS;
    for (const raw of update.content.slice(0,MAX_CONTENT_PARTS)) {
      const part=object(raw);
      if (part.type === "content") {
        const block=object(part.content);
        if (block.type === "text" && typeof block.text === "string") results.push(block.text);
        else if (block.type === "image") {
          if (!addImage(block.mimeType,block.data)) omitted=true;
        } else if (block.type === "resource_link") {
          const uri=text(block.uri);
          if (uri) {
            const label=text(block.title) ?? text(block.name);
            const filePath=fileUriToPath(uri);
            if (filePath) {
              if (!locations) locations = [];
              pushLocation(locations,filePath);
            }
            results.push(label ? `${label} (${filePath ?? uri})` : (filePath ?? uri));
          }
        } else if (block.type === "resource") {
          const resource=object(block.resource);
          const uri=text(resource.uri);
          const filePath=uri ? fileUriToPath(uri) : undefined;
          if (filePath) {
            if (!locations) locations = [];
            pushLocation(locations,filePath);
          }
          if (typeof resource.text === "string" && resource.text.length) results.push(resource.text);
          else if (typeof resource.blob === "string") {
            if (!addImage(resource.mimeType,resource.blob) && uri) results.push(filePath ?? uri);
          } else if (uri) results.push(filePath ?? uri);
        } else if (block.type === "audio") {
          const mime=text(block.mimeType) ?? "audio";
          results.push(`[Audio content (${mime})]`);
        }
      } else if (part.type === "terminal") {
        const terminalId=validToolCallId(part.terminalId);
        if (terminalId) {
          row.toolBackgroundTaskId=terminalId;
          if (!row.toolKind) row.toolKind="command";
        }
        const termOut=extractTerminalPartOutput(part);
        if (termOut) results.push(termOut);
        terminalExit=mergeExitCandidates(terminalExit,readExitCandidate(part));
      } else if (part.type === "diff") {
        const mapped=diff(part);
        if (mapped?.omitted) omitted=true;
        else if (mapped) diffs.push(mapped.value);
      }
    }
    explicitEmpty=update.content.length === 0 && previous !== undefined;
    if (results.length) contentResults=results;
    if (omitted) row.toolDetail=[row.toolDetail,"ACP tool detail was omitted because the bounded diff or content limit was reached."].filter(Boolean).join("\n");
    if (images.length) row.attachments=images;
    if (diffs.length) row.fileDiffs=diffs;
    else if (explicitEmpty) row.fileDiffs=[];
  }
  const isCommand=row.toolKind === "command";
  const hasRawOutput=update.rawOutput !== undefined && update.rawOutput !== null;
  let rawExit:ExitCandidate=ABSENT_EXIT;
  if (isCommand) {
    let commandOutput:string|undefined;
    if (hasRawOutput && update.rawOutput !== "") {
      if (typeof update.rawOutput === "string") {
        commandOutput=update.rawOutput;
      } else if (Array.isArray(update.rawOutput)) {
        commandOutput=extractInlineContentBlocks(update.rawOutput);
      } else if (typeof update.rawOutput === "object") {
        const rawObj=update.rawOutput as Record<string,JsonValue>;
        commandOutput=extractCommandOutput(rawObj);
        rawExit=readExitCandidate(rawObj,true);
      }
    }
    const contentText=contentResults?.filter(Boolean).join("\n");
    if (contentText) row.toolResult=boundedOutput(contentText,TOOL_OUTPUT_BUDGET);
    else if (commandOutput) row.toolResult=boundedOutput(commandOutput,TOOL_OUTPUT_BUDGET);
    else if (!hasRawOutput && explicitEmpty) row.toolResult="";
  } else {
    if (hasRawOutput && update.rawOutput !== "")
      row.toolResult=typeof update.rawOutput === "string" ? update.rawOutput : canonicalJson(update.rawOutput);
    if (contentResults?.length) row.toolResult=contentResults.join("\n");
    else if (!hasRawOutput && explicitEmpty) row.toolResult="";
  }
  const isFinalCommandStatus=row.toolStatus === "completed" || row.toolStatus === "failed";
  if (!isCommand || !isFinalCommandStatus) {
    delete row.toolExitCode;
  } else {
    const exitCandidate=mergeExitCandidates(terminalExit,rawExit);
    if (exitCandidate.state === "valid") row.toolExitCode=exitCandidate.value;
  }
  if (locations !== undefined) {
    if (locations.length) (row as Record<string,unknown>).toolLocations=locations;
    else if (previous && (previous as Record<string,unknown>).toolLocations !== undefined) (row as Record<string,unknown>).toolLocations=[];
  }
  return row;
}

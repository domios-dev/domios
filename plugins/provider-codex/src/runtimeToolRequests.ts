import type { JsonValue, PendingPrompt, PromptAnswer, RuntimeFailure } from "@codeterm/plugin-sdk";
import { elicitationContent, elicitationFields, safeLink } from "../../provider-shared/elicitationForm";
import { oneLine, plainValue, readable } from "./plainText";
import { list, object } from "./runtimeProtocol";

export const TOOL_REQUEST = "mcpServer/elicitation/request";

interface ToolRequest {prompt: PendingPrompt; elicitation?: JsonValue}
const REMEMBER: Record<string,string> = {acceptForSession:"session",acceptAlways:"always"};
const SHOWN_VALUES = 8;

function fail(message: string): never {
  throw {code:"provider_refused",message} satisfies RuntimeFailure;
}

/** What a tool is about to be called with, by the names Codex chose for people when it sent them. */
function toolValues(meta: Record<string,unknown>): string[] {
  const named = list(meta.tool_params_display).map(object).filter(entry => oneLine(entry.name));
  const values = named.length ? named.map(entry => `${oneLine(entry.display_name) || oneLine(entry.name)}: ${plainValue(entry.value)}`)
    : Object.entries(object(meta.tool_params)).map(([name,value]) => `${name}: ${plainValue(value)}`);
  return values.length > SHOWN_VALUES ? [...values.slice(0,SHOWN_VALUES),`Note: ${values.length - SHOWN_VALUES} more values are not shown.`] : values;
}

function approval(message: string, meta: Record<string,unknown>): ToolRequest {
  const remember = typeof meta.persist === "string" ? [meta.persist] : list(meta.persist);
  return {prompt:{question:[message,...toolValues(meta)].join("\n"),options:[
    {label:"Allow once",value:"accept"},
    ...(remember.includes("session") ? [{label:"Allow for this session",value:"acceptForSession"}] : []),
    ...(remember.includes("always") ? [{label:"Always allow",value:"acceptAlways"}] : []),
    {label:"Decline",value:"decline"},
    {label:"Cancel",value:"cancel"},
  ]}};
}

function refusalOnly(message: string, why: string): ToolRequest {
  return {prompt:{question:`${message}\nNote: ${why} Decline to let Codex go on without it.`,options:[{label:"Decline",value:"decline"},{label:"Cancel",value:"cancel"}]}};
}

export function toolRequest(params: unknown): ToolRequest {
  const data = object(params);
  const server = oneLine(data.serverName,80);
  const said = readable(data.message) || readable(data.description) || readable(data.title);
  const message = server && !said.toLowerCase().includes(server.toLowerCase()) ? `${server}: ${said || "a tool needs your answer"}` : said || "A tool needs your answer";
  if (data.mode === "url") {
    const link = safeLink(data.url);
    if (!link) return refusalOnly(message,"This link is missing or not safe to open from here.");
    const elicitation = {mode:"url",message,...link};
    return {prompt:{question:`${message}\n${link.url}`,options:[{label:"Open link",value:"accept"},{label:"Decline",value:"decline"},{label:"Cancel",value:"cancel"}]},elicitation};
  }
  const fields = ["form","openai/form","openaiForm"].includes(String(data.mode)) ? elicitationFields(data.requestedSchema) : undefined;
  if (!fields) return refusalOnly(message,data.mode === "openai/userVerification"
    ? "This identity check can only be done in the Codex app." : "Domios cannot show this form.");
  if (!fields.length) return approval(message,object(data._meta));
  const elicitation = {mode:"form",message,fields:fields as unknown as JsonValue,required:fields.filter(field => field.required).map(field => field.name)};
  return {prompt:{question:message,options:[]},elicitation};
}

export function toolRequestAnswer(params: unknown, answer: PromptAnswer): JsonValue {
  if (answer.kind === "cancel") return {action:"cancel"};
  const {prompt} = toolRequest(params);
  if (answer.kind === "choice") {
    const value = answer.values[0];
    if (answer.values.length !== 1 || !prompt.options.some(option => option.value === value)) fail("Choose one of the offered answers.");
    if (value === "decline" || value === "cancel") return {action:value};
    const persist = REMEMBER[value];
    return {action:"accept",content:object(params).mode === "url" ? null : {},...(persist ? {_meta:{persist}} : {})};
  }
  if (prompt.options.length) fail("Choose one of the offered answers.");
  let given: Record<string,unknown>;
  try { given = object(JSON.parse(answer.text)); } catch { return fail("The form could not be read. Fill it in again."); }
  if (given.action === "decline" || given.action === "cancel") return {action:given.action};
  if (given.action !== "accept") fail("The form could not be read. Fill it in again.");
  const checked = elicitationContent(elicitationFields(object(params).requestedSchema) ?? [],given.content);
  return "problem" in checked ? fail(checked.problem) : {action:"accept",content:checked.content};
}

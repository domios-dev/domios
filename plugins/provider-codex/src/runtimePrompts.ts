import { canonicalJson } from "./canonicalJson";
import type { PendingPrompt, PromptAnswer, RpcId, JsonValue, RuntimeFailure } from "@codeterm/plugin-sdk";
import { object, list, text } from "./runtimeProtocol";
import { json } from "./runtimeMessages";
import { nativeOption } from "./runtimeQuestions";

function fail(message: string): never {
  throw {code:"provider_refused",message} satisfies RuntimeFailure;
}
function decisionOptions(data:Record<string,unknown>): {label:string;value:string}[] {
  const decisions=list(data.availableDecisions);
  const supported=decisions.length ? [...decisions] : ["accept","acceptForSession","decline","cancel"];
  if (!supported.includes("decline")) supported.push("decline");
  const labels:Record<string,string>={accept:"Approve",acceptForSession:"Approve for session",decline:"Decline",cancel:"Cancel"};
  return supported.map(value=>({label:typeof value === "string" ? labels[value] ?? value : "Approve with the proposed rule",value:typeof value === "string" ? value : canonicalJson(value)}));
}
interface AskedQuestion { id:string; header:string; question:string; secret:boolean; listOnly:boolean; options:{label:string;value:string;description:string}[] }
function askedQuestions(params:unknown): AskedQuestion[] {
  return list(object(params).questions).map(object).map((q,index)=>{
    const question=text(q.question) ?? text(q.header) ?? "Choose an answer";
    const options=list(q.options).flatMap(o=>{const parsed=nativeOption(o);return parsed ? [{...parsed,description:text(object(o).description) ?? ""}] : [];});
    return {id:text(q.id) ?? "",header:text(q.header) ?? `Question ${index+1}`,question,options,
      secret:q.isSecret === true,listOnly:q.isOther === false && options.length > 0};
  });
}
/** The questions as the host draws them, with every option label and its explanation. */
export function runtimeElicitation(method:string, params:unknown): JsonValue|undefined {
  const questions=method === "item/tool/requestUserInput" ? askedQuestions(params) : [];
  if (!questions.length) return undefined;
  return json({mode:"questions",message:questions.map(q=>q.question).join("\n"),
    questions:questions.map(q=>({id:q.id,header:q.header,question:q.question,multiSelect:false,
      ...(q.secret ? {secret:true} : {}),...(q.listOnly ? {allowCustom:false} : {}),
      options:q.options.map(option=>({label:option.label,description:option.description}))}))});
}
function questionReply(params:unknown, answer:PromptAnswer): JsonValue {
  // Nobody could answer: no answers lets the agent decide on its own and keeps its turn.
  if (answer.kind === "cancel") return json({answers:{}});
  if (answer.kind !== "text") fail("Questions need an answer");
  let parsed:Record<string,unknown>;
  try { parsed=object(JSON.parse(answer.text)); } catch { fail("Question answer must be valid JSON"); }
  if (parsed.action !== "answer") fail("Questions cannot be cancelled without an answer");
  const given=object(parsed.answers);
  const questions=askedQuestions(params);
  if (Object.keys(given).some(id=>!questions.some(q=>q.id === id))) fail("Unknown question id");
  const answers:Record<string,unknown>={};
  for (const q of questions) {
    if (!q.id) fail("Missing question id");
    const value=text(given[q.id]);
    if (!value?.trim()) fail("Each question requires one answer");
    const chosen=q.options.find(option=>option.label === value);
    if (!chosen && q.listOnly) fail("This question takes only its listed answers");
    answers[q.id]={answers:[chosen?.value ?? value]};
  }
  return json({answers});
}
export function runtimePrompt(method: string, params: unknown, _id: RpcId): PendingPrompt | undefined {
  const data = object(params);
  if (method === "item/tool/requestUserInput") {
    const questions = askedQuestions(params);
    return questions.length ? {question:questions.map(q=>q.question).join("\n"),options:[]} : undefined;
  }
  switch (method) {
    case "item/commandExecution/requestApproval": case "item/fileChange/requestApproval":
      return {question:String(data.command ?? data.reason ?? "Approve this operation?"),options:decisionOptions(data)};
    case "item/permissions/requestApproval":
      return {question:`Grant permissions: ${canonicalJson(data.permissions)}`,options:[{label:"Grant for turn",value:"turn"},{label:"Grant for session",value:"session"},{label:"Deny",value:"deny"}]};
    case "mcpServer/elicitation/request":
      if (data.mode !== "form" || list(object(data.requestedSchema).required).length)
        return {question:String(data.message ?? "Unsupported tool request"),options:[{label:"Decline",value:"decline"},{label:"Cancel",value:"cancel"}]};
      return {question:String(data.message ?? "Respond to the tool request"),options:[{label:"Accept",value:"accept"},{label:"Decline",value:"decline"},{label:"Cancel",value:"cancel"}]};
    default: return undefined;
  }
}
export function runtimeAnswer(method: string, params: unknown, id: RpcId, answer: PromptAnswer): JsonValue {
  const data = object(params);
  const values = answer.kind === "choice" ? answer.values : [];
  const prompt = runtimePrompt(method,params,id);
  if (!prompt) fail("Unsupported server request");
  if (method === "item/tool/requestUserInput") return questionReply(params,answer);
  if (values.some(value => !prompt.options.some(o => o.value === value))) fail("Invalid native option value");
  if (answer.kind === "text" || (answer.kind === "choice" && values.length !== 1)) fail("Approval requires one declared option");
  const value = answer.kind === "cancel" ? "cancel" : values[0];
  switch (method) {
    case "item/commandExecution/requestApproval": case "item/fileChange/requestApproval":
      return {decision:value.startsWith("{") ? JSON.parse(value) : value};
    case "item/permissions/requestApproval":
      return json({permissions:value === "turn" || value === "session" ? data.permissions ?? {} : {},scope:value === "session" ? "session" : "turn"});
    case "mcpServer/elicitation/request":
      return json({action:value,...(value === "accept" ? {content:{}} : {})});
    default: return fail("Unsupported server request");
  }
}

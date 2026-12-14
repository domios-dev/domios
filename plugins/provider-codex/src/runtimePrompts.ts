import { approvalAnswer, approvalPrompt, type EditedFiles } from "./runtimeApprovals";
import { TOOL_REQUEST, toolRequest, toolRequestAnswer } from "./runtimeToolRequests";
import type { PendingPrompt, PromptAnswer, RpcId, JsonValue, RuntimeFailure } from "@codeterm/plugin-sdk";
import { object, list, text } from "./runtimeProtocol";
import { json } from "./runtimeMessages";
import { nativeOption } from "./runtimeQuestions";

function fail(message: string): never {
  throw {code:"provider_refused",message} satisfies RuntimeFailure;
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
/** A tool's form or link, or the questions as the host draws them, with every option label and its explanation. */
export function runtimeElicitation(method:string, params:unknown): JsonValue|undefined {
  if (method === TOOL_REQUEST) return toolRequest(params).elicitation;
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
export function runtimePrompt(method: string, params: unknown, _id: RpcId, edited?: EditedFiles): PendingPrompt | undefined {
  if (method === "item/tool/requestUserInput") {
    const questions = askedQuestions(params);
    return questions.length ? {question:questions.map(q=>q.question).join("\n"),options:[]} : undefined;
  }
  return method === TOOL_REQUEST ? toolRequest(params).prompt : approvalPrompt(method,params,edited);
}
export function runtimeAnswer(method: string, params: unknown, id: RpcId, answer: PromptAnswer): JsonValue {
  const values = answer.kind === "choice" ? answer.values : [];
  const prompt = runtimePrompt(method,params,id);
  if (!prompt) fail("Unsupported server request");
  if (method === TOOL_REQUEST) return toolRequestAnswer(params,answer);
  if (method === "item/tool/requestUserInput") return questionReply(params,answer);
  if (values.some(value => !prompt.options.some(o => o.value === value))) fail("Invalid native option value");
  if (answer.kind === "text" || (answer.kind === "choice" && values.length !== 1)) fail("Approval requires one declared option");
  const value = answer.kind === "cancel" ? "cancel" : values[0];
  return approvalAnswer(method,params,value);
}

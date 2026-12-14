import { approvalAnswer, approvalPrompt, type EditedFiles } from "./runtimeApprovals";
import { TOOL_REQUEST, toolRequest, toolRequestAnswer } from "./runtimeToolRequests";
import type { PendingPrompt, PromptAnswer, RpcId, JsonValue, RuntimeFailure } from "@codeterm/plugin-sdk";
import { object, list, text } from "./runtimeProtocol";
import { json } from "./runtimeMessages";
import { nativeOption } from "./runtimeQuestions";

function fail(message: string): never {
  throw {code:"provider_refused",message} satisfies RuntimeFailure;
}
export function runtimePrompt(method: string, params: unknown, _id: RpcId, edited?: EditedFiles): PendingPrompt | undefined {
  const data = object(params);
  if (method === "item/tool/requestUserInput") {
    const questions = list(data.questions).map(object);
    if (!questions.length) return undefined;
    return {
      question:questions.map(q => String(q.question ?? "")).join("\n"),
      options:questions.flatMap(q => list(q.options).flatMap(o=>{const parsed=nativeOption(o);return parsed ? [parsed] : [];})),
      sections:questions.map(q => ({label:String(q.header ?? q.question ?? "")})),
      multi_select:questions.length > 1,
    };
  }
  return method === TOOL_REQUEST ? toolRequest(params).prompt : approvalPrompt(method,params,edited);
}
export function runtimeAnswer(method: string, params: unknown, id: RpcId, answer: PromptAnswer): JsonValue {
  const data = object(params);
  const values = answer.kind === "choice" ? answer.values : [];
  const prompt = runtimePrompt(method,params,id);
  if (!prompt) fail("Unsupported server request");
  if (method === TOOL_REQUEST) return toolRequestAnswer(params,answer);
  if (values.some(value => !prompt.options.some(o => o.value === value))) fail("Invalid native option value");
  if (method === "item/tool/requestUserInput") {
    const questions = list(data.questions).map(object);
    const answers: Record<string, unknown> = {};
    if (answer.kind === "cancel") fail("Questions cannot be cancelled without an answer");
    for (const q of questions) {
      const key = text(q.id);
      if (!key) fail("Missing question id");
      const selected = list(q.options).flatMap(o=>{const parsed=nativeOption(o);return parsed && values.includes(parsed.value) ? [parsed.value] : [];});
      const value = answer.kind === "text" && questions.length === 1 ? answer.text : selected.length === 1 ? selected[0] : undefined;
      if (!value?.trim()) fail("Each question requires one answer");
      answers[key] = {answers:[value]};
    }
    return json({answers});
  }
  if (answer.kind === "text" || (answer.kind === "choice" && values.length !== 1)) fail("Approval requires one declared option");
  const value = answer.kind === "cancel" ? "cancel" : values[0];
  return approvalAnswer(method,params,value);
}

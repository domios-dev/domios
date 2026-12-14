import type { ModelInfo } from "@codeterm/plugin-sdk";
import { effortWords } from "./effortWords";
import { isNonChatModel } from "./models";
import { list, object, text } from "./runtimeProtocol";

function read(raw: unknown): (ModelInfo & {hidden:boolean})[] {
  const model = object(raw);
  const id = (text(model.model) ?? text(model.id))?.trim();
  if (!id || isNonChatModel(id)) return [];
  const efforts = list(model.supportedReasoningEfforts).map(object).flatMap(option => {
    const effort = text(option.reasoningEffort);
    const description = text(option.description);
    return effort ? [{id:effort,displayName:effortWords(effort),...(description ? {description} : {})}] : [];
  });
  const description = text(model.description)?.trim();
  const defaultEffort = text(model.defaultReasoningEffort);
  return [{id,displayName:text(model.displayName)?.trim() || id,...(description ? {description} : {}),
    ...(efforts.length ? {reasoningEfforts:efforts} : {}),...(defaultEffort ? {defaultReasoningEffort:defaultEffort} : {}),
    ...(model.isDefault === true ? {badge:"Recommended"} : {}),hidden:model.hidden === true}];
}

/** The picker's models from Codex's own `model/list` answer, in the order Codex gives them. */
export function liveModels(models: unknown): ModelInfo[] {
  const seen = new Set<string>();
  return list(models).flatMap(read).flatMap(({hidden,...model}) => {
    if (hidden || seen.has(model.id)) return [];
    seen.add(model.id);
    return [model];
  });
}

/** Name and efforts of a chosen model Codex no longer offers, so that choice still reads well. */
export function retiredModel(models: unknown, chosen: string | undefined): ModelInfo | undefined {
  const found = chosen ? list(models).flatMap(read).filter(model => model.id === chosen) : [];
  if (!found.length || found.some(model => !model.hidden)) return undefined;
  const {hidden:_,...model} = found[0];
  return model;
}

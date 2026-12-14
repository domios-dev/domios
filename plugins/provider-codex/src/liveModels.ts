import type { ModelInfo } from "@codeterm/plugin-sdk";
import { effortWords } from "./effortWords";
import { isNonChatModel } from "./models";
import { list, object, text } from "./runtimeProtocol";

/** The picker's models from Codex's own `model/list` answer, in the order Codex gives them. */
export function liveModels(models: unknown): ModelInfo[] {
  const seen = new Set<string>();
  const offered: ModelInfo[] = [];
  for (const raw of list(models)) {
    const model = object(raw);
    const id = (text(model.model) ?? text(model.id))?.trim();
    if (!id || seen.has(id) || model.hidden === true || isNonChatModel(id)) continue;
    seen.add(id);
    const efforts = list(model.supportedReasoningEfforts).map(object).flatMap(option => {
      const effort = text(option.reasoningEffort);
      const description = text(option.description);
      return effort ? [{id:effort,displayName:effortWords(effort),...(description ? {description} : {})}] : [];
    });
    const description = text(model.description)?.trim();
    const defaultEffort = text(model.defaultReasoningEffort);
    offered.push({id,displayName:text(model.displayName)?.trim() || id,...(description ? {description} : {}),
      ...(efforts.length ? {reasoningEfforts:efforts} : {}),...(defaultEffort ? {defaultReasoningEffort:defaultEffort} : {}),
      ...(model.isDefault === true ? {badge:"Recommended"} : {})});
  }
  return offered;
}

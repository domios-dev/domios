import type { ChoiceBlockState } from "@codeterm/chat-ui";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { readChatRowUiValue, writeChatRowUiValue } from "../../../packages/chat-ui/src/chatRowUiState";
import { choiceReplyStatesByMessage, hasUnansweredFirstRunChoice } from "../../lib/chatBlocks/choiceBlockHost";
import { chatDeliveryPresentation } from "./ChatDeliveryState";
import { deliveryError, deliverySendForRow, deliveryState, type DeliverySend } from "./chatDeliveryModel";
import { t } from "../../i18n";

const bindingKey = (tabId: string, sendId: string) => JSON.stringify(["choice-reply", tabId, sendId]);
const questionKeys = new WeakMap<NormalizedChatMessage, string>();
const owners = new WeakMap<readonly DeliverySend[], WeakMap<NormalizedChatMessage, DeliverySend | undefined>>();
function questionKey(message: NormalizedChatMessage) {
  let key = questionKeys.get(message);
  if (!key) { key = JSON.stringify([message.sourceSessionId ?? "", message.sourceMessageId ?? message.id, message.contextEpoch ?? 0]); questionKeys.set(message, key); }
  return key;
}
function sendOwner(sends: readonly DeliverySend[], message: NormalizedChatMessage) {
  let cache = owners.get(sends);
  if (!cache) { cache = new WeakMap(); owners.set(sends, cache); }
  if (!cache.has(message)) cache.set(message, deliverySendForRow(sends, message));
  return cache.get(message);
}
const failureKey = (tabId: string, question: NormalizedChatMessage) => JSON.stringify(["choice-failure", tabId, questionKey(question), question.id]);

export function bindChoiceReply(tabId: string, sendId: string, question: NormalizedChatMessage, label: string) {
  writeChatRowUiValue(bindingKey(tabId, sendId), JSON.stringify([questionKey(question), question.id, label]));
}

export function rememberChoicePreparationFailure(tabId: string, question: NormalizedChatMessage, quoteFailed: boolean) {
  writeChatRowUiValue(failureKey(tabId, question), quoteFailed ? "choice_quote_failed_before_send" : "choice_preparation_failed_before_send");
}

function previousFailureLabel(error: string) {
  if (error === "choice_quote_failed_before_send" || error === "choice_preparation_failed_before_send") {
    return t("Not sent — {detail}", { detail: error === "choice_quote_failed_before_send" ? t("Could not save the quote. Please try again.") : t("Could not send this answer. Please try again.") });
  }
  return chatDeliveryPresentation({ state: "failed", error })?.marker.label;
}

function readBinding(tabId: string, sendId: string): readonly [string, string, string] | undefined {
  const value = readChatRowUiValue<string>(bindingKey(tabId, sendId));
  if (typeof value !== "string") return;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(part => typeof part === "string")) return parsed as [string, string, string];
  } catch { /* Invalid row state carries no reply authority. */ }
}

function stateForSend(send: DeliverySend, reply: string): ChoiceBlockState {
  const state = deliveryState(send);
  if (state === "delivered") return { reply, delivery: "delivered" };
  const notice = chatDeliveryPresentation({ state, error: deliveryError(send), pendingReason: send.status?.pending_reason })?.marker.label ?? t("Awaiting confirmation");
  return state === "failed" ? { reply: null, delivery: "failed", error: notice }
    : { reply, delivery: state === "uncertain" ? "uncertain" : "pending", notice };
}

export function rememberChoiceFailures(failures: ReadonlyMap<string, string | null>) {
  for (const [key, value] of failures) if (readChatRowUiValue(key) !== value) writeChatRowUiValue(key, value);
}

export function projectChoiceDelivery(tabId: string, messages: readonly NormalizedChatMessage[], sends: readonly DeliverySend[], ready = true) {
  const questions = new Map<string, string | null>();
  const exact = new Map(messages.map(message => [message.id, message]));
  for (const message of messages) {
    const key = questionKey(message);
    questions.set(key, questions.has(key) ? null : message.id);
  }
  const bindings = new Map(sends.flatMap(send => {
    const binding = readBinding(tabId, send.id);
    const same = binding && exact.get(binding[1]);
    const target = binding ? same && questionKey(same) === binding[0] ? same.id : questions.get(binding[0]) ?? null : null;
    return binding ? [[send.id, { target, label: binding[2] }] as const] : [];
  }));
  const owner = (message: NormalizedChatMessage) => sendOwner(sends, message);
  const states = choiceReplyStatesByMessage(messages, (message, reply) => {
    const send = owner(message as NormalizedChatMessage);
    if (!send) return { state: { reply, delivery: "delivered" } };
    const binding = bindings.get(send.id);
    return { state: stateForSend(send, binding?.label ?? reply), ...(binding ? { target: binding.target } : {}) };
  });
  const priority = (state: ChoiceBlockState) => state.delivery === "delivered" ? 4 : state.delivery === "uncertain" ? 3 : state.delivery === "pending" ? 2 : state.delivery === "failed" ? 1 : 0;
  const rememberedFailures = new Map<string, string | null>();
  for (const send of sends) {
    const binding = bindings.get(send.id);
    if (!binding?.target) continue;
    const next = stateForSend(send, binding.label);
    const prior = states.get(binding.target);
    if (!prior || priority(next) >= priority(prior)) states.set(binding.target, next);
  }
  for (const send of sends) {
    const binding = bindings.get(send.id);
    const question = binding?.target && exact.get(binding.target);
    if (!question) continue;
    const state = states.get(question.id);
    if (state?.delivery === "failed") rememberedFailures.set(failureKey(tabId, question), deliveryError(send) ?? "");
    else if (state?.reply) rememberedFailures.set(failureKey(tabId, question), null);
  }
  for (const [id, state] of states) {
    const question = exact.get(id);
    if (state.delivery !== "open" || !question) continue;
    const previousFailure = readChatRowUiValue<string>(failureKey(tabId, question));
    // This text only annotates an already-open question; it never grants retry or classifies a send.
    if (typeof previousFailure === "string") states.set(id, { ...state, error: previousFailureLabel(previousFailure) });
  }
  if (!ready) for (const [id, state] of states) {
    if (!state.reply) states.set(id, { reply: null, delivery: "pending", notice: t("Awaiting confirmation") });
  }
  const replies = new Map([...states].flatMap(([id, state]) => state.reply === null ? [] : [[id, state.reply] as const]));
  const eligible = messages.filter(message => {
    if (message.type !== "user" || message.inboundKind) return true;
    const send = owner(message);
    return !send || deliveryState(send) !== "failed";
  });
  return { states, rememberedFailures, awaitingFirstRunChoice: ready && hasUnansweredFirstRunChoice(eligible, replies) };
}

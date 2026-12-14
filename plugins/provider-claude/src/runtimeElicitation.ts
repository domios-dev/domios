import type { AgentEvent, JsonValue, PendingPrompt, PromptAnswer, RpcId, RuntimeFailure } from "@codeterm/plugin-sdk";
import { elicitationContent, elicitationFields, safeLink } from "../../provider-shared/elicitationForm";

type Json = Record<string, unknown>;
interface ServerRequest { prompt: PendingPrompt; elicitation?: JsonValue }

const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

function fail(message: string): never {
  throw { code: "provider_refused", message } satisfies RuntimeFailure;
}

function shown(value: unknown, limit = 2000): string {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}… (${clean.length - limit} more characters)` : clean;
}

const CHOICES = {
  decline: { label: "Decline", value: "decline" },
  cancel: { label: "Cancel", value: "cancel" },
};

/** What an MCP server asks for: a form, a link, a plain yes or no, or a truthful refusal when it cannot be shown. */
function serverRequest(params: Json): ServerRequest {
  const server = shown(params.serverName, 80);
  const said = [...new Set([shown(params.title), shown(params.message), shown(params.description)])].filter(Boolean).join("\n");
  const message = server && !said.toLowerCase().includes(server.toLowerCase())
    ? `${server}: ${said || "this MCP server needs your answer"}`
    : said || "An MCP server needs your answer";
  const refusalOnly = (why: string): ServerRequest => ({
    prompt: { question: `${message}\nNote: ${why} Decline to let Claude go on without it.`, options: [CHOICES.decline, CHOICES.cancel] },
  });

  if (params.mode === "url") {
    const link = safeLink(params.url);
    if (!link) return refusalOnly("This link is missing or not safe to open from here.");
    return {
      prompt: { question: `${message}\n${link.url}`, options: [{ label: "Open link", value: "accept" }, CHOICES.decline, CHOICES.cancel] },
      elicitation: { mode: "url", message, ...link },
    };
  }
  const fields = elicitationFields(params.requestedSchema);
  if (!fields) return refusalOnly("Domios cannot show this form.");
  if (!fields.length) {
    return { prompt: { question: message, options: [{ label: "Accept", value: "accept" }, CHOICES.decline, CHOICES.cancel] } };
  }
  return {
    prompt: { question: message, options: [] },
    elicitation: {
      mode: "form", message, fields: fields as unknown as JsonValue,
      required: fields.filter((field) => field.required).map((field) => field.name),
    },
  };
}

export function buildElicitationPromptEvent(threadId: string, requestId: RpcId, params: Json, turnId?: string): AgentEvent[] {
  return [
    { kind: "prompt", threadId, requestId, ...serverRequest(params) },
    { kind: "turnState", threadId, ...(turnId ? { turnId } : {}), state: "needs_input", detail: "awaitingInput" },
  ];
}

export function elicitationReply(params: Json, answer: PromptAnswer): JsonValue {
  if (answer.kind === "cancel") return { action: "cancel" };
  const { prompt } = serverRequest(params);
  if (answer.kind === "choice") {
    const value = answer.values[0];
    if (answer.values.length !== 1 || !prompt.options.some((option) => option.value === value)) fail("Choose one of the offered answers.");
    if (value !== "accept") return { action: value };
    return params.mode === "url" ? { action: "accept" } : { action: "accept", content: {} };
  }
  if (prompt.options.length) fail("Choose one of the offered answers.");
  let given: Json;
  try {
    given = record(JSON.parse(answer.text));
  } catch {
    return fail("The form could not be read. Fill it in again.");
  }
  if (given.action === "decline" || given.action === "cancel") return { action: given.action };
  if (given.action !== "accept") fail("The form could not be read. Fill it in again.");
  const checked = elicitationContent(elicitationFields(params.requestedSchema) ?? [], given.content);
  return "problem" in checked ? fail(checked.problem) : { action: "accept", content: checked.content };
}

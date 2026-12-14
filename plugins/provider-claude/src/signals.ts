import {classifyAccessError, observationExtras} from "../../provider-shared/accessError";
import type {ProviderAuthStatus, ProviderSessionObservations, AccountIdentity} from "@codeterm/plugin-sdk";

import {retryError} from "./retry";

export function authStatusProbe() {
  return {args:["auth", "status"], timeoutMs:15000};
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Clouds whose sign-in lives outside this agent, so the CLI reports no account of its own. */
const EXTERNAL_PROVIDERS: Record<string, string> = {
  bedrock: "Amazon Bedrock", vertex: "Google Vertex AI", foundry: "Microsoft Foundry", gateway: "Gateway",
  anthropicAws: "Anthropic on AWS", anthropicGoogleCloud: "Anthropic on Google Cloud", mantle: "Mantle",
};

function externalProvider(record: Record<string, unknown> | null): string | undefined {
  return typeof record?.apiProvider === "string" ? EXTERNAL_PROVIDERS[record.apiProvider] : undefined;
}

export function accountIdentity(value: unknown): AccountIdentity | null {
  const record = object(value);
  if (record?.loggedIn !== true) return null;
  const email = record.email;
  if (typeof email === "string" && email.includes("@") && email.length <= 320 && /^[\u0021-\u007e]+$/u.test(email)) return {subject:email,label:email};
  const external = externalProvider(record);
  return external ? {subject:String(record.apiProvider),label:external} : null;
}

const AUTH_METHODS: Record<string, string> = {api_key_helper:"api_key", oauth_token:"oauth"};

export function parseAuthStatus(value: unknown): ProviderAuthStatus | null {
  const record = object(value);
  if (!record || typeof record.loggedIn !== "boolean") return null;
  const result: Record<string, unknown> = {loggedIn:record.loggedIn};
  for (const key of ["authMethod", "subscriptionType", "configDirectory"]) {
    const field = record[key];
    if (field !== undefined && field !== null && (typeof field !== "string" || field.length > 4096)) return null;
    result[key] = field ?? null;
  }
  // Access through a cloud or gateway is paid for outside the subscription.
  if (record.loggedIn && externalProvider(record)) result.authMethod = "api";
  else if (typeof result.authMethod === "string") result.authMethod = AUTH_METHODS[result.authMethod] ?? result.authMethod;
  return result as unknown as ProviderAuthStatus;
}

/** A past-due subscription carries the same codes as a disabled organization; only the billing page tells them apart. */
export function billingRefusal(record: Record<string, unknown>): {action_url?: string} | null {
  const kind = classifyAccessError(record.error, record);
  if (kind !== "billing" && kind !== "authentication") return null;
  const content = object(record.message)?.content;
  const page = (Array.isArray(content) ? content : []).map(part => object(part))
    .map(part => part?.type === "text" && typeof part.text === "string" ? /https:\/\/[A-Za-z0-9.-]+\/settings\/billing/.exec(part.text)?.[0] : undefined)
    .find(url => url !== undefined);
  return page ? {action_url:page} : kind === "billing" ? {} : null;
}

export function parseSessionObservations(value: unknown): ProviderSessionObservations | null {
  const record = object(value);
  if (!record) return null;
  const modes = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];
  const permission_mode = (typeof record.permissionMode === "string" && modes.includes(record.permissionMode) ? record.permissionMode : null) as ProviderSessionObservations["permission_mode"];
  const retry = retryError(record);
  const isError = record.isApiErrorMessage === true || retry.retry_error?.retryableKind === "output_limit";
  const billing = isError ? billingRefusal(record) : null;
  const api_error = billing ? "billing" : isError ? classifyAccessError(record.error, record) : null;
  const clears_api_error = record.type === "assistant" && !isError && !!object(record.message);
  return isError || permission_mode || clears_api_error ? {api_error, permission_mode, clears_api_error, ...observationExtras(record.error, record), ...billing, ...retry, ...(clears_api_error && record.isSidechain !== true && ["end_turn", "stop_sequence"].includes(String(object(record.message)?.stop_reason)) ? {retry_succeeded:true} : {})} : null;
}

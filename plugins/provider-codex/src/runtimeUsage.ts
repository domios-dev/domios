import type {AgentEvent, RuntimeAccountCredits} from "@codeterm/plugin-sdk";
import {resetCredits} from "./resetCredits";
import {object,text} from "./runtimeProtocol";

const MAX_SIDE_WINDOWS = 6;

export function isSideLimit(raw:unknown): boolean {
  const id = object(raw).limitId;
  return !!id && id !== "codex";
}

function limitWindows(limits:Record<string,unknown>, name:(slot:string) => string) {
  return ["primary","secondary"].flatMap(slot => {
    const value = object(limits[slot]);
    if (typeof value.usedPercent !== "number" || !Number.isFinite(value.usedPercent)) return [];
    return [{window:name(slot),usedPercent:Math.max(0,Math.min(100,value.usedPercent)),
      ...(typeof value.resetsAt === "number" && value.resetsAt >= 0 ? {resetsAt:value.resetsAt * 1000} : {}),
      ...(typeof value.windowDurationMins === "number" && value.windowDurationMins > 0 ? {windowMinutes:value.windowDurationMins} : {})}];
  });
}

/** Limits Codex counts beside the main one, each under the name Codex gives it. */
function sideWindows(raw:unknown) {
  const limits = object(raw);
  const name = text(limits.limitName)?.trim().replace(/#/g,"").slice(0,80);
  return isSideLimit(limits) && name ? limitWindows(limits,slot => slot === "primary" ? `model:${name}#primary` : `model:${name}`) : [];
}

/** An unnamed side limit changes nothing: its id is not a name a person knows. */
export function sideLimitEvents(raw:unknown, main?:unknown): AgentEvent[] {
  const windows = sideWindows(raw);
  const accountCredits = parseAccountCredits(object(main).credits) ?? parseAccountCredits(object(raw).credits);
  return windows.length ? [{kind:"rateLimits",rateLimits:windows,...(accountCredits ? {accountCredits} : {})}] : [];
}

export function rateLimitEvents(raw:unknown, rawResets?:unknown, byLimitId?:unknown): AgentEvent[] {
  const limits = object(raw);
  if (isSideLimit(limits)) return [];
  const sides = Object.entries(object(byLimitId)).sort(([a],[b]) => a < b ? -1 : 1)
    .flatMap(([limitId,side]) => sideWindows({limitId,...object(side)})).slice(0,MAX_SIDE_WINDOWS);
  const windows = [...limitWindows(limits,slot => slot),...sides];
  const resets = resetCredits(rawResets);
  const accountCredits = parseAccountCredits(limits.credits);
  return windows.length || resets || accountCredits ? [{kind:"rateLimits",rateLimits:windows,...(resets ? {resets} : {}),...(accountCredits ? {accountCredits} : {})}] : [];
}

function parseAccountCredits(raw:unknown): RuntimeAccountCredits | undefined {
  const value = object(raw);
  if (typeof value.hasCredits !== "boolean" || typeof value.unlimited !== "boolean") return undefined;
  if (value.unlimited) return {kind:"unlimited"};
  return typeof value.balance === "string" && /^\d+(?:\.\d+)?$/.test(value.balance) ? {kind:"balance",balance:value.balance} : undefined;
}

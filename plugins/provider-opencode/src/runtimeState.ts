import type {RuntimeAuthentication, RuntimeContext, RuntimeSettings, RuntimeLoginState} from "@codeterm/plugin-sdk";
import {fail} from "./runtimeProtocol";

export interface PromptClaim {sendId:string;messageId:string;turnId:string;attachmentIndexes:number[];joinedTurnId?:string}
export interface ModelLimit {context:number;input?:number;output?:number}
const OPENCODE_COMPACTION_BUFFER = 20_000;
interface Binding {
  protocol?:"v1"|"v2";
  providers?:{id:string;integration:string}[];
  login?:{loginId:string;methodId:string;integration:string;attempt:string;created:number;expires:number;challenge:RuntimeLoginState;observed?:boolean};
  epoch:number; nonce:string; sessionId?:string; instructions:string; settings:RuntimeSettings;
  counter:number; sends:PromptClaim[];
  methods:RuntimeAuthentication["methods"];
  imageSupport?:{model?:string;image?:boolean};
  modelLimits?:Record<string,ModelLimit>;
}
const bindings = new Map<string,Binding>();
export function runtimeUsageAccounting(ctx:RuntimeContext):"runtime_turn"|"transcript"|"unreported" {
  const state=bindings.get(ctx.tabId);
  if (!ctx.threadId || state?.epoch !== ctx.epoch || state.nonce !== ctx.bindingNonce || state.sessionId !== ctx.threadId) return "unreported";
  return state.protocol === "v2" ? "runtime_turn" : state.protocol === "v1" ? "transcript" : "unreported";
}
export function effectiveContextLimit(limit:ModelLimit|undefined):{window:number;compactionThreshold?:number} {
  if (!limit || !Number.isSafeInteger(limit.context) || limit.context <= 0) return {window:0};
  const window=limit.context;
  if (typeof limit.input === "number" && Number.isSafeInteger(limit.input) && limit.input > 0) {
    return {window,compactionThreshold:Math.min(limit.input,window)};
  }
  const reserve=typeof limit.output === "number" && Number.isSafeInteger(limit.output) && limit.output > 0
    ? Math.min(limit.output,OPENCODE_COMPACTION_BUFFER)
    : OPENCODE_COMPACTION_BUFFER;
  return {window,compactionThreshold:window > reserve ? window - reserve : window};
}
export function modelContextLimit(ctx:RuntimeContext, model?:string):{window:number;compactionThreshold?:number} {
  const key=model ?? ctx.settings.model;
  return effectiveContextLimit(key ? binding(ctx).modelLimits?.[key] : undefined);
}
export function binding(ctx:RuntimeContext):Binding {
  const previous = bindings.get(ctx.tabId);
  if (previous?.epoch === ctx.epoch && previous.nonce === ctx.bindingNonce) return previous;
  if (!previous && bindings.size >= 64) fail("size_limit","OpenCode runtime binding capacity reached");
  const state:Binding = {epoch:ctx.epoch,nonce:ctx.bindingNonce,instructions:"",settings:ctx.settings,counter:0,sends:[],methods:[]};
  bindings.set(ctx.tabId,state);
  return state;
}
export function loaded(ctx:RuntimeContext, sessionId:string, instructions:string, settings:RuntimeSettings):void {
  const state = binding(ctx);
  if (instructions.length > 512 * 1024) fail("size_limit","OpenCode instructions exceed the runtime budget");
  state.sessionId = sessionId; state.instructions = instructions; state.settings = settings;
}
export function claimed(ctx:RuntimeContext, claim:PromptClaim):void {
  const state = binding(ctx);
  state.sends = state.sends.filter(send => ctx.claimedSends.some(current => current.sendId === send.sendId));
  if (state.sends.some(send => send.sendId === claim.sendId)) fail("provider_refused","OpenCode prompt handoff already planned; replay refused");
  if (state.sends.length >= 32) fail("size_limit","OpenCode unsettled prompt capacity reached");
  state.sends.push(claim);
}

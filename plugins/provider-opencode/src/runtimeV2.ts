import type {AgentEvent, Operation, OperationResult, RpcReply, RuntimeContext, RuntimePlan, RuntimeSettings, RuntimeStep} from "@codeterm/plugin-sdk";
import {attachmentUrl, done, fail, httpRefused, list, messageIdentity, modelParts, next, object, own, refused, request, text} from "./runtimeProtocol";
import {binding, claimed, loaded, modelContextLimit} from "./runtimeState";
import {v2AuthEvents, v2LoginPlan, v2LoginResponse, v2Providers} from "./runtimeV2Auth";
import {v2Answer} from "./runtimeV2Requests";
import {v2History} from "./runtimeV2Projection";
import {attachmentIndexes, capabilitiesPlan, imageOnlyRefusal, transmittedAttachments} from "./runtimeAttachments";

export function v2Model(settings:RuntimeSettings):Record<string,string>|undefined {
  const model=modelParts(settings.model);
  const variant=settings.effort && settings.effort !== "default" ? settings.effort : undefined;
  return model ? {providerID:model.providerID,id:model.modelID,...(variant ? {variant} : {})} : undefined;
}
function prompt(op:Extract<Operation,{kind:"submitTurn"}>, id:string, indexes:number[]):RuntimePlan {
  const plan=request("v2.session.prompt",{path:{sessionID:op.threadId},body:{id,text:op.input.text,files:indexes.map(index=>({uri:attachmentUrl(op.input.attachments[index])})),...(op.activeTurnId ? {delivery:"steer"} : {})}},{stage:"prompt",id});
  if (plan.action.kind === "request") plan.action.call.target={threadId:op.threadId,turnId:op.activeTurnId ?? id};
  return plan;
}
export function v2Plan(ctx:RuntimeContext, op:Operation):RuntimePlan {
  const state=binding(ctx);
  switch(op.kind) {
    case "initialize": return request("health",{});
    case "openThread": {
      if (ctx.threadId) fail("binding_mismatch","New OpenCode session requires an unbound runtime");
      return request("v2.session.create",{body:{location:{directory:ctx.cwd},permissions:[{action:"*",resource:"*",effect:"ask"}],...(v2Model(op.settings) ? {model:v2Model(op.settings)} : {})}});
    }
    case "resumeThread": return request("v2.session.get",{path:{sessionID:own(ctx,op.threadId)}});
    case "readHistory": {
      own(ctx,op.threadId);
      if (op.cursor && op.cursor.length > 4096) fail("invalid_schema","Invalid OpenCode history page");
      return request("v2.session.messages",{path:{sessionID:op.threadId},query:{limit:"40",...(op.cursor ? {cursor:op.cursor} : {order:op.order ?? "desc"})}});
    }
    case "submitTurn": {
      own(ctx,state.sessionId);
      if (op.activeTurnId && op.activeTurnId !== ctx.activeTurnId) fail("binding_mismatch","OpenCode steering requires the exact running turn");
      if (JSON.stringify(v2Model(op.settings)) !== JSON.stringify(v2Model(state.settings))) return {action:{kind:"refused",reason:"OpenCode model changes require restarting the same session"},state:null};
      const indexes=attachmentIndexes(ctx,op.settings.model,op.input.attachments);
      const refusal=imageOnlyRefusal(indexes,op.input.attachments,op.input.text);
      if (refusal) return refusal;
      const id=messageIdentity(op.sendId,Date.now(),++state.counter);
      claimed(ctx,{sendId:op.sendId,messageId:id,turnId:op.activeTurnId ?? id,attachmentIndexes:indexes,...(op.activeTurnId ? {joinedTurnId:op.activeTurnId} : {})});
      return prompt(op,id,indexes);
    }
    case "answer": return v2Answer(ctx,op);
    case "control":
      if (op.action === "getSession") {
        const sessionID=text(object(op.value).sessionId);
        if (!sessionID) fail("invalid_schema","OpenCode session lookup requires a sessionId");
        return request("v2.session.get",{path:{sessionID}},{stage:"getSession",sessionID});
      }
      if (op.action === "compact") return request("v2.session.compact",{path:{sessionID:own(ctx,op.threadId)},body:{}});
      if (op.action === "auth") return request("v2.provider.list",{query:{"location[directory]":ctx.cwd}},{stage:"authProviders"});
      if (op.action === "login") return v2LoginPlan(ctx,op);
      fail("unsupported",`OpenCode runtime control ${op.action} is unsupported`);
    default: fail("unsupported",`OpenCode runtime operation ${op.kind} is unsupported`);
  }
}
function directory(value:string):string {return value.replace(/\\/g,"/").replace(/\/$/,"");}
function historyContextEvent(ctx:RuntimeContext, threadId:string, messages:readonly unknown[], order:"asc"|"desc"):AgentEvent|undefined {
  const ordered=order === "desc" ? messages : [...messages].reverse();
  for (const raw of ordered) {
    const message=object(raw), tokens=object(message.tokens), cache=object(tokens.cache);
    const model=object(message.model);
    const qualified=text(model.providerID) && text(model.id) ? `${model.providerID}/${model.id}` : undefined;
    if (message.type === "compaction" && message.status === "completed") {
      const output=tokens.output;
      if (typeof output === "number" && Number.isSafeInteger(output) && output >= 0) {
        const limit=modelContextLimit(ctx,qualified);
        return {kind:"context",threadId,used_tokens:output,window_tokens:limit.window,...(limit.compactionThreshold !== undefined ? {compaction_threshold_tokens:limit.compactionThreshold} : {})};
      }
      return undefined;
    }
    if (message.type === "assistant") {
      const input=tokens.input, read=cache.read ?? 0, write=cache.write ?? 0;
      if ([input,read,write].every(value=>typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
        const limit=modelContextLimit(ctx,qualified);
        return {kind:"context",threadId,used_tokens:Number(input)+Number(read)+Number(write),window_tokens:limit.window,...(limit.compactionThreshold !== undefined ? {compaction_threshold_tokens:limit.compactionThreshold} : {})};
      }
    }
  }
  return undefined;
}
function finishHistory(op:Extract<Operation,{kind:"readHistory"}>, state:Record<string,unknown>, events:AgentEvent[]=[]):RuntimeStep {
  const cursor=text(state.cursor);
  const contextEvent=state.contextEvent as AgentEvent|undefined;
  return {kind:"complete",result:{kind:"historyPage",threadId:op.threadId,items:[],openItems:[],order:op.order ?? "desc",
    ...(cursor ? {nextCursor:cursor} : {})},events:[...(contextEvent ? [contextEvent] : []),...events]};
}
export function v2Response(ctx:RuntimeContext, op:Operation, state:Record<string,unknown>, reply:RpcReply):RuntimeStep {
  if (reply.kind === "error") {
    if (op.kind === "readHistory" && state.stage === "historyActive") return finishHistory(op,state);
    if (op.kind === "control" && op.action === "getSession" && reply.error.code === 404) return {kind:"complete",result:{kind:"sessionsListed",sessions:[]}};
    if (op.kind === "resumeThread" && reply.error.code === 404) return {kind:"refused",reason:{code:"thread_not_found",message:"The exact OpenCode session was not found"},beforeAcceptance:false};
    if (op.kind === "control" && op.action === "login") return done([{kind:"authLogin",login:{status:"failed",loginId:String(object(op.value).loginId),error:`Sign-in request was refused (${reply.error.code})`}}]);
    return httpRefused(reply.error);
  }
  const envelope=object(reply.value), body=envelope.body, value=object(body), data=object(value.data);
  switch(op.kind) {
    case "initialize":
      if (state.stage === "health") {
        if (!text(value.version) || !Number.isSafeInteger(value.pid) || !Array.isArray(value.urls) || !text(object(value.paths).tmp)) return refused("OpenCode did not confirm its v2 server capabilities");
        return next("v2.provider.list",{query:{"location[directory]":ctx.cwd}},{stage:"initializeProviders",version:value.version});
      }
      if (state.stage === "initializeProviders") {v2Providers(ctx,body);return next("v2.integration.list",{query:{"location[directory]":ctx.cwd}},{stage:"initializeIntegrations",version:state.version});}
      if (state.stage !== "initializeIntegrations") return refused("Unexpected OpenCode initialization response");
      return capabilitiesPlan(ctx,state.version,v2AuthEvents(ctx,body));
    case "openThread": case "resumeThread": {
      const setup=state.stage === "instructions" || state.stage === "model";
      const id=setup ? text(state.id) : text(data.id);
      if (!id || op.kind === "resumeThread" && id !== op.threadId) fail("binding_mismatch","OpenCode did not confirm the exact session");
      if (!setup) {
        const cwd=text(object(data.location).directory);
        if (!cwd || directory(cwd) !== directory(ctx.cwd)) fail("binding_mismatch","OpenCode session directory differs from the launch directory");
        const model=v2Model(op.settings);
        if (model && op.kind === "resumeThread") return next("v2.session.model",{path:{sessionID:id},body:{model}},{stage:"model",id});
      }
      if (state.stage !== "instructions") {
        if (setup && body !== null) return refused("OpenCode did not confirm the session model update");
        return next("v2.session.instructions",{path:{sessionID:id,key:"domios"},body:{value:op.instructions}},{stage:"instructions",id});
      }
      if (body !== null) return refused("OpenCode did not confirm the instruction entry");
      loaded(ctx,id,op.instructions,op.settings);
      return {kind:"complete",result:{kind:"threadLoaded",threadId:id,settings:op.settings}};
    }
    case "submitTurn": {
      const planned=binding(ctx).sends.find(send=>send.sendId === op.sendId && send.messageId === state.id);
      if (!planned) return refused("Prompt response has no exact runtime handoff");
      if (planned.joinedTurnId && data.delivery !== "steer") return refused("OpenCode did not acknowledge the native steer delivery mode");
      if (data.id !== planned.messageId || data.sessionID !== op.threadId || data.type !== "user" || object(data.payload).text !== op.input.text) return refused("OpenCode did not acknowledge the exact prompt inbox entry");
      const files=list(object(data.payload).files).map(object);
      const attachments=transmittedAttachments(planned,op.input.attachments);
      if (files.length !== attachments.length || files.some((file,index)=>file.uri !== attachmentUrl(attachments[index]))) return refused("OpenCode did not acknowledge the exact prompt files");
      return {kind:"complete",result:{kind:"turnAccepted",threadId:op.threadId,sendId:op.sendId,turnId:planned.turnId}};
    }
    case "readHistory": {
      own(ctx,op.threadId);
      if (state.stage === "historyActive") {
        const sessions=value.data;
        if (sessions === null || typeof sessions !== "object" || Array.isArray(sessions) ||
          Object.values(sessions).some(session=>object(session).type !== "running")) {
          return finishHistory(op,state);
        }
        const events:AgentEvent[]=[];
        if (!Object.prototype.hasOwnProperty.call(sessions,op.threadId)) {
          const detail=state.detail === "interrupted" ? "interrupted" : state.detail === "failed" ? "failed" : undefined;
          events.push({kind:"turnState",threadId:op.threadId,state:"idle",...(detail ? {detail} : {})});
        }
        return finishHistory(op,state,events);
      }
      if (!Array.isArray(value.data) || value.data.length > 40) return refused("Invalid bounded OpenCode history response");
      const cursor=text(object(value.cursor).next);
      if (cursor && (cursor.length > 4096 || cursor === op.cursor)) return refused("OpenCode history cursor did not advance");
      const order=op.order ?? "desc";
      const history:Extract<OperationResult,{kind:"historyPage"}>={kind:"historyPage",threadId:op.threadId,items:v2History(value.data,order),openItems:[],order};
      if (order === "desc" ? !op.cursor : !cursor) {
        const latest=object(order === "desc" ? value.data[0] : value.data[value.data.length-1]);
        const detail=latest.type === "assistant" && latest.finish === "error"
          ? (object(latest.error).type === "aborted" ? "interrupted" : "failed") : undefined;
        const contextEvent=historyContextEvent(ctx,op.threadId,value.data,order);
        return {kind:"continue",history,beforeAcceptance:false,
          plan:request("v2.session.active",{},{stage:"historyActive",...(detail ? {detail} : {}),...(cursor ? {cursor} : {}),...(contextEvent ? {contextEvent} : {})})};
      }
      return {kind:"complete",result:{...history,...(cursor ? {nextCursor:cursor} : {})}};
    }
    case "answer": return reply.value === null ? done() : refused("OpenCode did not acknowledge the prompt answer");
    case "control":
      if (op.action === "getSession") {
        const id=text(data.id), cwd=text(object(data.location).directory);
        if (!id || id !== text(state.sessionID) || !cwd) return {kind:"complete",result:{kind:"sessionsListed",sessions:[]}};
        const title=text(data.title), updated=object(data.time).updated;
        return {kind:"complete",result:{kind:"sessionsListed",sessions:[{sessionId:id,cwd,...(title ? {title} : {}),...(typeof updated === "number" ? {updatedAt:String(updated)} : {})}]}};
      }
      if (op.action === "compact") return data.type === "compaction" && data.sessionID === own(ctx,op.threadId) && text(data.id)
        ? done() : refused("OpenCode did not acknowledge the exact compaction request; do not replay");
      if (op.action === "auth") {
        if (state.stage === "authProviders") {v2Providers(ctx,body);return next("v2.integration.list",{query:{"location[directory]":ctx.cwd}},{stage:"authIntegrations"});}
        return done(v2AuthEvents(ctx,body));
      }
      if (op.action === "login") return v2LoginResponse(ctx,op,state,body);
      return refused("Unsupported OpenCode control response");
    default:return refused("Unsupported OpenCode runtime response");
  }
}

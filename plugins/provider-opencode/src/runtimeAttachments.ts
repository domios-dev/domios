import type {AgentEvent, ChatAttachment, RuntimeContext, RuntimePlan, RuntimeStep, RpcReply} from "@codeterm/plugin-sdk";
import {list, modelParts, next, object, text} from "./runtimeProtocol";
import {binding, type ModelLimit, type PromptClaim} from "./runtimeState";

const MAX_MODEL_LIMITS = 512;

function positiveInt(value:unknown):number|undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000 ? value : undefined;
}

function parseModelLimit(raw:unknown):ModelLimit|undefined {
  const limit=object(raw), context=positiveInt(limit.context);
  if (context === undefined) return undefined;
  const input=positiveInt(limit.input), output=positiveInt(limit.output);
  return {context,...(input !== undefined ? {input} : {}),...(output !== undefined ? {output} : {})};
}

export function capabilitiesPlan(ctx:RuntimeContext, version:unknown, events:AgentEvent[]):RuntimeStep {
  const protocol=binding(ctx).protocol!;
  delete binding(ctx).imageSupport;
  delete binding(ctx).modelLimits;
  const selected=modelParts(ctx.settings.model);
  const modelKey=selected?.modelID.replace(/~/g,"~0").replace(/\//g,"~1");
  return next(protocol === "v2" ? "v2.model.list" : "provider.list",
    protocol === "v2" ? {query:{"location[directory]":ctx.cwd},responseFields:{data:["id","providerID","/capabilities/input","limit"]}}
      : {responseFields:{all:["id",...(modelKey ? [`/models/${modelKey}/capabilities/input/image`,`/models/${modelKey}/limit`] : [])]}},
    {stage:"modelCapabilities",version,events});
}

export function capabilitiesResponse(ctx:RuntimeContext, state:Record<string,unknown>, reply:RpcReply):RuntimeStep {
  selectedImageSupport(ctx,reply.kind === "success" ? object(reply.value).body : undefined,binding(ctx).protocol!);
  return {kind:"complete",result:{kind:"initialized",binaryVersion:String(state.version),agentName:"OpenCode",midTurnInput:binding(ctx).protocol === "v2",sessionCapabilities:{compact:true}},
    events:state.events as AgentEvent[]};
}

export function selectedImageSupport(ctx:RuntimeContext, body:unknown, protocol:"v1"|"v2"):void {
  const state=binding(ctx), selected=modelParts(ctx.settings.model);
  state.imageSupport={model:ctx.settings.model};
  const limits:Record<string,ModelLimit>=Object.create(null);
  if (protocol === "v2") {
    const models=list(object(body).data);
    let count=0;
    if (selected) {
      for (const raw of models) {
        const model=object(raw);
        if (model.providerID !== selected.providerID || model.id !== selected.modelID) continue;
        const parsed=parseModelLimit(model.limit);
        if (parsed) {limits[`${selected.providerID}/${selected.modelID}`]=parsed;count=1;}
        break;
      }
    }
    for (const raw of models) {
      if (count >= MAX_MODEL_LIMITS) break;
      const model=object(raw), providerID=text(model.providerID), id=text(model.id);
      if (!providerID || !id) continue;
      const key=`${providerID}/${id}`;
      if (limits[key]) continue;
      const parsed=parseModelLimit(model.limit);
      if (parsed) {limits[key]=parsed;count++;}
    }
  } else if (selected) {
    for (const provider of list(object(body).all).map(object).filter(entry=>entry.id === selected.providerID)) {
      const parsed=parseModelLimit(object(object(provider.models)[selected.modelID]).limit);
      if (parsed) limits[`${selected.providerID}/${selected.modelID}`]=parsed;
    }
  }
  if (Object.keys(limits).length) state.modelLimits=limits;
  if (!selected) return;
  const entries=protocol === "v1"
    ? list(object(body).all).map(object).filter(provider=>provider.id === selected.providerID)
      .map(provider=>object(object(provider.models)[selected.modelID]))
    : list(object(body).data).map(object).filter(model=>model.providerID === selected.providerID && model.id === selected.modelID);
  if (entries.length !== 1) return;
  const input=object(entries[0].capabilities).input;
  const image=protocol === "v1" ? object(input).image
    : Array.isArray(input) && input.every(modality=>typeof modality === "string") ? input.includes("image") : undefined;
  if (typeof image === "boolean") state.imageSupport.image=image;
}

export function attachmentIndexes(ctx:RuntimeContext, model:string|undefined, attachments:readonly ChatAttachment[]):number[] {
  const support=binding(ctx).imageSupport;
  const omit=support !== undefined && support.model === model && support.image === false;
  return attachments.flatMap((attachment,index)=>omit && attachment.mimeType.toLowerCase().startsWith("image/") ? [] : [index]);
}

export function imageOnlyRefusal(indexes:readonly number[], attachments:readonly ChatAttachment[], text:string):RuntimePlan|undefined {
  if (indexes.length === 0 && attachments.length > 0 && !text.trim())
    return {action:{kind:"refused",reason:"Image not sent: the selected model does not support image input. Add text or select a model with image support."},state:null};
}

export function transmittedAttachments(claim:PromptClaim, attachments:readonly ChatAttachment[]):ChatAttachment[] {
  return claim.attachmentIndexes.map(index=>attachments[index]);
}

export function omissionNotice(ctx:RuntimeContext, claim:PromptClaim, attachments:readonly ChatAttachment[], seq:number):AgentEvent[] {
  if (claim.attachmentIndexes.length === attachments.length) return [];
  return [{kind:"chatItem",threadId:ctx.threadId!,item:{id:`${claim.messageId}:attachments`,seq,type:"system",
    content:"Image attachment not sent: the selected model does not support image input. The original attachment remains visible in your message."}}];
}

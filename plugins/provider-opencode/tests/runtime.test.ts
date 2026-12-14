import assert from "node:assert/strict";
import { historyRows } from "../src/runtimeProjection";
import fs from "node:fs";
import type {ChatAttachment, JsonValue, Operation, RuntimeContext, RuntimeFrame, RuntimePlan, RuntimeStep} from "@codeterm/plugin-sdk";
import {runtimePlan, runtimeResponse, runtimeReduce} from "../src/runtime";
import {authEvents, methods} from "../src/runtimeAuth";
import {messageIdentity} from "../src/runtimeProtocol";
import {binding} from "../src/runtimeState";
import {applyDomiosProviders} from "../src/opencodeConfig";

const fixture=JSON.parse(fs.readFileSync(new URL("./fixtures/runtime-contract.json",import.meta.url),"utf8")) as {
  imageAttachment:{id:string;mimeType:string;data:string};context:RuntimeContext;frames:RuntimeFrame[];expectedKinds:string[];expectedUsage:unknown;providers:unknown;auth:unknown;question:RuntimeFrame;permission:RuntimeFrame;
};
const legacyErrors=JSON.parse(fs.readFileSync(new URL("./fixtures/legacy-turn-errors.json",import.meta.url),"utf8")) as Array<{
  version:string;event:{type:string;properties:{sessionID:string;error:{name:string;data:{message:string;isRetryable:boolean}}}};
}>;
const copy=<T>(value:T):T=>JSON.parse(JSON.stringify(value));
let count=0;
function check(name:string, run:()=>void) {run();count++;console.log(`  ✓ OpenCode runtime ${name}`);}
function call(plan:RuntimePlan) {assert.equal(plan.action.kind,"request");if (plan.action.kind !== "request") throw new Error("request required");return plan.action.call;}
function response(ctx:RuntimeContext, op:Operation, state:JsonValue, body:unknown, headers={}) {return runtimeResponse(ctx,op,state,{kind:"success",value:{body,headers} as JsonValue});}
function continuation(step:RuntimeStep) {assert.equal(step.kind,"continue");if (step.kind !== "continue") throw new Error("continuation required");return step.plan;}
function loaded(tab:string) {
  const ctx={...copy(fixture.context),tabId:tab};
  const initialize:Operation={kind:"initialize"};
  let handshake=runtimePlan(ctx,initialize);
  for (const body of [{healthy:true,version:"fixture"},fixture.providers,fixture.auth,fixture.providers]) {
    const step=response(ctx,initialize,handshake.state,body);
    if (step.kind === "continue") handshake=step.plan;
    else assert.equal(step.kind,"complete");
  }
  const op:Operation={kind:"resumeThread",threadId:ctx.threadId!,instructions:"opaque system instructions",settings:ctx.settings};
  const plan=runtimePlan(ctx,op);
  const step=response(ctx,op,plan.state,{id:ctx.threadId,directory:ctx.cwd});
  assert.equal(step.kind,"complete");return ctx;
}
function prepared(tab:string, text="opaque prompt") {
  const ctx=loaded(tab), input={text,attachments:[]};
  ctx.claimedSends[0].input=input;
  const op:Operation={kind:"submitTurn",threadId:ctx.threadId!,sendId:"send-owned",input,settings:ctx.settings};
  const plan=runtimePlan(ctx,op), wire=call(plan), message=String((wire.params as Record<string,JsonValue>).body && ((wire.params as Record<string,JsonValue>).body as Record<string,JsonValue>).messageID);
  const frames=JSON.parse(JSON.stringify(fixture.frames).replaceAll("@message",message)
    .replaceAll(JSON.stringify("opaque prompt"),()=>JSON.stringify(text))) as RuntimeFrame[];
  ctx.streamWindow={frameSequences:frames.map((_,index)=>101+index),turnRequests:[{sendId:"send-owned",turnId:message,afterSequence:100,written:true}]};
  return {ctx,op,plan,wire,message,frames};
}
check("shared fixture projects exact user evidence, stream, tool lifecycle and usage",()=>{
  const {ctx,frames,message}=prepared("fixture-stream");
  const reduced=runtimeReduce(ctx,null,frames);
  assert.deepEqual(reduced.events.map(event=>event.kind),fixture.expectedKinds);
  const evidence=reduced.events.find(event=>event.kind === "sendEvidence");
  assert.deepEqual(evidence,{kind:"sendEvidence",threadId:"ses_owned",sendId:"send-owned",turnId:message,itemId:message});
  assert.deepEqual(reduced.events.find(event=>event.kind === "usage")?.usage,fixture.expectedUsage);
  const tool=reduced.events.filter(event=>event.kind === "chatItem" || event.kind === "chatItemPatch").findLast(event=>event.item.id === "prt_tool");
  assert.equal(tool?.item.toolStatus,"completed");assert.equal(tool?.item.toolResult,"opaque");
  assert.equal(reduced.events.filter(event=>event.kind === "turnState" && event.state === "idle").length,1);
  JSON.stringify(reduced,(_key,value)=>{assert.notEqual(value,undefined);return value;});
  const again=runtimeReduce(ctx,reduced.state,frames);
  assert.equal(again.events.filter(event=>event.kind === "sendEvidence").length,0);
});
check("preserves exact large echoed parts through assistant output and idle",()=>{
  const text="opaque λ\n".repeat(32_000);
  assert.ok(Buffer.byteLength(text) > 256*1024);
  const {ctx,frames,message}=prepared("fixture-large-echo",text);
  const {events}=runtimeReduce(ctx,null,frames);
  const evidence=events.filter(event=>event.kind === "sendEvidence");
  assert.deepEqual(evidence,[{kind:"sendEvidence",threadId:ctx.threadId,sendId:"send-owned",turnId:message,itemId:message}]);
  const user=events.find(event=>event.kind === "chatItem" && event.item.type === "user");
  assert.ok(user?.kind === "chatItem");
  assert.equal(user.item.content,text);
  assert.ok(events.some(event=>event.kind === "chatItem" && event.item.type === "assistant"));
  assert.equal(events.filter(event=>event.kind === "turnState" && event.state === "idle").length,1);
});
check("unknown, foreign and prewrite user events never confirm sends",()=>{
  for (const kind of ["foreign","prewrite","unwritten"]) {
    const {ctx,frames}=prepared(`fixture-${kind}`);
    if (kind === "foreign") for (const frame of frames) frame.params=JSON.parse(JSON.stringify(frame.params).replaceAll("ses_owned","ses_foreign"));
    if (kind === "prewrite") ctx.streamWindow!.frameSequences=frames.map((_,index)=>index+1);
    if (kind === "unwritten") ctx.streamWindow!.turnRequests![0].written=false;
    const events=runtimeReduce(ctx,null,frames).events;
    assert.equal(events.filter(event=>event.kind === "sendEvidence").length,0);
    assert.equal(events.filter(event=>event.kind === "turnState" && event.state === "working").length,0);
  }
});
check("legacy upstream failures reach the provider-error alert and settle the exact turn once",()=>{
  assert.equal(legacyErrors.length,2);
  for (const {version,event} of legacyErrors) {
    const {ctx,message:turnId}=prepared(`upstream-error-${version}`);
    const upstream=event.properties.error.data.message;
    const error:RuntimeFrame={kind:"notification",method:"http/event",params:event};
    const foreign:RuntimeFrame={...error,params:{...event,properties:{...event.properties,sessionID:"ses_foreign"}}};
    const idle:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"session.idle",properties:{sessionID:ctx.threadId!}}};
    const failure=runtimeReduce(ctx,null,[foreign,error,idle,error]);
    assert.deepEqual(failure.events,[
      {kind:"chatItem",threadId:ctx.threadId,item:{id:`${turnId}:error`,seq:1,type:"system",systemSubtype:"api_error",toolFlowId:turnId,content:upstream}},
      {kind:"turnState",threadId:ctx.threadId,turnId,state:"idle",detail:"failed"},
    ]);
  }
});
check("a handed-off prompt is admitted only by its own exact echo",()=>{
  const {ctx,frames,message}=prepared("fixture-handed-off");
  ctx.streamWindow!.turnRequests=[{sendId:"send-owned",turnId:message,afterSequence:100,handedOff:true}];
  const events=runtimeReduce(ctx,null,frames).events;
  assert.deepEqual(events.filter(event=>event.kind === "sendEvidence"),[{kind:"sendEvidence",threadId:ctx.threadId,sendId:"send-owned",turnId:message,itemId:message}]);
  assert.equal(events.filter(event=>event.kind === "turnState" && event.state === "idle").length,1);
  const other=prepared("fixture-handed-off-foreign");
  other.ctx.streamWindow!.turnRequests=[{sendId:"send-owned",turnId:other.message,afterSequence:100,handedOff:true}];
  other.ctx.claimedSends[0].input={text:"a different prompt",attachments:[]};
  const foreign=runtimeReduce(other.ctx,null,other.frames).events;
  assert.equal(foreign.filter(event=>event.kind === "sendEvidence").length,0);
  assert.equal(foreign.filter(event=>event.kind === "turnState").length,0,"an unproven handoff owns no turn state");
});
check("legacy assistant message errors show the provider text and settle the turn once",()=>{
  const {ctx,message:turnId}=prepared("legacy-message-error");
  const error={name:"UnknownError",data:{message:"opaque provider failure"}};
  const updated:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"message.updated",properties:{info:{id:"msg_assistant",sessionID:ctx.threadId!,role:"assistant",error}}}};
  const session:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"session.error",properties:{sessionID:ctx.threadId!,error}}};
  const idle:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"session.idle",properties:{sessionID:ctx.threadId!}}};
  ctx.streamWindow!.frameSequences=[101,102,103,104];
  const reduced=runtimeReduce(ctx,null,[updated,session,idle,updated]);
  assert.deepEqual(reduced.events,[
    {kind:"chatItem",threadId:ctx.threadId,item:{id:`${turnId}:error`,seq:1,type:"system",systemSubtype:"api_error",toolFlowId:turnId,content:"opaque provider failure"}},
    {kind:"turnState",threadId:ctx.threadId,turnId,state:"idle",detail:"failed"},
  ]);
  ctx.streamWindow!.frameSequences=[105];
  assert.deepEqual(runtimeReduce(ctx,reduced.state,[updated]).events,[],"a replayed message error stays settled");
  ctx.activeTurnId=undefined;ctx.claimedSends=[];ctx.streamWindow!.turnRequests=[];ctx.streamWindow!.frameSequences=[106,107];
  const outside=(text:string):RuntimeFrame=>({...session,params:{type:"session.error",properties:{sessionID:ctx.threadId!,error:{name:"UnknownError",data:{message:text}}}}});
  const rows=runtimeReduce(ctx,reduced.state,[outside("first"),outside("second")]).events.flatMap(event=>event.kind === "chatItem" ? [event.item] : []);
  assert.deepEqual(rows.map(row=>[row.id,row.systemSubtype,row.content]),[
    [`${turnId}:error-outside-turn`,"runtime_warning","first"],[`${turnId}:error-outside-turn`,"runtime_warning","second"],
  ],"errors outside a turn share one chat row");
});
check("legacy interruption settles without a provider-error alert",()=>{
  const {ctx,message:turnId}=prepared("legacy-interrupted");
  const frame:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"session.error",properties:{sessionID:ctx.threadId!,error:{name:"MessageAbortedError"}}}};
  assert.deepEqual(runtimeReduce(ctx,null,[frame]).events,[
    {kind:"turnState",threadId:ctx.threadId,turnId,state:"idle",detail:"interrupted"},
  ]);
});
check("legacy expired OpenCode Console key emits typed remediation on free Zen models",()=>{
  const {ctx,message:turnId}=prepared("legacy-expired-key");
  ctx.settings={model:"opencode/beam-free"};
  const frame:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"session.error",properties:{sessionID:ctx.threadId!,error:{
    name:"APIError",
    data:{statusCode:401,isRetryable:false,message:"This API key has expired.",responseBody:JSON.stringify({error:{type:"authentication_error",code:"api_key_expired",message:"This API key has expired."}})},
  }}}};
  const reduced=runtimeReduce(ctx,null,[frame]);
  const item=reduced.events.find(event=>event.kind === "chatItem")?.item;
  assert.equal(item?.id,`${turnId}:error`);
  assert.equal((item?.toolInput as {remediation?:{code?:string}})?.remediation?.code,"api_key_expired");
});
check("prompt identity never authorizes replay and acknowledgment is not delivery evidence",()=>{
  const {ctx,op,plan,message}=prepared("fixture-no-replay");
  assert.equal(call(plan).method,"session.prompt");
  assert.equal(call(plan).target?.turnId,message);
  const step=response(ctx,op,plan.state,null);
  assert.equal(step.kind,"complete");
  assert.equal(step.kind === "complete" && step.events?.some(event=>event.kind === "sendEvidence"),undefined);
  assert.throws(()=>runtimePlan(ctx,op));
  assert.equal(messageIdentity("send",123,1),messageIdentity("send",123,1));
});
check("discovered auth methods preserve supported inputs and explicit unsupported fields",()=>{
  const ctx=loaded("fixture-auth-methods"), discovered=methods(ctx,fixture.providers,fixture.auth);
  assert.equal(discovered[0].input,"none");assert.equal(discovered[0].available,true);
  assert.equal(discovered[1].available,false);assert.ok(discovered[1].unavailableReason);
  assert.equal(discovered.at(-1)?.input,"apiKey");
  assert.equal(authEvents(ctx,fixture.providers,fixture.auth)[0].kind,"authentication");
});
check("legacy startup requests a compact provider list and keeps selected provider auth",()=>{
  const ctx={...copy(fixture.context),tabId:"large-provider-list",settings:{model:"opencode/beam-free"}};
  const op:Operation={kind:"initialize"};
  const health=runtimePlan(ctx,op);
  const catalogue=continuation(response(ctx,op,health.state,{healthy:true,version:"1.17.16"}));
  const wire=call(catalogue);
  assert.equal(wire.method,"provider.list");
  assert.deepEqual(wire.params,{responseFields:{all:["id","name"],connected:[]}});
  const raw={all:[{id:"opencode",name:"OpenCode",models:{"beam-free":{description:"x".repeat(5*1024*1024)}}}],connected:["opencode"]};
  assert.ok(Buffer.byteLength(JSON.stringify(raw)) > 4*1024*1024);
  const projected={all:raw.all.map(({id,name})=>({id,name})),connected:raw.connected};
  const auth=continuation(response(ctx,op,catalogue.state,projected));
  assert.equal(call(auth).method,"provider.auth");
  assert.ok(Buffer.byteLength(JSON.stringify(auth.state)) < 1024);
  const capabilities=continuation(response(ctx,op,auth.state,{}));
  assert.equal(call(capabilities).method,"provider.list");
  assert.deepEqual(call(capabilities).params,{responseFields:{all:["id","/models/beam-free/capabilities/input/image","/models/beam-free/limit"]}});
  const initialized=response(ctx,op,capabilities.state,{});
  assert.equal(initialized.kind,"complete");
  if (initialized.kind === "complete") {
    assert.equal(initialized.result.kind,"initialized");
    assert.deepEqual(initialized.events?.find(event=>event.kind === "auth"),{kind:"auth",state:"signedIn"});
  }
  assert.deepEqual(runtimeResponse(ctx,op,catalogue.state,{
    kind:"error",error:{code:-32010,message:"HTTP response exceeded its byte limit",data:{kind:"response_too_large"}},
  }),{kind:"refused",reason:{code:"size_limit",message:"HTTP response exceeded its byte limit"},beforeAcceptance:false});
});
check("API key stays out of continuation state and completes only after connected verification",()=>{
  const ctx=loaded("fixture-api-key"), op:Operation={kind:"control",threadId:ctx.threadId,action:"login",value:{action:"start",methodId:"api:paid",loginId:"host-key-challenge",apiKey:"opaque-key-fixture"}};
  let plan=runtimePlan(ctx,op);
  plan=continuation(response(ctx,op,plan.state,fixture.providers));
  plan=continuation(response(ctx,op,plan.state,fixture.auth));
  assert.equal(call(plan).method,"provider.key");assert.ok(!JSON.stringify(plan.state).includes("opaque-key-fixture"));
  plan=continuation(response(ctx,op,plan.state,true));
  assert.equal(call(plan).method,"provider.list");
  const step=response(ctx,op,plan.state,{...(fixture.providers as object),connected:["paid"]});
  assert.equal(step.kind,"complete");
  if (step.kind === "complete") assert.deepEqual(step.events,[{kind:"authLogin",login:{status:"completed",loginId:"host-key-challenge"}}]);
});
check("OAuth publishes its host challenge before a separate code callback",()=>{
  const ctx=loaded("fixture-oauth"), op:Operation={kind:"control",threadId:ctx.threadId,action:"login",value:{action:"start",methodId:"oauth:paid:0:Browser",loginId:"host-browser-challenge"}};
  let plan=runtimePlan(ctx,op);
  plan=continuation(response(ctx,op,plan.state,fixture.providers));
  plan=continuation(response(ctx,op,plan.state,fixture.auth));
  assert.equal(call(plan).method,"provider.authorize");
  const step=response(ctx,op,plan.state,{url:"https://example.invalid/login",method:"code",instructions:"Opaque challenge instructions"});
  assert.equal(step.kind,"complete");
  if (step.kind === "complete") assert.deepEqual(step.events,[{kind:"authLogin",login:{status:"pending",method:"browser",loginId:"host-browser-challenge",url:"https://example.invalid/login",codeInput:true,instructions:"Opaque challenge instructions"}}]);
  const callback=runtimePlan(ctx,{...op,value:{action:"code",methodId:"oauth:paid:0:Browser",loginId:"host-browser-challenge",code:"opaque-code-fixture"}});
  assert.equal(call(callback).method,"provider.callback");assert.ok(!JSON.stringify(callback.state).includes("opaque-code-fixture"));
  assert.throws(()=>runtimePlan(ctx,{...op,value:{action:"start",methodId:"api:foreign",loginId:"foreign"}}));
});
check("permission and question answers use only their exact owned request",()=>{
  const ctx=loaded("fixture-requests");
  for (const frame of [fixture.question,fixture.permission]) {
    assert.equal(frame.kind,"request");if (frame.kind !== "request") throw new Error("request fixture required");
    const reduced=runtimeReduce(ctx,null,[frame]);assert.equal(reduced.events[0].kind,"prompt");
    ctx.pendingRequest={requestId:frame.requestId,method:frame.method,params:frame.params};
    const op:Operation={kind:"answer",requestId:frame.requestId,answer:{kind:"choice",values:[frame.method === "question.asked" ? "0:1" : "once"]}};
    const plan=runtimePlan(ctx,op);assert.equal(plan.action.kind,"reply");
    if (plan.action.kind === "reply") assert.deepEqual(plan.action.result,{kind:"success",value:frame.method === "question.asked" ? {answers:[["Beta"]]} : {reply:"once"}});
    assert.throws(()=>runtimePlan(ctx,{...op,requestId:"foreign"}));
  }
});
check("resume and history refuse foreign ownership while preserving page cursor",()=>{
  const ctx=loaded("fixture-history"), resume:Operation={kind:"resumeThread",threadId:ctx.threadId!,instructions:"",settings:ctx.settings};
  assert.throws(()=>response(ctx,resume,runtimePlan(ctx,resume).state,{id:"ses_foreign",directory:ctx.cwd}));
  const op:Operation={kind:"readHistory",threadId:ctx.threadId!,order:"desc"}, plan=runtimePlan(ctx,op);
  const body=[{info:{id:"msg_old",sessionID:ctx.threadId,role:"user",time:{created:10}},parts:[{id:"prt_old",messageID:"msg_old",sessionID:ctx.threadId,type:"text",text:"prior user turn"}]}];
  const cursor=Buffer.from(JSON.stringify({id:"msg_old",time:10})).toString("base64url");
  const step=response(ctx,op,plan.state,body,{"x-next-cursor":cursor});
  assert.equal(step.kind,"complete");if (step.kind === "complete" && step.result.kind === "historyPage") {assert.equal(step.result.nextCursor,cursor);assert.equal(step.result.items[0].id,"msg_old");}
  const older={...op,cursor}, olderPlan=runtimePlan(ctx,older);
  assert.deepEqual(olderPlan.action,{kind:"request",call:{method:"session.messages",params:{path:{sessionID:ctx.threadId},query:{limit:"40",before:cursor}}}});
  assert.equal(response(ctx,older,olderPlan.state,body,{"x-next-cursor":cursor}).kind,"refused");
  assert.throws(()=>response(ctx,op,plan.state,JSON.parse(JSON.stringify(body).replaceAll("ses_owned","ses_foreign"))));
});
check("native v1 compaction uses summarize once and only stream events mark completion",()=>{
  const ctx=loaded("native-compaction-v1");
  const op:Operation={kind:"control",threadId:ctx.threadId,action:"compact",value:null};
  const plan=runtimePlan(ctx,op);
  assert.deepEqual(call(plan),{method:"session.summarize",params:{path:{sessionID:ctx.threadId},body:{providerID:"paid",modelID:"model",auto:false}}});
  const accepted=response(ctx,op,plan.state,true);
  assert.equal(accepted.kind,"complete");
  if(accepted.kind === "complete") assert.deepEqual(accepted.events,[]);
  assert.throws(()=>runtimePlan(ctx,{...op,threadId:"foreign"}));
  const frame:RuntimeFrame={kind:"notification",method:"session.compacted",params:{type:"session.compacted",properties:{sessionID:ctx.threadId!}}};
  const summary:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"message.updated",properties:{info:{id:"native-summary",sessionID:ctx.threadId!,role:"assistant",summary:true}}}};
  const completed=runtimeReduce(ctx,null,[summary,frame,frame]);
  assert.ok(completed.events.some(event=>event.kind === "chatItem" && event.item.timelineMarker?.kind === "context_compaction"));
  const restored=historyRows(ctx.threadId!,[{info:{id:"native-summary",sessionID:ctx.threadId,role:"assistant",summary:true},parts:[]}]);
  assert.equal(restored[0].id,"native-summary:compaction");
  assert.equal(completed.events.filter(event=>event.kind === "chatItem").length,1);
  const live=completed.events.find(event=>event.kind === "chatItem");
  if(live?.kind === "chatItem") assert.equal(live.item.id,restored[0].id);
  const repeated=runtimeReduce(ctx,completed.state,[summary,frame]);
  assert.equal(repeated.events.length,0,"repeated authoritative summary updates must not reopen a terminal compaction");
  const nextSummary:RuntimeFrame={...summary,params:{type:"message.updated",properties:{info:{id:"next-summary",sessionID:ctx.threadId!,role:"assistant",summary:true}}}};
  const next=runtimeReduce(ctx,repeated.state,[nextSummary,frame]);
  assert.deepEqual(next.events.filter(event=>event.kind === "chatItem").map(event=>event.item.id),["next-summary:compaction"]);
  const oldAgain=runtimeReduce(ctx,next.state,[summary,frame]);
  assert.equal(oldAgain.events.length,0,"an older terminal summary must not replace the current authoritative identity");
  const early=runtimeReduce(ctx,null,[frame,frame]);
  assert.equal(early.events.some(event=>event.kind === "chatItem"),false,"completion must wait for the real summary identity");
  const associated=runtimeReduce(ctx,early.state,[summary,summary]);
  assert.deepEqual(associated.events.filter(event=>event.kind === "chatItem").map(event=>event.item.id),restored.map(row=>row.id));
  const afterAssociation=runtimeReduce(ctx,associated.state,[frame,summary,frame]);
  assert.equal(afterAssociation.events.length,0);
  const beginNext:RuntimeFrame={kind:"notification",method:"http/event",params:{type:"message.part.updated",properties:{part:{id:"new-native-compaction",sessionID:ctx.threadId!,messageID:"new-native-user",type:"compaction"}}}};
  const anotherEarly=runtimeReduce(ctx,associated.state,[beginNext,frame]);
  assert.equal(anotherEarly.events.some(event=>event.kind === "chatItem"),false);
  const anotherSummary=runtimeReduce(ctx,anotherEarly.state,[summary,nextSummary]);
  assert.deepEqual(anotherSummary.events.filter(event=>event.kind === "chatItem").map(event=>event.item.id),["next-summary:compaction"]);
  assert.equal(runtimeReduce(ctx,null,[{...frame,params:{type:"session.compacted",properties:{sessionID:"foreign"}}}]).events.length,0);
});
const v2Fixture=JSON.parse(fs.readFileSync(new URL("../../../tests/fixtures/runtime-http-sse.json",import.meta.url),"utf8")) as {
  health:JsonValue;providers:JsonValue;integrations:JsonValue;session:JsonValue;
};
const png=fixture.imageAttachment;
const document={id:"original-document",mimeType:"text/plain",url:"file:///fixture/opaque.txt"};
function attachmentContext(protocol:"v1"|"v2", tab:string, image:boolean|undefined, epoch=1, model="owned/vendor/model~one") {
  const ctx={...copy(fixture.context),tabId:tab,epoch,bindingNonce:`nonce-${epoch}`,settings:{model}};
  const initialize:Operation={kind:"initialize"};
  let plan=runtimePlan(ctx,initialize);
  const bodies=protocol === "v1" ? [{healthy:true,version:"fixture"},fixture.providers,fixture.auth]
    : [v2Fixture.health,v2Fixture.providers,v2Fixture.integrations];
  for (const body of bodies) plan=continuation(response(ctx,initialize,plan.state,body));
  const selected=model.slice(model.indexOf("/")+1), provider=model.slice(0,model.indexOf("/"));
  const capability=protocol === "v1"
    ? {all:[{id:provider,models:{[selected]:{capabilities:{input:image === undefined ? {} : {image}}}}}]}
    : {data:[{id:selected,providerID:provider,capabilities:image === undefined ? {} : {input:image ? ["text","image"] : ["text"]}}]};
  assert.equal(response(ctx,initialize,plan.state,capability).kind,"complete");
  const resume:Operation={kind:"resumeThread",threadId:ctx.threadId!,instructions:"opaque",settings:ctx.settings};
  plan=runtimePlan(ctx,resume);
  const resumed=protocol === "v1" ? [{id:ctx.threadId,directory:ctx.cwd}] : [v2Fixture.session,null,null];
  for (const body of resumed) {
    const step=response(ctx,resume,plan.state,body);
    if (step.kind === "continue") plan=step.plan;
    else assert.equal(step.kind,"complete");
  }
  return ctx;
}
function attachmentTurn(ctx:RuntimeContext, text:string, attachments:ChatAttachment[]= [png,document], sendId="send-owned") {
  const input={text,attachments};
  ctx.claimedSends=[{sendId,threadId:ctx.threadId!,input}];
  const op:Extract<Operation,{kind:"submitTurn"}>={kind:"submitTurn",threadId:ctx.threadId!,sendId,input,settings:ctx.settings};
  const plan=runtimePlan(ctx,op);
  if (plan.action.kind !== "request") return {op,plan};
  const body=(call(plan).params as {body:Record<string,JsonValue>}).body;
  const id=String(body.messageID ?? body.id);
  const projected=binding(ctx).sends.find(send=>send.sendId === sendId)!.attachmentIndexes.map(index=>attachments[index]);
  const files=projected.map(attachment=>({uri:attachment.url ?? `data:${attachment.mimeType};base64,${attachment.data}`}));
  const receipt={data:{id,sessionID:ctx.threadId,type:"user",payload:{text,files}}};
  const frames:RuntimeFrame[]=binding(ctx).protocol === "v1" ? [
    {kind:"notification",method:"http/event",params:{type:"message.updated",properties:{info:{id,sessionID:ctx.threadId!,role:"user"}}}},
    {kind:"notification",method:"http/event",params:{type:"message.part.updated",properties:{part:{id:`${id}-text`,messageID:id,sessionID:ctx.threadId!,type:"text",text}}}},
    ...projected.map((attachment,index)=>({kind:"notification" as const,method:"http/event",params:{type:"message.part.updated",properties:{part:{id:`${id}-${index}`,messageID:id,sessionID:ctx.threadId!,type:"file",mime:attachment.mimeType,url:files[index].uri}}}})),
  ] : [{kind:"notification",method:"http/event",params:{id:`event-${id}`,type:"session.inbox.enqueued",data:{sessionID:ctx.threadId!,inboxID:id,item:{type:"user",payload:{text,files}}}}}];
  ctx.streamWindow={frameSequences:frames.map((_,index)=>101+index),turnRequests:[{sendId,turnId:id,afterSequence:100,written:true}]};
  return {op,plan,body,id,receipt,frames};
}
check("v1 counts distinct file part IDs and invalidates incompatible updates before delivery",()=>{
  const ctx=attachmentContext("v1","distinct-file-parts",false);
  const turn=attachmentTurn(ctx,"opaque original text",[document,{...document,id:"second-document"}]);
  assert.ok(turn.frames);
  const [message,text,first,second]=turn.frames;
  ctx.streamWindow!.frameSequences=[101,102,103,104];
  const repeated=runtimeReduce(ctx,null,[message,text,first,copy(first)]);
  assert.equal(repeated.events.some(event=>event.kind === "sendEvidence"),false);
  assert.equal(repeated.events.some(event=>event.kind === "chatItem" && event.item.type === "user"),false);
  ctx.streamWindow!.frameSequences=[105];
  const distinct=runtimeReduce(ctx,repeated.state,[second]);
  assert.equal(distinct.events.filter(event=>event.kind === "sendEvidence").length,1);
  assert.equal(distinct.events.filter(event=>event.kind === "chatItem" && event.item.type === "user").length,1);
  assert.equal(runtimeReduce(ctx,distinct.state,[first,second]).events.some(event=>event.kind === "sendEvidence"),false);
  for (const change of [{mime:"application/octet-stream"},{url:"file:///fixture/foreign.txt"},{type:"text",text:"other text"},{type:"compaction"}]) {
    const changed=copy(first);
    const params=changed.params as {properties:{part:Record<string,JsonValue>}};
    Object.assign(params.properties.part,change);
    ctx.streamWindow!.frameSequences=[105,106];
    const invalidated=runtimeReduce(ctx,repeated.state,[changed,second]);
    assert.equal(invalidated.events.some(event=>event.kind === "sendEvidence"),false);
    ctx.streamWindow!.frameSequences=[107];
    const repaired=runtimeReduce(ctx,invalidated.state,[first]);
    assert.equal(repaired.events.filter(event=>event.kind === "sendEvidence").length,1);
  }
});
for (const protocol of ["v1","v2"] as const) {
  check(`${protocol} filters only unsupported images and confirms the transmitted projection once`,()=>{
    const ctx=attachmentContext(protocol,`images-${protocol}`,false);
    const turn=attachmentTurn(ctx,"opaque original text");
    assert.ok(turn.frames && turn.body && turn.id);
    assert.equal(JSON.stringify(turn.body).includes(png.data),false);
    assert.equal(JSON.stringify(turn.body).includes(document.url),true);
    assert.equal(call(turn.plan).target?.threadId,ctx.threadId);
    assert.equal(call(turn.plan).target?.turnId,turn.id);
    assert.equal(response(ctx,turn.op,turn.plan.state,protocol === "v1" ? null : turn.receipt).kind,"complete");
    const reduced=runtimeReduce(ctx,null,turn.frames);
    assert.equal(reduced.events.filter(event=>event.kind === "sendEvidence").length,1);
    const users=reduced.events.filter(event=>event.kind === "chatItem" && event.item.type === "user");
    assert.equal(users.length,1);
    assert.ok(users[0].kind === "chatItem");
    assert.equal(users[0].item.id,turn.id);
    assert.equal(users[0].item.content,"opaque original text");
    assert.equal(users[0].item.attachments?.length,2);
    assert.equal(reduced.events.filter(event=>event.kind === "chatItem" && event.item.type === "system").length,1);
    assert.equal(reduced.events.some(event=>event.kind === "notice"),false);
    assert.equal(runtimeReduce(ctx,reduced.state,turn.frames).events.length,0);
    assert.throws(()=>runtimePlan(ctx,turn.op));
    assert.equal(JSON.stringify(binding(ctx).sends).includes(png.data),false);
    assert.equal(JSON.stringify(turn.plan.state).includes(png.data),false);
    const foreign={...ctx,bindingNonce:"foreign-nonce"};
    assert.equal(runtimeReduce(foreign,null,turn.frames).events.some(event=>event.kind === "sendEvidence"),false);
  });
  check(`${protocol} accepts plaintext in the same session after an omitted image`,()=>{
    const ctx=attachmentContext(protocol,`continuation-${protocol}`,false);
    const first=attachmentTurn(ctx,"opaque original text");assert.ok(first.frames);
    const reduced=runtimeReduce(ctx,null,first.frames);
    const next=attachmentTurn(ctx,"opaque later text",[],"send-followup");assert.ok(next.frames);
    assert.equal(runtimeReduce(ctx,reduced.state,next.frames).events.filter(event=>event.kind === "sendEvidence").length,1);
    assert.equal(binding(ctx).sessionId,ctx.threadId);
    assert.equal(ctx.settings.model,"owned/vendor/model~one");
  });
  check(`${protocol} preserves supported and unknown images and refuses image-only before a claim`,()=>{
    for (const image of [true,undefined]) {
      const ctx=attachmentContext(protocol,`vision-${protocol}-${image}`,image);
      assert.equal(binding(ctx).imageSupport?.image,image);
      const turn=attachmentTurn(ctx,"opaque image text",[png]);assert.ok(turn.frames && turn.body);
      assert.equal(JSON.stringify(turn.body).split(png.data).length-1,1);
      const reduced=runtimeReduce(ctx,null,turn.frames);
      assert.equal(reduced.events.filter(event=>event.kind === "sendEvidence").length,1);
      assert.equal(reduced.events.filter(event=>event.kind === "chatItem" && event.item.type === "system").length,0);
      const partial=turn.frames.slice(0,-1);
      assert.equal(runtimeReduce(ctx,null,partial).events.some(event=>event.kind === "sendEvidence"),false);
      if (protocol === "v2") {
        const wrong=copy(turn.receipt!);wrong.data.payload.files=[];
        assert.equal(response(ctx,turn.op,turn.plan.state,wrong).kind,"refused");
      }
    }
    const ctx=attachmentContext(protocol,`image-only-${protocol}`,false);
    const refused=attachmentTurn(ctx," ",[png]);
    assert.equal(refused.plan.action.kind,"refused");
    assert.equal(binding(ctx).sends.length,0);
    assert.equal(attachmentTurn(ctx,"opaque recovery",[],"after-image-only").plan.action.kind,"request");
  });
  check(`${protocol} refreshes capability on selection changes and preserves configured vision support`,()=>{
    const tab=`switch-${protocol}`;
    attachmentContext(protocol,tab,false);
    const switched=attachmentContext(protocol,tab,true,2,"other/vision");
    assert.equal(binding(switched).imageSupport?.model,"other/vision");
    assert.equal(JSON.stringify(attachmentTurn(switched,"opaque",[png]).body).includes(png.data),true);
    const unknown=attachmentContext(protocol,tab,undefined,3,"other/unknown");
    assert.equal(binding(unknown).imageSupport?.image,undefined);
    assert.equal(JSON.stringify(attachmentTurn(unknown,"opaque",[png]).body).includes(png.data),true);
    const provider={id:"other",kind:"openai-compatible" as const,baseUrl:"http://fixture.invalid",models:["vision"]};
    const config={provider:{other:{"x-domios":true,npm:"@ai-sdk/openai-compatible",options:{baseURL:provider.baseUrl},models:{vision:{modalities:{input:["text","image"],output:["text"]}}}}}};
    assert.equal(applyDomiosProviders(config,[provider]).changed,false);
  });
  check(`${protocol} never uses a stale selection or unavailable capability lookup as text-only evidence`,()=>{
    const ctx=attachmentContext(protocol,`stale-${protocol}`,false);
    const changed:Operation={kind:"submitTurn",threadId:ctx.threadId!,sendId:"changed-model",settings:{model:"changed/model"},input:{text:"opaque",attachments:[png]}};
    assert.equal(runtimePlan(ctx,changed).action.kind,"refused");
    assert.equal(binding(ctx).sends.length,0);
    const original=binding(ctx).imageSupport!;
    binding(ctx).imageSupport={...original,model:"foreign/model"};
    assert.equal(JSON.stringify(attachmentTurn(ctx,"opaque",[png]).body).includes(png.data),true);
    const initialize:Operation={kind:"initialize"};
    let plan=runtimePlan(ctx,initialize);
    for (const body of protocol === "v1" ? [{healthy:true,version:"fixture"},fixture.providers,fixture.auth]
      : [v2Fixture.health,v2Fixture.providers,v2Fixture.integrations]) plan=continuation(response(ctx,initialize,plan.state,body));
    assert.equal(runtimeResponse(ctx,initialize,plan.state,{kind:"error",error:{code:503,message:"Capability catalogue unavailable"}}).kind,"complete");
    assert.equal(binding(ctx).imageSupport?.image,undefined);
    assert.equal(binding(ctx).sends.length,1);
  });
}
console.log(`${count} OpenCode runtime cases passed`);

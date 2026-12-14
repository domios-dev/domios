import assert from "node:assert/strict";
import fs from "node:fs";
import type {JsonValue, Operation, RuntimeContext, RuntimeFrame, RuntimePlan, RuntimeSettings, RuntimeStep} from "@codeterm/plugin-sdk";
import {runtimePlan,runtimeResponse,runtimeReduce} from "../src/runtime";
import {v2History} from "../src/runtimeV2Projection";
import {v2AuthEvents, v2LoginEvents} from "../src/runtimeV2Auth";
import {binding, effectiveContextLimit, runtimeUsageAccounting} from "../src/runtimeState";
import {v2Model} from "../src/runtimeV2";

const fixture=JSON.parse(fs.readFileSync(new URL("../../../tests/fixtures/runtime-http-sse.json",import.meta.url),"utf8")) as {
  context:RuntimeContext;health:JsonValue;providers:JsonValue;integrations:JsonValue;session:JsonValue;receipt:JsonValue;history:{data:unknown[]};frames:RuntimeFrame[];interrupt:JsonValue;capability:JsonValue;
  streamAndInterrupt:{frames:RuntimeFrame[];interrupt:JsonValue};
  sameMessageFragments:{frames:RuntimeFrame[];history:{data:unknown[]}};
  credentialFrame:RuntimeFrame;credentialCases:{name:string;createdOffset:number;nowOffset:number;expected:number;directory?:string;integration?:string;newEpoch?:boolean}[];
};
const copy=<T>(value:T):T=>JSON.parse(JSON.stringify(value));
const call=(plan:RuntimePlan)=>{assert.equal(plan.action.kind,"request");if(plan.action.kind !== "request") throw new Error("request required");return plan.action.call;};
const response=(ctx:RuntimeContext,op:Operation,plan:RuntimePlan,body:unknown)=>runtimeResponse(ctx,op,plan.state,{kind:"success",value:{body,headers:{}} as JsonValue});
const continued=(step:RuntimeStep)=>{assert.equal(step.kind,"continue");if(step.kind !== "continue") throw new Error("continuation required");return step.plan;};
function historyResponse(ctx:RuntimeContext, op:Operation, plan:RuntimePlan, body:unknown, active:unknown={data:{}}) {
  const read=response(ctx,op,plan,body);
  if (read.kind !== "continue" || read.history?.kind !== "historyPage") throw new Error("history chunk required");
  assert.equal(call(read.plan).method,"v2.session.active");
  const checked=response(ctx,op,read.plan,active);
  if (checked.kind !== "complete" || checked.result.kind !== "historyPage") throw new Error("history status required");
  return {result:{...checked.result,items:read.history.items},events:checked.events};
}
function initialized(tab:string, model="fixture/fixture", nonce?:string) {
  const ctx={...copy(fixture.context),tabId:tab,...(nonce ? {bindingNonce:nonce} : {}),settings:{model}}, op:Operation={kind:"initialize"};
  let plan=runtimePlan(ctx,op);
  plan=continued(response(ctx,op,plan,fixture.health));assert.equal(call(plan).method,"v2.provider.list");
  plan=continued(response(ctx,op,plan,fixture.providers));assert.equal(call(plan).method,"v2.integration.list");
  plan=continued(response(ctx,op,plan,fixture.integrations));assert.equal(call(plan).method,"v2.model.list");
  const step=response(ctx,op,plan,{data:[]});assert.equal(step.kind,"complete");
  if (step.kind === "complete" && step.result.kind === "initialized") assert.equal(step.result.midTurnInput,true);
  return ctx;
}
function loaded(tab:string, nonce?:string) {
  const ctx=initialized(tab, undefined, nonce), op:Operation={kind:"resumeThread",threadId:ctx.threadId!,instructions:"opaque instructions",settings:ctx.settings};
  let plan=runtimePlan(ctx,op);
  plan=continued(response(ctx,op,plan,fixture.session));assert.equal(call(plan).method,"v2.session.model");
  plan=continued(response(ctx,op,plan,null));assert.equal(call(plan).method,"v2.session.instructions");
  assert.equal(response(ctx,op,plan,null).kind,"complete");return ctx;
}
function prepared(tab:string, nonce?:string) {
  const ctx=loaded(tab, nonce), op:Operation={kind:"submitTurn",threadId:ctx.threadId!,sendId:"send-owned",input:copy(ctx.claimedSends[0].input),settings:ctx.settings};
  const plan=runtimePlan(ctx,op), id=String((call(plan).params as Record<string,JsonValue>).body && ((call(plan).params as Record<string,JsonValue>).body as Record<string,JsonValue>).id);
  const frames=JSON.parse(JSON.stringify(fixture.frames).replaceAll("@message",id)) as RuntimeFrame[];
  ctx.streamWindow={frameSequences:frames.map((_,i)=>101+i),turnRequests:[{sendId:op.sendId,turnId:id,afterSequence:100,written:true}]};
  const receipt=JSON.parse(JSON.stringify(fixture.receipt).replaceAll("@message",id)) as JsonValue;
  return {ctx,op,plan,id,frames,receipt};
}
let count=0;
function check(name:string, fn:()=>void){fn();count++;console.log(`  ✓ OpenCode v2 ${name}`);}
check("selects capabilities from authenticated shape, independent of version text",()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL("../plugin.json",import.meta.url),"utf8"));
  assert.deepEqual(fixture.capability,manifest.capabilities.agentRuntime);
  const ctx={...copy(fixture.context),tabId:"v2-capability"},op:Operation={kind:"initialize"};
  const plan=runtimePlan(ctx,op);
  assert.equal(call(continued(response(ctx,op,plan,{...fixture.health as object,version:"opaque-build"}))).method,"v2.provider.list");
  const unknown={...ctx,tabId:"unknown-capability"};
  assert.equal(response(unknown,op,runtimePlan(unknown,op),{version:"2.3.0"}).kind,"refused");
  const legacy={...ctx,tabId:"v1-capability"};
  assert.equal(call(continued(response(legacy,op,runtimePlan(legacy,op),{version:"opaque-v1",healthy:true}))).method,"provider.list");
});
check("model selection on resume updates the same session before loading it",()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL("../plugin.json",import.meta.url),"utf8"));
  assert.equal(manifest.commands.modelSwitch,"restart_resume");
  assert.ok(manifest.defaultModel);
  const ctx=initialized("v2-model-selection","opencode/selected"), op:Operation={kind:"resumeThread",threadId:ctx.threadId!,instructions:"opaque model selection",settings:ctx.settings};
  let plan=runtimePlan(ctx,op);
  assert.equal(call(plan).method,"v2.session.get");
  plan=continued(response(ctx,op,plan,fixture.session));
  assert.equal(call(plan).method,"v2.session.model");
  assert.deepEqual(call(plan).params,{path:{sessionID:ctx.threadId},body:{model:{providerID:"opencode",id:"selected"}}});
  plan=continued(response(ctx,op,plan,null));
  const step=response(ctx,op,plan,null);
  assert.equal(step.kind,"complete");
  if(step.kind === "complete") assert.deepEqual(step.result,{kind:"threadLoaded",threadId:ctx.threadId,settings:ctx.settings});
});
check("events before and during restarted initialization preserve the v2 mapper",()=>{
  for (const epoch of [2,3]) {
    const ctx={...copy(fixture.context),tabId:"v2-restarted-events",epoch,bindingNonce:`restart-${epoch}`,settings:{model:"opencode/selected"}};
    const initialize:Operation={kind:"initialize"};
    let plan=runtimePlan(ctx,initialize), raw:JsonValue=null;
    for (const body of [fixture.health,fixture.providers,fixture.integrations,{data:[]}]) {
      const reduction=runtimeReduce(ctx,raw,fixture.frames.slice(0,1));
      if (body === fixture.health) assert.deepEqual(reduction,{state:null,events:[]});
      raw=reduction.state;
      const step=response(ctx,initialize,plan,body);
      if (step.kind === "continue") plan=step.plan;
      else assert.equal(step.kind,"complete");
    }
    const resume:Operation={kind:"resumeThread",threadId:ctx.threadId!,instructions:"opaque restart",settings:ctx.settings};
    plan=runtimePlan(ctx,resume);
    for (const [method,body] of [["v2.session.get",fixture.session],["v2.session.model",null],["v2.session.instructions",null]] as const) {
      assert.equal(call(plan).method,method);
      raw=runtimeReduce(ctx,raw,fixture.frames.slice(0,1)).state;
      const step=response(ctx,resume,plan,body);
      if (step.kind === "continue") plan=step.plan;
      else {assert.equal(step.kind,"complete");if(step.kind === "complete") assert.deepEqual(step.result,{kind:"threadLoaded",threadId:ctx.threadId,settings:ctx.settings});}
    }
    const page:Operation={kind:"readHistory",threadId:resume.threadId,order:"desc"};
    plan=runtimePlan(ctx,page);
    assert.equal(call(plan).method,"v2.session.messages");
    const firstPage=historyResponse(ctx,page,plan,{data:fixture.history.data,cursor:{next:"opaque:next/+="}});
    assert.ok(firstPage.result.items.length);
    const older={...page,cursor:firstPage.result.nextCursor}, olderPlan=runtimePlan(ctx,older);
    assert.deepEqual(call(olderPlan).params,{path:{sessionID:resume.threadId},query:{limit:"40",cursor:"opaque:next/+="}});
    assert.equal(response(ctx,older,olderPlan,{data:[]}).kind,"complete");
    const submit:Operation={kind:"submitTurn",threadId:resume.threadId,sendId:`continue-${epoch}`,input:ctx.claimedSends[0].input,settings:ctx.settings};
    ctx.claimedSends=[{sendId:submit.sendId,threadId:submit.threadId,input:submit.input}];
    plan=runtimePlan(ctx,submit);
    assert.equal(call(plan).method,"v2.session.prompt");
    assert.equal(call(plan).target?.threadId,resume.threadId);
    assert.throws(()=>runtimePlan(ctx,submit),{code:"provider_refused"});
  }
});
check("recorded stream maps delivery, tool lifecycle, text, forms and usage",()=>{
  const {ctx,frames}=prepared("v2-stream"), reduced=runtimeReduce(ctx,null,frames), events=reduced.events;
  assert.equal(events.filter(e=>e.kind === "sendEvidence").length,1);
  assert.equal(events.filter(e=>e.kind === "usage").length,2);
  assert.equal(events.filter(e=>e.kind === "turnState" && e.state === "idle").length,1);
  const items=events.filter(e=>e.kind === "chatItem" || e.kind === "chatItemPatch");
  assert.equal(items.findLast(e=>e.item.toolName === "bash")?.item.toolStatus,"completed");
  assert.match(items.findLast(e=>e.item.toolName === "bash")?.item.toolResult ?? "",/fixture-tool/);
  assert.equal(items.findLast(e=>e.item.type === "assistant")?.item.content,"Fixture tool turn complete.");
  assert.ok(items.filter(e=>e.item.type === "assistant" || e.item.type === "thinking").every(e=>e.kind === "chatItem"));
  assert.equal(events.filter(e=>e.kind === "prompt").length,2);
  const history=v2History(fixture.history.data);
  for (const final of items.filter(e=>e.item.type !== "user")) if (final.item.toolStatus === "completed" || final.item.content === "Fixture tool turn complete.") assert.ok(history.some(row=>row.id === final.item.id));
  assert.equal(runtimeReduce(ctx,reduced.state,frames).events.length,0);
});
check("returns to working only when the active turn's final prompt settles",()=>{
  const {ctx,frames}=prepared("v2-prompt-turn-state");
  ctx.activeTurnId="active-turn";
  const frame=(type:string)=>frames.find(frame=>(frame.params as Record<string,JsonValue>).type === type)!;
  const permission=frame("permission.asked"), form=frame("form.created");
  const asked=runtimeReduce(ctx,null,[frame("session.execution.started"),permission,form]);
  assert.deepEqual(asked.events.filter(event=>event.kind === "turnState").map(event=>event.state),["working","needs_input","needs_input"]);

  const first=runtimeReduce(ctx,asked.state,[frame("permission.replied")]);
  assert.deepEqual(first.events.map(event=>event.kind),["promptResolved"]);
  const last=runtimeReduce(ctx,first.state,[frame("form.replied")]);
  assert.deepEqual(last.events.filter(event=>event.kind === "turnState"),[
    {kind:"turnState",threadId:ctx.threadId,turnId:"active-turn",state:"working"},
  ]);
  assert.equal(runtimeReduce(ctx,last.state,[frame("form.replied")]).events.length,0);

  const ended=runtimeReduce(ctx,asked.state,[frame("session.execution.succeeded"),frame("permission.replied"),frame("form.replied")]);
  assert.deepEqual(ended.events.filter(event=>event.kind === "turnState").map(event=>event.state),["idle"]);
});
check("resolves the exact recorded permission request even without a turn id",()=>{
  const {ctx,frames}=prepared("v2-permission-reply");
  delete ctx.streamWindow;
  const asked=frames.find(frame=>frame.kind === "request" && frame.method === "permission.asked");
  const replied=frames.find(frame=>(frame.params as Record<string,JsonValue>).type === "permission.replied");
  assert.ok(asked?.kind === "request" && replied);
  const pending=runtimeReduce(ctx,null,[asked]);
  const [prompt]=pending.events;
  assert.ok(prompt.kind === "prompt" && prompt.permission);
  assert.equal(prompt.requestId,asked.requestId);
  const settled=runtimeReduce(ctx,pending.state,[replied]);
  assert.deepEqual(settled.events,[{kind:"promptResolved",threadId:ctx.threadId,requestId:asked.requestId}]);
  assert.deepEqual(runtimeReduce(ctx,settled.state,[replied]).events,[]);
});
check("settles an owned quota error once with a balance notice and API error row",()=>{
  const {ctx,frames}=prepared("v2-provider-quota");
  ctx.activeTurnId="quota-turn";
  const started=copy(frames.find(frame=>(frame.params as Record<string,JsonValue>).type === "session.execution.started")!);
  const quota=copy(started), params=quota.params as Record<string,JsonValue>;
  params.id="quota-error";
  params.type="session.error";
  params.durable={aggregateID:ctx.threadId!,seq:3,version:1};
  const error={type:"provider.quota",status:402,body:{error:{type:"insufficient_balance_error",message:"Insufficient Balance"}}};
  const working=runtimeReduce(ctx,null,[started]);
  params.data={sessionID:"foreign-session",error};
  const foreign=runtimeReduce(ctx,working.state,[quota]);
  assert.deepEqual(foreign.events,[]);
  params.data={sessionID:ctx.threadId!,error};
  const failed=runtimeReduce(ctx,foreign.state,[quota]);
  assert.deepEqual(failed.events,[
    {kind:"notice",threadId:ctx.threadId,message:"Provider balance or quota is exhausted — top up or switch model"},
    {kind:"chatItem",threadId:ctx.threadId,item:{id:"quota-turn:error",seq:(ctx.restoredRowOrdinal ?? 0)+1,type:"system",systemSubtype:"api_error",toolFlowId:"quota-turn",content:"Provider balance or quota is exhausted — top up or switch model"}},
    {kind:"turnState",threadId:ctx.threadId,turnId:"quota-turn",state:"idle",detail:"failed"},
  ]);
  params.id="execution-failed-after-quota";
  params.type="session.execution.failed";
  params.durable={aggregateID:ctx.threadId!,seq:4,version:1};
  assert.deepEqual(runtimeReduce(ctx,failed.state,[quota]).events,[]);
});
check("classifies expired OpenCode Console key on free Zen models in live events and reloaded history without affecting third-party providers",()=>{
  const {ctx,frames}=prepared("v2-expired-console-key");
  ctx.settings={model:"opencode/beam-free"};
  ctx.activeTurnId="expired-turn";
  const started=copy(frames.find(frame=>(frame.params as Record<string,JsonValue>).type === "session.execution.started")!);
  const failure=copy(started), params=failure.params as Record<string,JsonValue>;
  const rawMessage="This API key has expired. Create a new API key in OpenCode Console and replace it in your client or secret store. Signing in again will not renew this key. Manage your API keys at https://opencode.ai/console/account#api-keys.";
  const error={
    type:"provider.auth",
    status:401,
    message:rawMessage,
    response:{body:JSON.stringify({error:{type:"authentication_error",code:"api_key_expired",message:rawMessage}})},
  };
  params.id="expired-key-event";
  params.type="session.execution.failed";
  params.durable={aggregateID:ctx.threadId!,seq:3,version:1};
  params.data={sessionID:ctx.threadId!,error};
  const working=runtimeReduce(ctx,null,[started]);
  const failed=runtimeReduce(ctx,working.state,[failure]);
  const notice=failed.events.find(event=>event.kind === "notice");
  const item=failed.events.find(event=>event.kind === "chatItem")?.item;
  assert.ok(notice && notice.kind === "notice" && notice.message.includes("opencode auth login") && notice.message.includes("opencode auth logout"));
  assert.equal(item?.systemSubtype,"api_error");
  assert.deepEqual((item?.toolInput as {remediation?:unknown})?.remediation,{
    code:"api_key_expired",
    title:"Stored OpenCode Console key has expired",
    message:"Your stored OpenCode Console key has expired. Sign in again with opencode auth login, or remove the key with opencode auth logout to use free models anonymously.",
    commands:[
      {label:"Sign in again",command:"opencode auth login"},
      {label:"Remove key to use free models anonymously",command:"opencode auth logout"},
    ],
    retry:true,
    rawDetail:rawMessage,
  });

  const history=v2History([{
    id:"msg_expired",type:"assistant",time:{created:1795648339203,completed:1795648339392},
    model:{providerID:"opencode",id:"beam-free"},content:[],finish:"error",error,
  }]);
  assert.equal(history.length,1);
  assert.equal(history[0].systemSubtype,"api_error");
  assert.deepEqual(history[0].toolInput,item?.toolInput);

  const foreignProvider=prepared("v2-third-party-auth-error");
  foreignProvider.ctx.settings={model:"deepseek/deepseek-chat"};
  foreignProvider.ctx.activeTurnId="third-party-turn";
  const thirdPartyFailure=copy(failure);
  const thirdPartyParams=thirdPartyFailure.params as Record<string,JsonValue>;
  thirdPartyParams.id="third-party-auth";
  thirdPartyParams.data={sessionID:foreignProvider.ctx.threadId!,error:{type:"provider.auth",status:401,message:"Invalid DeepSeek API key",body:{error:{type:"authentication_error",code:"invalid_api_key"}}}};
  const thirdPartyReduced=runtimeReduce(foreignProvider.ctx,null,[thirdPartyFailure]);
  const thirdPartyItem=thirdPartyReduced.events.find(event=>event.kind === "chatItem")?.item;
  assert.equal(thirdPartyItem?.content,"Invalid DeepSeek API key");
  assert.equal(thirdPartyItem?.toolInput,undefined);
});
check("recorded thinking, shell and text stay reconcilable across an active interrupt",()=>{
  const ctx=loaded("v2-stream-and-stop"), {frames,interrupt}=fixture.streamAndInterrupt;
  const type=(frame:RuntimeFrame)=>(frame.params as Record<string,JsonValue>).type;
  const firstEnd=frames.findIndex(frame=>type(frame) === "session.execution.succeeded");
  assert.ok(firstEnd > 0);
  ctx.activeTurnId="first";
  const first=runtimeReduce(ctx,null,frames.slice(0,firstEnd+1));
  const snapshots=first.events.filter(e=>e.kind === "chatItem").map(e=>e.item);
  const thinking=snapshots.findLast(item=>item.type === "thinking");
  const text=snapshots.findLast(item=>item.type === "assistant");
  const tool=snapshots.findLast(item=>item.type === "tool_call");
  assert.equal(thinking?.content,"Thinking before tool.");
  assert.equal(text?.content,"Fixture response after shell.");
  assert.equal(tool?.toolStatus,"completed");
  assert.equal(tool?.toolResult?.trim(),"fixture-stream");
  assert.deepEqual(snapshots.filter(item=>item.id === tool?.id).map(item=>item.toolStatus),["pending","running","running","completed"]);
  assert.ok(snapshots.filter(item=>item.id === tool?.id).every(item=>item.seq === tool?.seq));
  assert.deepEqual(first.events.filter(e=>e.kind === "chatItemAppend").map(e=>[e.itemId,e.offset,e.content]),[
    [thinking?.id,0,"Thinking before tool."],[text?.id,0,"Fixture response after shell."],
  ]);
  assert.ok(first.events.every(e=>e.kind !== "notice" && e.kind !== "chatItemPatch"));

  ctx.activeTurnId="second";
  ctx.activeTurns=[{threadId:ctx.threadId!,turnId:"second"}];
  const nextFrames=frames.slice(firstEnd+1);
  assert.equal(type(nextFrames[0]),"session.execution.started");
  const lateFrameTypes=["session.reasoning.delta","session.text.delta","session.tool.progress"];
  const late=lateFrameTypes.map(eventType=>{
    const frame=copy(frames.find(frame=>type(frame) === eventType)!);
    (frame.params as Record<string,JsonValue>).id=`late-${eventType}`;
    return frame;
  });
  const working=runtimeReduce(ctx,first.state,[nextFrames[0],...late]);
  assert.deepEqual(working.events,[{kind:"turnState",threadId:ctx.threadId,turnId:"second",state:"working"}]);

  // The host retains the transport and reducer state across a QuickJS reset.
  const reset={...ctx,tabId:"v2-stream-and-stop-reset"};
  assert.equal(binding(reset).protocol,undefined);
  const stop:Operation={kind:"interrupt",threadId:ctx.threadId!,activeTurnId:"second"};
  const plan=runtimePlan(reset,stop);
  assert.deepEqual(call(plan),{
    method:"session.abort",target:{threadId:ctx.threadId,turnId:"second"},
    params:{path:{sessionID:ctx.threadId}},
  });
  const manifest=JSON.parse(fs.readFileSync(new URL("../plugin.json",import.meta.url),"utf8"));
  const transport=manifest.capabilities.agentRuntime.httpSse;
  assert.deepEqual(transport.alternatives[0].routes[call(plan).method],{method:"POST",path:"/api/session/{sessionID}/interrupt"});
  assert.deepEqual(transport.routes[call(plan).method],{method:"POST",path:"/session/{sessionID}/abort"});
  assert.throws(()=>runtimePlan(reset,{...stop,threadId:"foreign"}),{code:"binding_mismatch"});
  assert.deepEqual(response(reset,stop,plan,interrupt),{kind:"complete",result:{kind:"done"},events:[]});
  assert.equal(response(reset,stop,plan,{interrupted:"true"}).kind,"refused");
  const completed=runtimeReduce(reset,working.state,nextFrames.slice(1));
  assert.deepEqual(completed.events,[{kind:"turnState",threadId:ctx.threadId,turnId:"second",state:"idle",detail:"interrupted"}]);
  assert.deepEqual(runtimeReduce(reset,completed.state,nextFrames.slice(1)).events,[]);
});
check("bookkeeping can reestablish a lost mapper and page history in ascending order",()=>{
  const ctx={...copy(fixture.context),tabId:"v2-bookkeeping",settings:{}};
  const threadId=ctx.threadId!;
  const resume:Operation={kind:"resumeThread",threadId,instructions:"opaque recovery",settings:ctx.settings};
  const health=runtimePlan(ctx,resume);
  assert.equal(call(health).method,"health");
  assert.equal(response(ctx,resume,health,{version:"2.3.0"}).kind,"refused");
  const get=continued(response(ctx,resume,health,fixture.health));
  assert.equal(call(get).method,"v2.session.get");
  const instructions=continued(response(ctx,resume,get,fixture.session));
  assert.equal(call(instructions).method,"v2.session.instructions");
  assert.equal(response(ctx,resume,instructions,null).kind,"complete");

  const read:Operation={kind:"readHistory",threadId,order:"asc"};
  const plan=runtimePlan(ctx,read);
  assert.deepEqual(call(plan).params,{path:{sessionID:threadId},query:{limit:"40",order:"asc"}});
  const page=response(ctx,read,plan,{data:[...fixture.history.data].reverse(),cursor:{next:"opaque-next"}});
  if(page.kind !== "complete" || page.result.kind !== "historyPage") throw new Error("history page required");
  assert.equal(page.result.order,"asc");
  assert.deepEqual(page.result.items,v2History(fixture.history.data));
  const following={...read,cursor:page.result.nextCursor};
  const second=runtimePlan(ctx,following);
  assert.deepEqual(call(second).params,{path:{sessionID:threadId},query:{limit:"40",cursor:"opaque-next"}});
  assert.equal(historyResponse(ctx,following,second,{data:[],cursor:{}}).result.kind,"historyPage");
});
check("the newest history page reports a lost turn end only when the session is not active",()=>{
  const ctx=loaded("v2-lost-end"), threadId=ctx.threadId!, read:Operation={kind:"readHistory",threadId,order:"desc"};
  const events=(active:unknown)=>historyResponse(ctx,read,runtimePlan(ctx,read),{data:fixture.history.data,cursor:{next:"older"}},active).events ?? [];
  const ended=(active:unknown)=>events(active).filter(event=>event.kind === "turnState");
  assert.deepEqual(ended({data:{}}),[{kind:"turnState",threadId,state:"idle"}]);
  assert.deepEqual(ended({data:{[threadId]:{type:"running"}}}),[]);
  assert.deepEqual(ended({data:null}),[],"an unreadable status proves nothing");
});
check("bookkeeping serializes untracked text and bounds retained tool payloads",()=>{
  const ctx=loaded("v2-bookkeeping-state");
  delete ctx.activeTurnId;
  ctx.activeTurns=[];
  const frames=fixture.streamAndInterrupt.frames;
  const frame=(type:string)=>copy(frames.find(frame=>(frame.params as Record<string,JsonValue>).type === type)!);
  const vector=(frame:RuntimeFrame)=>frame.params as {data:Record<string,JsonValue>};
  const strictJson=(value:unknown)=>JSON.stringify(value,(_key,entry)=>{
    assert.notEqual(entry,undefined);
    return entry;
  });
  const source=frame("session.text.started");
  const text=runtimeReduce(ctx,null,[source]);
  assert.equal(text.events[0]?.kind,"chatItem");
  strictJson(text);

  ctx.activeTurnId="tool-turn";
  const called=frame("session.tool.called"), success=frame("session.tool.success");
  const large="工具".repeat(50_000);
  vector(called).data.input={data:large};
  vector(success).data.content=[{type:"text",text:large}];
  const running=runtimeReduce(ctx,text.state,[frame("session.tool.input.started"),called]);
  const row=running.events.filter(event=>event.kind === "chatItem").at(-1)?.item;
  assert.equal(row?.toolStatus,"running");
  assert.deepEqual(row?.toolInput,{data:large});
  assert.ok(Buffer.byteLength(strictJson(running.state)) <= 240*1024);
  const reduced=runtimeReduce(ctx,running.state,[success]);
  const completed=reduced.events.find(event=>event.kind === "chatItem")?.item;
  assert.equal(completed?.id,row?.id);
  assert.equal(completed?.toolStatus,"completed");
  assert.equal(completed?.toolResult,large);
  assert.ok(Buffer.byteLength(strictJson(reduced.state)) <= 240*1024);
  assert.ok(!strictJson(reduced.state).includes(large));
  assert.deepEqual(runtimeReduce(ctx,reduced.state,[success]).events,[]);
});
check("live v2 rows retain the provider event time that first created them",()=>{
  const {ctx,frames}=prepared("v2-live-provider-time");
  const frame=(type:string)=>copy(frames.find(frame=>(frame.params as Record<string,JsonValue>).type === type)!);
  const stamp=(source:RuntimeFrame,created:number,id:string)=>{
    const params=source.params as Record<string,JsonValue>;
    params.created=created;
    params.id=id;
    return source;
  };
  const textStarted=stamp(frame("session.text.started"),10_000,"time-text-started");
  const textEnded=stamp(frame("session.text.ended"),11_000,"time-text-ended");
  const started=runtimeReduce(ctx,null,[textStarted]);
  const firstText=started.events.find(event=>event.kind === "chatItem")!;
  assert.equal(firstText.kind === "chatItem" ? firstText.item.timestamp : undefined,new Date(10_000).toISOString());
  const ended=runtimeReduce(ctx,started.state,[textEnded]);
  const finalText=ended.events.find(event=>event.kind === "chatItem")!;
  assert.equal(finalText.kind === "chatItem" ? finalText.item.timestamp : undefined,new Date(10_000).toISOString());

  const inputStarted=stamp(frame("session.tool.input.started"),20_000,"time-tool-started");
  const called=stamp(frame("session.tool.called"),21_000,"time-tool-called");
  const success=stamp(frame("session.tool.success"),22_000,"time-tool-success");
  const running=runtimeReduce(ctx,ended.state,[inputStarted,called]);
  const firstTool=running.events.filter(event=>event.kind === "chatItem").at(-1)!;
  assert.equal(firstTool.kind === "chatItem" ? firstTool.item.timestamp : undefined,new Date(20_000).toISOString());
  const completed=runtimeReduce(ctx,running.state,[success]);
  const finalTool=completed.events.find(event=>event.kind === "chatItem")!;
  assert.equal(finalTool.kind === "chatItem" ? finalTool.item.timestamp : undefined,new Date(20_000).toISOString());
});
check("recorded resumed turn keeps reasoning and text with the same ordinal in separate rows",()=>{
  const ctx=loaded("v2-resumed-fragments"), capture=fixture.sameMessageFragments;
  ctx.activeTurnId="resumed-turn";
  let state:JsonValue=null;
  const events=capture.frames.flatMap(frame=>{
    const reduced=runtimeReduce(ctx,state,[frame]);
    state=reduced.state;
    return reduced.events;
  });
  const rows=events.filter(event=>event.kind === "chatItem").map(event=>event.item);
  const thinking=rows.findLast(row=>row.type === "thinking");
  const answer=rows.findLast(row=>row.type === "assistant");
  assert.equal(thinking?.content,"Fixture reasoning.");
  assert.equal(answer?.content,"Fixture final.");
  assert.notEqual(thinking?.id,answer?.id);
  assert.deepEqual(events.filter(event=>event.kind === "chatItemAppend").map(event=>[event.itemId,event.offset,event.content]),[
    [thinking?.id,0,"Fixture reasoning."],[answer?.id,0,"Fixture final."],
  ]);
  assert.deepEqual(events.at(-1),{kind:"turnState",threadId:ctx.threadId,turnId:"resumed-turn",state:"idle"});
  const history=v2History(capture.history.data).filter(row=>row.type === "assistant" || row.type === "thinking");
  assert.deepEqual(history.map(row=>[row.id,row.type,row.content]),[thinking,answer].map(row=>[row?.id,row?.type,row?.content]));
});
check("fresh default session accepts a second send after default effort confirmation",()=>{
  const ctx=initialized("v2-default-second-send","deepseek/deepseek-flash");
  ctx.threadId=undefined;
  const open:Operation={kind:"openThread",instructions:"opaque instructions",settings:ctx.settings};
  let plan=runtimePlan(ctx,open);
  assert.deepEqual((call(plan).params as Record<string,JsonValue>).body,{
    location:{directory:ctx.cwd},permissions:[{action:"*",resource:"*",effect:"ask"}],model:{providerID:"deepseek",id:"deepseek-flash"},
  });
  plan=continued(response(ctx,open,plan,fixture.session));
  assert.equal(response(ctx,open,plan,null).kind,"complete");
  ctx.threadId=fixture.context.threadId;
  const first:Operation={kind:"submitTurn",threadId:ctx.threadId!,sendId:"send-owned",input:ctx.claimedSends[0].input,settings:ctx.settings};
  plan=runtimePlan(ctx,first);
  const id=String(((call(plan).params as Record<string,JsonValue>).body as Record<string,JsonValue>).id);
  const frames=JSON.parse(JSON.stringify(fixture.frames).replaceAll("@message",id)) as RuntimeFrame[];
  for (const frame of frames) {
    const event=frame.params as Record<string,JsonValue>;
    if(event.type === "session.step.started") (event.data as Record<string,JsonValue>).model={providerID:"deepseek",id:"deepseek-flash",variant:"default"};
  }
  ctx.streamWindow={frameSequences:frames.map((_,i)=>101+i),turnRequests:[{sendId:first.sendId,turnId:id,afterSequence:100,written:true}]};
  assert.equal(response(ctx,first,plan,JSON.parse(JSON.stringify(fixture.receipt).replaceAll("@message",id))).kind,"complete");
  const reduced=runtimeReduce(ctx,null,frames);
  assert.ok(reduced.events.some(e=>e.kind === "turnState" && e.state === "idle"));
  for(const event of reduced.events) if(event.kind === "controlsConfirmed") ctx.settings={...ctx.settings,...event.settings};
  assert.deepEqual(ctx.settings,{model:"deepseek/deepseek-flash",effort:"default"});
  ctx.claimedSends=[{...ctx.claimedSends[0],sendId:"second-send"}];
  const second:Operation={...first,sendId:"second-send",settings:ctx.settings};
  const secondCall=call(runtimePlan(ctx,second)), secondBody=(secondCall.params as {body:{id:string}}).body;
  assert.equal(secondCall.method,"v2.session.prompt");
  assert.deepEqual(secondCall.params,{path:{sessionID:ctx.threadId},body:{id:secondBody.id,text:second.input.text,files:[]}});
  for(const effort of [undefined,"","default",null]) assert.deepEqual(v2Model(copy({model:ctx.settings.model,effort}) as RuntimeSettings),{providerID:"deepseek",id:"deepseek-flash"});
  for(const settings of [{model:ctx.settings.model,effort:"high"},{model:"another/model",effort:"default"}]) {
    assert.equal(runtimePlan(ctx,{...second,sendId:"changed-settings",settings}).action.kind,"refused");
  }
  binding(ctx).settings={model:ctx.settings.model,effort:"high"};
  assert.equal(runtimePlan(ctx,{...second,sendId:"clear-effort"}).action.kind,"refused");
});
check("durable receipts acknowledge input while late stream events prove delivery",()=>{
  const {ctx,op,plan,receipt,frames}=prepared("v2-receipt"), step=response(ctx,op,plan,receipt);
  assert.equal(step.kind,"complete");if(step.kind !== "complete") throw new Error("complete required");
  assert.equal(step.events?.filter(e=>e.kind === "sendEvidence").length,undefined);
  assert.equal(runtimeReduce(ctx,null,frames).events.filter(e=>e.kind === "sendEvidence").length,1);
  assert.throws(()=>runtimePlan(ctx,op));
  const bad=prepared("v2-receipt-foreign");
  assert.equal(response(bad.ctx,bad.op,bad.plan,JSON.parse(JSON.stringify(bad.receipt).replaceAll("ses_owned","ses_foreign"))).kind,"refused");
});
function nativeFrame(ctx:RuntimeContext,type:string,seq:number,data:Record<string,JsonValue>={}):RuntimeFrame {
  const source=copy(fixture.frames.find(frame=>(frame.params as Record<string,JsonValue>).type === type)
    ?? fixture.frames.find(frame=>(frame.params as Record<string,JsonValue>).type === "session.execution.succeeded")!);
  const params=source.params as Record<string,JsonValue>;
  params.id=`native-${seq}-${type}`;params.type=type;
  params.durable={aggregateID:ctx.threadId!,seq,version:1};
  params.data={...(params.data as object),sessionID:ctx.threadId!,...data};
  return source;
}
function nativeSteers(tab:string) {
  const {ctx,id}=prepared(tab);
  ctx.activeTurnId=id;
  let state=runtimeReduce(ctx,null,[nativeFrame(ctx,"session.execution.started",2),nativeFrame(ctx,"session.instructions.updated",3),nativeFrame(ctx,"session.instructions.updated",4)]).state;
  const steers=["first","second"].map((suffix,index)=>{
    const op:Extract<Operation,{kind:"submitTurn"}>={kind:"submitTurn",threadId:ctx.threadId!,sendId:`steer-${suffix}`,activeTurnId:id,input:{text:`opaque ${suffix}`,attachments:[]},settings:ctx.settings};
    ctx.claimedSends.push({sendId:op.sendId,threadId:op.threadId,input:op.input});
    const plan=runtimePlan(ctx,op), body=(call(plan).params as {body:{id:string;delivery:string}}).body;
    assert.equal(body.delivery,"steer");
    assert.deepEqual(call(plan).target,{threadId:ctx.threadId,turnId:id});
    ctx.streamWindow!.turnRequests!.push({sendId:op.sendId,turnId:id,afterSequence:100,written:true});
    const enqueued=nativeFrame(ctx,"session.inbox.enqueued",5+index,{inboxID:body.id,item:{type:"user",delivery:"steer",payload:{text:op.input.text}}});
    const delivered=nativeFrame(ctx,"session.inbox.delivered",8+index,{inboxID:body.id});
    return {op,plan,id:body.id,enqueued,delivered};
  });
  const reduce=(frames:RuntimeFrame[])=>{
    ctx.streamWindow!.frameSequences=frames.map((_,index)=>201+index);
    const reduced=runtimeReduce(ctx,state,frames);state=reduced.state;return reduced.events;
  };
  return {ctx,id,steers,reduce};
}
check("native steers join a running execution once at promotion, in order, without a second prompt turn",()=>{
  const {ctx,id,steers,reduce}=nativeSteers("v2-native-boundary");
  for (const steer of steers) {
    const receipt={data:{id:steer.id,sessionID:ctx.threadId,type:"user",delivery:"steer",payload:{text:steer.op.input.text}}};
    const accepted=response(ctx,steer.op,steer.plan,receipt);
    assert.equal(accepted.kind,"complete");
    if (accepted.kind !== "complete") throw new Error("complete required");
    assert.equal(accepted.events?.length,undefined);
  }
  assert.equal(reduce([nativeFrame(ctx,"session.instructions.updated",7),...steers.map(steer=>steer.enqueued)]).filter(event=>event.kind === "sendEvidence").length,0);
  assert.equal(reduce([steers[1].delivered]).length,0,"a late earlier promotion retains arrival order");
  const events=reduce([steers[0].delivered]);
  assert.deepEqual(events.filter(event=>event.kind === "sendEvidence").map(event=>[event.sendId,event.turnId]),steers.map(steer=>[steer.op.sendId,id]));
  assert.deepEqual(events.filter(event=>event.kind === "chatItem").map(event=>event.item.content),["opaque first","opaque second"]);
  assert.equal(events.some(event=>event.kind === "turnState" && event.state === "idle"),false);
  assert.equal(reduce(steers.flatMap(steer=>[steer.enqueued,steer.delivered])).length,0);
});
check("native promotion after succession belongs to the new execution and stale terminal events cannot stop it",()=>{
  const {ctx,id,steers,reduce}=nativeSteers("v2-native-successor");
  const ended=nativeFrame(ctx,"session.execution.succeeded",7);
  assert.deepEqual(reduce([ended]).filter(event=>event.kind === "turnState").map(event=>[event.turnId,event.state]),[[id,"idle"]]);
  const started=nativeFrame(ctx,"session.execution.started",8), next=`${ctx.threadId}:execution:${(started.params as Record<string,JsonValue>).id}`;
  assert.deepEqual(reduce([started]).filter(event=>event.kind === "turnState").map(event=>[event.turnId,event.state]),[[next,"working"]]);
  const delivered=steers.map((steer,index)=>nativeFrame(ctx,"session.inbox.delivered",10+index,{inboxID:steer.id}));
  assert.equal(reduce(delivered).filter(event=>event.kind === "sendEvidence").length,0,"promotion alone has no payload identity");
  const events=reduce([nativeFrame(ctx,"session.instructions.updated",9),...steers.map(steer=>steer.enqueued)]);
  assert.deepEqual(events.filter(event=>event.kind === "sendEvidence").map(event=>event.turnId),[next,next]);
  const stale=nativeFrame(ctx,"session.execution.failed",6);
  assert.deepEqual(reduce([stale]).filter(event=>event.kind === "turnState"),[]);
  const ambiguous=nativeFrame(ctx,"session.execution.failed",11);
  delete (ambiguous.params as Record<string,JsonValue>).durable;
  assert.deepEqual(reduce([ambiguous]).filter(event=>event.kind === "turnState"),[]);
  assert.deepEqual(reduce([nativeFrame(ctx,"session.execution.succeeded",12)]).filter(event=>event.kind === "turnState").map(event=>[event.turnId,event.state]),[[next,"idle"]]);
});
check("native steers keep uncertain and foreign input unconfirmed and accept exact promotion without an HTTP receipt",()=>{
  for (const mode of ["foreign","unwritten","prewrite","lost-response","rebind","ambiguous-execution","late-promotion","wrong-delivery","compacting-execution","evicted-terminal"]) {
    const {ctx,steers,reduce}=nativeSteers(`v2-native-${mode}`);
    if (mode === "unwritten") for (const witness of ctx.streamWindow!.turnRequests!) witness.written=false;
    if (mode === "prewrite") for (const witness of ctx.streamWindow!.turnRequests!) witness.afterSequence=999;
    if (mode === "lost-response") for (const witness of ctx.streamWindow!.turnRequests!) {witness.written=false;witness.handedOff=true;}
    const frames=[nativeFrame(ctx,"session.instructions.updated",7),...steers.flatMap(steer=>[steer.enqueued,steer.delivered])];
    if (mode === "compacting-execution") {
      const compact=nativeFrame(ctx,"session.compaction.started",4);
      delete (compact.params as Record<string,JsonValue>).durable;
      reduce([compact]);
      frames[0]=nativeFrame(ctx,"session.execution.started",7);
    }
    if (mode === "evicted-terminal") {
      reduce([nativeFrame(ctx,"session.execution.succeeded",7),...Array.from({length:33},(_,index)=>nativeFrame(ctx,"session.execution.succeeded",10+index))]);
      frames.shift();
    }
    if (mode === "foreign") for (const frame of frames) (frame.params as {data:Record<string,JsonValue>}).data.sessionID="foreign";
    if (mode === "rebind") ctx.epoch++;
    if (mode === "wrong-delivery") for (const steer of steers) ((steer.enqueued.params as Record<string,JsonValue>).data as {item:Record<string,JsonValue>}).item.delivery="queue";
    if (mode === "ambiguous-execution") reduce([nativeFrame(ctx,"session.execution.succeeded",7)]);
    if (mode === "late-promotion") reduce([nativeFrame(ctx,"session.execution.succeeded",10)]);
    assert.equal(reduce(frames).filter(event=>event.kind === "sendEvidence").length,["lost-response","late-promotion"].includes(mode) ? 2 : 0,mode);
  }
});
check("a successor start preceding the old terminal on the transport cannot attribute promotion to the old run",()=>{
  const {ctx,steers,reduce}=nativeSteers("v2-native-early-successor");
  const started=nativeFrame(ctx,"session.execution.started",8), next=`${ctx.threadId}:execution:${(started.params as Record<string,JsonValue>).id}`;
  assert.deepEqual(reduce([started]).filter(event=>event.kind === "turnState").map(event=>[event.turnId,event.state]),[[next,"working"]]);
  assert.deepEqual(reduce([nativeFrame(ctx,"session.execution.succeeded",7)]).filter(event=>event.kind === "turnState"),[]);
  const events=reduce([nativeFrame(ctx,"session.instructions.updated",9),...steers.map(steer=>steer.enqueued),...steers.map((steer,index)=>nativeFrame(ctx,"session.inbox.delivered",10+index,{inboxID:steer.id}))]);
  assert.deepEqual(events.filter(event=>event.kind === "sendEvidence").map(event=>event.turnId),[next,next]);
});
check("late lower native successor sequences cannot retrospectively change an accepted delivery",()=>{
  const {ctx,steers,reduce}=nativeSteers("v2-native-late-start");
  const early=[...steers.map(steer=>steer.enqueued),nativeFrame(ctx,"session.instructions.updated",7),...steers.map((steer,index)=>nativeFrame(ctx,"session.inbox.delivered",10+index,{inboxID:steer.id}))];
  assert.equal(reduce(early).filter(event=>event.kind === "sendEvidence").length,0,"missing ingress sequences retain uncertainty");
  reduce([nativeFrame(ctx,"session.execution.succeeded",12)]);
  const started=nativeFrame(ctx,"session.execution.started",8), next=`${ctx.threadId}:execution:${(started.params as Record<string,JsonValue>).id}`;
  const events=reduce([started,nativeFrame(ctx,"session.instructions.updated",9)]);
  assert.deepEqual(events.filter(event=>event.kind === "sendEvidence").map(event=>event.turnId),[next,next]);
  assert.deepEqual(events.filter(event=>event.kind === "turnState"),[],"late start must not reopen foreground");
});
check("retired uncertain claims cannot indefinitely block later exact promotions",()=>{
  for (const retired of [false,true]) {
    const {ctx,steers,reduce}=nativeSteers(`v2-native-retired-${retired}`);
    const frames=[nativeFrame(ctx,"session.instructions.updated",5),steers[1].enqueued,nativeFrame(ctx,"session.instructions.updated",7),nativeFrame(ctx,"session.instructions.updated",8),steers[1].delivered];
    assert.equal(reduce(frames).filter(event=>event.kind === "sendEvidence").length,0,"eligible earlier claim retains ordering");
    if (retired) {
      ctx.claimedSends=ctx.claimedSends.filter(claim=>claim.sendId !== steers[0].op.sendId);
      ctx.streamWindow!.turnRequests=ctx.streamWindow!.turnRequests!.filter(witness=>witness.sendId !== steers[0].op.sendId);
    }
    const events=retired ? reduce([]) : reduce([nativeFrame(ctx,"session.execution.succeeded",10)]);
    assert.deepEqual(events.filter(event=>event.kind === "sendEvidence").map(event=>event.sendId),[steers[1].op.sendId]);
  }
});
check("uncertain steers do not choose the foreground identity of a later primary prompt",()=>{
  const {ctx,reduce}=nativeSteers("v2-native-next-primary");
  reduce([nativeFrame(ctx,"session.execution.succeeded",7)]);
  delete ctx.activeTurnId;
  const op:Extract<Operation,{kind:"submitTurn"}>={kind:"submitTurn",threadId:ctx.threadId!,sendId:"next-primary",input:{text:"opaque next",attachments:[]},settings:ctx.settings};
  ctx.claimedSends.push({sendId:op.sendId,threadId:op.threadId,input:op.input});
  const plan=runtimePlan(ctx,op), id=(call(plan).params as {body:{id:string}}).body.id;
  ctx.streamWindow!.turnRequests=ctx.streamWindow!.turnRequests!.filter(witness=>witness.sendId.startsWith("steer-"));
  ctx.streamWindow!.turnRequests.push({sendId:op.sendId,turnId:id,afterSequence:100,written:true});
  const events=reduce([nativeFrame(ctx,"session.execution.started",8),nativeFrame(ctx,"session.execution.succeeded",12)]);
  assert.deepEqual(events.filter(event=>event.kind === "turnState").map(event=>[event.turnId,event.state]),[[id,"working"],[id,"idle"]]);
});
check("foreign, prewrite, stale launch and unwritten streams cannot prove delivery",()=>{
  for (const kind of ["foreign","prewrite","unwritten","wrong-directory"]) {
    const {ctx,frames}=prepared(`v2-${kind}`);
    if(kind === "foreign") for(const f of frames) f.params=JSON.parse(JSON.stringify(f.params).replaceAll("ses_owned","ses_foreign"));
    if(kind === "wrong-directory") for(const f of frames) f.params=JSON.parse(JSON.stringify(f.params).replaceAll("/fixture","/foreign"));
    if(kind === "prewrite") ctx.streamWindow!.frameSequences=frames.map((_,i)=>i);
    if(kind === "unwritten") ctx.streamWindow!.turnRequests![0].written=false;
    assert.equal(runtimeReduce(ctx,null,frames).events.filter(e=>e.kind === "sendEvidence").length,0);
  }
});
check("permission and form responses retain exact request identities",()=>{
  const ctx=loaded("v2-answers");
  for(const frame of fixture.frames.filter(f=>f.kind === "request")) {
    if(frame.kind !== "request") throw new Error("request required");
    ctx.pendingRequest={requestId:frame.requestId,method:frame.method,params:frame.params};
    const op:Operation={kind:"answer",requestId:frame.requestId,answer:{kind:"choice",values:[frame.method === "permission.asked" ? "once" : "0:1"]}};
    const plan=runtimePlan(ctx,op);assert.equal(plan.action.kind,"reply");
    if(plan.action.kind === "reply") assert.deepEqual(plan.action.result,{kind:"success",value:frame.method === "permission.asked" ? {decision:"once"} : {answer:{choice:"beta"}}});
    assert.deepEqual(runtimeResponse(ctx,op,plan.state,{kind:"success",value:null}),{kind:"complete",result:{kind:"done"},events:[]});
    assert.equal(runtimeResponse(ctx,op,plan.state,{kind:"error",error:{code:404,message:"Request expired"}}).kind,"refused");
    assert.throws(()=>runtimePlan(ctx,{...op,requestId:"foreign"}));
    if (frame.method === "permission.asked") {
      const prompt=runtimeReduce(ctx,null,[frame]).events.find(event=>event.kind === "prompt");
      assert.deepEqual(prompt?.permission?.options,[{value:"once",decision:"allow_once"},{value:"reject",decision:"reject_once"}]);
      assert.deepEqual(prompt?.prompt.options.find(option=>option.value === "always"),{label:"Always allow",value:"always"});
      const manual=runtimePlan(ctx,{...op,answer:{kind:"choice",values:["always"]}});
      assert.deepEqual(manual.action,{kind:"reply",requestId:frame.requestId,result:{kind:"success",value:{decision:"always"}}});
    }
  }
});
check("five routed turns keep their stream identities and chronological order in resumed history",()=>{
  const ctx=loaded("v2-routed-history"), threadId=ctx.threadId!;
  const event=(frame:RuntimeFrame)=>(frame.params as Record<string,JsonValue>).type;
  const inbox=fixture.frames.find(frame=>event(frame) === "session.inbox.enqueued")!;
  const ended=fixture.frames.find(frame=>event(frame) === "session.text.ended")!;
  const wireHistory=fixture.history.data as {type:string;id:string;time:{created:number};text?:string;content?:unknown[]}[];
  const user=wireHistory.find(message=>message.type === "user")!;
  const assistant=wireHistory.find(message=>message.type === "assistant" && message.content?.length === 1)!;
  const history:unknown[]=[];
  const visible:{id:string;type:string;content:string}[]=[];
  let state:JsonValue=null;
  for (let index=0;index<5;index++) {
    const wireText=`<domios from="system" context="qa">Opaque prompt ${index}</domios>`;
    const sendId=`routed-${index}`, input={text:wireText,attachments:[]};
    ctx.claimedSends=[{sendId,threadId,input}];
    const submit:Operation={kind:"submitTurn",threadId,sendId,input,settings:ctx.settings};
    const planned=(call(runtimePlan(ctx,submit)).params as {body:{id:string}}).body;
    const accepted=copy(inbox), reply=copy(ended);
    const inboxEvent=accepted.params as {id:string;data:{inboxID:string;item:{payload:{text:string}}}};
    inboxEvent.id+=`-${index}`;
    inboxEvent.data.inboxID=planned.id;
    inboxEvent.data.item.payload.text=wireText;
    const replyEvent=reply.params as {id:string;data:{assistantMessageID:string;ordinal:number;text:string}};
    replyEvent.id+=`-${index}`;
    replyEvent.data.assistantMessageID=`reply-${index}`;
    replyEvent.data.ordinal=0;
    ctx.streamWindow={frameSequences:[3*index+1,3*index+2],turnRequests:[{sendId,turnId:planned.id,afterSequence:3*index,written:true}]};
    const reduced=runtimeReduce(ctx,state,[accepted,reply]);
    state=reduced.state;
    assert.ok(reduced.events.some(event=>event.kind === "sendEvidence" && event.sendId === sendId && event.itemId === planned.id));
    for (const event of reduced.events) {
      if (event.kind === "chatItem") {
        const {id,type,content}=event.item;
        visible.push({id,type,content});
      }
    }
    history.push(
      {...user,id:planned.id,text:wireText,time:{created:2*index}},
      {...assistant,id:replyEvent.data.assistantMessageID,content:[{type:"text",text:replyEvent.data.text}],time:{created:2*index+1}},
    );
  }
  const restarted={...ctx,epoch:ctx.epoch+2,bindingNonce:"history-restart",claimedSends:[],streamWindow:undefined};
  const initialize:Operation={kind:"initialize"};
  let plan=runtimePlan(restarted,initialize);
  for (const body of [fixture.health,fixture.providers]) plan=continued(response(restarted,initialize,plan,body));
  plan=continued(response(restarted,initialize,plan,fixture.integrations));
  assert.equal(response(restarted,initialize,plan,{data:[]}).kind,"complete");
  const resume:Operation={kind:"resumeThread",threadId,instructions:"opaque restart",settings:ctx.settings};
  plan=runtimePlan(restarted,resume);
  for (const body of [fixture.session,null]) plan=continued(response(restarted,resume,plan,body));
  assert.equal(response(restarted,resume,plan,null).kind,"complete");
  const read:Operation={kind:"readHistory",threadId,order:"desc"};
  plan=runtimePlan(restarted,read);
  assert.equal(call(plan).method,"v2.session.messages");
  const step=historyResponse(restarted,read,plan,{data:history.reverse()});
  assert.equal(step.result.threadId,threadId);
  assert.equal(step.result.order,"desc");
  assert.deepEqual(step.events?.filter(event=>event.kind === "turnState"),[{kind:"turnState",threadId,state:"idle"}]);
  assert.ok(step.events?.some(event=>event.kind === "context"));
  assert.equal(visible.length,10);
  assert.deepEqual(step.result.items.map(({id,type,content})=>({id,type,content})),visible);
});
check("opaque history cursors and idle interrupt acknowledgements stay honest",()=>{
  const ctx=loaded("v2-history"), op:Operation={kind:"readHistory",threadId:ctx.threadId!,order:"desc",cursor:"opaque:page/+="}, plan=runtimePlan(ctx,op);
  assert.deepEqual((call(plan).params as Record<string,JsonValue>).query,{limit:"40",cursor:"opaque:page/+="});
  const step=response(ctx,op,plan,{...fixture.history,cursor:{next:"opaque-next"}});assert.equal(step.kind,"complete");
  if(step.kind === "complete" && step.result.kind === "historyPage") assert.equal(step.result.nextCursor,"opaque-next");
  const stop:Operation={kind:"interrupt",threadId:ctx.threadId!,activeTurnId:"turn"};
  assert.deepEqual((response(ctx,stop,runtimePlan(ctx,stop),fixture.interrupt) as Extract<RuntimeStep,{kind:"complete"}>).events,
    [{kind:"turnState",threadId:ctx.threadId,state:"idle",detail:"interrupted"}]);
  assert.equal(runtimePlan(ctx,{kind:"submitTurn",threadId:ctx.threadId!,sendId:"different-model",input:ctx.claimedSends[0].input,settings:{model:"another/model"}}).action.kind,"refused");
});
check("an aborted shell settles after an epoch change, even if execution ends off stream",()=>{
  const capture=JSON.parse(fs.readFileSync(new URL("../../../tests/fixtures/opencode-v2-abort.json",import.meta.url),"utf8"));
  const ctx=loaded("v2-abort-recovery");
  const read:Operation={kind:"readHistory",threadId:ctx.threadId!,order:"desc"};
  const recovered=runtimeReduce(ctx,null,capture.frames);
  const terminal=recovered.events.find(event=>event.kind === "chatItem")?.item;
  assert.equal(terminal?.id,"msg_restore:tool:call_restore");
  assert.equal(terminal?.toolCompletedAtMs,1795071728671);
  assert.deepEqual(recovered.events.filter(event=>event.kind === "turnState"),
    [{kind:"turnState",threadId:ctx.threadId,state:"idle",detail:"interrupted"}]);
  const oldEpoch=historyResponse(ctx,read,runtimePlan(ctx,read),capture.history,{data:{"ses_foreign":{type:"running"}}});
  assert.equal(oldEpoch.result.items.at(-1)?.id,terminal?.id);
  assert.equal(oldEpoch.result.items.at(-1)?.toolResult,terminal?.toolResult);
  assert.deepEqual(oldEpoch.events,[{kind:"turnState",threadId:ctx.threadId,state:"idle",detail:"interrupted"}]);
  const active=historyResponse(ctx,read,runtimePlan(ctx,read),capture.history,{data:{[ctx.threadId!]:{type:"running"}}});
  assert.deepEqual(active.events,[]);
  const unknown=historyResponse(ctx,read,runtimePlan(ctx,read),capture.history,{data:[]});
  assert.equal(unknown.result.items.at(-1)?.id,terminal?.id);
  assert.deepEqual(unknown.events,[]);
});
check("a shell deadline starts when the provider identifies the running process",()=>{
  const ctx=loaded("v2-shell-deadline"), threadId=ctx.threadId!;
  const notification=(type:string,created:number,data:Record<string,JsonValue>):RuntimeFrame=>({
    kind:"notification",method:"http/event",
    params:{id:`event-${created}`,type:`session.tool.${type}`,created,data:{sessionID:threadId,assistantMessageID:"msg",id:"call",...data}},
  });
  const start=runtimeReduce(ctx,null,[
    notification("input.started",1,{name:"shell"}),
    notification("called",100,{input:{command:"node --version",timeout:2000}}),
  ]);
  const input=(events:typeof start.events)=>events.findLast(event=>event.kind === "chatItem")?.item.toolInput as Record<string,JsonValue>|undefined;
  assert.equal(input(start.events)?.deadlineAtMs,undefined);
  const progress=runtimeReduce(ctx,start.state,[notification("progress",1000,{metadata:{shellID:"sh_fixture"}})]);
  assert.equal(input(progress.events)?.deadlineAtMs,3000);
  const exited=(id:string):RuntimeFrame=>({kind:"notification",method:"http/event",params:{
    id:"exit-event",type:"shell.exited",created:2000,location:{directory:ctx.cwd},data:{id,status:"exited",exit:0},
  }});
  assert.deepEqual(runtimeReduce(ctx,progress.state,[exited("sh_foreign")]).events,[]);
  assert.equal(input(runtimeReduce(ctx,progress.state,[exited("sh_fixture")]).events)?.deadlineAtMs,2000);
});
check("recorded OAuth methods preserve hidden defaults and exact host challenge",()=>{
  const ctx=initialized("v2-oauth","opencode/example"), op:Operation={kind:"control",threadId:ctx.threadId,action:"login",value:{action:"start",methodId:"v2:opencode:device",loginId:"host-login"}};
  let plan=runtimePlan(ctx,op);plan=continued(response(ctx,op,plan,fixture.integrations));
  assert.equal(call(plan).method,"v2.integration.authorize");
  assert.deepEqual((call(plan).params as Record<string,JsonValue>).body,{methodID:"device",answer:{server:"https://opencode.ai/console"}});
  const step=response(ctx,op,plan,{data:{attemptID:"attempt-owned",url:"https://example.invalid/sign-in",instructions:"Opaque instructions",mode:"auto",time:{created:100,expires:2000000000000}}});
  assert.equal(step.kind,"complete");
  const complete={...op,value:{action:"complete",methodId:"v2:opencode:device",loginId:"host-login"}} as Operation;
  const status=runtimePlan(ctx,complete);assert.equal(call(status).method,"v2.integration.status");
  const pending=response(ctx,complete,status,{data:{status:"pending"}});
  assert.equal(pending.kind,"complete");
  if(pending.kind === "complete" && step.kind === "complete") assert.deepEqual(pending.events,step.events);
  assert.throws(()=>runtimePlan(ctx,{...op,value:{action:"complete",methodId:"v2:opencode:device",loginId:"foreign"}}));
  assert.ok(!JSON.stringify(status).includes("https://example.invalid"));
  const expired=copy(fixture.integrations) as {data:Record<string,unknown>[]};
  expired.data.find(entry=>entry.id === "opencode")!.connections=[{type:"credential",id:"expired-fixture",label:"Expired",method:"oauth",status:{status:"needs_auth",message:"Sign in again"}}];
  assert.equal(v2AuthEvents(ctx,expired)[1].kind,"auth");
  assert.equal((v2AuthEvents(ctx,expired)[1] as Extract<ReturnType<typeof v2AuthEvents>[number],{kind:"auth"}>).state,"signedOut");
});
check("recorded credential events complete only a fresh active matching challenge",()=>{
  for(const test of fixture.credentialCases) {
    const ctx=initialized(`credential-${test.name}`), frame=copy(fixture.credentialFrame), event=frame.params as Record<string,JsonValue>, created=Number(event.created), expires=created+100;
    binding(ctx).login={loginId:"host-credential-challenge",methodId:"v2:fixture:device",integration:"fixture",attempt:"attempt-owned",created:created+test.createdOffset,expires,challenge:{status:"pending",method:"browser",loginId:"host-credential-challenge",url:"https://example.invalid/sign-in",expiresAtMs:expires}};
    if(test.directory) event.location={directory:test.directory};
    if(test.integration) (event.data as Record<string,JsonValue>).integrationID=test.integration;
    if(test.newEpoch) ctx.epoch++;
    const events=v2LoginEvents(ctx,[frame],created+test.nowOffset);
    assert.equal(events.length,test.expected,test.name);
    if(test.expected) {
      assert.deepEqual(events,[{kind:"authLogin",login:{status:"completed",loginId:"host-credential-challenge"}}]);
      assert.equal(v2LoginEvents(ctx,[frame],created+test.nowOffset).length,0);
    }
  }
});
check("native v2 compaction validates its receipt and projects only own-session lifecycle events",()=>{
  const ctx=loaded("native-compaction-v2");
  const op:Operation={kind:"control",threadId:ctx.threadId,action:"compact",value:null};
  const plan=runtimePlan(ctx,op);
  assert.deepEqual(call(plan),{method:"v2.session.compact",params:{path:{sessionID:ctx.threadId},body:{}}});
  const accepted=response(ctx,op,plan,{data:{id:"compact-input",sessionID:ctx.threadId,type:"compaction"}});
  assert.equal(accepted.kind,"complete");
  if(accepted.kind === "complete") assert.deepEqual(accepted.events,[]);
  assert.equal(response(ctx,op,plan,{data:{id:"compact-input",sessionID:"foreign",type:"compaction"}}).kind,"refused");
  const frame=(type:string,id:string,sessionID=ctx.threadId!):RuntimeFrame=>({kind:"notification",method:type,params:{id,type,created:1,data:{sessionID,...(type === "session.compaction.started" ? {inputID:"compact-history"} : {})}}});
  const started=runtimeReduce(ctx,null,[frame("session.compaction.started","start")]);
  assert.deepEqual(started.events,[{kind:"turnState",threadId:ctx.threadId,state:"working",detail:"compacting"}]);
  const completed=runtimeReduce(ctx,started.state,[frame("session.compaction.ended","end"),frame("session.compaction.ended","end")]);
  assert.equal(completed.events.filter(event=>event.kind === "chatItem").length,1);
  assert.deepEqual(runtimeReduce(ctx,null,[frame("session.compaction.ended","foreign-end","foreign")]).events,[]);
  const failed=runtimeReduce(ctx,started.state,[frame("session.compaction.failed","failed")]);
  assert.deepEqual(failed.events,[
    {kind:"chatItem",threadId:ctx.threadId,item:{id:"compact-history",seq:1,type:"system",content:"Context compaction failed",systemSubtype:"api_error",timestamp:new Date(1).toISOString()}},
    {kind:"turnState",threadId:ctx.threadId,state:"idle",detail:"failed"},
  ]);
  const history=v2History([{id:"compact-history",type:"compaction",status:"completed",time:{created:1},summary:"opaque native summary"}]);
  assert.equal(history[0].timelineMarker?.kind,"context_compaction");
  assert.equal(history[0].content,"");
  const live=completed.events.find(event=>event.kind === "chatItem");
  assert.ok(live?.kind === "chatItem");
  if(live?.kind === "chatItem") assert.equal(live.item.id,history[0].id);
  const autoStart=frame("session.compaction.started","evt_auto");
  (autoStart.params as {data:Record<string,JsonValue>}).data={sessionID:ctx.threadId!,reason:"auto"};
  const auto=runtimeReduce(ctx,null,[autoStart,frame("session.compaction.ended","evt_auto_end")]);
  const autoRow=auto.events.find(event=>event.kind === "chatItem");
  const autoHistory=v2History([{id:"msg_auto",type:"compaction",status:"completed"}]);
  if(autoRow?.kind === "chatItem") assert.equal(autoRow.item.id,autoHistory[0].id);
  else assert.fail("Automatic native compaction marker missing");
  assert.equal(v2History([{id:"running",type:"compaction",status:"running"}]).length,0);
  assert.equal(v2History([{id:"failed",type:"compaction",status:"failed"}])[0].systemSubtype,"api_error");
  assert.equal(v2History([{id:"failed-msg",type:"compaction",status:"failed",error:{type:"compaction.unavailable",message:"Nothing to compact yet"}}])[0].content,"Nothing to compact yet");
});
check("opencode v2.3.0 live compaction SSE sequence preserves compacting, context drop, and truthful failure across execution.succeeded",()=>{
  const ctx={...copy(fixture.context),tabId:"v2-compact-230",settings:{model:"local/qwen"}};
  const initOp:Operation={kind:"initialize"};
  let initPlan=runtimePlan(ctx,initOp);
  initPlan=continued(response(ctx,initOp,initPlan,fixture.health));
  initPlan=continued(response(ctx,initOp,initPlan,fixture.providers));
  initPlan=continued(response(ctx,initOp,initPlan,fixture.integrations));
  assert.equal(response(ctx,initOp,initPlan,{data:[
    {id:"qwen",providerID:"local",capabilities:{input:["text"]},limit:{context:160_000,output:16_384}},
  ]}).kind,"complete");
  const op:Operation={kind:"control",threadId:ctx.threadId,action:"compact",value:null};
  const plan=runtimePlan(ctx,op);
  assert.deepEqual(call(plan),{method:"v2.session.compact",params:{path:{sessionID:ctx.threadId},body:{}}});
  const receipt=response(ctx,op,plan,{data:{id:"msg_compact_1",sessionID:ctx.threadId,time:{created:100},type:"compaction",payload:{},delivery:"steer"}});
  assert.equal(receipt.kind,"complete");

  const durableFrame=(type:string,id:string,seq:number,data:Record<string,JsonValue>):RuntimeFrame=>({
    kind:"notification",method:"http/event",
    params:{id,created:100+seq,type,data:{sessionID:ctx.threadId!,...data},durable:{aggregateID:ctx.threadId!,seq,version:1}},
  });

  // Live v2.3.0 sequence on manual compaction success:
  // inbox.enqueued -> execution.started -> inbox.delivered -> compaction.started -> compaction.ended -> execution.succeeded
  const okStep=runtimeReduce(ctx,null,[
    durableFrame("session.inbox.enqueued","evt_1",1,{inboxID:"msg_compact_1",item:{type:"compaction",payload:{},delivery:"steer"}}),
    durableFrame("session.execution.started","evt_2",2,{}),
    durableFrame("session.inbox.delivered","evt_3",3,{inboxID:"msg_compact_1"}),
    durableFrame("session.compaction.started","evt_4",4,{reason:"manual",inputID:"msg_compact_1"}),
    durableFrame("session.compaction.ended","evt_5",5,{reason:"manual",model:{providerID:"local",id:"qwen"},text:"summary",tokens:{input:15_000,output:420,reasoning:0,cache:{read:0,write:0}}}),
    durableFrame("session.execution.succeeded","evt_6",6,{}),
  ]);
  assert.ok(okStep.events.some(e=>e.kind === "turnState" && e.state === "working" && e.detail === "compacting"));
  assert.deepEqual(okStep.events.find(e=>e.kind === "context"),{
    kind:"context",threadId:ctx.threadId,used_tokens:420,window_tokens:160_000,compaction_threshold_tokens:143_616,
  });
  const marker=okStep.events.find(e=>e.kind === "chatItem" && e.item.timelineMarker?.kind === "context_compaction");
  assert.ok(marker?.kind === "chatItem" && marker.item.id === "msg_compact_1");
  const idleEvents=okStep.events.filter(e=>e.kind === "turnState" && e.state === "idle");
  assert.equal(idleEvents.length,1,"trailing execution.succeeded must not emit a duplicate idle transition");

  // Live v2.3.0 sequence on manual compaction failure (e.g. empty session):
  const failStep=runtimeReduce(ctx,okStep.state,[
    durableFrame("session.inbox.enqueued","evt_7",7,{inboxID:"msg_compact_2",item:{type:"compaction",payload:{},delivery:"steer"}}),
    durableFrame("session.execution.started","evt_8",8,{}),
    durableFrame("session.inbox.delivered","evt_9",9,{inboxID:"msg_compact_2"}),
    durableFrame("session.compaction.started","evt_10",10,{reason:"manual",inputID:"msg_compact_2"}),
    durableFrame("session.compaction.failed","evt_11",11,{reason:"manual",inputID:"msg_compact_2",error:{type:"compaction.unavailable",message:"Nothing to compact yet"}}),
    durableFrame("session.execution.succeeded","evt_12",12,{}),
  ]);
  const errRow=failStep.events.find(e=>e.kind === "chatItem");
  assert.ok(errRow?.kind === "chatItem");
  if(errRow?.kind === "chatItem") {
    assert.equal(errRow.item.id,"msg_compact_2");
    assert.equal(errRow.item.systemSubtype,"api_error");
    assert.equal(errRow.item.content,"Nothing to compact yet");
  }
  const failIdles=failStep.events.filter(e=>e.kind === "turnState" && e.state === "idle");
  assert.deepEqual(failIdles,[{kind:"turnState",threadId:ctx.threadId,state:"idle",detail:"failed"}],
    "trailing execution.succeeded must not overwrite failed compaction state with plain idle");
});
check("accounting follows the authenticated exact session protocol",()=>{
  const ctx=loaded("v2-accounting");
  assert.equal(runtimeUsageAccounting(ctx),"runtime_turn");
  assert.equal(runtimeUsageAccounting({...ctx,threadId:"foreign"}),"unreported");
  assert.equal(runtimeUsageAccounting({...ctx,bindingNonce:"stale"}),"unreported");
  assert.equal(runtimeUsageAccounting({...ctx,epoch:ctx.epoch+1}),"unreported");
  delete binding(ctx).protocol;
  assert.equal(runtimeUsageAccounting(ctx),"unreported");
  binding(ctx).protocol="v1";
  assert.equal(runtimeUsageAccounting(ctx),"transcript");
});
check("context occupancy and compaction threshold come from model limits, drop on compaction, and keep unknown limits unknown",()=>{
  assert.deepEqual(effectiveContextLimit(undefined),{window:0});
  assert.deepEqual(effectiveContextLimit({context:200_000,output:32_000}),{window:200_000,compactionThreshold:180_000});
  assert.deepEqual(effectiveContextLimit({context:100_000,output:16_000}),{window:100_000,compactionThreshold:84_000});
  assert.deepEqual(effectiveContextLimit({context:100_000,output:4_000}),{window:100_000,compactionThreshold:96_000});
  assert.deepEqual(effectiveContextLimit({context:100_000,input:85_000,output:16_000}),{window:100_000,compactionThreshold:85_000});

  const ctx={...copy(fixture.context),tabId:"v2-context-limits",settings:{model:"local/qwen"}};
  const initOp:Operation={kind:"initialize"};
  let plan=runtimePlan(ctx,initOp);
  plan=continued(response(ctx,initOp,plan,fixture.health));
  plan=continued(response(ctx,initOp,plan,fixture.providers));
  plan=continued(response(ctx,initOp,plan,fixture.integrations));
  assert.deepEqual(call(plan).params,{query:{"location[directory]":ctx.cwd},responseFields:{data:["id","providerID","/capabilities/input","limit"]}});
  assert.equal(response(ctx,initOp,plan,{data:[
    {id:"qwen",providerID:"local",capabilities:{input:["text"]},limit:{context:131_072,output:16_384}},
    {id:"nolimit",providerID:"local",capabilities:{input:["text"]}},
  ]}).kind,"complete");

  const step=(id:string,msg:string,tokens:Record<string,JsonValue>):RuntimeFrame=>({
    kind:"notification",method:"http/event",
    params:{id,type:"session.step.ended",created:1,data:{sessionID:ctx.threadId!,assistantMessageID:msg,tokens,cost:0}},
  });
  const s1=runtimeReduce(ctx,null,[
    {kind:"notification",method:"http/event",params:{id:"e0",type:"session.step.started",created:1,data:{sessionID:ctx.threadId!,assistantMessageID:"m1",model:{providerID:"local",id:"qwen"}}}},
    step("e1","m1",{input:5_000,output:400,reasoning:0,cache:{read:40_000,write:500}}),
  ]);
  const u1=s1.events.find(e=>e.kind === "usage");
  assert.ok(u1?.kind === "usage");
  assert.equal(u1.usage.used_tokens,45_500);
  assert.equal(u1.usage.window_tokens,131_072);
  assert.equal(u1.usage.compaction_threshold_tokens,114_688);

  const compacted=runtimeReduce(ctx,s1.state,[
    {kind:"notification",method:"http/event",params:{id:"e2",type:"session.compaction.started",created:2,data:{sessionID:ctx.threadId!,reason:"manual"}}},
    {kind:"notification",method:"http/event",params:{id:"e3",type:"session.compaction.ended",created:3,data:{sessionID:ctx.threadId!,reason:"manual",model:{providerID:"local",id:"qwen"},tokens:{input:5_000,output:600,reasoning:0,cache:{read:40_000,write:0}}}}},
  ]);
  assert.deepEqual(compacted.events.find(e=>e.kind === "context"),{
    kind:"context",threadId:ctx.threadId,used_tokens:600,window_tokens:131_072,compaction_threshold_tokens:114_688,
  });

  const s2=runtimeReduce(ctx,compacted.state,[step("e4","m2",{input:2_200,output:180,reasoning:0,cache:{read:1_000,write:0}})]);
  const u2=s2.events.find(e=>e.kind === "usage");
  assert.ok(u2?.kind === "usage");
  assert.equal(u2.usage.used_tokens,3_200);
  assert.equal(u2.usage.compaction_threshold_tokens,114_688);

  const historyPage=historyResponse(ctx,{kind:"readHistory",threadId:ctx.threadId!,order:"desc"},runtimePlan(ctx,{kind:"readHistory",threadId:ctx.threadId!,order:"desc"}),{
    data:[
      {id:"m_after",type:"assistant",model:{providerID:"local",id:"qwen"},tokens:{input:1_200,output:50,reasoning:0,cache:{read:2_000,write:0}},content:[]},
      {id:"cmp_1",type:"compaction",status:"completed",tokens:{input:40_000,output:600,reasoning:0,cache:{read:5_000,write:0}}},
    ],
  });
  assert.deepEqual(historyPage.events?.find(e=>e.kind === "context"),{
    kind:"context",threadId:ctx.threadId,used_tokens:3_200,window_tokens:131_072,compaction_threshold_tokens:114_688,
  });

  const unknownStep=runtimeReduce(ctx,null,[
    {kind:"notification",method:"http/event",params:{id:"u0",type:"session.step.started",created:1,data:{sessionID:ctx.threadId!,assistantMessageID:"mu",model:{providerID:"local",id:"nolimit"}}}},
    step("u1","mu",{input:1_000,output:50,reasoning:0,cache:{read:4_000,write:0}}),
  ]);
  const uu=unknownStep.events.find(e=>e.kind === "usage");
  assert.ok(uu?.kind === "usage");
  assert.equal(uu.usage.used_tokens,5_000);
  assert.equal(uu.usage.window_tokens,0);
  assert.equal(uu.usage.compaction_threshold_tokens,undefined);

  // Selected model beyond the 512-entry cache cap must still retain its limit
  const overflowCtx={...copy(fixture.context),tabId:"v2-context-limits-overflow",settings:{model:"local/selected-late"}};
  let overflowPlan=runtimePlan(overflowCtx,initOp);
  overflowPlan=continued(response(overflowCtx,initOp,overflowPlan,fixture.health));
  overflowPlan=continued(response(overflowCtx,initOp,overflowPlan,fixture.providers));
  overflowPlan=continued(response(overflowCtx,initOp,overflowPlan,fixture.integrations));
  const manyModels=Array.from({length:520},(_,i)=>({id:`filler-${i}`,providerID:"local",capabilities:{input:["text"]},limit:{context:64_000,output:8_000}}));
  manyModels.push({id:"selected-late",providerID:"local",capabilities:{input:["text"]},limit:{context:200_000,output:32_000}});
  assert.equal(response(overflowCtx,initOp,overflowPlan,{data:manyModels}).kind,"complete");
  assert.equal(Object.keys(binding(overflowCtx).modelLimits ?? {}).length,512);
  const lateStep=runtimeReduce(overflowCtx,null,[step("late1","mlate",{input:2_000,output:100,reasoning:0,cache:{read:8_000,write:0}})]);
  const lateUsage=lateStep.events.find(e=>e.kind === "usage");
  assert.ok(lateUsage?.kind === "usage");
  assert.equal(lateUsage.usage.used_tokens,10_000);
  assert.equal(lateUsage.usage.window_tokens,200_000);
  assert.equal(lateUsage.usage.compaction_threshold_tokens,180_000);
});
check("control getSession verifies an existing v2 session via v2.session.get and maps 404 to empty",()=>{
  const ctx=initialized("v2-get-session");
  const op:Operation={kind:"control",action:"getSession",value:{sessionId:"ses_owned"}};
  const plan=runtimePlan(ctx,op);
  assert.deepEqual(call(plan),{method:"v2.session.get",params:{path:{sessionID:"ses_owned"}}});
  const found=response(ctx,op,plan,fixture.session);
  assert.equal(found.kind,"complete");
  if(found.kind === "complete" && found.result.kind === "sessionsListed") {
    assert.deepEqual(found.result.sessions,[{sessionId:"ses_owned",cwd:"/fixture",updatedAt:"1794938564186"}]);
  } else assert.fail("expected sessionsListed result");
  const missing=runtimeResponse(ctx,op,plan.state,{kind:"error",error:{code:404,message:"not found"}});
  assert.equal(missing.kind,"complete");
  if(missing.kind === "complete" && missing.result.kind === "sessionsListed") {
    assert.deepEqual(missing.result.sessions,[]);
  } else assert.fail("expected empty sessionsListed on 404");
});
// Sequential retry scenarios use one tab with a fresh binding per scenario.
function retryFrame(ctx:RuntimeContext, id:string, seq:number|undefined, data:Record<string,JsonValue>={}, directory=ctx.cwd):RuntimeFrame {
  return {
    kind:"notification",method:"http/event",
    params:{
      id,created:1797075778561,type:"session.retry.scheduled",
      location:{directory},
      data:{sessionID:ctx.threadId!,assistantMessageID:"msg_retry_step",...data},
      ...(seq !== undefined ? {durable:{aggregateID:ctx.threadId!,seq,version:1}} : {}),
    },
  };
}
check("provider-scheduled retries show bounded progress with valid attempt, clear on recovery, and settle once",()=>{
  const {ctx,id}=prepared("v2-retry", "v2-retry-recover");
  ctx.activeTurnId=id;
  let state:JsonValue=null;
  const step=(frames:RuntimeFrame[])=>{const reduced=runtimeReduce(ctx,state,frames);state=reduced.state;return reduced.events;};
  assert.deepEqual(step([nativeFrame(ctx,"session.execution.started",2),nativeFrame(ctx,"session.step.started",5)]).filter(event=>event.kind === "turnState"),[
    {kind:"turnState",threadId:ctx.threadId,turnId:id,state:"working"},
  ]);

  const firstRetry=retryFrame(ctx,"evt-retry-2",6,{
    attempt:2,at:1797075788561,
    error:{type:"provider.rate-limit",message:"Bearer opaque-secret-token raw upstream detail",status:429,retryAfterMs:10_000},
  });
  const retrying=step([firstRetry]);
  assert.deepEqual(retrying,[{kind:"turnState",threadId:ctx.threadId,turnId:id,state:"working",statusLine:"Retrying (attempt 2)"}]);
  assert.equal(retrying.filter(event=>event.kind === "sendEvidence").length,0);
  const shown=retrying[0].kind === "turnState" ? retrying[0].statusLine ?? "" : "";
  assert.ok(shown.length <= 160 && !shown.includes("opaque-secret-token") && !shown.includes("10000") && !shown.includes("1797075788561"));
  JSON.stringify(state,(_key,entry)=>{assert.notEqual(entry,undefined);return entry;});

  assert.deepEqual(step([firstRetry]),[],"duplicate event id is ignored");
  assert.deepEqual(step([retryFrame(ctx,"evt-retry-2-dup",7,{attempt:2})]),[],"duplicate statusLine emits no redundant event");
  assert.deepEqual(step([retryFrame(ctx,"evt-retry-3",8,{attempt:3})]),[
    {kind:"turnState",threadId:ctx.threadId,turnId:id,state:"working",statusLine:"Retrying (attempt 3)"},
  ]);
  assert.deepEqual(step([retryFrame(ctx,"evt-retry-zero",9,{attempt:0})]),[
    {kind:"turnState",threadId:ctx.threadId,turnId:id,state:"working",statusLine:"Retrying"},
  ]);
  for (const [offset,data] of ([{},{attempt:-1},{attempt:1.5},{attempt:"2"},{attempt:null}] as Record<string,JsonValue>[]).entries()) {
    assert.deepEqual(step([retryFrame(ctx,`evt-retry-fallback-${offset}`,10+offset,data)]),[]);
  }

  const resumed=step([nativeFrame(ctx,"session.step.started",16)]);
  const resumedTurn=resumed.filter(event=>event.kind === "turnState");
  assert.deepEqual(resumedTurn,[{kind:"turnState",threadId:ctx.threadId,turnId:id,state:"working"}]);
  assert.equal("statusLine" in resumedTurn[0],false);
  assert.deepEqual(step([retryFrame(ctx,"evt-retry-late-after-resume",15,{attempt:4})]),[],"stale lower sequence cannot revive cleared retry banner");

  const settled=step([
    nativeFrame(ctx,"session.text.started",17,{assistantMessageID:"msg_retry_step",ordinal:0}),
    nativeFrame(ctx,"session.text.ended",18,{assistantMessageID:"msg_retry_step",ordinal:0,text:"Recovered ok."}),
    nativeFrame(ctx,"session.execution.succeeded",19),
  ]);
  assert.deepEqual(settled.filter(event=>event.kind === "turnState"),[{kind:"turnState",threadId:ctx.threadId,turnId:id,state:"idle"}]);
  assert.deepEqual(step([retryFrame(ctx,"evt-retry-after-idle",20,{attempt:5})]),[],"late retry after settlement never reopens turn");
});
check("duplicate, stale, malformed, foreign, retired and ambiguous retry frames never reopen or misattribute across executions",()=>{
  const {ctx,id}=prepared("v2-retry", "v2-retry-guards");
  delete ctx.activeTurnId;
  assert.deepEqual(runtimeReduce(ctx,null,[retryFrame(ctx,"evt-idle-retry",1,{attempt:1})]).events,[],"idle session never opens a turn on retry");

  ctx.activeTurnId=id;
  let state=runtimeReduce(ctx,null,[nativeFrame(ctx,"session.execution.started",2)]).state;
  const step=(frames:RuntimeFrame[])=>{const reduced=runtimeReduce(ctx,state,frames);state=reduced.state;return reduced.events;};

  const foreignSession=retryFrame(ctx,"evt-foreign-session",3,{sessionID:"ses_foreign",attempt:2});
  const wrongDir=retryFrame(ctx,"evt-wrong-dir",3,{attempt:2},"/foreign");
  const missingId=retryFrame(ctx,"",3,{attempt:2});
  const formOnlySession:RuntimeFrame={kind:"notification",method:"http/event",params:{id:"evt-form-session",type:"session.retry.scheduled",data:{form:{sessionID:ctx.threadId!},attempt:2},durable:{aggregateID:ctx.threadId!,seq:3,version:1}}};
  const badAssistantId=retryFrame(ctx,"evt-bad-msg",3,{assistantMessageID:123,attempt:2});
  const badDurableAgg:RuntimeFrame={kind:"notification",method:"http/event",params:{id:"evt-bad-durable",type:"session.retry.scheduled",data:{sessionID:ctx.threadId!,attempt:2},durable:{aggregateID:"ses_foreign",seq:3,version:1}}};
  const badDurableSeq:RuntimeFrame={kind:"notification",method:"http/event",params:{id:"evt-bad-seq",type:"session.retry.scheduled",data:{sessionID:ctx.threadId!,attempt:2},durable:{aggregateID:ctx.threadId!,seq:0,version:1}}};
  const ambiguousNoDurable=retryFrame(ctx,"evt-ambiguous",undefined,{attempt:2});
  assert.deepEqual(step([foreignSession,wrongDir,missingId,formOnlySession,badAssistantId,badDurableAgg,badDurableSeq,ambiguousNoDurable]),[]);

  assert.deepEqual(step([retryFrame(ctx,"evt-exec1-retry",6,{attempt:2})]),[
    {kind:"turnState",threadId:ctx.threadId,turnId:id,state:"working",statusLine:"Retrying (attempt 2)"},
  ]);
  const ambiguousStep=nativeFrame(ctx,"session.step.started",7);
  delete (ambiguousStep.params as Record<string,JsonValue>).durable;
  assert.deepEqual(step([nativeFrame(ctx,"session.step.started",5),ambiguousStep]).filter(event=>event.kind === "turnState"),[]);
  assert.deepEqual(step([nativeFrame(ctx,"session.execution.succeeded",7)]).filter(event=>event.kind === "turnState"),[
    {kind:"turnState",threadId:ctx.threadId,turnId:id,state:"idle"},
  ]);
  assert.deepEqual(step([retryFrame(ctx,"evt-retired-seq6",6,{attempt:3}),retryFrame(ctx,"evt-retired-seq8",8,{attempt:3})]),[]);

  const nextStart=nativeFrame(ctx,"session.execution.started",9);
  const next=`${ctx.threadId}:execution:${(nextStart.params as Record<string,JsonValue>).id}`;
  assert.deepEqual(step([nextStart]).filter(event=>event.kind === "turnState"),[{kind:"turnState",threadId:ctx.threadId,turnId:next,state:"working"}]);
  assert.deepEqual(step([
    retryFrame(ctx,"evt-cross-exec-seq6",6,{attempt:4}),
    retryFrame(ctx,"evt-cross-exec-seq8",8,{attempt:4}),
    retryFrame(ctx,"evt-cross-exec-nodurable",undefined,{attempt:4}),
  ]),[],"earlier or ambiguous retries cannot misattribute to successor execution");
  assert.deepEqual(step([retryFrame(ctx,"evt-exec2-retry",10,{attempt:2})]),[
    {kind:"turnState",threadId:ctx.threadId,turnId:next,state:"working",statusLine:"Retrying (attempt 2)"},
  ]);
  assert.deepEqual(step([nativeFrame(ctx,"session.execution.failed",7,{error:{type:"provider.rate-limit",message:"stale"}})]),[]);
  assert.deepEqual(step([nativeFrame(ctx,"session.execution.succeeded",12)]).filter(event=>event.kind === "turnState"),[
    {kind:"turnState",threadId:ctx.threadId,turnId:next,state:"idle"},
  ]);
});
check("retry settles once on failure or interruption and preserves prompt and compaction handling",()=>{
  const failedRun=prepared("v2-retry", "v2-retry-fail");
  failedRun.ctx.activeTurnId=failedRun.id;
  let state=runtimeReduce(failedRun.ctx,null,[nativeFrame(failedRun.ctx,"session.execution.started",2),retryFrame(failedRun.ctx,"evt-fail-retry",6,{attempt:2})]).state;
  const failed=runtimeReduce(failedRun.ctx,state,[nativeFrame(failedRun.ctx,"session.execution.failed",8,{error:{type:"provider.quota",status:402,body:{error:{type:"insufficient_balance_error",message:"Insufficient Balance"}}}})]);
  assert.equal(failed.events.filter(event=>event.kind === "notice").length,1);
  assert.equal(failed.events.filter(event=>event.kind === "chatItem" && event.item.systemSubtype === "api_error").length,1);
  assert.deepEqual(failed.events.filter(event=>event.kind === "turnState"),[
    {kind:"turnState",threadId:failedRun.ctx.threadId,turnId:failedRun.id,state:"idle",detail:"failed"},
  ]);
  assert.deepEqual(runtimeReduce(failedRun.ctx,failed.state,[
    nativeFrame(failedRun.ctx,"session.error",9,{error:{type:"provider.quota"}}),
    retryFrame(failedRun.ctx,"evt-fail-late",10,{attempt:3}),
  ]).events,[]);

  const interruptedRun=prepared("v2-retry", "v2-retry-interrupt");
  interruptedRun.ctx.activeTurnId=interruptedRun.id;
  state=runtimeReduce(interruptedRun.ctx,null,[nativeFrame(interruptedRun.ctx,"session.execution.started",2),retryFrame(interruptedRun.ctx,"evt-int-retry",6,{attempt:2})]).state;
  const interrupted=runtimeReduce(interruptedRun.ctx,state,[nativeFrame(interruptedRun.ctx,"session.execution.interrupted",8)]);
  assert.deepEqual(interrupted.events,[{kind:"turnState",threadId:interruptedRun.ctx.threadId,turnId:interruptedRun.id,state:"idle",detail:"interrupted"}]);
  assert.deepEqual(runtimeReduce(interruptedRun.ctx,interrupted.state,[retryFrame(interruptedRun.ctx,"evt-int-late",9,{attempt:3})]).events,[]);

  const promptRun=prepared("v2-retry", "v2-retry-prompt");
  promptRun.ctx.activeTurnId=promptRun.id;
  const permission=promptRun.frames.find(frame=>(frame.params as Record<string,JsonValue>).type === "permission.asked")!;
  const replied=promptRun.frames.find(frame=>(frame.params as Record<string,JsonValue>).type === "permission.replied")!;
  let pState=runtimeReduce(promptRun.ctx,null,[nativeFrame(promptRun.ctx,"session.execution.started",2),retryFrame(promptRun.ctx,"evt-p-retry",6,{attempt:2})]).state;
  const asked=runtimeReduce(promptRun.ctx,pState,[permission]);
  pState=asked.state;
  assert.deepEqual(asked.events.filter(event=>event.kind === "turnState"),[
    {kind:"turnState",threadId:promptRun.ctx.threadId,turnId:promptRun.id,state:"needs_input",detail:"awaitingApproval"},
  ]);
  assert.deepEqual(runtimeReduce(promptRun.ctx,pState,[retryFrame(promptRun.ctx,"evt-p-blocked",7,{attempt:3})]).events,[],"retry does not clobber pending prompt");
  const resolved=runtimeReduce(promptRun.ctx,pState,[replied]);
  pState=resolved.state;
  assert.deepEqual(resolved.events.filter(event=>event.kind === "turnState"),[
    {kind:"turnState",threadId:promptRun.ctx.threadId,turnId:promptRun.id,state:"working"},
  ]);
  assert.deepEqual(runtimeReduce(promptRun.ctx,pState,[retryFrame(promptRun.ctx,"evt-p-stale",6,{attempt:3})]).events,[]);
  const resumedRetry=runtimeReduce(promptRun.ctx,pState,[retryFrame(promptRun.ctx,"evt-p-retry3",8,{attempt:3})]);
  assert.deepEqual(resumedRetry.events,[{kind:"turnState",threadId:promptRun.ctx.threadId,turnId:promptRun.id,state:"working",statusLine:"Retrying (attempt 3)"}]);
  const firstToken=runtimeReduce(promptRun.ctx,resumedRetry.state,[nativeFrame(promptRun.ctx,"session.step.first-token",9,{assistantMessageID:"msg_retry_step"})]);
  assert.deepEqual(firstToken.events,[{kind:"turnState",threadId:promptRun.ctx.threadId,turnId:promptRun.id,state:"working"}]);

  const compactRun=prepared("v2-retry", "v2-retry-compact");
  compactRun.ctx.activeTurnId=compactRun.id;
  const compacting=runtimeReduce(compactRun.ctx,null,[nativeFrame(compactRun.ctx,"session.execution.started",2),nativeFrame(compactRun.ctx,"session.compaction.started",3,{reason:"manual"})]);
  assert.deepEqual(runtimeReduce(compactRun.ctx,compacting.state,[retryFrame(compactRun.ctx,"evt-compact-retry",4,{attempt:2})]).events,[]);
});
console.log(`${count} OpenCode v2 runtime cases passed`);

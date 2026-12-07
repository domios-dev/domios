import assert from "node:assert/strict";
import fs from "node:fs";
import type {AgentEvent, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame} from "@codeterm/plugin-sdk";
import {runtimeReduce} from "../src/runtime";
import {binding} from "../src/runtimeState";
import {partialJsonObject} from "../src/runtimeLiveWork";
import {agentActivityOf} from "../../../packages/chat-core/src/agentActivity";
import type {NormalizedChatMessage} from "../../../packages/chat-core/src/types";

const fixture=JSON.parse(fs.readFileSync(new URL("./fixtures/runtime-contract.json",import.meta.url),"utf8")) as {context:RuntimeContext};
let count=0;
function check(name:string, run:()=>void) {run();count++;console.log(`  ✓ OpenCode live work ${name}`);}
function context(tab:string, protocol:"v1"|"v2"):RuntimeContext {
  const ctx={...JSON.parse(JSON.stringify(fixture.context)) as RuntimeContext,tabId:tab,activeTurnId:"turn-live"};
  binding(ctx).protocol=protocol;
  return ctx;
}
function stream(ctx:RuntimeContext, batches:RuntimeFrame[][]):AgentEvent[][] {
  let state:JsonValue=null;
  return batches.map(frames=>{const reduced=runtimeReduce(ctx,state,frames);state=reduced.state;return reduced.events;});
}
const v1=(type:string, properties:Record<string,unknown>):RuntimeFrame=>({kind:"notification",method:"http/event",params:{type,properties} as JsonValue});
const rows=(events:AgentEvent[])=>events.flatMap(event=>event.kind === "chatItem" || event.kind === "chatItemPatch" ? [event.item] : []);
const idle=(events:AgentEvent[])=>events.some(event=>event.kind === "turnState" && event.state === "idle");
const assistant=(thread:string)=>v1("message.updated",{info:{id:"msg_live",sessionID:thread,role:"assistant",time:{created:10}}});
const toolPart=(thread:string, id:string, tool:string, state:Record<string,unknown>)=>v1("message.part.updated",{part:{id,sessionID:thread,messageID:"msg_live",type:"tool",tool,callID:`call-${id}`,state}});

check("a running v1 command row streams its output and title before the turn ends",()=>{
  const ctx=context("live-v1-command","v1"), thread=ctx.threadId!;
  const [started,streamed]=stream(ctx,[
    [assistant(thread),toolPart(thread,"prt_bash","bash",{status:"running",input:{command:"npm test"},title:"Run tests",metadata:{output:"first\n"},time:{start:1}})],
    [toolPart(thread,"prt_bash","bash",{status:"running",input:{command:"npm test"},title:"Run tests",metadata:{output:"first\nsecond\n"},time:{start:1}})],
  ]);
  const first=rows(started).at(-1)!;
  assert.equal(first.toolStatus,"running");
  assert.deepEqual(first.toolInput,{command:"npm test"});
  assert.equal(first.toolResult,"first\n");
  assert.equal(first.toolTitle,"Run tests");
  assert.equal(rows(streamed).at(-1)?.toolResult,"first\nsecond\n");
  assert.ok(![...started,...streamed].some(event=>event.kind === "turnState" && event.state === "idle"));
});

check("todo.updated arrives as the runtime plan row",()=>{
  const ctx=context("live-v1-todos","v1"), thread=ctx.threadId!;
  const todos=[{id:"a",content:"Read the reducer",status:"completed",priority:"high"},{id:"b",content:"Write the test",status:"in_progress",priority:"medium"}];
  const [first,second]=stream(ctx,[[v1("todo.updated",{sessionID:thread,todos})],[v1("todo.updated",{sessionID:thread,todos:[{...todos[0]},{...todos[1],status:"completed"}]})]]);
  const plan=rows(first)[0];
  assert.equal(plan.toolName,"update_plan");
  assert.deepEqual((plan.toolInput as {plan:unknown[]}).plan,todos.map(({id,content,status,priority})=>({content,status,priority,id})));
  const updated=second.find(event=>event.kind === "chatItemPatch");
  assert.equal(updated?.kind === "chatItemPatch" ? updated.item.id : undefined,plan.id);
  assert.equal(stream(ctx,[[v1("todo.updated",{sessionID:"ses_foreign",todos})]])[0].length,0);
});

check("child-session steps surface as actions on the running task row, never ending the parent turn",()=>{
  const ctx=context("live-v1-agent","v1"), thread=ctx.threadId!, child="ses_child";
  const task=(status:string, extra:Record<string,unknown>={})=>toolPart(thread,"prt_task","task",{status,input:{description:"Inspect reducer",prompt:"opaque",subagent_type:"general"},metadata:{sessionId:child},time:{start:1},...extra});
  const childRead=(status:string)=>v1("message.part.updated",{part:{id:"prt_child_read",sessionID:child,messageID:"msg_child",type:"tool",tool:"read",callID:"c1",state:{status,input:{filePath:"src/runtimeReduce.ts"}}}});
  const batches=stream(ctx,[
    [assistant(thread),task("running")],
    [childRead("running")],
    [childRead("completed"),v1("session.idle",{sessionID:child})],
    [task("completed",{output:"opaque result"})],
  ]);
  const running=rows(batches[0]).at(-1)!;
  assert.equal(running.toolKind,"agent");
  const activity=(row:ChatMsg)=>agentActivityOf(row as unknown as NormalizedChatMessage);
  assert.deepEqual({id:activity(running)?.agentId,call:activity(running)?.callId,state:activity(running)?.state},{id:child,call:"call-prt_task",state:"running"});
  const pending=rows(batches[1]).at(-1)!;
  assert.equal(pending.id,running.id);
  assert.deepEqual(activity(pending)?.actions,[{id:"prt_child_read",kind:"read",summary:"src/runtimeReduce.ts",status:"pending"}]);
  assert.equal(activity(rows(batches[2]).at(-1)!)?.actions?.[0].status,"success");
  assert.ok(!batches.slice(0,3).some(idle),"the child session's idle never ends the parent turn");
  const done=activity(rows(batches[3]).at(-1)!);
  assert.equal(done?.state,"completed");
  assert.equal(done?.result,"opaque result");
  assert.equal(done?.actions?.length,1);
  assert.deepEqual(stream(ctx,[[assistant(thread),task("completed",{output:"opaque result"})],[childRead("running")]])[1],[]);
});

check("a retry surfaces its attempt and reason, and clears when work resumes",()=>{
  const ctx=context("live-v1-retry","v1"), thread=ctx.threadId!;
  const [retry,busy]=stream(ctx,[
    [v1("session.status",{sessionID:thread,status:{type:"retry",attempt:2,message:"Provider overloaded",next:5000}})],
    [v1("session.status",{sessionID:thread,status:{type:"busy"}})],
  ]);
  assert.deepEqual(retry,[{kind:"turnState",threadId:thread,turnId:"turn-live",state:"working",statusLine:"Retrying (attempt 2): Provider overloaded"}]);
  assert.deepEqual(busy,[{kind:"turnState",threadId:thread,turnId:"turn-live",state:"working"}]);
});

const v2=(type:string, created:number, data:Record<string,unknown>):RuntimeFrame=>({kind:"notification",method:"http/event",
  params:{id:`event-${created}`,type:`session.tool.${type}`,created,data:{sessionID:fixture.context.threadId,assistantMessageID:"msg",id:"call",...data}} as JsonValue});

check("v2 streamed tool arguments show a running edit before the call starts",()=>{
  const ctx=context("live-v2-input","v2");
  const [started,partial,called]=stream(ctx,[
    [v2("input.started",1,{name:"edit"})],
    [v2("input.delta",2,{delta:"{\"filePath\":\"src/a.ts\",\"oldString\":\"before\","}),v2("input.delta",3,{delta:"\"newString\":\"after\\nmo"})],
    [v2("called",4,{input:{filePath:"src/a.ts",oldString:"before",newString:"after\nmore"}})],
  ]);
  assert.equal(rows(started).at(-1)?.toolStatus,"pending");
  const live=rows(partial);
  assert.equal(live.length,1,"one row per batch, not one per delta");
  assert.equal(live[0].toolStatus,"running");
  assert.equal(live[0].toolKind,"edit");
  assert.deepEqual(live[0].toolEdits,[{path:"src/a.ts",old:"before",new:"after\nmo"}]);
  assert.deepEqual(rows(called).at(-1)?.toolEdits,[{path:"src/a.ts",old:"before",new:"after\nmore"}]);
  assert.equal(stream(ctx,[[v2("input.started",1,{name:"edit"})],[v2("called",2,{input:{}}),v2("input.delta",3,{delta:"{\"late\":"})]])[1].filter(event=>event.kind === "chatItem").length,1);
});

check("v2 progress output streams into the running row's result",()=>{
  const ctx=context("live-v2-progress","v2");
  const [,progress,more,success]=stream(ctx,[
    [v2("input.started",1,{name:"shell"}),v2("called",2,{input:{command:"npm test"}})],
    [v2("progress",3,{metadata:{output:"line 1\n"}})],
    [v2("progress",4,{metadata:{output:"line 1\nline 2\n"}})],
    [v2("success",5,{content:[{type:"text",text:"line 1\nline 2\ndone\n"}]})],
  ]);
  assert.equal(rows(progress).at(-1)?.toolStatus,"running");
  assert.equal(rows(progress).at(-1)?.toolResult,"line 1\n");
  assert.equal(rows(more).at(-1)?.toolResult,"line 1\nline 2\n");
  assert.equal(rows(success).at(-1)?.toolResult,"line 1\nline 2\ndone\n");
});

check("partial JSON keeps only what the streamed prefix already states",()=>{
  assert.deepEqual(partialJsonObject("{\"a\":\"x\",\"b"),{a:"x"});
  assert.deepEqual(partialJsonObject("{\"a\":"),{});
  assert.deepEqual(partialJsonObject("{\"edits\":[{\"oldString\":\"a\\"),{edits:[{oldString:"a"}]});
  assert.equal(partialJsonObject("[1,2"),undefined);
});
console.log(`OpenCode live work: ${count} checks passed`);

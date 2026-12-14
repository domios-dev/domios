import assert from "node:assert/strict";
import fs from "node:fs";
import type { AgentEvent, JsonValue, Operation, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { runtimePlan, runtimeReduce, runtimeResponse } from "../src/runtime";

const SESSION="session-fixture";
const TURN=`${SESSION}:turn:1`;
const manifest=JSON.parse(fs.readFileSync(new URL("../plugin.json",import.meta.url),"utf8"));
const profiles=manifest.capabilities.agentRuntime.launchProfiles as Record<string,{midTurnPrompt?:JsonValue}>;
const DECLARED=profiles.antigravity.midTurnPrompt;
const submit=(sendId:string,activeTurnId?:string,text=`opaque ${sendId}`):Operation=>({kind:"submitTurn",threadId:SESSION,sendId,input:{text,attachments:[]},settings:{},...(activeTurnId ? {activeTurnId} : {})});

function opened(tabId:string,version:JsonValue|undefined,declared:JsonValue|null=DECLARED!,meta?:JsonValue) {
  const unbound={epoch:1,cwd:"/work/project",hostVersion:"1.24.7",bindingNonce:"nonce-fixture",tabId,
    settings:{},providerSettings:declared === null ? {} : {midTurnPrompt:declared},claimedSends:[],activeTurns:[],threadParents:[]} as unknown as RuntimeContext;
  const initialize:Operation={kind:"initialize"};
  const step=runtimeResponse(unbound,initialize,runtimePlan(unbound,initialize).state,{kind:"success",value:{
    protocolVersion:1,agentCapabilities:{},authMethods:[],...(version === undefined ? {} : {agentInfo:{name:"opaque",version}}),...(meta ? {_meta:meta} : {})}});
  const open:Operation={kind:"openThread",instructions:"opaque instructions",settings:{}};
  runtimeResponse(unbound,open,runtimePlan(unbound,open).state,{kind:"success",value:{sessionId:SESSION}});
  const result=step.kind === "complete" && step.result.kind === "initialized" ? step.result : undefined;
  return {own:{...unbound,threadId:SESSION} as RuntimeContext,midTurn:[result?.midTurnInput,result?.midTurnReply]};
}
const running=(own:RuntimeContext):RuntimeContext=>({...own,activeTurnId:TURN,activeTurns:[{threadId:SESSION,turnId:TURN}]} as RuntimeContext);

const update=(body:Record<string,JsonValue>):RuntimeFrame=>({kind:"notification",method:"session/update",params:{sessionId:SESSION,update:body}});
const FRAMES:Record<string,RuntimeFrame>={
  end:update({sessionUpdate:"usage_update",used:2,size:10,_meta:{antigravity:{turnUsage:{totalTokens:2}}}}),
  usage:update({sessionUpdate:"usage_update",used:2,size:10}),
  text:update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"opaque"}}),
  thought:update({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"opaque"}}),
  tool:update({sessionUpdate:"tool_call",toolCallId:"call",title:"opaque",kind:"execute",status:"in_progress"}),
  done:update({sessionUpdate:"tool_call_update",toolCallId:"call",status:"completed"}),
};
const STOPPED=`${SESSION}:turn:0`;
interface Joined { sendId:string; accepted?:number; turnId?:string }

/** Feeds one frame per reduction; returns the sequence at which each joined send was proven. */
function proofs(own:RuntimeContext,frames:string[],joined:Joined[],batched=false):Record<string,number[]> {
  const sends=[{sendId:"first",turnId:TURN,written:true,afterSequence:0},
    ...joined.map(({sendId,accepted,turnId=TURN})=>({sendId,turnId,written:true,afterSequence:1,...(accepted === undefined ? {} : {acceptedAfterSequence:accepted})}))];
  const found:Record<string,number[]>={};
  let state:JsonValue=null;
  const feed=(names:string[],sequences:number[])=>{
    const ctx={...running(own),claimedSends:sends.map(send=>({sendId:send.sendId,threadId:SESSION,input:{text:`opaque ${send.sendId}`,attachments:[]}})),
      streamWindow:{frameSequences:sequences,turnRequests:sends}} as unknown as RuntimeContext;
    const reduced=runtimeReduce(ctx,state,names.map(name=>FRAMES[name]));
    state=reduced.state;
    for (const event of reduced.events as AgentEvent[]) if (event.kind === "sendEvidence" && event.sendId !== "first") {
      assert.deepEqual(event,{kind:"sendEvidence",threadId:SESSION,sendId:event.sendId,turnId:sends.find(send=>send.sendId === event.sendId)!.turnId});
      (found[event.sendId]??=[]).push(sequences.at(-1)!);
    }
  };
  if (batched) feed(frames,frames.map((_,index)=>index+1));
  else frames.forEach((name,index)=>feed([name],[index+1]));
  return found;
}
const started=(tabId:string):RuntimeContext=>{
  const {own}=opened(tabId,"1.5.30");
  runtimePlan(own,submit("first"));
  return own;
};

{
  const on=[true,"turn"], off=[undefined,undefined];
  for (const version of ["1.5.1","1.5.30","1.6.0","2.0.0"]) assert.deepEqual(opened(`on-${version}`,version).midTurn,on,version);
  for (const version of [undefined,"","1.4.9","1.5.0","0.9.40","1.5","v1.5.30","1.5.30-beta","opaque",15,null])
    assert.deepEqual(opened(`off-${version}`,version).midTurn,off,`reported version ${version}`);
  assert.deepEqual(opened("native","1.5.30",DECLARED,{steering:{supported:true}}).midTurn,[true,undefined],"the agent's own steering method wins");
  console.log("✓ only an exact reported release at or above the declared one takes prompts mid-turn");
}

{
  for (const [name,profile] of Object.entries(profiles)) if (name !== "antigravity") assert.equal(profile.midTurnPrompt,undefined,name);
  const bare=opened("undeclared","9.9.9",null);
  assert.deepEqual(bare.midTurn,[undefined,undefined]);
  runtimePlan(bare.own,submit("first"));
  assert.equal(runtimePlan(running(bare.own),submit("second",TURN)).action.kind,"refused");
  console.log("✓ a profile without the declaration keeps one prompt per turn");
}

{
  const own=started("plan");
  const plans=["second","third"].map(id=>runtimePlan(running(own),submit(id,TURN)));
  assert.deepEqual(plans.map(plan=>plan.action),["second","third"].map(id=>({kind:"request",call:{
    method:"session/prompt",params:{sessionId:SESSION,prompt:[{type:"text",text:`opaque ${id}`}]},target:{threadId:SESSION,turnId:TURN}}})));
  assert.equal(runtimePlan(running(own),submit("command",TURN,"/compact")).action.kind,"refused","a command waits for the turn");
  assert.equal(runtimePlan(running(own),submit("foreign",`${SESSION}:turn:2`)).action.kind,"refused");
  const settled=runtimeResponse(running(own),submit("first"),{method:"session/prompt",prompt:1},{kind:"success",value:{stopReason:"end_turn"}});
  assert.equal(settled.kind === "complete" && settled.result.kind === "turnAccepted" && settled.result.turnId,TURN,"the first prompt settles the turn with the last reply");
  assert.equal(runtimePlan(running(own),submit("late",TURN)).action.kind,"refused","a finished turn takes no prompt");
  const next=runtimePlan(own,submit("next"));
  assert.equal(next.action.kind === "request" && next.action.call.target?.turnId,`${SESSION}:turn:2`,"joined prompts own no turn");
  console.log("✓ a joined prompt targets the running turn and never becomes one");
}

{
  // Frame orders recorded from agy 1.5.30.
  const cases:[string,string[],Joined[],Record<string,number[]>][]=[
    ["during a tool: the tool call after the boundary is not proof",["end","tool","done","end","tool","done","end"],[{sendId:"a",accepted:2}],{a:[7]}],
    ["two messages in one tool",["end","tool","done","end","tool","done","end","text"],[{sendId:"a",accepted:2},{sendId:"b",accepted:2}],{a:[7],b:[7]}],
    ["a command still running in the background",["end","tool","end","tool","thought","end"],[{sendId:"a",accepted:2}],{a:[5]}],
    ["during text: the rest of that reply is not proof",["thought","text","text","text","end","text","end"],[{sendId:"a",accepted:2}],{a:[6]}],
    ["just before the end",["end","tool","done","text","text","end","end","tool"],[{sendId:"a",accepted:4}],{a:[7]}],
    ["stopped before the next reply",["end","tool","done"],[{sendId:"a",accepted:2}],{}],
    ["not accepted yet",["end","text","end","text"],[{sendId:"a"}],{}],
    ["usage without the declared field",["usage","text","usage","text"],[{sendId:"a",accepted:0}],{}],
    ["kept from a stopped turn: the next turn's first whole reply",["thought","text","end"],[{sendId:"a",accepted:0,turnId:STOPPED}],{a:[3]}],
    ["kept, and the stopped reply reports its usage late",["end","thought","end","text","end"],[{sendId:"a",accepted:0,turnId:STOPPED}],{a:[3]}],
    ["kept, with only a late usage report",["end","end"],[{sendId:"a",accepted:0,turnId:STOPPED}],{}],
    ["kept, and the next reply never ended",["thought","text","tool"],[{sendId:"a",accepted:0,turnId:STOPPED}],{}],
    ["refused by the stopped turn",["text","end","text","end"],[{sendId:"a",turnId:STOPPED}],{}],
    ["two kept messages",["text","end","text","end"],[{sendId:"a",accepted:0,turnId:STOPPED},{sendId:"b",accepted:0,turnId:STOPPED}],{a:[2],b:[2]}],
  ];
  for (const [label,frames,joined,expected] of cases) {
    assert.deepEqual(proofs(started(`proof-${label}`),frames,joined),expected,label);
    const batch=proofs(started(`batch-${label}`),frames,joined,true);
    assert.deepEqual(Object.keys(batch),Object.keys(expected),`${label}, in one batch`);
    for (const hits of Object.values(batch)) assert.equal(hits.length,1,`${label}: one proof`);
  }
  console.log("✓ only output of a reply that started after acceptance proves the message was read");
}

{
  // Recorded: the next turn echoes the last kept message and then its own prompt, both without an id.
  const own=started("kept-echo");
  const echo=(id:string)=>update({sessionUpdate:"user_message_chunk",content:{type:"text",text:`opaque ${id}`}});
  const sends=[{sendId:"first",turnId:TURN,written:true,afterSequence:0},{sendId:"kept",turnId:STOPPED,written:true,afterSequence:0,acceptedAfterSequence:0}];
  const events:AgentEvent[]=[];
  let state:JsonValue=null;
  [echo("kept"),echo("first"),FRAMES.thought,FRAMES.text,FRAMES.end].forEach((frame,index)=>{
    const proven=events.flatMap(event=>event.kind === "sendEvidence" ? [event.sendId] : []);
    const ctx={...running(own),claimedSends:sends.filter(send=>!proven.includes(send.sendId)).map(({sendId})=>({sendId,threadId:SESSION,input:{text:`opaque ${sendId}`,attachments:[]}})),
      streamWindow:{frameSequences:[index+1],turnRequests:sends}} as unknown as RuntimeContext;
    const reduced=runtimeReduce(ctx,state,[frame]);
    state=reduced.state;events.push(...reduced.events as AgentEvent[]);
  });
  const rows=new Map(events.flatMap(event=>event.kind === "chatItem" && event.item.type === "user" ? [[event.item.id,event.item.content] as const] : []));
  assert.deepEqual([...rows.values()],["opaque first"],"the host already shows the kept message");
  assert.deepEqual(events.flatMap(event=>event.kind === "sendEvidence" ? [event.sendId] : []),["first","kept"]);
  console.log("✓ the echo of a kept message draws no second row");
}

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentEvent, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { reduceStream, settleStream, type StreamCursor } from "../src/runtimeReduce";
import { agentActivityOf } from "../../../packages/chat-core/src/agentActivity";
import type { NormalizedChatMessage } from "../../../packages/chat-core/src/types";
import { foldRow } from "./runtimeRows";

const context:RuntimeContext={
  epoch:1, cwd:"/work", hostVersion:"1.24.0", tabId:"tab-subagents", bindingNonce:"nonce", threadId:"session-a",
  activeTurnId:"turn", settings:{}, providerSettings:{}, claimedSends:[], activeTurns:[], threadParents:[],
};
const cursor:StreamCursor={prompt:1,replay:0,loading:false};
const frame=(update:JsonValue):RuntimeFrame=>({kind:"notification",method:"session/update",params:{sessionId:"session-a",update}});
// The shapes claude-agent-acp sends a client that declares no `subagents` capability.
const launch={sessionUpdate:"tool_call",toolCallId:"call-agent",name:"Agent",title:"Survey reducers",kind:"think",status:"pending",
  rawInput:{description:"Survey reducers",prompt:"Find every reducer",subagent_type:"Explore"},_meta:{claudeCode:{toolName:"Agent"}}};
const step=(id:string, update:Record<string,JsonValue>)=>({toolCallId:id,_meta:{claudeCode:{toolName:"Read",parentToolUseId:"call-agent"}},...update});

function session() {
  let state:JsonValue=null;
  const rows=new Map<string,ChatMsg>();
  const events:AgentEvent[]=[];
  const apply=(update:Record<string,JsonValue>)=>{
    const result=reduceStream(context,state,[frame(update)],cursor);
    state=result.state;events.push(...result.events);
    for (const event of result.events) foldRow(rows,event);
    return result.events;
  };
  const settle=()=>{
    const result=settleStream(context,state,"cancelled");
    state=result.state;events.push(...result.events);
    for (const event of result.events) foldRow(rows,event);
  };
  return {rows,events,apply,settle};
}

const activity=(row:ChatMsg|undefined)=>agentActivityOf(row as unknown as NormalizedChatMessage);

test("a sub-agent's linked calls arrive as live steps of its agent row before the turn ends", () => {
  const {rows,events,apply}=session();
  apply(launch);
  const started=activity(rows.get("call-agent"));
  assert.equal(rows.get("call-agent")?.toolStatus,"running");
  assert.equal(rows.get("call-agent")?.toolFlowId,"call-agent","each launch is its own agent card");
  assert.deepEqual({callId:started?.callId,state:started?.state,description:started?.description},
    {callId:"call-agent",state:"running",description:"Survey reducers"});

  apply({sessionUpdate:"tool_call",...step("call-read",{title:"Read runtimeReduce.ts",kind:"read",status:"pending",locations:[{path:"/work/runtimeReduce.ts"}]})});
  assert.equal(rows.has("call-read"),false,"a sub-agent step is not a row of the parent conversation");
  assert.deepEqual(activity(rows.get("call-agent"))?.actions,
    [{id:"call-read",kind:"read",summary:"Read runtimeReduce.ts",detail:"/work/runtimeReduce.ts",status:"pending"}]);

  // Later updates of a known step need no link to find their agent.
  apply({sessionUpdate:"tool_call_update",toolCallId:"call-read",status:"completed"});
  apply({sessionUpdate:"tool_call",...step("call-grep",{title:"grep progress",kind:"search",status:"in_progress"})});
  const working=activity(rows.get("call-agent"));
  assert.deepEqual(working?.actions?.map(action=>[action.id,action.status]),[["call-read","success"],["call-grep","pending"]]);
  assert.equal(working?.toolUses,2);
  assert.equal(working?.state,"running");
  assert.ok(!events.some(event=>event.kind === "turnState" && event.state === "idle"),"steps arrive while the turn is still working");

  apply({sessionUpdate:"tool_call_update",toolCallId:"call-agent",status:"completed",content:[{type:"content",content:{type:"text",text:"Found 12 reducers"}}]});
  const done=activity(rows.get("call-agent"));
  assert.deepEqual({state:done?.state,result:done?.result,steps:done?.actions?.length},{state:"completed",result:"Found 12 reducers",steps:2});
});

test("an interrupted turn settles a running agent row as interrupted", () => {
  const {rows,apply,settle}=session();
  apply(launch);
  apply({sessionUpdate:"tool_call",...step("call-read",{title:"Read a.ts",kind:"read",status:"in_progress"})});
  settle();
  const settled=activity(rows.get("call-agent"));
  assert.equal(rows.get("call-agent")?.toolStatus,"interrupted");
  assert.equal(settled?.state,"interrupted");
  assert.equal(settled?.actions?.length,1,"settling keeps the steps already reported");
});

test("a linked call whose agent row is unknown stays an ordinary row", () => {
  const {rows,apply}=session();
  apply({sessionUpdate:"tool_call",toolCallId:"orphan",title:"Read b.ts",kind:"read",status:"pending",
    _meta:{claudeCode:{toolName:"Read",parentToolUseId:"never-seen"}}});
  assert.equal(rows.get("orphan")?.toolStatus,"running");
  assert.equal(rows.get("orphan")?.toolKind,"read");
});

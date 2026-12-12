import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentEvent, AgentRuntime, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { agentActivityOf } from "../../../packages/chat-core/src/agentActivity";
import type { NormalizedChatMessage } from "../../../packages/chat-core/src/types";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const ctx = JSON.parse(fs.readFileSync(new URL("./fixtures/runtime/tool-call.json",import.meta.url),"utf8")).context as RuntimeContext;
const thread = ctx.threadId!;
let count = 0;
function check(name: string, run: () => void) { run(); count++; console.log(`  ✓ Codex live work ${name}`); }
function stream(batches: RuntimeFrame[][]): AgentEvent[][] {
  let state: JsonValue = null;
  return batches.map(frames => { const reduced = hooks.runtimeReduce(ctx,state,frames); state = reduced.state; return JSON.parse(JSON.stringify(reduced.events)); });
}
const note = (method: string, params: Record<string,unknown>): RuntimeFrame => ({kind:"notification",method,params:params as JsonValue});
const rows = (events: AgentEvent[]) => events.flatMap(event => event.kind === "chatItem" ? [event.item] : []);
const idle = (events: AgentEvent[]) => events.some(event => event.kind === "turnState" && event.threadId === thread && event.state === "idle");
const activity = (row: ChatMsg | undefined) => row ? agentActivityOf(row as unknown as NormalizedChatMessage) : null;

check("a running search command keeps Codex's parsed action and streams its output before the turn ends",()=>{
  const command = {id:"cmd",type:"commandExecution",command:"rg -n live src",status:"inProgress",
    commandActions:[{type:"search",command:"rg -n live src",query:"live",path:"src"}]};
  const [started,output] = stream([
    [note("turn/started",{threadId:thread,turn:{id:"turn"}}),note("item/started",{threadId:thread,turnId:"turn",item:command})],
    [note("item/commandExecution/outputDelta",{threadId:thread,turnId:"turn",itemId:"cmd",delta:"src/a.ts:1:live\n"})],
  ]);
  const running = rows(started).at(-1)!;
  assert.equal(running.toolStatus,"running");
  assert.equal(running.toolKind,"search");
  assert.equal(running.toolSummary,"live");
  assert.deepEqual((running.toolInput as {commandActions:unknown}).commandActions,command.commandActions);
  const streamed = rows(output).at(-1)!;
  assert.equal(streamed.toolKind,"search");
  assert.equal(streamed.toolResult,"src/a.ts:1:live\n");
  assert.equal(streamed.toolStatus,"running");
  assert.ok(![started,output].some(idle));
});

check("a uniform read command becomes a read row; a mixed command stays a command",()=>{
  const [events] = stream([[
    note("item/started",{threadId:thread,item:{id:"read",type:"commandExecution",command:"Get-Content src/a.ts",status:"inProgress",
      commandActions:[{type:"read",command:"Get-Content src/a.ts",name:"a.ts",path:"src/a.ts"}]}}),
    note("item/started",{threadId:thread,item:{id:"mixed",type:"commandExecution",command:"cat a && make",status:"inProgress",
      commandActions:[{type:"read",command:"cat a",name:"a",path:"a"},{type:"unknown",command:"make"}]}}),
  ]]);
  const [read,mixed] = rows(events);
  assert.deepEqual([read.toolKind,read.toolSummary,read.toolDetail,read.toolTitle],["read","src/a.ts","src/a.ts","Read a.ts"]);
  assert.equal(mixed.toolKind,"command");
});

check("a child thread's own items appear as actions on its agent row while the parent turn runs",()=>{
  const spawn = {id:"spawn",type:"collabAgentToolCall",tool:"spawnAgent",status:"inProgress",receiverThreadIds:["child"],prompt:"Inspect inputs",agentsStates:{child:{status:"running"}}};
  const childCommand = (status: string, extra: Record<string,unknown> = {}) => ({id:"child-cmd",type:"commandExecution",command:"make build",status,commandActions:[{type:"unknown",command:"make build"}],...extra});
  const batches = stream([
    [note("turn/started",{threadId:thread,turn:{id:"turn"}}),note("item/started",{threadId:thread,turnId:"turn",item:spawn})],
    [note("turn/started",{threadId:"child",turn:{id:"child-turn"}}),note("item/started",{threadId:"child",turnId:"child-turn",item:childCommand("inProgress")})],
    [note("item/commandExecution/outputDelta",{threadId:"child",turnId:"child-turn",itemId:"child-cmd",delta:"ok"}),
      note("item/completed",{threadId:"child",turnId:"child-turn",item:childCommand("completed",{exitCode:0,aggregatedOutput:"ok"})}),
      note("item/started",{threadId:"child",turnId:"child-turn",item:{id:"child-agent-text",type:"agentMessage",text:"done"}})],
    [note("item/completed",{threadId:"child",turnId:"child-turn",item:{id:"child-edit",type:"fileChange",status:"failed",changes:[{path:"src/a.ts",kind:{type:"update"},diff:"@@ -1 +1 @@\n-a\n+b"}]}})],
  ]);
  const agent = rows(batches[0]).at(-1)!;
  assert.equal(agent.toolKind,"agent");
  const pending = rows(batches[1]);
  assert.equal(pending.length,1);
  assert.equal(pending[0].id,agent.id);
  assert.equal(pending[0].seq,agent.seq);
  assert.deepEqual(activity(pending[0])?.actions,[{id:"child-cmd",kind:"command",summary:"make build",status:"pending"}]);
  const completed = rows(batches[2]);
  assert.equal(completed.length,1,"output deltas and assistant text add no action");
  assert.equal(activity(completed[0])?.actions?.[0].status,"success");
  const failed = activity(rows(batches[3]).at(-1));
  assert.deepEqual(failed?.actions?.map(action => [action.id,action.kind,action.status]),[["child-cmd","command","success"],["child-edit","edit","error"]]);
  assert.equal(failed?.description,"Inspect inputs");
  assert.ok(!batches.some(idle),"parent turn is still running");
  const stranger = stream([[note("item/started",{threadId:"stranger",item:childCommand("inProgress")})]])[0];
  assert.deepEqual(stranger,[]);
});

check("late outputDelta and reordered item/started cannot mutate or revive a completed command, while child turn failures stay distinct",()=>{
  const cmdStart = {id:"cmd-done",type:"commandExecution",command:"cargo check",status:"inProgress",commandActions:[{type:"unknown",command:"cargo check"}]};
  const cmdEnd = {...cmdStart,status:"completed",exitCode:0,aggregatedOutput:"done\n"};
  const cmdFresh = {id:"cmd-fresh",type:"commandExecution",command:"cargo fmt",status:"inProgress",commandActions:[{type:"unknown",command:"cargo fmt"}]};
  const [doneBatch,lateBatch,freshBatch] = stream([
    [
      note("turn/started",{threadId:thread,turn:{id:"t-late"}}),
      note("item/started",{threadId:thread,turnId:"t-late",item:cmdStart}),
      note("item/completed",{threadId:thread,turnId:"t-late",item:cmdEnd}),
    ],
    [
      note("item/commandExecution/outputDelta",{threadId:thread,turnId:"t-late",itemId:"cmd-done",delta:"late noise\n"}),
      note("item/started",{threadId:thread,turnId:"t-late",item:cmdStart}),
    ],
    [
      note("item/started",{threadId:thread,turnId:"t-late",item:cmdFresh}),
    ],
  ]);
  assert.equal(rows(doneBatch).at(-1)?.toolStatus,"completed");
  assert.deepEqual(rows(lateBatch),[]);
  assert.equal(rows(freshBatch).at(-1)?.id,"cmd-fresh");
  assert.equal(rows(freshBatch).at(-1)?.toolStatus,"running");

  const spawn = {id:"spawn-fail",type:"collabAgentToolCall",tool:"spawnAgent",status:"inProgress",receiverThreadIds:["child-fail"],prompt:"Check",agentsStates:{"child-fail":{status:"running"}}};
  const [,childDone] = stream([
    [note("turn/started",{threadId:thread,turn:{id:"t-parent"}}),note("item/started",{threadId:thread,turnId:"t-parent",item:spawn})],
    [note("turn/started",{threadId:"child-fail",turn:{id:"t-child"}}),note("turn/completed",{threadId:"child-fail",turn:{id:"t-child",status:"failed"}})],
  ]);
  const childTurnEnd = childDone.find(e => e.kind === "turnState" && e.threadId === "child-fail" && e.state === "idle");
  assert.ok(childTurnEnd && childTurnEnd.kind === "turnState" && childTurnEnd.detail === "failed");
});
console.log(`Codex live work: ${count} checks passed`);

import assert from "node:assert/strict";
import fs from "node:fs";
import type {AgentEvent, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame} from "@codeterm/plugin-sdk";
import {runtimeReduce} from "../src/runtime";
import {binding} from "../src/runtimeState";

const fixture=JSON.parse(fs.readFileSync(new URL("./fixtures/runtime-contract.json",import.meta.url),"utf8")) as {context:RuntimeContext};
let events=0;
const frame=(body:Record<string,unknown>):RuntimeFrame=>({kind:"notification",method:"http/event",params:body as JsonValue});

/** Feeds one session and keeps what the host would show: fields an update leaves out stay as they were. */
function session(tab:string, protocol:"v1"|"v2", limit:number) {
  const ctx={...JSON.parse(JSON.stringify(fixture.context)) as RuntimeContext,tabId:tab,activeTurnId:"turn-0"};
  binding(ctx).protocol=protocol;
  const thread=ctx.threadId!, shown=new Map<string,ChatMsg>();
  let state:JsonValue=null, peak=0;
  return {
    ctx, shown, peak:()=>peak,
    send(type:string, data:Record<string,unknown>):readonly AgentEvent[] {
      const body=protocol === "v1" ? {type,properties:{sessionID:thread,...data}}
        : {id:`evt_${++events}`,type,created:events,data:{sessionID:thread,...data}};
      const step=runtimeReduce(ctx,state,[frame(body)]);
      state=step.state;
      const bytes=Buffer.byteLength(JSON.stringify(state));
      peak=Math.max(peak,bytes);
      assert.ok(bytes <= limit,`${protocol} state holds ${bytes} bytes`);
      for (const event of step.events) if (event.kind === "chatItem" || event.kind === "chatItemPatch")
        shown.set(event.item.id,{...shown.get(event.item.id),...JSON.parse(JSON.stringify(event.item)) as ChatMsg});
      return step.events;
    },
  };
}

function longSession(protocol:"v1"|"v2"):void {
  const s=session(`bound-long-${protocol}`,protocol,96*1024);
  let calls=0, half=0;
  for (let turn=0;turn<600;turn++) {
    s.ctx.activeTurnId=`turn-${turn}`;
    const message=`msg_${turn}`;
    if (protocol === "v1") {
      s.send("session.status",{status:{type:"busy"}});
      s.send("message.updated",{info:{id:message,role:"assistant",sessionID:s.ctx.threadId,time:{created:1}}});
    } else s.send("session.execution.started",{});
    for (let index=0;index<(turn<200 ? 9 : 8);index++,calls++) {
      const id=`call-${calls}`, output="x".repeat(1024);
      if (protocol === "v1") {
        const part=(state:Record<string,unknown>)=>({part:{id,sessionID:s.ctx.threadId,messageID:message,type:"tool",tool:"bash",callID:id,state}});
        s.send("message.part.updated",part({status:"running",input:{command:"rg"},time:{start:1}}));
        s.send("message.part.updated",part({status:"completed",input:{command:"rg"},output,time:{start:1,end:2}}));
      } else {
        s.send("session.tool.input.started",{assistantMessageID:message,id,name:"shell"});
        s.send("session.tool.called",{assistantMessageID:message,id,name:"shell",input:{command:"rg"}});
        s.send("session.tool.success",{assistantMessageID:message,id,content:[{type:"text",text:output}]});
      }
    }
    if (protocol === "v1") s.send("session.idle",{});
    else s.send("session.execution.succeeded",{});
    if (turn === 299) half=s.peak();
  }
  assert.equal(calls,5000);
  assert.equal([...s.shown.values()].filter(row=>row.type === "tool_call" && row.toolStatus === "completed").length,5000);
  assert.ok(s.peak() <= half+1024,`${protocol} grew from ${half} to ${s.peak()} bytes in the second half`);
  console.log(`  ✓ OpenCode ${protocol}: 600 turns and 5000 calls peak at ${s.peak()} bytes`);
}
longSession("v1");
longSession("v2");

for (const [calls,chars] of [[5,60_000],[16,60_000],[64,20_000],[300,1_000]]) {
  const s=session(`bound-wide-${calls}`,"v2",192*1024), at=(index:number)=>({assistantMessageID:"msg_wide",id:`wide-${index}`});
  s.send("session.execution.started",{});
  const command=(index:number)=>`${index} `.padEnd(chars,"é");
  for (let index=0;index<calls;index++) {
    s.send("session.tool.input.started",{...at(index),name:"shell"});
    s.send("session.tool.called",{...at(index),name:"shell",input:{command:command(index)}});
  }
  for (let index=0;index<calls;index++) s.send("session.tool.progress",{...at(index),metadata:{output:"working"}});
  for (let index=0;index<calls;index++) s.send("session.tool.success",{...at(index),content:[{type:"text",text:`done ${index}`}]});
  for (let index=0;index<calls;index++) {
    const row=s.shown.get(`msg_wide:tool:wide-${index}`)!;
    assert.deepEqual([row.toolStatus,row.toolResult,row.toolName],["completed",`done ${index}`,"shell"]);
    assert.equal((row.toolInput as {command:string}).command,command(index),"the chat keeps the input the state let go");
  }
}

// Six running sub-agents with full step lists are the largest v1 state.
{
  const s=session("bound-agents-v1","v1",192*1024);
  s.send("message.updated",{info:{id:"msg_agents",role:"assistant",sessionID:s.ctx.threadId,time:{created:1}}});
  for (let agent=0;agent<12;agent++) {
    s.send("message.part.updated",{part:{id:`task-${agent}`,sessionID:s.ctx.threadId,messageID:"msg_agents",type:"tool",tool:"task",callID:`task-${agent}`,
      state:{status:"running",input:{prompt:"é".repeat(5_000)},metadata:{sessionId:`child-${agent}`},time:{start:1}}}});
    for (let step=0;step<40;step++) s.send("message.part.updated",{sessionID:`child-${agent}`,part:{id:`step-${agent}-${step}`,sessionID:`child-${agent}`,messageID:"m",type:"tool",tool:"bash",
      state:{status:"running",input:{command:"é".repeat(1_000),description:"é".repeat(400)}}}});
  }
}
console.log("OpenCode state bound: all assertions passed");

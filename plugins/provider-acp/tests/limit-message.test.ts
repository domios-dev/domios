import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyLimitMessage } from "../src/runtimeQuota";

const rows = JSON.parse(readFileSync(new URL("./fixtures/limit-message-rows.json", import.meta.url), "utf8")) as {content:string}[];
const contract = {prefix:"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ", suffix:".", reset:"duration" as const};
const now = 1_795_280_000_000;
for (const [index, row] of rows.entries()) {
  assert.deepEqual(classifyLimitMessage(row.content, contract, now), {
    retryable:false, retryableKind:"rate_limited_until", retryAtMs:now + (93 * 3600 + 58 * 60 + 30 - index) * 1000,
  });
  assert.equal(classifyLimitMessage(row.content, undefined, now), null);
}
assert.equal(classifyLimitMessage(rows[0].content + " extra", contract, now), null);

import type {RuntimeContext, RuntimeFrame} from "@codeterm/plugin-sdk";
import {reduceStream, settleStream} from "../src/runtimeReduce";
for (const [index,row] of rows.entries()) {
  for (const declared of [true,false]) {
    const ctx={epoch:1,bindingNonce:"nonce",threadId:"redacted",claimedSends:[],providerSettings:declared ? {limitMessage:contract} : {}} as unknown as RuntimeContext;
    const pieces=[row.content.slice(0,30),row.content.slice(30)];
    const frames=pieces.map(content=>({kind:"notification",method:"session/update",params:{sessionId:"redacted",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:content}}}})) as RuntimeFrame[];
    const reduced=reduceStream(ctx,null,frames,{replay:0,prompt:1,loading:false});
    assert.equal(reduced.events.some(event=>event.kind === "chatItem" && event.item.systemSubtype === "api_error"),false);
    const settled=settleStream(ctx,reduced.state,"end_turn",undefined,now);
    const error=settled.events.find(event=>event.kind === "chatItem" && event.item.systemSubtype === "api_error");
    if (!declared) assert.equal(error,undefined);
    else {
      assert.ok(error && error.kind === "chatItem");
      assert.deepEqual(error.item.toolInput,{retryable:false,retryableKind:"rate_limited_until",retryAtMs:now+(93*3600+58*60+30-index)*1000});
    }
  }
}

import {runtimePlan, runtimeReduce, runtimeResponse} from "../src/runtime";
import type {Operation} from "@codeterm/plugin-sdk";
{
  const base={epoch:1,bindingNonce:"queued-nonce",tabId:"queued-limit",cwd:"/work",hostVersion:"1.24.0",claimedSends:[],activeTurns:[],threadParents:[],settings:{},providerSettings:{limitMessage:contract}} as unknown as RuntimeContext;
  const init:Operation={kind:"initialize"};
  runtimeResponse(base,init,runtimePlan(base,init).state,{kind:"success",value:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
  const open:Operation={kind:"openThread",instructions:"",settings:{}};
  runtimeResponse(base,open,runtimePlan(base,open).state,{kind:"success",value:{sessionId:"redacted"}});
  const ctx={...base,threadId:"redacted"};
  const first:Operation={kind:"submitTurn",threadId:"redacted",sendId:"first",input:{text:"first",attachments:[]},settings:{}};
  const firstPlan=runtimePlan(ctx,first);
  const active={...ctx,activeTurnId:"redacted:turn:1",activeTurns:[{threadId:"redacted",turnId:"redacted:turn:1"}]};
  const second:Operation={...first,sendId:"second",activeTurnId:"redacted:turn:1"};
  assert.equal(runtimePlan(active,second).action.kind,"refused","non-steering input stays held by the host");
  runtimeResponse(active,first,firstPlan.state,{kind:"success",value:{stopReason:"end_turn"}});
  const sequential:Operation={...first,sendId:"second"};
  const secondPlan=runtimePlan(ctx,sequential);
  const secondCtx={...ctx,activeTurnId:"redacted:turn:2",activeTurns:[{threadId:"redacted",turnId:"redacted:turn:2"}]};
  runtimeReduce(secondCtx,null,[{kind:"notification",method:"session/update",params:{sessionId:"redacted",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:rows[1].content}}}}]);
  const originalNow=Date.now;
  try {
    Date.now=()=>now;
    const result=runtimeResponse(secondCtx,sequential,secondPlan.state,{kind:"success",value:{stopReason:"end_turn"}});
    assert.equal(result.kind,"complete");
    if (result.kind === "complete") {
      const error=result.events?.find(event=>event.kind === "chatItem" && event.item.systemSubtype === "api_error");
      assert.ok(error && error.kind === "chatItem");
      assert.deepEqual(error.item.toolInput,{retryable:false,retryableKind:"rate_limited_until",retryAtMs:now+(93*3600+58*60+29)*1000});
    }
  } finally { Date.now=originalNow; }
}

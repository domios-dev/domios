import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, Operation, RpcReply, RuntimeContext, RuntimeStep } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};
const op: Operation = {kind:"control",threadId:"root",action:"serviceTiers",value:{}};

const run = (...replies: (JsonValue | Error)[]) => finish(ctx,...replies).result;
function finish(ctx: RuntimeContext, ...replies: (JsonValue | Error)[]) {
  let state = hooks.runtimePlan(ctx,op).state;
  let step: RuntimeStep | undefined;
  for (const reply of replies) {
    const wire: RpcReply = reply instanceof Error ? {kind:"error",error:{code:-1,message:reply.message}} : {kind:"success",value:reply};
    step = plain(hooks.runtimeResponse(ctx,op,state,wire));
    if (step.kind === "continue") state = step.plan.state;
  }
  assert.ok(step?.kind === "complete");
  return step;
}
const model = (id: string, extra: Record<string,JsonValue> = {}) => ({id,model:id,displayName:`Name ${id}`,description:"",hidden:false,isDefault:false,
  supportedReasoningEfforts:[{reasoningEffort:"low",description:"Quick"},{reasoningEffort:"xhigh",description:""},{reasoningEffort:"somethingNew",description:""}],defaultReasoningEffort:"low",serviceTiers:[],...extra});

const offered = run({data:[model("b",{isDefault:true}),model("hidden",{hidden:true})],nextCursor:"next"},{data:[model("a")],nextCursor:null},{requirements:null});
assert.ok(offered.kind === "models");
assert.deepEqual(offered.models.map(entry => [entry.id,entry.displayName,entry.badge]),[["b","Name b","Recommended"],["a","Name a",undefined]]);
assert.deepEqual(offered.models[0].reasoningEfforts?.map(entry => [entry.id,entry.displayName]),[["low","Low"],["xhigh","Extra high"],["somethingNew","Something new"]]);
assert.equal(offered.models[0].defaultReasoningEffort,"low");

assert.equal(run({data:[model("b")],nextCursor:null},new Error("no requirements")).kind,"models");
assert.deepEqual(run({data:[model("b")],nextCursor:"next"},new Error("cut off")),{kind:"done"});
assert.deepEqual(run({data:[],nextCursor:null},{requirements:null}),{kind:"done"});

// A chosen model that Codex retired keeps its words for that session; an offered one needs none.
const words = (chosen: string) => {
  const event = finish({...ctx,settings:{model:chosen}},{data:[model("old",{hidden:true}),model("b")],nextCursor:null},{requirements:null}).events?.[0];
  assert.ok(event?.kind === "controlsConfirmed");
  return (event.settings as {modelInfo?:{id:string;displayName:string;reasoningEfforts:unknown[]}}).modelInfo;
};
assert.deepEqual([words("old")?.id,words("old")?.displayName,words("old")?.reasoningEfforts.length],["old","Name old",3]);
assert.deepEqual([words("b"),words("unknown")],[undefined,undefined]);
console.log("live models: passed");

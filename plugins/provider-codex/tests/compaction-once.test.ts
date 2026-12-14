import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const captured = JSON.parse(fs.readFileSync(new URL("./fixtures/runtime/captured/compaction.json",import.meta.url),"utf8")) as {rpc:{frame?:RuntimeFrame}[]};
const announced = captured.rpc.flatMap(record => {
  const frame = record.frame;
  return frame?.kind === "notification" && JSON.stringify(frame.params).includes('"contextCompaction"') ? [frame] : [];
}).slice(0,2);
assert.deepEqual(announced.map(frame => frame.method),["item/started","item/completed"]);
const {threadId,turnId} = announced[1].params as {threadId:string;turnId:string};
// Codex before 0.177 also sent this for the same compaction, in either order.
const legacy: RuntimeFrame = {kind:"notification",method:"thread/compacted",params:{threadId,turnId}};
const item = (id: string): RuntimeFrame[] => announced.map(frame => ({...frame,params:{...(frame.params as Record<string,JsonValue>),item:{type:"contextCompaction",id}}}));

/** Each batch is a separate delivery, so what was seen must live in the carried state. */
function restores(activeTurnId: string | undefined, batches: RuntimeFrame[][]): number {
  const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId,...(activeTurnId ? {activeTurnId} : {}),
    settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};
  let state: JsonValue = null;
  let count = 0;
  for (const batch of batches) {
    const step = JSON.parse(JSON.stringify(hooks.runtimeReduce(ctx,state,batch))) as ReturnType<AgentRuntime["runtimeReduce"]>;
    state = step.state as JsonValue;
    count += step.events.filter(event => event.kind === "contextCompacted").length;
  }
  return count;
}

for (const active of [turnId,undefined]) {
  assert.equal(restores(active,[announced]),1);
  assert.equal(restores(active,[[...announced,legacy]]),1);
  assert.equal(restores(active,[announced,[legacy]]),1);
  assert.equal(restores(active,[[announced[0]],[legacy],[announced[1]]]),1);
  // Either kind may come first, with or without a turn, and alone.
  for (const old of [legacy,{...legacy,params:{threadId}} as RuntimeFrame]) {
    assert.equal(restores(active,[[old],announced]),1);
    assert.equal(restores(active,[[old],[old]]),2);
    assert.equal(restores(active,[item("first"),[old],item("second"),[old]]),2);
    assert.equal(restores(active,[[old],item("first"),[old],item("second")]),2);
    assert.equal(restores(active,[item("first"),item("second"),[old],[old]]),2);
  }
  assert.equal(restores(active,[item("first"),item("second")]),2);
  assert.equal(restores(active,[item("first"),item("first")]),1);
  // A compaction without its twin says nothing about one in a later turn.
  assert.equal(restores(active,[item("first"),[{...legacy,params:{threadId,turnId:"later"}}]]),2);
}
console.log("one compaction restores context once: passed");

import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, Operation, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};
const review = (argument: string): Operation => ({kind:"control",threadId:"root",action:"review",value:{argument}});

const target = (argument: string) => {
  const action = plain(hooks.runtimePlan(ctx,review(argument)).action);
  assert.ok(action.kind === "request");
  assert.equal(action.call.method,"review/start");
  const params = action.call.params as Record<string,JsonValue>;
  assert.deepEqual([params.threadId,params.delivery],["root","inline"]);
  return params.target;
};
assert.deepEqual(target(""),{type:"uncommittedChanges"});
assert.deepEqual(target("branch origin/main"),{type:"baseBranch",branch:"origin/main"});
assert.deepEqual(target("commit 1a2b3c4"),{type:"commit",sha:"1a2b3c4",title:null});
assert.deepEqual(target("commit HEAD~1"),{type:"commit",sha:"HEAD~1",title:null});
for (const words of ["look for races","branch names are confusing","commit messages"]) assert.deepEqual(target(words),{type:"custom",instructions:words});
for (const incomplete of ["branch","commit"]) assert.throws(() => hooks.runtimePlan(ctx,review(incomplete)));
assert.throws(() => hooks.runtimePlan({...ctx,activeTurnId:"busy"},review("")));

const item = (method: string, value: Record<string,JsonValue>): RuntimeFrame => ({kind:"notification",method,params:{threadId:"root",turnId:"r",item:value}});
const events = plain(hooks.runtimeReduce(ctx,null,[
  item("item/started",{type:"enteredReviewMode",id:"in",review:"changes against 'main'"}),
  item("item/completed",{type:"enteredReviewMode",id:"in",review:"changes against 'main'"}),
  item("item/completed",{type:"exitedReviewMode",id:"out",review:"Two findings"}),
  item("item/completed",{type:"agentMessage",id:"answer",text:"Two findings"}),
  {kind:"notification",method:"turn/completed",params:{threadId:"root",turn:{id:"r",status:"completed",items:[],error:null}}},
]).events);
const rows = new Map(events.flatMap(event => event.kind === "chatItem" ? [[event.item.id,event.item.content] as const] : []));
assert.deepEqual([...rows.values()],["Review started: changes against 'main'","Review finished","Two findings"]);
assert.deepEqual(events.flatMap(event => event.kind === "turnState" ? [`${event.state}:${event.turnId}`] : []).filter((state,index,all) => state !== all[index-1]),["working:r","idle:r"]);

const submit: Operation = {kind:"submitTurn",threadId:"root",sendId:"s",input:{text:"hi",attachments:[]},settings:{},activeTurnId:"r"};
const busy: RuntimeContext = {...ctx,activeTurnId:"r"};
const step = hooks.runtimeResponse(busy,submit,hooks.runtimePlan(busy,submit).state,{kind:"error",error:{code:-32600,message:"cannot steer a review turn",data:{}}});
assert.ok(step.kind === "refused" && !step.beforeAcceptance && /reviewing code/.test(step.reason.message));
console.log("runtime review: passed");

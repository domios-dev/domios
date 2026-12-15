import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, Operation, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { notificationMethods } from "../src/runtimeProtocol";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",activeTurnId:"turn",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};

let checked = 0;
/** The host refuses a whole hook result when a value anywhere in it is undefined. */
function jsonOnly(value: unknown, at: string): void {
  assert.notEqual(value,undefined,`${at} is undefined`);
  checked++;
  if (value && typeof value === "object") for (const [key,entry] of Object.entries(value)) jsonOnly(entry,`${at}.${key}`);
}

const ids = {threadId:"root",turnId:"turn"};
const itemTypes = ["userMessage","agentMessage","reasoning","plan","planUpdate","commandExecution","fileChange","mcpToolCall","dynamicToolCall","collabAgentToolCall",
  "subAgentActivity","webSearch","imageView","imageGeneration","sleep","hookPrompt","enteredReviewMode","exitedReviewMode","contextCompaction","functionCallOutput","error","unheard"];
const items = itemTypes.flatMap(type => [{type,id:type},{type,id:`${type}-null`,status:"completed",review:null,tool:null,error:null,result:null,content:null}]);
const sparse: Record<string,JsonValue>[] = [ids,{...ids,itemId:"i",delta:"words"},{...ids,turn:{id:"turn"}},{...ids,name:"server",message:"words",summary:"words"},
  {...ids,review:{status:"denied"},reviewId:"r",action:{type:"command"}},{...ids,run:{id:"h",status:"failed"}},{...ids,error:{}},{...ids,toModel:"model"},{...ids,goal:{objective:"goal"}},
  {...ids,plan:[{step:"one",status:"inProgress"}]},{...ids,status:{type:"idle"}},{...ids,tokenUsage:{total:{inputTokens:1,outputTokens:1}}},{...ids,changes:[{}],itemId:"fileChange"}];
for (const method of notificationMethods) {
  const variants: JsonValue[] = method.startsWith("item/") && /started|completed/.test(method) ? [...items.map(item => ({...ids,item})),...sparse] : sparse;
  for (const params of variants) jsonOnly(hooks.runtimeReduce(ctx,null,[{kind:"notification",method,params}]),method);
}
for (const method of ["item/commandExecution/requestApproval","item/fileChange/requestApproval","item/permissions/requestApproval","item/tool/requestUserInput"])
  jsonOnly(hooks.runtimeReduce(ctx,null,[{kind:"request",method,requestId:1,params:{...ids,itemId:"i"}} as unknown as RuntimeFrame]),method);

const captured = new URL("./fixtures/runtime/captured/",import.meta.url);
for (const file of fs.readdirSync(captured).filter(name => name.endsWith(".json"))) {
  const {rpc = []} = JSON.parse(fs.readFileSync(new URL(file,captured),"utf8")) as {rpc?:{frame?:RuntimeFrame}[]};
  const frames = rpc.flatMap(record => record.frame?.kind ? [record.frame] : []);
  const threadId = frames.map(frame => ((frame as {params?:{threadId?:string}}).params)?.threadId).find(Boolean) ?? "root";
  if (frames.length) jsonOnly(hooks.runtimeReduce({...ctx,threadId,activeTurnId:undefined},null,frames),file);
}

const control = (action: string, value: JsonValue = {}): Operation => ({kind:"control",threadId:"root",action,value});
const replies: [Operation,JsonValue[]][] = [
  [control("review",{argument:""}),[{turn:{id:"next"},reviewThreadId:"root"}]],
  [control("commands"),[{data:[{skills:[{name:"one",path:"/one"}]}]}]],
  [control("mcp",{action:"status"}),[{data:[{name:"one"}]}]],
  [control("mcp",{action:"signIn",serverName:"one"}),[{},{data:[{name:"one"}]}]],
  [control("serviceTiers"),[{data:[{id:"one"}]},{}]],
  [control("readResetCredits"),[{}]],
  [control("compact"),[{}]],
  [{kind:"readHistory",threadId:"root",order:"desc"},[{data:[{id:"turn",status:"completed"}]},{data:items.map(item => ({item})).slice(0,16)}]],
  [{kind:"readHistory",threadId:"root",order:"desc"},[{data:[{id:"turn",status:"completed"}]},{data:items.map(item => ({item})).slice(16,32)}]],
  [{kind:"submitTurn",threadId:"root",sendId:"s",input:{text:"hi",attachments:[]},settings:{}},[{turn:{id:"next"}}]],
  [{kind:"interrupt",threadId:"root"},[{}]],
];
for (const [op,values] of replies) {
  const name = op.kind === "control" ? op.action : op.kind;
  const free = {...ctx,activeTurns:name === "interrupt" ? [{threadId:"root",turnId:"turn"}] : []}; if (name === "review") delete free.activeTurnId;
  let plan = hooks.runtimePlan(free,op);
  jsonOnly(plan,name);
  for (const value of values) {
    const step = hooks.runtimeResponse(free,op,plan.state,{kind:"success",value});
    jsonOnly(step,name);
    if (step.kind !== "continue") break;
    plan = step.plan;
  }
}
assert.ok(checked > 1000);
console.log("live hooks return JSON only: passed");

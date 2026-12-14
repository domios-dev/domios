import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, PromptAnswer, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};
const method = "mcpServer/elicitation/request";
const base = {threadId:"root",turnId:"turn",serverName:"deploys",_meta:null};

function ask(params: Record<string,unknown>) {
  const event = plain(hooks.runtimeReduce(ctx,null,[{kind:"request",requestId:1,method,params:{...base,...params}} as RuntimeFrame]).events[0]);
  assert.ok(event.kind === "prompt");
  return {values:event.prompt.options.map(option => option.value),question:event.prompt.question,elicitation:event.elicitation as Record<string,any> | undefined};
}
function reply(params: Record<string,unknown>, answer: PromptAnswer): unknown {
  const pending = {...ctx,pendingRequest:{requestId:1,method,params:{...base,...params}}} as unknown as RuntimeContext;
  const action = plain(hooks.runtimePlan(pending,{kind:"answer",requestId:1,answer}).action);
  assert.ok(action.kind === "reply" && action.result.kind === "success");
  return action.result.value;
}
const choose = (value: string): PromptAnswer => ({kind:"choice",values:[value]});
const submit = (content: unknown, action = "accept"): PromptAnswer => ({kind:"text",text:JSON.stringify({action,content})});

const form = {mode:"form",message:"Where to?",requestedSchema:{type:"object",required:["region","stages"],properties:{
  region:{type:"string",title:"Region",oneOf:[{const:"eu",title:"Europe"},{const:"us",title:"America"}]},
  stages:{type:"array",minItems:1,maxItems:2,items:{type:"string",enum:["build","test","ship"]}},
  copies:{type:"integer",minimum:1,maximum:5}}}};
{
  const asked = ask(form);
  assert.deepEqual(asked.values,[]);
  assert.equal(asked.elicitation?.mode,"form");
  assert.ok(asked.elicitation?.message.includes("deploys") && asked.elicitation?.message.includes("Where to?"));
  assert.deepEqual(asked.elicitation?.fields[0].enumNames,["Europe","America"]);
  assert.deepEqual(reply(form,submit({region:"eu",stages:["build"],copies:2,extra:1})),{action:"accept",content:{region:"eu",stages:["build"],copies:2}});
  assert.deepEqual(reply(form,submit(undefined,"decline")),{action:"decline"});
  assert.deepEqual(reply(form,{kind:"cancel"}),{action:"cancel"});
  for (const wrong of [{stages:["build"]},{region:"mars",stages:["build"]},{region:"eu",stages:[]},{region:"eu",stages:["build"],copies:9}])
    assert.throws(() => reply(form,submit(wrong)));
}
{
  const link = {mode:"url",message:"Sign in to continue",url:"https://auth.example.com/start?x=1",elicitationId:"e"};
  const asked = ask(link);
  assert.deepEqual([asked.elicitation?.mode,asked.elicitation?.host,asked.elicitation?.url],["url","auth.example.com",link.url]);
  assert.equal((reply(link,choose("accept")) as {action:string}).action,"accept");
  for (const url of ["http://example.com","https://user:pw@example.com","javascript:alert(1)","https://a b"]) {
    const refused = ask({...link,url});
    assert.equal(refused.elicitation,undefined,url);
    assert.deepEqual(refused.values,["decline","cancel"]);
  }
}
{
  const approval = {mode:"form",message:"Allow deploys to run ship?",requestedSchema:{type:"object",properties:{}},
    _meta:{codex_approval_kind:"mcp_tool_call",persist:["session","always"],tool_params:{target:{env:"live"},tags:["a","b"]}}};
  const asked = ask(approval);
  assert.deepEqual(asked.values,["accept","acceptForSession","acceptAlways","decline","cancel"]);
  assert.ok(!/[{}[\]"]/.test(asked.question),asked.question);
  assert.ok(asked.question.includes("env: live") && asked.question.includes("a, b"));
  assert.deepEqual(reply(approval,choose("accept")),{action:"accept",content:{}});
  assert.deepEqual(reply(approval,choose("acceptAlways")),{action:"accept",content:{},_meta:{persist:"always"}});
  const once = {...approval,_meta:null};
  assert.deepEqual(ask(once).values,["accept","decline","cancel"]);
  assert.throws(() => reply(once,choose("acceptAlways")));
}
for (const unshowable of [{mode:"openai/userVerification",title:"Check",description:"Confirm it is you",challenge:"c"},
  {mode:"openaiForm",message:"Upload",requestedSchema:{type:"object",properties:{file:{type:"file"}}}}]) {
  assert.deepEqual(ask(unshowable).values,["decline","cancel"]);
  assert.throws(() => reply(unshowable,choose("accept")));
}
console.log("runtime tool requests: forms, links, tool approvals and refusals passed");

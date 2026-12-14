import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { approvalActions, permissionDetail, permissionHeaderTitle } from "../../../src/components/Terminal/composerModels";
import type { PendingPrompt } from "../../../src/lib/types";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",activeTurnId:"turn",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[{threadId:"child",parentThreadId:"root"}]};
const base = {threadId:"root",turnId:"turn",itemId:"item",startedAtMs:1};

function ask(method: string, params: Record<string,unknown>, before: RuntimeFrame[] = []): PendingPrompt {
  let state: JsonValue = null;
  for (const frame of before) state = hooks.runtimeReduce(ctx,state,[frame]).state;
  const event = plain(hooks.runtimeReduce(ctx,state,[{kind:"request",requestId:1,method,params} as RuntimeFrame]).events[0]);
  assert.ok(event.kind === "prompt");
  return {...event.prompt,...(event.fileDiffs ? {file_diffs:event.fileDiffs} : {})} as unknown as PendingPrompt;
}
function reply(method: string, params: Record<string,unknown>, value: string): unknown {
  const pending = {...ctx,pendingRequest:{requestId:1,method,params}} as unknown as RuntimeContext;
  const action = plain(hooks.runtimePlan(pending,{kind:"answer",requestId:1,answer:{kind:"choice",values:[value]}}).action);
  assert.ok(action.kind === "reply" && action.result.kind === "success");
  return action.result.value;
}
const shown = (prompt: PendingPrompt) => `${prompt.question}\n${prompt.options.map(option => option.label).join("\n")}`;

const command = "item/commandExecution/requestApproval";
const prefixRule = {acceptWithExecpolicyAmendment:{execpolicy_amendment:["git","push"]}};
const multiline = {acceptWithExecpolicyAmendment:{execpolicy_amendment:["python","-c","a\nb"]}};
{
  const params = {...base,kind:"command",command:"git push origin main",cwd:"/work/app",reason:"Publish the branch",
    additionalPermissions:{network:{enabled:true},fileSystem:{read:null,write:null,entries:[{path:{type:"path",path:"/data"},access:"write"}]}},
    availableDecisions:["accept",prefixRule,multiline,"cancel"]};
  const prompt = ask(command,params);
  for (const fact of ["git push origin main","/work/app","Publish the branch","Use the internet","/data"]) assert.ok(permissionDetail(prompt).includes(fact),fact);
  const actions = approvalActions(prompt);
  assert.deepEqual(actions.filter(action => action.rank <= 2).map(action => action.label),["Allow once","Always allow git push","Decline"]);
  const rule = prompt.options.find(option => option.label.startsWith("Always"))!;
  assert.deepEqual(reply(command,params,rule.value),{decision:prefixRule});
  assert.equal(prompt.options.length,4);
}
{
  const allow = {applyNetworkPolicyAmendment:{network_policy_amendment:{host:"example.com",action:"allow"}}};
  const block = {applyNetworkPolicyAmendment:{network_policy_amendment:{host:"example.com",action:"deny"}}};
  const prompt = ask(command,{...base,kind:"command",command:"curl example.com",networkApprovalContext:{host:"example.com",protocol:"https"},availableDecisions:["accept","acceptForSession",allow,block,"cancel"]});
  assert.ok(permissionHeaderTitle(prompt).includes("example.com"));
  assert.ok(prompt.options.some(option => option.label === "Always allow example.com") && prompt.options.some(option => option.label === "Always block example.com"));
}
{
  const method = "item/permissions/requestApproval";
  const permissions = {network:{enabled:true},fileSystem:{read:["/old"],write:null,entries:[
    {path:{type:"special",value:{kind:"project_roots",subpath:null}},access:"write"},{path:{type:"glob_pattern",pattern:"**/*.env"},access:"deny"}]}};
  const params = {...base,cwd:"/work",reason:"Install packages",permissions};
  const prompt = ask(method,params);
  assert.ok(!/[{}[\]]|fileSystem|project_roots/.test(shown(prompt)),shown(prompt));
  for (const fact of ["Use the internet","the project folder","**/*.env","Install packages"]) assert.ok(prompt.question.includes(fact),fact);
  assert.deepEqual(approvalActions(prompt).map(action => [action.value,action.rank]),[["turn",0],["session",1],["deny",2]]);
  assert.deepEqual(reply(method,params,"session"),{permissions,scope:"session"});
  assert.deepEqual(reply(method,params,"deny"),{permissions:{},scope:"turn"});
}
{
  const method = "item/fileChange/requestApproval";
  const started = (threadId: string, diff: string): RuntimeFrame => ({kind:"notification",method:"item/started",params:{threadId,turnId:"turn",
    item:{type:"fileChange",id:"item",status:"inProgress",changes:[{path:"/work/a.ts",kind:{type:"update",move_path:null},diff}]}}} as RuntimeFrame);
  const small = "@@ -1 +1 @@\n-old\n+new\n";
  for (const threadId of ["root","child"]) {
    const prompt = ask(method,{...base,threadId,reason:"Outside the project",grantRoot:"/work/shared"},[started(threadId,small)]);
    assert.equal(prompt.file_diffs?.[0]?.path,"/work/a.ts",threadId);
    assert.ok(permissionDetail(prompt).includes("Outside the project") && permissionDetail(prompt).includes("/work/shared"));
    assert.equal(ask(method,{...base,threadId,itemId:"other"},[started(threadId,small)]).file_diffs,undefined);
  }
  const long = ask(method,base,[started("root",`@@ -1 +1,4000 @@\n-old\n${"+a much longer line\n".repeat(4000)}`)]);
  assert.equal(long.file_diffs,undefined);
  assert.ok(long.question.includes("/work/a.ts"));
}
console.log("runtime approvals: exact scope, readable access, diffs and native answers passed");

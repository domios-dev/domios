import assert from "node:assert/strict";
import type {Operation, RuntimeContext, RuntimePlan, RuntimeSettings} from "@codeterm/plugin-sdk";
import {runtimePlan, runtimeResponse} from "../src/runtime";
import {codexAccessNotice, codexReportedSettings} from "../src/runtimeSettings";

const own: RuntimeSettings = {mode:"cli-default",additionalDirectories:["/pad"],networkAccess:false};
const context = (settings: RuntimeSettings): RuntimeContext => ({
  tabId:"tab",bindingNonce:"nonce",epoch:1,cwd:"/work",hostVersion:"1.24.7",threadId:"thread",
  settings,providerSettings:{},activeTurns:[],threadParents:[],claimedSends:[],
});
const call = (plan: RuntimePlan) => {
  assert.equal(plan.action.kind,"request");
  return (plan.action as Extract<typeof plan.action,{kind:"request"}>).call;
};
const reply = (approvalPolicy: unknown, type: string, sandbox: object = {}, approvalsReviewer = "user") =>
  ({thread:{id:"thread"},approvalPolicy,approvalsReviewer,sandbox:{type,...sandbox}});
const open: Operation = {kind:"openThread",settings:own};
const resume = (settings: RuntimeSettings): Operation => ({kind:"resumeThread",threadId:"thread",settings});

function loaded(op: Operation, value: ReturnType<typeof reply>): RuntimeSettings {
  const ctx = context((op as {settings: RuntimeSettings}).settings);
  let step = runtimeResponse(ctx,op,runtimePlan(ctx,op).state,{kind:"result",value} as never);
  if (step.kind === "continue") step = runtimeResponse(ctx,op,step.plan.state,{kind:"result",value} as never);
  assert.equal(step.kind,"complete");
  return (step as unknown as {result:{settings:RuntimeSettings}}).result.settings;
}
const turn = (settings: RuntimeSettings) => call(runtimePlan(context(settings),
  {kind:"submitTurn",threadId:"thread",sendId:"send",input:{text:"hi",attachments:[]},settings} as Operation)).params as Record<string,unknown>;

// Nothing is sent that would replace what config.toml says.
for (const op of [open,resume(own)]) {
  const params = call(runtimePlan(context(own),op)).params as {config:Record<string,unknown>} & Record<string,unknown>;
  for (const key of ["approvalPolicy","approvalsReviewer","sandbox"]) assert.equal(params[key],undefined,key);
  assert.deepEqual(Object.keys(params.config).filter(key => key.startsWith("sandbox")),[]);
}

// The chat is named after the policy Codex reports, and only when the name means exactly that.
for (const [approval,sandbox,reviewer,mode] of [
  ["on-request","workspaceWrite","user","auto-accept-edits"],
  ["on-request","workspaceWrite","auto_review","auto"],
  ["on-request","readOnly","user","ask-read-only"],
  ["untrusted","readOnly","user","approval-required"],
  ["never","readOnly","user","read-only"],
  ["never","workspaceWrite","user","workspace-no-ask"],
  ["never","dangerFullAccess","user","full-access"],
  ["untrusted","workspaceWrite","user","cli-default"],
  ["on-request","dangerFullAccess","user","cli-default"],
  [{granular:{}},"workspaceWrite","user","cli-default"],
] as const) {
  const settings = loaded(open,reply(approval,sandbox,{},reviewer));
  assert.equal(settings.mode,mode,`${JSON.stringify(approval)} + ${sandbox}`);
  const params = turn(settings);
  if (mode === "cli-default") assert.equal("approvalPolicy" in params || "sandboxPolicy" in params,false);
  else assert.deepEqual([params.approvalPolicy,(params.sandboxPolicy as {type:string}).type],[approval,sandbox]);
}

// What the person allowed inside the sandbox stays allowed in the next message.
const allowed = loaded(open,reply("on-request","workspaceWrite",{networkAccess:true,writableRoots:["/data"]}));
assert.deepEqual(turn(allowed).sandboxPolicy,{type:"workspaceWrite",networkAccess:true,writableRoots:["/data"]});

// A chat that comes back never gains Full access from settings changed in the meantime.
assert.equal(loaded(resume(own),reply("never","dangerFullAccess")).mode,"auto-accept-edits");
assert.equal(loaded(resume({mode:"ask-read-only"}),reply("on-request","readOnly")).mode,"ask-read-only");

// Where Full access is forbidden the chat shows what it really got, and the person is told.
const full: RuntimeSettings = {mode:"full-access"};
for (const [approval,sandbox,mode,told] of [
  ["never","dangerFullAccess","full-access",0],
  ["on-request","workspaceWrite","auto-accept-edits",1],
  ["on-request","readOnly","ask-read-only",1],
  ["untrusted","dangerFullAccess","approval-required",1],
] as const) for (const op of [{kind:"openThread",settings:full} as Operation,resume(full)]) {
  const settings = loaded(op,reply(approval,sandbox));
  assert.equal(settings.mode,mode);
  assert.equal(codexAccessNotice("thread",full,settings).length,told);
}

// Every other chat is named as before.
assert.equal(codexReportedSettings(reply("on-request","readOnly"),{mode:"auto-accept-edits"}).mode,undefined);
assert.equal(codexReportedSettings(reply("never","workspaceWrite"),{mode:"workspace-write"}).mode,"workspace-write");
console.log("own access settings passed");

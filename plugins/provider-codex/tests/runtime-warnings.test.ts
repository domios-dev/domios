import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, RuntimeContext } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
type Note = [string, Record<string,JsonValue>];
const context = (threadId?: string): RuntimeContext => ({epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",...(threadId ? {threadId} : {}),
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]});
const reduce = (ctx: RuntimeContext, state: JsonValue, ...notes: Note[]) => {
  const step = JSON.parse(JSON.stringify(hooks.runtimeReduce(ctx,state,notes.map(([method,params]) => ({kind:"notification",method,params}))))) as ReturnType<AgentRuntime["runtimeReduce"]>;
  const rows = step.events.flatMap(event => event.kind === "chatItem" ? [event.item] : []);
  for (const row of rows) assert.equal(row.systemSubtype,"runtime_warning");
  return {state:step.state as JsonValue,rows};
};
const turn = (id: string): Note => ["turn/started",{threadId:"root",turn:{id}}];

const broken: Note = ["configWarning",{summary:"Invalid configuration; using defaults.",details:"expected `=`",path:"/home/me/config.toml",range:{start:{line:3,column:1},end:{line:3,column:4}}}];
const routine: Note = ["configWarning",{summary:"Project-local config, hooks, and exec policies are disabled",details:null}];
const early = reduce(context(),null,broken,routine,broken);
assert.equal(early.rows.length,0);
const first = reduce(context("root"),early.state,turn("a"));
assert.deepEqual(first.rows.map(row => row.content),["Codex could not read its settings, so it is using the default ones. Fix /home/me/config.toml, line 3 and restart this agent. Codex says: expected `=`"]);
assert.equal(reduce(context("root"),first.state,["turn/completed",{threadId:"root",turn:{id:"a",status:"completed"}}],turn("b")).rows.length,0);

const startup = (name: string, status: string, extra: Record<string,JsonValue> = {}): Note =>
  ["mcpServer/startupStatus/updated",{threadId:"root",name,environmentId:null,status,error:null,failureReason:null,...extra}];
const setup = reduce(context("root"),null,turn("a"),
  ["windows/worldWritableWarning",{samplePaths:["C:\\shared"],extraCount:2,failedScan:false}],["windows/worldWritableWarning",{samplePaths:[],extraCount:0,failedScan:true}],
  ["deprecationNotice",{summary:"`old` is deprecated.",details:"Use `new`."}],
  startup("slow","starting"),startup("fine","ready"),startup("gone","cancelled"),startup("child","failed",{threadId:"other"}),
  startup("broken","failed",{error:"spawn npx ENOENT"}),startup("broken","failed",{error:"spawn npx ENOENT"}),startup("login","failed",{failureReason:"reauthenticationRequired"}));
assert.equal(setup.rows.length,4);
for (const [index,words] of [/C:\\shared and others/,/`old` is deprecated\. Use `new`/,/broken did not start.*ENOENT/,/login needs you to sign in again/].entries()) assert.match(String(setup.rows[index].content),words);

const run = (status: string, eventName: string): Note => ["hook/completed",{threadId:"root",turnId:"a",run:{id:"h",eventName,status,statusMessage:null,sourcePath:"/home/me/hooks.json",entries:[{kind:"error",text:"exit code 1"}]}}];
assert.deepEqual(reduce(context("root"),null,run("failed","postToolUse")).rows.map(row => row.content),
  ["A hook failed after a tool ran. You can change it in /home/me/hooks.json. It says: exit code 1"]);
assert.match(String(reduce(context("root"),null,run("blocked","userPromptSubmit")).rows[0].content),/^A hook refused your message/);
for (const quiet of [run("completed","stop"),run("blocked","preToolUse"),run("blocked","stop")]) assert.equal(reduce(context("root"),null,quiet).rows.length,0);

const signIn = {threadId:"root",turnId:"a",provider:"Amazon Bedrock",message:"internal"};
const recovered = reduce(context("root"),null,["modelProvider/authRecoveryStarted",signIn],["modelProvider/authRecoveryCompleted",signIn]);
assert.equal(new Set(recovered.rows.map(row => row.id)).size,1);
assert.equal(recovered.rows.at(-1)?.content,"Signed in to Amazon Bedrock again. Codex is continuing.");
console.log("runtime warnings: passed");

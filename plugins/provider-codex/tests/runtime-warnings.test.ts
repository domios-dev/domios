import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, RuntimeContext } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
type Note = [string, Record<string,JsonValue>];
const context = (threadId?: string, extra: Partial<RuntimeContext> = {}): RuntimeContext => ({epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",...(threadId ? {threadId} : {}),
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[],...extra});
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
// While `slow` is still starting, failed MCP servers wait instead of emitting partial rows.
const setup = reduce(context("root"),null,turn("a"),
  ["windows/worldWritableWarning",{samplePaths:["C:\\shared"],extraCount:2,failedScan:false}],["windows/worldWritableWarning",{samplePaths:[],extraCount:0,failedScan:true}],
  ["deprecationNotice",{summary:"`old` is deprecated.",details:"Use `new`."}],
  startup("slow","starting"),startup("fine","ready"),startup("gone","cancelled"),startup("child","failed",{threadId:"other"}),
  startup("broken","failed",{error:"spawn npx ENOENT"}),startup("broken","failed",{error:"spawn npx ENOENT"}),startup("login","failed",{failureReason:"reauthenticationRequired"}));
assert.equal(setup.rows.length,2,"MCP failure notice must wait while slow is still starting");
for (const [index,words] of [/C:\\shared and others/,/`old` is deprecated\. Use `new`/].entries()) assert.match(String(setup.rows[index].content),words);

// Once `slow` settles, ONE combined row names all failed servers for this chat.
const settled = reduce(context("root"),setup.state,startup("slow","ready"));
assert.equal(settled.rows.length,1,"multiple failing MCP servers must emit one combined row per chat");
assert.equal(settled.rows[0].id,"root:setup-warning:mcp-failed");
assert.match(String(settled.rows[0].content),/These MCP servers did not start.*broken, login/);
assert.equal(settled.rows[0].toolFlowId,undefined,"setup warning row must not bind to a turnId");
assert.equal(settled.rows[0].timestamp,undefined,"setup warning row must not carry a fresh turn timestamp");

// After that, the chat stays silent for flapping, changing reasons, or newly failing servers.
const afterTold = reduce(context("root"),settled.state,
  startup("broken","ready"),
  startup("broken","failed",{error:"ECONNREFUSED"}),
  startup("extra","failed",{error:"timeout"}));
assert.equal(afterTold.rows.length,0,"chat must never emit another MCP failure row after telling once");

// Wait is bounded: if a server stays `starting` forever, turn completion still emits ONE row naming what failed.
const stuckWait = reduce(context("root"),null,turn("a"),
  startup("stuck","starting"),
  startup("broken","failed",{error:"spawn npx ENOENT"}));
assert.equal(stuckWait.rows.length,0);
const bounded = reduce(context("root"),stuckWait.state,["turn/completed",{threadId:"root",turn:{id:"a",status:"completed"}}]);
assert.equal(bounded.rows.length,1);
assert.match(String(bounded.rows[0].content),/broken did not start.*ENOENT/);
assert.equal(reduce(context("root"),bounded.state,turn("b"),startup("stuck","failed",{error:"timeout"})).rows.length,0);

// A single needs-auth failure keeps the Sign in wording; a restarted process with the same failed servers keeps the identical session-scoped row id.
const singleAuth = reduce(context("root"),null,startup("login","failed",{failureReason:"reauthenticationRequired"}),turn("a"));
assert.equal(singleAuth.rows.length,1);
assert.match(String(singleAuth.rows[0].content),/login needs you to sign in again/);
const restartedTurn = reduce(context("root"),null,
  startup("broken","failed",{error:"spawn npx ENOENT"}),
  startup("login","failed",{failureReason:"reauthenticationRequired"}),
  turn("b"));
assert.equal(restartedTurn.rows.length,1);
assert.equal(restartedTurn.rows[0].id,settled.rows[0].id,"restarted process must keep identical session-scoped MCP row id");
assert.equal(restartedTurn.rows[0].content,settled.rows[0].content);

const run = (status: string, eventName: string): Note => ["hook/completed",{threadId:"root",turnId:"a",run:{id:"h",eventName,status,statusMessage:null,sourcePath:"/home/me/hooks.json",entries:[{kind:"error",text:"exit code 1"}]}}];
assert.deepEqual(reduce(context("root"),null,run("failed","postToolUse")).rows.map(row => row.content),
  ["A hook failed after a tool ran. You can change it in /home/me/hooks.json. It says: exit code 1"]);
assert.match(String(reduce(context("root"),null,run("blocked","userPromptSubmit")).rows[0].content),/^A hook refused your message/);
for (const quiet of [run("completed","stop"),run("blocked","preToolUse"),run("blocked","stop")]) assert.equal(reduce(context("root"),null,quiet).rows.length,0);

const signIn = {threadId:"root",turnId:"a",provider:"Amazon Bedrock",message:"internal"};
const recovered = reduce(context("root"),null,["modelProvider/authRecoveryStarted",signIn],["modelProvider/authRecoveryCompleted",signIn]);
assert.equal(new Set(recovered.rows.map(row => row.id)).size,1);
assert.equal(recovered.rows.at(-1)?.content,"Signed in to Amazon Bedrock again. Codex is continuing.");

const EXPECTED_STORE_SHELL_WARNING =
  "Codex couldn't start the Microsoft Store version of PowerShell in its Windows sandbox, so this command did not run. Install PowerShell 7 with the installer from Microsoft (MSI), then restart this tab.";
const reduceAll = (ctx: RuntimeContext, state: JsonValue, ...notes: Note[]) => {
  const step = JSON.parse(JSON.stringify(hooks.runtimeReduce(ctx,state,notes.map(([method,params]) => ({kind:"notification",method,params}))))) as ReturnType<AgentRuntime["runtimeReduce"]>;
  const rows = step.events.flatMap(event => event.kind === "chatItem" ? [event.item] : []);
  return {state:step.state as JsonValue,rows};
};

// Real rollout item shape (neutral paths, localized OS error text): stored history emits raw tool details + one plain notice per session.
const storeShellExe = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe";
const rawStoreFailure = `Failed to create unified exec process: CreateProcessAsUserW failed: 5 (Отказано в доступе.) | cwd=C:\\work\\project | cmd=${storeShellExe} -Command "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\ndomios mem search --help; domios tab --help" | env_u16_len=8012 | si_flags=256 | creation_flags=134743040`;
const rolloutSessionId = "session-store-shell-1";
const rolloutRecords = [
  {timestamp:"2026-12-15T06:25:17.000Z",type:"session_meta",payload:{id:rolloutSessionId,cwd:"C:\\work\\project"}},
  {timestamp:"2026-12-15T06:25:28.023Z",ordinal:17,type:"event_msg",payload:{
    type:"item_completed",thread_id:rolloutSessionId,turn_id:"turn-store-1",
    item:{
      type:"CommandExecution",id:"exec-store-1",
      command:[storeShellExe,"-Command","domios mem search --help; domios tab --help"],
      cwd:"file:///C:/work/project",
      parsed_cmd:[{type:"unknown",cmd:"domios mem search --help; domios tab --help"}],
      source:"unified_exec_startup",status:"failed",
      aggregated_output:rawStoreFailure,exit_code:-1,duration:{secs:0,nanos:0},
    },
    started_at_ms:1797315927289,completed_at_ms:1797315928023,
  }},
  {timestamp:"2026-12-15T06:25:30.000Z",ordinal:18,type:"event_msg",payload:{
    type:"item_completed",thread_id:rolloutSessionId,turn_id:"turn-store-2",
    item:{
      type:"CommandExecution",id:"exec-store-2",
      command:[storeShellExe,"-Command","domios tab --help"],
      cwd:"file:///C:/work/project",
      source:"unified_exec_startup",status:"failed",
      aggregated_output:rawStoreFailure,exit_code:-1,duration:{secs:0,nanos:0},
    },
    started_at_ms:1797315929000,completed_at_ms:1797315930000,
  }},
];
const storedRows = hooks.runtimeStoredHistory!(rolloutSessionId, rolloutRecords.map(record => JSON.stringify(record)).join("\n"));
const storedWarnings = storedRows.filter(row => row.systemSubtype === "runtime_warning");
assert.equal(storedWarnings.length, 1);
assert.equal(storedWarnings[0].id, `${rolloutSessionId}:windows-store-shell`);
assert.equal(storedWarnings[0].content, EXPECTED_STORE_SHELL_WARNING);
assert.equal(storedRows.find(row => row.id === "exec-store-1")?.toolResult, rawStoreFailure);
assert.equal(storedRows.find(row => row.id === "exec-store-2")?.toolResult, rawStoreFailure);

// Live RPC item/completed: handles shlex-escaped doubled backslashes + spaces, emits once across turns, resets on new session.
const quotedStoreCommand = "\"C:\\\\Users\\\\example user\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\Microsoft.PowerShell_8wekyb3d8bbwe\\\\pwsh.exe\" -Command 'domios mem search --help'";
const liveFirst = reduceAll(context("root"), null, turn("t1"),
  ["item/completed", {threadId:"root",turnId:"t1",item:{id:"cmd-1",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure}}],
  ["item/completed", {threadId:"root",turnId:"t1",item:{id:"cmd-2",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure}}]);
const liveWarnings1 = liveFirst.rows.filter(row => row.systemSubtype === "runtime_warning");
assert.equal(liveWarnings1.length, 1);
assert.equal(liveWarnings1[0].id, "root:windows-store-shell");
assert.equal(liveWarnings1[0].content, EXPECTED_STORE_SHELL_WARNING);
assert.equal(liveFirst.rows.find(row => row.id === "cmd-1")?.toolResult, rawStoreFailure);
const liveSecondTurn = reduceAll(context("root"), liveFirst.state,
  ["turn/completed", {threadId:"root",turn:{id:"t1",status:"completed"}}],
  turn("t2"),
  ["item/completed", {threadId:"root",turnId:"t2",item:{id:"cmd-3",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure}}]);
assert.equal(liveSecondTurn.rows.filter(row => row.systemSubtype === "runtime_warning").length, 0);
const nextSession = reduceAll(context("other-session"), liveSecondTurn.state,
  ["turn/started", {threadId:"other-session",turn:{id:"t1"}}],
  ["item/completed", {threadId:"other-session",turnId:"t1",item:{
    id:"cmd-other",type:"commandExecution",
    command:`${storeShellExe} -Command "echo hi"`,
    status:"failed",exitCode:-1,
    aggregatedOutput:"Failed to create unified exec process: CreateProcessAsUserW failed: 5 (Zugriff verweigert.)",
  }}]);
assert.deepEqual(nextSession.rows.filter(row => row.systemSubtype === "runtime_warning").map(row => row.content), [EXPECTED_STORE_SHELL_WARNING]);

// Paged RPC history (desc) emits the warning once across multiple failing turns and keeps raw output.
const pagerCtx = context(rolloutSessionId);
const pagerOp = {kind:"readHistory" as const, threadId:rolloutSessionId, order:"desc" as const};
const p1 = hooks.runtimePlan(pagerCtx, pagerOp);
const p2 = hooks.runtimeResponse(pagerCtx, pagerOp, p1.state, {kind:"success",value:{data:[{id:"turn-store-2",status:"completed",startedAt:1797315929}],nextCursor:"c-turn-1"}});
assert.equal(p2.kind, "continue");
if (p2.kind !== "continue") throw new Error("expected turn 2 items");
const p3 = hooks.runtimeResponse(pagerCtx, pagerOp, p2.plan.state, {kind:"success",value:{data:[{
  item:{id:"exec-store-2",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure},
  startedAtMs:1797315929000,completedAtMs:1797315930000,
}],nextCursor:null}});
assert.equal(p3.kind, "complete");
if (p3.kind !== "complete" || p3.result.kind !== "historyPage") throw new Error("expected history page");
assert.equal(p3.result.items.filter(row => row.systemSubtype === "runtime_warning").length, 1);
assert.equal(p3.result.items.find(row => row.id === "exec-store-2")?.toolResult, rawStoreFailure);
const p4 = hooks.runtimePlan(pagerCtx, {...pagerOp, cursor:p3.result.nextCursor});
const p5 = hooks.runtimeResponse(pagerCtx, {...pagerOp, cursor:p3.result.nextCursor}, p4.state, {kind:"success",value:{data:[{id:"turn-store-1",status:"completed",startedAt:1797315927}],nextCursor:null}});
assert.equal(p5.kind, "continue");
if (p5.kind !== "continue") throw new Error("expected turn 1 items");
const p6 = hooks.runtimeResponse(pagerCtx, {...pagerOp, cursor:p3.result.nextCursor}, p5.plan.state, {kind:"success",value:{data:[{
  item:{id:"exec-store-1",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure},
  startedAtMs:1797315927289,completedAtMs:1797315928023,
}],nextCursor:null}});
assert.equal(p6.kind, "complete");
if (p6.kind !== "complete" || p6.result.kind !== "historyPage") throw new Error("expected older history page");
assert.equal(p6.result.items.filter(row => row.systemSubtype === "runtime_warning").length, 0);

// Ascending RPC history (readHistory without order) also emits the warning once across failing turns.
const ascOp = {kind:"readHistory" as const, threadId:rolloutSessionId};
const a1 = hooks.runtimePlan(pagerCtx, ascOp);
const a2 = hooks.runtimeResponse(pagerCtx, ascOp, a1.state, {kind:"success",value:{data:[
  {id:"turn-store-1",status:"completed",startedAt:1797315927},
  {id:"turn-store-2",status:"completed",startedAt:1797315929},
],nextCursor:null}});
assert.equal(a2.kind, "continue");
if (a2.kind !== "continue") throw new Error("expected asc turn 1 items");
const a3 = hooks.runtimeResponse(pagerCtx, ascOp, a2.plan.state, {kind:"success",value:{data:[{
  item:{id:"exec-store-1",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure},
  startedAtMs:1797315927289,completedAtMs:1797315928023,
}],nextCursor:null}});
assert.equal(a3.kind, "continue");
if (a3.kind !== "continue") throw new Error("expected asc turn 2 items");
const a4 = hooks.runtimeResponse(pagerCtx, ascOp, a3.plan.state, {kind:"success",value:{data:[{
  item:{id:"exec-store-2",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure},
  startedAtMs:1797315929000,completedAtMs:1797315930000,
}],nextCursor:null}});
assert.equal(a4.kind, "continue");
if (a4.kind !== "continue") throw new Error("expected asc goal step");
const a5 = hooks.runtimeResponse(pagerCtx, ascOp, a4.plan.state, {kind:"success",value:{goal:null}});
assert.equal(a5.kind, "complete");
const ascItems = [
  ...(a3.history?.items ?? []),
  ...(a4.history?.items ?? []),
  ...(a5.kind === "complete" && a5.result.kind === "historyPage" ? a5.result.items : []),
];
assert.equal(ascItems.filter(row => row.systemSubtype === "runtime_warning").length, 1);
assert.equal(ascItems.find(row => row.id === "exec-store-1")?.toolResult, rawStoreFailure);

// Negative cases: other shells, other error codes, ordinary access denied, argument-only path mention, or non-failed status must stay silent.
const nonMatchingItems: Record<string, JsonValue>[] = [
  {id:"neg-msi",type:"commandExecution",command:"\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command 'echo hi'",status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure},
  {id:"neg-ps51",type:"commandExecution",command:"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command echo hi",status:"failed",exitCode:-1,aggregatedOutput:rawStoreFailure},
  {id:"neg-arg-only",type:"commandExecution",command:`"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command "Get-Item '${storeShellExe}'"`,status:"failed",exitCode:1,aggregatedOutput:rawStoreFailure},
  {id:"neg-unquoted-cmd-arg",type:"commandExecution",command:`C:\\tools\\run.cmd ${storeShellExe}`,status:"failed",exitCode:1,aggregatedOutput:rawStoreFailure},
  {id:"neg-unquoted-ps-arg",type:"commandExecution",command:`C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell ${storeShellExe}`,status:"failed",exitCode:1,aggregatedOutput:rawStoreFailure},
  {id:"neg-late-output",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:1,aggregatedOutput:`${"x".repeat(2048)}\n${rawStoreFailure}`},
  {id:"neg-code-50",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:"Failed to create unified exec process: CreateProcessAsUserW failed: 50 (The request is not supported.)"},
  {id:"neg-code-1312",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:-1,aggregatedOutput:"Failed to create unified exec process: CreateProcessAsUserW failed: 1312 (A specified logon session does not exist.)"},
  {id:"neg-plain-denied",type:"commandExecution",command:quotedStoreCommand,status:"failed",exitCode:1,aggregatedOutput:"Access is denied.\nОтказано в доступе."},
  {id:"neg-completed",type:"commandExecution",command:quotedStoreCommand,status:"completed",exitCode:0,aggregatedOutput:rawStoreFailure},
];
for (const item of nonMatchingItems) {
  const res = reduceAll(context(`neg-${item.id}`), null,
    ["turn/started", {threadId:`neg-${item.id}`,turn:{id:"t1"}}],
    ["item/completed", {threadId:`neg-${item.id}`,turnId:"t1",item}]);
  assert.equal(res.rows.filter(row => row.systemSubtype === "runtime_warning").length, 0, `unexpected warning for ${item.id}`);
}
// Sleep/wake (M1 -> M2 -> sleep -> wake -> M3): Codex does not persist Domios's setup warnings in rollout history,
// so re-emitting them after wake would append them below M3 and move an old row to the bottom. Once history is
// restored (restoredRowOrdinal > 0), neither MCP startup nor config/worldWritable/deprecation warnings emit again.
const wakeThread = "codex-wake-chat";
const wakeTurn = (id: string): Note => ["turn/started", {threadId:wakeThread, turn:{id}}];
const wakeDone = (id: string): Note => ["turn/completed", {threadId:wakeThread, turn:{id, status:"completed"}}];
const wakeStartup = (name: string, status: string, extra: Record<string,JsonValue> = {}): Note =>
  ["mcpServer/startupStatus/updated", {threadId:wakeThread, name, environmentId:null, status, error:null, failureReason:null, ...extra}];
const wakeWorldWritable: Note = ["windows/worldWritableWarning", {samplePaths:["C:\\shared"], extraCount:1, failedScan:false}];
const wakeDeprecation: Note = ["deprecationNotice", {summary:"`legacy` is deprecated.", details:"Use `modern`."}];

// M1 (fresh chat, 0 restored rows): all four setup warnings emit once.
const m1Pre = reduce(context(undefined, {epoch:1}), null,
  broken, wakeWorldWritable, wakeDeprecation,
  wakeStartup("alpha_fail", "failed", {error:"spawn alpha ENOENT"}),
  wakeStartup("beta_fail", "failed", {error:"spawn beta ENOENT"}));
assert.equal(m1Pre.rows.length, 0);
const m1 = reduce(context(wakeThread, {epoch:1}), m1Pre.state, wakeTurn("m1"), wakeDone("m1"));
assert.equal(m1.rows.length, 4, "fresh chat M1 must emit all four setup warnings once");
assert.ok(m1.rows.some(row => row.id === `${wakeThread}:setup-warning:mcp-failed`));

// M2 (same epoch): late failures and new turns emit zero setup warnings.
const m2 = reduce(context(wakeThread, {epoch:1}), m1.state,
  wakeStartup("gamma_late", "failed", {error:"timeout"}),
  wakeTurn("m2"), wakeDone("m2"));
assert.equal(m2.rows.length, 0, "M2 must emit zero setup warnings");

// Sleep -> Wake (epoch 2, state reset to null because sleep retired the session):
// Startup notifications arrive during Initialize/resume before backfill sets restoredRowOrdinal,
// then backfill restores M1+M2 (restoredRowOrdinal: 4), then M3 runs with both buffered and late warnings.
const wakePreBackfill = reduce(context(wakeThread, {epoch:2}), null,
  broken, wakeWorldWritable, wakeDeprecation,
  wakeStartup("alpha_fail", "failed", {error:"spawn alpha ENOENT"}),
  wakeStartup("beta_fail", "failed", {error:"spawn beta ENOENT"}),
  wakeStartup("gamma_late", "starting"));
assert.equal(wakePreBackfill.rows.length, 0, "idle wake before backfill must emit zero setup warnings");
const m3 = reduce(context(wakeThread, {epoch:2, restoredRowOrdinal:4}), wakePreBackfill.state,
  wakeTurn("m3"),
  wakeStartup("gamma_late", "failed", {error:"timeout"}),
  wakeStartup("delta_late", "failed", {error:"ECONNREFUSED"}),
  ["configWarning", {summary:"Invalid configuration; using defaults.", details:"bad key", path:"/home/me/config.toml"}],
  ["windows/worldWritableWarning", {samplePaths:["C:\\other"], extraCount:0, failedScan:false}],
  ["deprecationNotice", {summary:"`other` is deprecated.", details:null}],
  wakeDone("m3"));
assert.equal(m3.rows.length, 0, "M3 after sleep/wake with restored history must emit zero setup warnings");

// An empty thread that slept before M1 (0 restored rows) still emits its setup warnings once on M1.
const emptyWakePre = reduce(context(wakeThread, {epoch:2, restoredRowOrdinal:0}), null,
  broken, wakeStartup("alpha_fail", "failed", {error:"spawn alpha ENOENT"}));
const emptyWakeM1 = reduce(context(wakeThread, {epoch:2, restoredRowOrdinal:0}), emptyWakePre.state, wakeTurn("m1"), wakeDone("m1"));
assert.equal(emptyWakeM1.rows.length, 2, "woken thread with zero restored rows still emits setup warnings on M1");

console.log("runtime warnings: passed");

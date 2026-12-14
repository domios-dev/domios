import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, ChatMsg, JsonValue, Operation, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { runtimeStoredHistory } from "../src/runtimeStoredHistory";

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
for (const words of ["look for races","commit messages are unclear"]) assert.deepEqual(target(words),{type:"custom",instructions:words});
for (const unclear of ["branch","commit","branch main focus on auth","commit 1a2b3c4 check tests"]) assert.throws(() => hooks.runtimePlan(ctx,review(unclear)),undefined,unclear);
assert.throws(() => hooks.runtimePlan({...ctx,activeTurnId:"busy"},review("")));

// Stop needs the turn id before Codex says anything else about the review.
const started = plain(hooks.runtimeResponse(ctx,review(""),hooks.runtimePlan(ctx,review("")).state,{kind:"success",value:{turn:{id:"r",status:"inProgress"},reviewThreadId:"root"}}));
assert.ok(started.kind === "complete");
assert.deepEqual(started.events,[{kind:"turnState",threadId:"root",turnId:"r",state:"working"}]);

const FINDINGS = "Two findings";
const item = (method: string, value: Record<string,JsonValue>): RuntimeFrame => ({kind:"notification",method,params:{threadId:"root",turnId:"r",item:value}});
const entered = item("item/completed",{type:"enteredReviewMode",id:"in",review:"changes against 'main'"});
const exited = (words: string) => item("item/completed",{type:"exitedReviewMode",id:"out",review:words});
const answer = (words: string) => item("item/completed",{type:"agentMessage",id:"answer",text:words});
const ended = (status: string): RuntimeFrame => ({kind:"notification",method:"turn/completed",params:{threadId:"root",turn:{id:"r",status,items:[],error:status === "failed" ? {message:"broke"} : null}}});
/** One delivery per frame, so what matters must live in the carried state. */
function live(...frames: RuntimeFrame[]): {rows: string[]; last: string | undefined} {
  const rows = new Map<string,string>();
  let state: JsonValue = null, last: string | undefined;
  for (const frame of frames) {
    const step = plain(hooks.runtimeReduce(ctx,state,[frame]));
    state = step.state;
    for (const event of step.events) {
      if (event.kind === "chatItem") rows.set(event.item.id!,event.item.content);
      if (event.kind === "turnState") last = event.state;
    }
  }
  return {rows:[...rows.values()],last};
}
const shown = ["Review started: changes against 'main'","Review finished",FINDINGS];
assert.deepEqual(live(entered,exited(FINDINGS),answer(FINDINGS),ended("completed")),{rows:shown,last:"idle"});
assert.deepEqual(live(entered,exited(FINDINGS),ended("completed")),{rows:shown,last:"idle"});
assert.equal(live(entered).last,"working");
for (const status of ["failed","interrupted"]) assert.equal(live(entered,ended(status)).last,"idle");
assert.deepEqual(live(entered,exited("Reviewer failed to output a response."),answer("Review was interrupted."),ended("interrupted")).rows,
  [shown[0],"The review ended without a result","Review was interrupted."]);

// Real Codex 0.177.4 inline review sends a sub-turn turn/started (rootTurnId === review turn)
// plus the reviewer's internal userMessage (clientId: null) and empty agentMessage before exiting review mode.
const subTurnStarted: RuntimeFrame = {
  kind:"notification",method:"turn/started",
  params:{threadId:"root",turn:{id:"r-sub",clientTurnId:null,rootTurnId:"r",items:[],status:"inProgress",error:null}},
};
const internalPrompt: RuntimeFrame = item("item/completed",{
  type:"userMessage",id:"r-prompt",clientId:null,content:[{type:"text",text:"Review the current code changes and provide findings."}],
});
const placeholderAgent: RuntimeFrame = item("item/started",{
  type:"agentMessage",id:"r-raw-json",text:"",
});
const nextTurnStarted: RuntimeFrame = {
  kind:"notification",method:"turn/started",
  params:{threadId:"root",turn:{id:"t-next",clientTurnId:null,rootTurnId:"t-next",items:[],status:"inProgress",error:null}},
};
const nextTurnCompleted: RuntimeFrame = {
  kind:"notification",method:"turn/completed",
  params:{threadId:"root",turn:{id:"t-next",rootTurnId:"t-next",status:"completed",items:[],error:null}},
};
assert.deepEqual(
  live(
    entered,
    {kind:"notification",method:"thread/status/changed",params:{threadId:"root",status:{type:"active"}}},
    subTurnStarted,
    internalPrompt,
    placeholderAgent,
    exited(FINDINGS),
    answer(FINDINGS),
    {kind:"notification",method:"thread/status/changed",params:{threadId:"root",status:{type:"idle"}}},
    ended("completed"),
  ),
  {rows:shown,last:"idle"},
);
// A late sub-turn turn/started arriving after the review turn already completed never reopens it.
assert.deepEqual(
  live(entered,exited(FINDINGS),answer(FINDINGS),ended("completed"),subTurnStarted),
  {rows:shown,last:"idle"},
);
// Same after an interrupted review: a late sub-turn turn/started never turns it back to working.
assert.equal(
  live(entered,exited("Reviewer failed to output a response."),answer("Review was interrupted."),ended("interrupted"),subTurnStarted).last,
  "idle",
);
// Sub-turn turn/started arriving while only ctx.activeTurnId knows about the review turn records
// the inner control turn address without opening a second visible turn.
{
  const early = plain(hooks.runtimeReduce({...ctx,activeTurnId:"r"},null,[subTurnStarted]));
  assert.deepEqual(early.events,[{kind:"controlTurn",threadId:"root",turnId:"r",controlTurnId:"r-sub"}]);
}
// Stop before the inner turn started, during the inner turn, and after the inner turn ended
// before the outer review turn completed.
{
  const interruptOp: Operation = {kind:"interrupt",threadId:"root",activeTurnId:"r"};
  const subTurnCompleted: RuntimeFrame = {
    kind:"notification",method:"turn/completed",
    params:{threadId:"root",turn:{id:"r-sub",rootTurnId:"r",status:"completed",items:[],error:null}},
  };
  let state: JsonValue = null;
  let activeTurns: {threadId:string;turnId:string;controlTurnId?:string}[] = [{threadId:"root",turnId:"r"}];
  const applyControl = (events: readonly import("@codeterm/plugin-sdk").AgentEvent[]) => {
    for (const event of events) {
      if (event.kind === "controlTurn") {
        activeTurns = activeTurns.map(turn =>
          turn.threadId === event.threadId && turn.turnId === event.turnId
            ? {threadId:turn.threadId,turnId:turn.turnId,...(event.controlTurnId ? {controlTurnId:event.controlTurnId} : {})}
            : turn);
      }
    }
  };
  const stepReduce = (frame: RuntimeFrame) => {
    const out = plain(hooks.runtimeReduce({...ctx,activeTurnId:"r",activeTurns},state,[frame]));
    state = out.state;
    applyControl(out.events);
    return out.events;
  };
  // 1. Before inner turn starts: Stop targets outer turn id "r".
  stepReduce(entered);
  const beforePlan = plain(hooks.runtimePlan({...ctx,activeTurnId:"r",activeTurns},interruptOp));
  assert.equal(beforePlan.action.kind,"request");
  if (beforePlan.action.kind === "request") {
    assert.deepEqual(beforePlan.action.call.params,{threadId:"root",turnId:"r"});
    assert.deepEqual(beforePlan.action.call.target,{threadId:"root",turnId:"r"});
  }
  // 2. During inner turn: outer turn stays "r", Stop & steer address inner turn "r-sub".
  const duringEvents = stepReduce(subTurnStarted);
  assert.deepEqual(duringEvents,[{kind:"controlTurn",threadId:"root",turnId:"r",controlTurnId:"r-sub"}]);
  const duringPlan = plain(hooks.runtimePlan({...ctx,activeTurnId:"r",activeTurns},interruptOp));
  assert.equal(duringPlan.action.kind,"request");
  if (duringPlan.action.kind === "request") {
    assert.deepEqual(duringPlan.action.call.params,{threadId:"root",turnId:"r-sub"});
    assert.deepEqual(duringPlan.action.call.target,{threadId:"root",turnId:"r"});
  }
  const steerDuring: Operation = {kind:"submitTurn",threadId:"root",sendId:"s-review",input:{text:"hi",attachments:[]},settings:{},activeTurnId:"r"};
  const steerPlan = plain(hooks.runtimePlan({...ctx,activeTurnId:"r",activeTurns},steerDuring));
  assert.equal(steerPlan.action.kind,"request");
  if (steerPlan.action.kind === "request") {
    assert.equal(steerPlan.action.call.method,"turn/steer");
    assert.equal((steerPlan.action.call.params as Record<string,unknown>).expectedTurnId,"r-sub");
  }
  // 3a. After inner turn ends (via sub-turn turn/completed) before outer completes: inner id forgotten, Stop addresses outer "r".
  const afterSubEnd = stepReduce(subTurnCompleted);
  assert.deepEqual(afterSubEnd,[{kind:"controlTurn",threadId:"root",turnId:"r"}]);
  const afterPlan = plain(hooks.runtimePlan({...ctx,activeTurnId:"r",activeTurns},interruptOp));
  assert.equal(afterPlan.action.kind,"request");
  if (afterPlan.action.kind === "request") {
    assert.deepEqual(afterPlan.action.call.params,{threadId:"root",turnId:"r"});
    assert.deepEqual(afterPlan.action.call.target,{threadId:"root",turnId:"r"});
  }
  // 3b. Exited review mode without a separate sub-turn turn/completed also forgets the inner id.
  stepReduce(subTurnStarted);
  assert.equal(activeTurns[0].controlTurnId,"r-sub");
  const afterExit = stepReduce(exited(FINDINGS));
  assert.ok(afterExit.some(event => event.kind === "controlTurn" && event.turnId === "r" && !event.controlTurnId));
  assert.equal(activeTurns[0].controlTurnId,undefined);
  // 4. Fallback: if Codex still answers "expected active turn id X but found Y" (with or without backticks),
  // retry ONCE with Y and NEVER a second time.
  for (const mismatchMessage of [
    "expected active turn id r but found r-sub",
    "expected active turn id `r` but found `r-sub`",
  ]) {
    const staleCtx: RuntimeContext = {...ctx,activeTurnId:"r",activeTurns:[{threadId:"root",turnId:"r"}]};
    const first = plain(hooks.runtimePlan(staleCtx,interruptOp));
    const retry = plain(hooks.runtimeResponse(staleCtx,interruptOp,first.state,{
      kind:"error",error:{code:-32600,message:mismatchMessage},
    }));
    assert.equal(retry.kind,"continue");
    if (retry.kind === "continue") {
      assert.equal(retry.plan.action.kind,"request");
      if (retry.plan.action.kind === "request") {
        assert.deepEqual(retry.plan.action.call.params,{threadId:"root",turnId:"r-sub"});
        assert.deepEqual(retry.plan.action.call.target,{threadId:"root",turnId:"r"});
      }
      const secondRefusal = plain(hooks.runtimeResponse(staleCtx,interruptOp,retry.plan.state,{
        kind:"error",error:{code:-32600,message:"expected active turn id r-sub but found r-sub-2"},
      }));
      assert.equal(secondRefusal.kind,"refused");
    }
  }
}
// A genuinely new turn after the review finishes still opens and completes normally.
{
  const afterReview = live(entered,subTurnStarted,exited(FINDINGS),answer(FINDINGS),ended("completed"),nextTurnStarted);
  assert.equal(afterReview.last,"working");
  const finishedNext = live(entered,subTurnStarted,exited(FINDINGS),answer(FINDINGS),ended("completed"),nextTurnStarted,nextTurnCompleted);
  assert.equal(finishedNext.last,"idle");
}

/** Reopening reads newest first, in pages that can split anywhere. */
function reopened(records: Record<string,JsonValue>[], pageSize: number): string[] {
  const rows: ChatMsg[] = [];
  let cursor: string | undefined;
  do {
    const op: Operation = {kind:"readHistory",threadId:"root",order:"desc",...(cursor ? {cursor} : {})};
    let plan = hooks.runtimePlan(ctx,op);
    for (;;) {
      assert.ok(plan.action.kind === "request");
      const {method,params} = plan.action.call as {method:string;params:{cursor?:string|null}};
      const start = Number(params.cursor ?? 0), page = [...records].reverse().slice(start,start+pageSize);
      const value = method === "thread/turns/list" ? {data:[{id:"r",status:"completed"}],nextCursor:null}
        : method === "thread/goal/get" ? {goal:null} : {data:page.map(entry => ({item:entry})),nextCursor:start + pageSize < records.length ? String(start + pageSize) : null};
      const step = hooks.runtimeResponse(ctx,op,plan.state,{kind:"success",value:value as JsonValue});
      if (step.kind === "continue") { plan = step.plan; continue; }
      assert.ok(step.kind === "complete" && step.result.kind === "historyPage");
      rows.unshift(...step.result.items);
      cursor = step.result.nextCursor;
      break;
    }
  } while (cursor);
  return rows.map(row => row.content);
}
const saved = [{type:"enteredReviewMode",id:"in",review:"changes against 'main'"},{type:"exitedReviewMode",id:"out",review:FINDINGS}];
for (const size of [16,1]) {
  assert.deepEqual(reopened([...saved,{type:"agentMessage",id:"answer",text:FINDINGS}],size),shown);
  assert.deepEqual(reopened(saved,size),shown);
}

// Codex's own file keeps the result as parts instead of one text.
const line = (value: Record<string,JsonValue>) => JSON.stringify({type:"event_msg",payload:{type:"item_completed",thread_id:"root",turn_id:"r",item:value}});
const file = [line({type:"EnteredReviewMode",id:"in",target:{type:"uncommittedChanges"},user_facing_hint:"changes against 'main'"}),
  line({type:"ExitedReviewMode",id:"out",review_output:{overall_explanation:FINDINGS,findings:[]}})];
assert.deepEqual(runtimeStoredHistory("root",file.join("\n")).map(row => row.content),shown);
assert.deepEqual(runtimeStoredHistory("root",[...file,line({type:"AgentMessage",id:"answer",content:[{type:"Text",text:FINDINGS}]})].join("\n")).map(row => row.content),shown);

const submit: Operation = {kind:"submitTurn",threadId:"root",sendId:"s",input:{text:"hi",attachments:[]},settings:{},activeTurnId:"r"};
const busy: RuntimeContext = {...ctx,activeTurnId:"r"};
for (const error of [{code:-32600,message:"cannot steer a review turn"},
  {code:-32600,message:"reworded",data:{codexErrorInfo:{activeTurnNotSteerable:{turnKind:"review"}}}}]) {
  const step = hooks.runtimeResponse(busy,submit,hooks.runtimePlan(busy,submit).state,{kind:"error",error});
  assert.ok(step.kind === "refused" && step.beforeAcceptance && /reviewing code/.test(step.reason.message));
}
const other = hooks.runtimeResponse(busy,submit,hooks.runtimePlan(busy,submit).state,{kind:"error",error:{code:-32603,message:"internal"}});
assert.ok(other.kind === "refused" && !other.beforeAcceptance);
console.log("runtime review: passed");

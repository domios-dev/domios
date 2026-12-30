import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChatMsg, JsonValue, RuntimeContext } from "@codeterm/plugin-sdk";
import { runtimeStoredHistory, runtimeStoredRecords, storedHistoryAvailable } from "../src/runtimeStoredHistory";
import { loadRecordPlugin, plain, recordInput } from "../../provider-shared/tests/recordHookFixture";
import { runtimePlan, runtimeResponse } from "../src/runtime";
import { collectHistory } from "./runtimeHistoryHost";
import { object } from "../src/runtimeProtocol";
import { beginHostAttach, createHostList, receiveHostChange, receiveHostPage } from "../../../packages/chat-core/src/hostTranscriptModel";
import type { HostTranscriptRow } from "../../../packages/chat-core/src/hostTranscript";
import type { NormalizedChatMessage } from "../../../packages/chat-core/src/types";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/recorded-runtime-history.json", import.meta.url), "utf8")) as {
  sessionId:string; records:JsonValue[]; runtimeTurns:JsonValue[]; expectedIds:string[];
};
const base = JSON.parse(fs.readFileSync(new URL("./fixtures/runtime/tool-call.json", import.meta.url), "utf8"));
const ctx: RuntimeContext = {...base.context, threadId:fixture.sessionId};
const operation = {kind:"readHistory" as const, threadId:fixture.sessionId};
const stored = runtimeStoredHistory(fixture.sessionId, fixture.records.map(record => JSON.stringify(record)).join("\n"));
const reopenedRecords = JSON.parse(fs.readFileSync(new URL("./fixtures/reopened-assistant-history.json", import.meta.url), "utf8")) as JsonValue[];
const reopenedText = reopenedRecords.map(record => JSON.stringify(record)).join("\n");
const reopenedInput = recordInput(reopenedText);
const bundle = loadRecordPlugin(fileURLToPath(new URL("..", import.meta.url)));
const editsFixture = JSON.parse(fs.readFileSync(new URL("./fixtures/captured-edit-history.json", import.meta.url), "utf8"));
const editsText = editsFixture.records.map((record: unknown) => JSON.stringify(record)).join("\n");
for (const project of [bundle.runtimeStoredHistory, runtimeStoredHistory]) {
  const rows = project(editsFixture.sessionId, editsText) as ChatMsg[];
  assert.equal(rows.length, 2);
  const diffs = rows.map(row => row.fileDiffs as {path:string; additions:number; deletions:number; hunks:unknown[]}[]);
  assert.equal(diffs[0][0].path, "C:/project/src\\lib\\notices.ts");
  assert.equal(diffs[0][0].additions, 42);
  assert.equal(diffs[1][0].additions, 20);
  assert.ok(diffs.every(files => files[0].hunks.length));
  assert.ok(rows.every(row => row.toolSummary && row.toolDetail && row.toolEdits));
}
assert.deepEqual(plain(bundle.runtimeStoredHistory(editsFixture.sessionId, editsText)), plain(runtimeStoredHistory(editsFixture.sessionId, editsText)));
const restored = JSON.parse(fs.readFileSync(new URL("./fixtures/restore-child-history.json",import.meta.url),"utf8")) as {
  sessionId:string;childId:string;records:JsonValue[];
};
const restoredText=restored.records.map(record=>JSON.stringify(record)).join("\n");
for (const project of [runtimeStoredHistory,bundle.runtimeStoredHistory]) {
  const rows=project(restored.sessionId,restoredText) as ChatMsg[];
  assert.equal(rows.length,1);
  const input=object(rows[0].toolInput);
  assert.equal(input.agent_parent_thread_id,restored.sessionId);
  assert.equal(input.agent_id,restored.childId);
  assert.equal(input.agent_ordinal,1);
  assert.equal(input.agent_binding_nonce,undefined);
  assert.equal((project("foreign",JSON.stringify(restored.records[1])) as ChatMsg[]).length,0);
  const payload=object(object(restored.records[1]).payload);
  const terminal={...object(restored.records[1]),payload:{...payload,item:{...object(payload.item),kind:"completed"}}};
  const terminalRows=project(restored.sessionId,JSON.stringify(terminal)) as ChatMsg[];
  assert.equal(object(terminalRows[0].toolInput).agent_parent_thread_id,undefined);
}
const startedRecord=object(object(restored.records[1]).payload);
const startedItem=Object.fromEntries(Object.entries(object(startedRecord.item)).map(([key,value])=>[
  key.replace(/_([a-z])/g,(_match,letter:string)=>letter.toUpperCase()),key === "type" ? "subAgentActivity" : value,
]));
for (const hooks of [{runtimePlan,runtimeResponse},bundle]) {
  const context={...ctx,threadId:restored.sessionId};
  const op={kind:"readHistory" as const,threadId:restored.sessionId,order:"desc" as const};
  const plan=hooks.runtimePlan!(context,op);
  const turn=hooks.runtimeResponse!(context,op,plan.state,{kind:"success",value:{data:[{id:startedRecord.turn_id,status:"completed",startedAt:1792257565}],nextCursor:null} as JsonValue});
  assert.equal(turn.kind,"continue");
  if(turn.kind !== "continue")throw new Error("Expected item page request");
  const page=hooks.runtimeResponse!(context,op,turn.plan.state,{kind:"success",value:{data:[{item:startedItem,startedAtMs:startedRecord.started_at_ms,completedAtMs:startedRecord.completed_at_ms}],nextCursor:null} as JsonValue});
  assert.equal(page.kind,"complete");
  if(page.kind !== "complete" || page.result.kind !== "historyPage")throw new Error("Expected restored history page");
  const input=object(page.result.items[0].toolInput);
  assert.equal(input.agent_parent_thread_id,restored.sessionId);
  assert.equal(input.agent_id,restored.childId);
  assert.equal(input.agent_ordinal,1);
  assert.equal(input.agent_runtime_epoch,undefined);
}
const spawnRecords=[
  {type:"session_meta",payload:{id:"parent"}},
  {type:"event_msg",payload:{type:"item_completed",thread_id:"parent",turn_id:"turn",item:{id:"spawn",type:"CollabAgentToolCall",tool:"spawnAgent",sender_thread_id:"parent",receiver_thread_ids:["child"],agents_states:{child:{status:"pendingInit"}}}}},
];
for (const project of [runtimeStoredHistory, bundle.runtimeStoredHistory]) {
  const rows=project("parent",spawnRecords.map(record=>JSON.stringify(record)).join("\n")) as ChatMsg[];
  assert.equal(object(rows[0].toolInput).agent_parent_thread_id,"parent");
  assert.equal(object(rows[0].toolInput).agent_ordinal,1);
  assert.equal(object(rows[0].toolInput).agent_binding_nonce,undefined);
  assert.equal((project("foreign",spawnRecords.slice(1).map(record=>JSON.stringify(record)).join("\n")) as ChatMsg[]).length,0);
  const inherited=structuredClone(spawnRecords);
  inherited[1].payload.item!.sender_thread_id="foreign";
  const foreign=project("parent",inherited.map(record=>JSON.stringify(record)).join("\n")) as ChatMsg[];
  assert.equal(object(foreign[0].toolInput).agent_parent_thread_id,undefined);
}
const reference = JSON.parse(fs.readFileSync(new URL("./fixtures/reference-runtime-history.json", import.meta.url), "utf8")) as {
  sessionId:string; records:JsonValue[];
};
const referenceText = reference.records.map(record => JSON.stringify(record)).join("\n");
assert.equal(storedHistoryAvailable(fixture.sessionId, JSON.stringify(fixture.records[0])), true);
for (const head of [referenceText, null, "{", JSON.stringify({type:"session_meta",payload:{id:"foreign-session"}})]) {
  assert.equal(storedHistoryAvailable(reference.sessionId, head), false);
}
const referenceInput = recordInput(referenceText);
for (const rows of [
  runtimeStoredHistory(reference.sessionId, referenceText),
  runtimeStoredRecords(reference.sessionId, referenceInput.records),
  bundle.runtimeStoredHistory!(reference.sessionId, referenceText),
  bundle.runtimeStoredRecords!(reference.sessionId, referenceInput.records, referenceInput.meta),
]) {
  assert.deepEqual(plain(rows.map(row => row.id)), ["child-item"]);
}
const opened: string[] = [];
const referenceBundle = loadRecordPlugin(fileURLToPath(new URL("..", import.meta.url)), {
  fileExists: () => true,
  readDir: () => [{name:"state_5.sqlite",path:"/tmp/.codex/state_5.sqlite",isFile:true,isDir:false,size:0,modifiedMs:null,createdMs:null}],
  sqliteQuery: <T>(_db:string, _sql:string, params?:unknown[]) => {
    assert.deepEqual(plain(params), [reference.sessionId]);
    return [{rollout_path:"/child.jsonl"}] as T[];
  },
  readFileHead: (path, limit) => {
    opened.push(path);
    assert.ok(limit <= 262144);
    return referenceText;
  },
});
assert.equal(referenceBundle.runtimeStoredHistoryAvailable!("/work/project", reference.sessionId), false);
assert.deepEqual(opened, ["/child.jsonl"]);
for (const rows of [
  runtimeStoredHistory("fixture-identity-1", reopenedText),
  runtimeStoredRecords("fixture-identity-1", reopenedInput.records),
  bundle.runtimeStoredHistory!("fixture-identity-1", reopenedText),
  bundle.runtimeStoredRecords!("fixture-identity-1", reopenedInput.records, reopenedInput.meta),
]) {
  assert.deepEqual(plain(rows.map(row => [row.id, row.type, row.content])), [
    ["fixture-identity-3", "assistant", "ACK-CODEX"],
    ["fixture-identity-6", "assistant", "CACK-3"],
    ["fixture-identity-9", "assistant", "ACK-FAST-MODEL"],
  ]);
  assert.deepEqual(plain(rows.map(row => row.toolFlowId)), ["fixture-identity-2", "fixture-identity-5", "fixture-identity-8"]);
}
const projected = runtimeStoredHistory(fixture.sessionId, JSON.stringify({
  type:"event_msg", payload:{type:"item_completed",thread_id:fixture.sessionId,turn_id:"large-turn",
    item:{id:"large-item",type:"AgentMessage",status:"completed",historyTruncated:true}},
}));
assert.equal(projected.length, 1);
assert.equal(projected[0].id, "large-item");
assert.equal(projected[0].type, "system");
assert.ok(projected[0].content.length > 0);
const projectedRows = (projected as NormalizedChatMessage[]).map((row, seq) => ({ ...row, seq })) as HostTranscriptRow[];
const projAttaching = beginHostAttach(createHostList());
const projectedSnapshot = receiveHostPage(projAttaching, projAttaching.generation, {
  epoch: fixture.sessionId, revision: 1, rows: projectedRows, start: 0, end: projectedRows.length, older: "complete",
});
assert.deepEqual(projectedSnapshot.rows.map(row => row.id), ["large-item"]);
const plan = runtimePlan(ctx,operation);
let step = runtimeResponse(ctx,operation,plan.state,{
  kind:"success",value:{data:fixture.runtimeTurns.map(turn => {
    const {items:_items,...metadata} = object(turn);
    return metadata;
  }),nextCursor:null} as JsonValue,
});
const chunks = [];
let calls = 0;
while (step.kind === "continue") {
  assert.ok(++calls <= fixture.runtimeTurns.length + 2);
  if (step.history) chunks.push(step.history);
  if (step.plan.action.kind !== "request") throw new Error("Expected bounded history request");
  const call = step.plan.action.call;
  const turn = fixture.runtimeTurns.map(object).find(turn => turn.id === object(call.params).turnId);
  step = runtimeResponse(ctx,operation,step.plan.state,{kind:"success",
    value:call.method === "thread/goal/get" ? {goal:null} : {data:turn!.items,nextCursor:null} as JsonValue});
}
assert.equal(step.kind,"complete");
if (step.kind !== "complete") throw new Error("History did not complete");
const live = collectHistory([...chunks,step.result]).items;
const positioned = (rows: ChatMsg[]) => rows.map((row, seq) => ({...row, seq}));
assert.deepEqual(stored.map(row => row.id), fixture.expectedIds);
assert.deepEqual(stored, positioned(live));

const repeated = [...fixture.records, fixture.records[4]];
assert.deepEqual(runtimeStoredHistory(fixture.sessionId, repeated.map(record => JSON.stringify(record)).join("\n")), stored);
assert.throws(() => runtimeStoredHistory("different-session", JSON.stringify(fixture.records[0])));
const sameText = structuredClone(fixture.records);
const userItems = sameText.map(record => object(object(record).payload).item).map(object).filter(item => item.type === "UserMessage");
userItems[1].content = userItems[0].content;
assert.deepEqual(runtimeStoredHistory(fixture.sessionId, sameText.map(record => JSON.stringify(record)).join("\n")).filter(row => row.type === "user").map(row => row.id), ["user-one", "user-two"]);
const storedHostRows = (stored as NormalizedChatMessage[]).map((row, seq) => ({ ...row, seq })) as HostTranscriptRow[];
const snapAttaching = beginHostAttach(createHostList());
const snapshot = receiveHostPage(snapAttaching, snapAttaching.generation, {
  epoch: fixture.sessionId, revision: 1, rows: storedHostRows, start: 0, end: storedHostRows.length, older: "complete",
});
const updatedRows = live.map((row, seq) => ({
  ...(row.id === "msg_two" ? { ...row, content: "continued answer" } : row), seq,
})) as HostTranscriptRow[];
const continued = receiveHostChange(snapshot, {
  epoch: fixture.sessionId, revision: 2, upserts: updatedRows, removals: [], appends: [],
});
assert.deepEqual(continued.rows.map(row => row.id), fixture.expectedIds);
assert.equal(continued.rows.find(row => row.id === "msg_two")?.content, "continued answer");
{
  const interruptedRecords = [
    {type:"session_meta",payload:{id:"sess-stop"}},
    {type:"event_msg",timestamp:"2026-12-15T12:51:12.955Z",payload:{type:"item_completed",thread_id:"sess-stop",turn_id:"turn-stopped",started_at_ms:1797339072955,item:{id:"u-1",type:"UserMessage",content:[{type:"text",text:"write a list"}]}}},
    {type:"event_msg",timestamp:"2026-12-15T12:51:13.699Z",payload:{type:"turn_aborted",root_turn_id:"turn-stopped",turn_id:"turn-stopped",reason:"interrupted"}},
    {type:"event_msg",timestamp:"2026-12-15T12:51:56.259Z",payload:{type:"item_completed",thread_id:"sess-stop",turn_id:"turn-follow",started_at_ms:1797339116259,item:{id:"u-2",type:"UserMessage",content:[{type:"text",text:"follow up"}]}}},
  ];
  const rows = runtimeStoredHistory("sess-stop", interruptedRecords.map(record => JSON.stringify(record)).join("\n"));
  assert.deepEqual(rows.map(row => [row.id, row.type, row.systemSubtype, row.toolFlowId]), [
    ["u-1", "user", undefined, "turn-stopped"],
    ["turn-interrupted:turn-stopped", "system", "turn_interrupted", "turn-stopped"],
    ["u-2", "user", undefined, "turn-follow"],
  ]);
}
console.log("PASS stored history: native/runtime projection parity, repeat-id dedupe, exact session, distinct equal-content items, live continuation");

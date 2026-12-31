import { storedContent } from "../../provider-shared/tests/storedPositions";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { ChatMsg, JsonValue, RuntimeContext } from "@codeterm/plugin-sdk";
import { loadRecordPlugin, plain, recordInput } from "../../provider-shared/tests/recordHookFixture";
import { beginHostAttach, beginHostBackfill, createHostList, receiveHostBackfill, receiveHostChange, receiveHostPage } from "../../../packages/chat-core/src/hostTranscriptModel";
import type { HostTranscriptRow } from "../../../packages/chat-core/src/hostTranscript";
import { reduceToolEvents } from "../../../packages/chat-core/src/toolEvents";
import type { NormalizedChatMessage } from "../../../packages/chat-core/src/types";
import { runtimePlan, runtimeResponse } from "../src/runtime";
import { runtimeStoredHistory } from "../src/runtimeStoredHistory";

// Record shapes as Codex 0.177.4 writes them with historyMode "legacy"; the texts are synthetic.
let second = 0;
const record = (type: string, payload: unknown) => ({timestamp:new Date(Date.UTC(2026, 5, 1, 0, 0, second++)).toISOString(),type,payload});
const meta = (id: string) => record("session_meta",{id,history_mode:"legacy"});
const question = (message: string, client?: string) => record("event_msg",{type:"user_message",message,images:[],local_images:[],...(client ? {client_id:client} : {})});
const answer = (id: string, text: string) => [record("event_msg",{type:"agent_message",message:text}),
  record("response_item",{type:"message",id,role:"assistant",content:[{type:"output_text",text}]})];
const call = (id: string, cmd: string) => record("response_item",{type:"function_call",id:`f-${id}`,call_id:id,name:"exec_command",arguments:JSON.stringify({cmd})});
const output = (id: string, text: string) => record("response_item",{type:"function_call_output",call_id:id,output:text});
const turn = (id: string, ...body: unknown[]) => [record("event_msg",{type:"task_started",turn_id:id}),...body.flat(),record("event_msg",{type:"task_complete",turn_id:id})];

const chat = [meta("own"),...turn("t1",
  record("response_item",{type:"message",role:"user",content:[{type:"input_text",text:"<environment_context>hidden</environment_context>"}]}),
  question("First question","send-1"),call("c1","echo one"),output("c1","Process exited with code 3\nOutput:\none"),
  record("event_msg",{type:"patch_apply_end",call_id:"p1",success:true,changes:{"a.txt":{type:"add",content:"new\n"}}}),
  answer("m1","First answer")),
...turn("t2",question("Typed in the terminal"),answer("m2","Second answer"))];
const lines = (records: unknown[]) => records.map(entry => JSON.stringify(entry)).join("\n") + "\n";
const bundle = loadRecordPlugin(fileURLToPath(new URL("..", import.meta.url)));
const project = (records: unknown[], session = "own") => {
  const input = recordInput(lines(records)), rows = runtimeStoredHistory(session,lines(records));
  assert.deepEqual(plain(storedContent(bundle.runtimeStoredRecords!(session,input.records,input.meta))),plain(rows));
  return rows;
};

const rows = project(chat);
assert.deepEqual(rows.map(row => [row.type,row.content || row.toolSummary || row.toolResult]),[
  ["user","First question"],["tool_call","echo one"],["tool_result","Process exited with code 3\nOutput:\none"],
  ["tool_call","a.txt"],["assistant","First answer"],["user","Typed in the terminal"],["assistant","Second answer"]]);
assert.equal(rows.find(row => row.type === "tool_result")?.toolError,true);
assert.deepEqual(project(chat),rows,"a page read again keeps its row ids");

// The same messages arrive live under these ids, and an older page may end between a call and its output.
const cut = chat.findIndex(entry => (entry.payload as {type?:string}).type === "function_call_output");
const olderRows = (project(chat.slice(0, cut)) as NormalizedChatMessage[]).map((row, seq) => ({ ...row, seq })) as HostTranscriptRow[];
const newerRows = (project(chat.slice(cut)) as NormalizedChatMessage[]).map((row, index) => ({ ...row, seq: olderRows.length + index })) as HostTranscriptRow[];
const attaching = beginHostAttach(createHostList());
let state = receiveHostPage(attaching, attaching.generation, {
  epoch: "own", revision: 1, rows: newerRows, start: olderRows.length, end: olderRows.length + newerRows.length, older: "available",
});
const begun = beginHostBackfill(state);
state = receiveHostBackfill(begun.state, begun.token!, {
  epoch: "own", revision: 1, rows: olderRows, start: 0, end: olderRows.length, older: "complete",
});
const live: HostTranscriptRow[] = [
  { id: "send-1", seq: olderRows[0].seq, type: "user", content: "First question", runtimeSourceItemId: "live-uuid" },
  { id: "m1", seq: newerRows.find(row => row.id === "m1")!.seq, type: "assistant", content: "First answer" },
];
state = receiveHostChange(state, { epoch: "own", revision: 2, upserts: live, removals: [], appends: [] });
const shown = reduceToolEvents([...state.rows]);
assert.equal(shown.filter(item => item.kind === "message").length,4);
const command = shown.flatMap(item => item.kind === "message" ? [] : [item.event]).find(event => event.message.id === "c1");
assert.match(JSON.stringify(command),/Process exited with code 3/);
assert.equal(shown.length,6);

const fork = [meta("fork"),...chat,...turn("t3",question("After the fork"),answer("m3","Fork answer"))];
assert.equal(project(fork,"fork").length,rows.length + 2);
assert.throws(() => runtimeStoredHistory("other",lines(chat)));

const unknown = project([meta("own"),...turn("t9",record("event_msg",{type:"future_message",message:"unseen"}))]);
assert.equal(unknown.length,1);
assert.equal(unknown[0].type,"system");
assert.match(unknown[0].content,/codex resume own/);
assert.deepEqual(project([meta("own")]),[]);

const ctx = {tabId:"t",cwd:"/w",threadId:"own",bindingNonce:"n",epoch:1,providerVersion:"0.177.4",activeTurns:[],claimedSends:[]} as unknown as RuntimeContext;
const read = {kind:"readHistory" as const,threadId:"own",order:"desc" as const};
const turns = runtimeResponse(ctx,read,runtimePlan(ctx,read).state,{kind:"success",value:{data:[{id:"t2",status:"completed"}],nextCursor:null} as JsonValue});
assert.ok(turns.kind === "continue");
const goal = runtimeResponse(ctx,read,turns.plan.state,{kind:"error",error:{code:-32601,message:"thread/items/list is not supported yet"}});
assert.ok(goal.kind === "continue" && goal.plan.action.kind === "request");
assert.equal(goal.plan.action.call.method,"thread/goal/get");

{
  const shot = "C:\\Users\\dev\\AppData\\Local\\Temp\\codeterm-chat\\shot1.png";
  const tagged = `look <domios type="attachment" kind="image" path="${shot}" label="image1" />`;
  const imageHistory = [
    meta("own"),
    ...turn("t-img",
      record("event_msg", { type: "user_message", message: tagged, images: [], local_images: [shot], client_id: "send-img" }),
      answer("m-img", "Saw the screenshot")),
  ];
  const projected = project(imageHistory);
  assert.equal(projected.length, 2);
  assert.equal(projected[0].type, "user");
  assert.equal(projected[0].content, tagged);
  assert.deepEqual(projected[0].attachments, [{ id: "send-img-image-1", mimeType: "image/png", path: shot }]);
}

console.log("PASS legacy history: content, page borders, live ids, forks, unreadable turns");

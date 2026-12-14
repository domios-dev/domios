import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, ChatMsg, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { isRenderableChatRow } from "../../../packages/chat-ui/src/renderability";
import { parseToolOutputImages } from "../../../packages/chat-ui/src/toolImageOutput";
import { resolveTurnInterruptedMarker } from "../../../packages/chat-ui/src/turnInterruptedModel";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ctx: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};

function rows(...frames: [string,Record<string,unknown>][]): ChatMsg[] {
  const reduced = plain(hooks.runtimeReduce(ctx,null,frames.map(([method,params]) => ({kind:"notification",method,params:{threadId:"root",turnId:"turn",...params}}) as RuntimeFrame)));
  return reduced.events.flatMap(event => event.kind === "chatItem" ? [event.item] : []);
}
const item = (value: Record<string,unknown>) => rows(["item/completed",{item:{id:"item",...value}}])[0];
const shown = (row: ChatMsg) => [row.content,row.toolTitle,row.toolSummary,row.toolDetail,row.toolResult].filter(Boolean).join("\n");
const noWrapper = (row: ChatMsg) => assert.doesNotMatch(shown(row),/[{}]|"type"/);

const mcp = item({type:"mcpToolCall",server:"tracker",tool:"list_open_issues",status:"completed",arguments:{team:"core",filter:{state:"open",labels:["a","b"]}},
  result:{content:[{type:"text",text:"Two issues"},{type:"resource_link",name:"Board",uri:"https://example.com/b"}],structuredContent:{count:2},_meta:null}});
assert.equal(mcp.toolTitle,"tracker · List open issues");
assert.equal(mcp.toolDetail,"filter: labels: a, b, state: open\nteam: core");
assert.equal(mcp.toolResult,"Two issues\nBoard: https://example.com/b");
noWrapper(mcp);
assert.equal(item({type:"mcpToolCall",server:"s",tool:"t",status:"completed",arguments:{},result:{content:[],structuredContent:{count:2}}}).toolResult,"count: 2");
const failed = item({type:"mcpToolCall",server:"s",tool:"t",status:"failed",arguments:{},error:{message:"Not signed in"}});
assert.deepEqual([failed.toolResult,failed.toolError],["Not signed in",true]);

const image = item({type:"dynamicToolCall",tool:"shot",status:"completed",arguments:{},contentItems:[{type:"inputText",text:"Done"},{type:"inputImage",imageUrl:"data:image/png;base64,QUJD"}]});
const parsed = parseToolOutputImages(image.toolResult!);
assert.deepEqual([parsed.images.length,parsed.remainder],[1,"Done"]);

for (const output of ["Scheduled work",[{type:"input_text",text:"Scheduled work"},{type:"encrypted_content",encrypted_content:"hidden"}]]) {
  const input = item({type:"functionCallOutput",name:"scheduled_task",namespace:"agent",output});
  assert.equal(input.toolResult,"Scheduled work");
  assert.equal(isRenderableChatRow(input as unknown as NormalizedChatMessage),true);
  noWrapper(input);
}

const search = item({type:"webSearch",query:"",action:{type:"search",query:null,queries:["first","second"]},results:[{title:"Page",url:"https://example.com",snippet:"Words",score:1}]});
assert.equal(search.toolSummary,"first, second");
assert.equal(search.toolResult,"Page\nhttps://example.com\nWords");
const opened = item({type:"webSearch",query:"",action:{type:"openPage",url:"https://example.com"},results:null});
assert.equal((opened.toolRichResult as {action: string}).action,"Open a page");

assert.equal(item({type:"sleep",durationMs:90_000}).toolSummary,"1 minute 30 seconds");
assert.equal(item({type:"collabAgentToolCall",tool:"listAgents",status:"completed",receiverThreadIds:[]}).toolTitle,"List agents");
for (const [value,title] of [[{type:"hookPrompt",fragments:[{text:"opaque"}]},"Message from a hook"],[{type:"enteredReviewMode",review:"opaque"},"Review started"],[{type:"exitedReviewMode",review:""},"Review finished"]] as const) {
  const row = item({...value});
  assert.equal(row.toolTitle,title);
  assert.ok(row.content);
}

const moved = rows(["model/rerouted",{fromModel:"model-a",toModel:"model-b",reason:"highRiskCyberActivity"}])[0];
assert.ok(moved.content.includes("model-a") && moved.content.includes("model-b"));
assert.doesNotMatch(moved.content,/highRisk/);
assert.equal(moved.systemSubtype,"runtime_warning");

const closed = rows(["turn/started",{turn:{id:"turn"}}],["turn/started",{turnId:"next",turn:{id:"next"}}])[0];
assert.equal(closed.toolFlowId,"turn");
assert.ok(resolveTurnInterruptedMarker(closed as unknown as NormalizedChatMessage)?.reason);
console.log("runtime tool words: passed");

import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, Operation, RuntimeContext } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const base: RuntimeContext = {epoch:1,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};

const skill = (name: string, extra: Record<string,JsonValue> = {}) => ({name,path:`/skills/${name}/SKILL.md`,description:`Long ${name}`,scope:"user",enabled:true,pluginId:null,...extra});
const op: Operation = {kind:"control",threadId:"root",action:"commands",value:null};
const plan = hooks.runtimePlan(base,op);
assert.deepEqual(plain(plan.action),{kind:"request",call:{method:"skills/list",params:{cwds:["/work"]}}});
const listed = plain(hooks.runtimeResponse(base,op,plan.state,{kind:"success",value:{data:[{cwd:"/work",errors:[],skills:[
  skill("deploy",{interface:{shortDescription:"Ship it",iconSmallUrl:null,iconLargeUrl:null}}),skill("off",{enabled:false}),skill("deploy"),skill("team:notes"),
]}]}}));
assert.ok(listed.kind === "complete");
const confirmed = listed.events?.[0];
assert.ok(confirmed?.kind === "controlsConfirmed");
const commands = confirmed.settings.commands!;
assert.deepEqual(commands.map(command => [command.name,command.description]),[["review",commands[0].description],["$deploy","Ship it"],["$team:notes","Long team:notes"]]);

const sent = (text: string) => {
  const submit: Operation = {kind:"submitTurn",threadId:"root",sendId:"send",input:{text,attachments:[]},settings:{}};
  const action = plain(hooks.runtimePlan({...base,settings:{commands}},submit).action);
  assert.ok(action.kind === "request");
  assert.equal(action.call.method,"turn/start");
  return (action.call.params as {input:JsonValue[]}).input;
};
const deploy = {type:"skill",name:"deploy",path:"/skills/deploy/SKILL.md"};
assert.deepEqual(sent("$deploy now"),[{type:"text",text:"$deploy now"},deploy]);
assert.deepEqual(sent("/deploy now").slice(1),[deploy]);
assert.deepEqual(sent("$team:notes\nthen $deploy").slice(1),[{type:"skill",name:"team:notes",path:"/skills/team:notes/SKILL.md"}]);
for (const ordinary of ["deploy now","see /deploy","cost$deploy","$deployment","$deploy/x","$deploy=1","$HOME","echo $deploy","`$deploy`","```sh\n$deploy\n```"]) assert.equal(sent(ordinary).length,1,ordinary);

const echoed = (content: JsonValue) => {
  const step = plain(hooks.runtimeReduce(base,null,[{kind:"notification",method:"item/completed",params:{threadId:"root",turnId:"t",item:{type:"userMessage",id:"u",content}}}]));
  const row = step.events.find(event => event.kind === "chatItem");
  assert.ok(row?.kind === "chatItem");
  return row.item.content;
};
assert.equal(echoed([{type:"text",text:"$deploy now"},deploy]),"$deploy now");
assert.equal(echoed([{type:"text",text:"$deployment now"},deploy]),"$deploy\n$deployment now");
assert.equal(echoed([{type:"text",text:"now"},deploy,{type:"mention",name:"notes.md",path:"/work/notes.md"}]),"$deploy @notes.md\nnow");

assert.deepEqual(plain(hooks.runtimeReduce(base,null,[{kind:"notification",method:"skills/changed",params:{}}]).events),[{kind:"commandsChanged",threadId:"root"}]);
console.log("runtime skills: passed");

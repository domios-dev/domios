import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, JsonValue, Operation, RuntimeContext } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({module:{exports:{}},exports:{}});
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js",import.meta.url),"utf8"),sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ctx: RuntimeContext = {epoch:3,cwd:"/work",hostVersion:"1",tabId:"tab",bindingNonce:"nonce",threadId:"root",
  settings:{},providerSettings:{},claimedSends:[],activeTurns:[],threadParents:[]};

const control = (value: JsonValue): Operation => ({kind:"control",threadId:"root",action:"mcp",value});
const entry = (name: string, extra: Record<string,JsonValue> = {}) => ({name,environmentId:null,runtimeStatus:null,pluginId:null,httpOrigin:null,httpUrl:null,
  serverInfo:null,serverCapabilities:null,toolListMeta:null,tools:{},toolsError:null,resources:[],resourceTemplates:[],authStatus:"unsupported",...extra});
const remote = {httpOrigin:"https://mcp.example",httpUrl:"https://mcp.example/mcp"};

/** Answers every call in turn and returns the called methods with the final result. */
function run(value: JsonValue, replies: JsonValue[]) {
  const op = control(value), calls: string[] = [], params: unknown[] = [];
  let plan = hooks.runtimePlan(ctx,op);
  for (const reply of replies) {
    assert.ok(plan.action.kind === "request");
    calls.push(plan.action.call.method);
    params.push(plain(plan.action.call.params));
    const step = hooks.runtimeResponse(ctx,op,plan.state,{kind:"success",value:reply});
    if (step.kind === "complete") return {calls,params,result:plain(step.result)};
    assert.ok(step.kind === "continue");
    plan = step.plan;
  }
  throw new Error("No result");
}

const status = run({action:"status"},[{nextCursor:null,data:[
  entry("files",{runtimeStatus:"connected",tools:{read:{},write:{}},serverInfo:{name:"Files",version:"1.2.0"}}),
  entry("files",{runtimeStatus:"failed"}),
  entry("broken",{runtimeStatus:"failed",toolsError:"request to https://me:pw@mcp.example.com/v1?token=abc failed:\n Bearer abc.def, api_key=xyz"}),
  entry("silent",{runtimeStatus:"failed"}),
  entry("remote",{...remote,runtimeStatus:"failed",authStatus:"notLoggedIn"}),
  entry("off",{runtimeStatus:"disabled"}),entry("slow",{runtimeStatus:"starting"}),
]}]);
assert.deepEqual(status.calls,["mcpServerStatus/list"]);
assert.ok(status.result.kind === "mcpServers");
assert.equal(status.result.generation,3);
const byName = new Map(status.result.servers.map(server => [server.name,server as Record<string,unknown>]));
assert.equal(status.result.servers.length,6);
assert.deepEqual([...byName].map(([name,server]) => [name,server.status]),
  [["files","connected"],["broken","failed"],["silent","failed"],["remote","needs-auth"],["off","disabled"],["slow","pending"]]);
assert.deepEqual([byName.get("files")!.toolCount,byName.get("files")!.serverInfo],[2,{name:"Files",version:"1.2.0"}]);
const reason = String(byName.get("broken")!.error);
assert.match(reason,/request to https:\/\/mcp\.example\.com failed/);
assert.doesNotMatch(reason,/abc|pw|xyz|\n/);
assert.equal(byName.get("silent")!.error,"Connection failed");
assert.deepEqual([...byName.values()].filter(server => server.canSignIn).map(server => server.name),["remote"]);

// The host reads the list itself, so a slow server cannot keep the reload, and the messages behind it, waiting.
const reloaded = run({action:"reload"},[{}]);
assert.deepEqual([reloaded.calls,reloaded.result],[["config/mcpServer/reload"],{kind:"done"}]);

const signedOut = {nextCursor:null,data:[entry("remote",{...remote,authStatus:"notLoggedIn"})]};
const signIn = run({action:"signIn",serverName:"remote"},[{authorizationUrl:"https://signin.example/authorize?state=1",loginId:"login"},signedOut]);
assert.deepEqual(signIn.calls,["mcpServer/oauth/login","mcpServerStatus/list"]);
assert.deepEqual(signIn.params[0],{name:"remote",threadId:"root"});
assert.ok(signIn.result.kind === "mcpServers");
assert.equal((signIn.result.servers[0] as Record<string,unknown>).signInUrl,"https://signin.example/authorize?state=1");
const offered = (authorizationUrl: string) => {
  const result = run({action:"signIn",serverName:"remote"},[{authorizationUrl},signedOut]).result;
  return result.kind === "mcpServers" && "signInUrl" in result.servers[0];
};
for (const url of ["https://signin.example","http://localhost:3000/a?b=1","http://127.0.0.1/a","http://[::1]:80/a"]) assert.ok(offered(url),url);
for (const url of ["file:///etc/passwd","http://localhost:65536/a","http://signin.example/a","http://localhost.example/a","http://localhost@signin.example.com/a","http://127.0.0.1.example","https://good.example@evil.example.com/"]) assert.ok(!offered(url),url);

const said = (toolsError: string) => {
  const result = run({action:"status"},[{nextCursor:null,data:[entry("x",{runtimeStatus:"failed",toolsError})]}]).result;
  return result.kind === "mcpServers" ? result.servers[0].error : undefined;
};
// Joined at run time so no scanner mistakes these samples for real keys.
const tail = "a1B2c3D4e5F6g7H8i9J0k1L2";
for (const key of [`sk-${tail}`,`ghp_${tail}`,`github_pat_${tail}`,`xoxb-${tail}`,`${["AI","za"].join("")}${tail}`,`AKIA${"ABCDEFGH12345678"}`,`eyJ${tail}.${tail}.${tail}`])
  assert.equal(said(`npx server ${key} exited`),"npx server [hidden] exited",key);
assert.equal(said("server --api-key abc --token 'x y' --port 80 exited with code 1"),"server --api-key [hidden] --token [hidden] --port 80 exited with code 1");
assert.equal(said("basic authentication is off"),"basic authentication is off");
for (const [path,shown] of [["C:\\Users\\Alice Doe\\srv\\a.js","~\\srv\\a.js"],["C:/Users/alice/srv","~/srv"],["/Users/alice/srv","~/srv"],["/home/alice","~"],["/mnt/c/Users/alice/srv","~/srv"],["/opt/app/home/x","/opt/app/home/x"]])
  assert.equal(said(`cannot open ${path} now`),`cannot open ${shown} now`);
for (const [words,shown] of [
  ["connect postgres://admin:hunter2@db.example.com:5432/app failed","connect postgres://db.example.com:5432 failed"],
  ["redis://:pw@cache refused","redis://cache refused"],
  ["wss://mcp.example/sse?api_key=live closed","wss://mcp.example closed"],
  ["cannot read file:///Users/alice/creds.json today","cannot read ~/creds.json today"],
  ["sent Authorization: Token abc def","sent Authorization: [hidden]"],
  ["X-Api-Key: abc","X-Api-Key: [hidden]"],
  ["used ApiKey abc1 here","used ApiKey [hidden] here"],
  ["DB_PASS=hunter2 npx server","DB_PASS=[hidden] npx server"],
  [`npm_${tail} glpat-${tail} hf_${tail}`,"[hidden] [hidden] [hidden]"],
  ["spawn C:\\Users\\Alice Doe ENOENT","spawn ~ ENOENT"],["open 'C:\\Users\\Alice Doe'","open '~'"],["in C:\\Users\\Alice van Doe\\x","in ~\\x"],
  // Keys without digits, in short pieces, and passwords or names that contain a separator.
  [`slack error: ${"xoxb"}-1234567890-1234567890-AbCdEfGhIjKlMnOpQrStUvWx`,"slack error: [hidden]"],
  [`rejected ${"ghp"}_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGhIj`,"rejected [hidden]"],
  [`invalid key ${"sk"}-proj-AbCdEfGhIjKlMnOpQrStUvWxYz`,"invalid key [hidden]"],
  [`invalid key ${"sk"}-abc12345-def12345-ghi12345-jkl12345`,"invalid key [hidden]"],
  ["Token AbCdEfGhIjKlMnOpQrSt failed","Token [hidden] failed"],
  ["dsn: user=alice pwd=MySuperSecretPassword","dsn: user=alice pwd=[hidden]"],
  ["connect postgres://admin:p/ass@db.example.com:5432/prod failed","connect postgres://db.example.com:5432 failed"],
  ["see https://a.example/x,\"postgres://u:p/w@db/x\" now","see https://a.example\"postgres://db\" now"],
  ["failed reading file:///C:/Users/Bob Doe/app/mcp.json","failed reading ~/app/mcp.json"],
  ["cannot read C:\\Users\\bob doe","cannot read ~"],
  ["get https://registry.example/@scope/server@1.0 failed","get https://registry.example failed"],
]) assert.equal(said(words),shown);
// The sentence that says what went wrong stays whole.
for (const plainWords of ["Token expired, sign in again","npx -y @modelcontextprotocol/server-filesystem@2.1.0 exited with code 1","Cannot find module './dist/index.js'",
  "x-request-id: req-12345 was refused","PORT=3000 NODE_ENV=production npx server","session 445d1dfb-ea9d-415f-8cb2-80a23f63aa07 ended",
  "at commit 24d32f3672a391eb00ecf9757d633f61892803a3","since 1765732753123","since 20261214T171913Z","npx @modelcontextprotocol/server-filesystem1234 exited",
  "basic connectivity check failed","ERR_MODULE_NOT_FOUND in StreamableHttpClientTransport","listen EADDRINUSE 127.0.0.1:3000","spawn uvx ENOENT","/home/alice failed to read src/main.py".replace("/home/alice","It")])
  assert.equal(said(plainWords),plainWords);
assert.doesNotMatch(String(said(`${" ".repeat(3990)}ghp_${tail}`)),/ghp_/);
assert.throws(() => hooks.runtimePlan(ctx,control({action:"toggle",serverName:"remote",enabled:false})));

const finished = (params: JsonValue) => plain(hooks.runtimeReduce(ctx,null,[{kind:"notification",method:"mcpServer/oauthLogin/completed",params}]).events)
  .flatMap(event => event.kind === "chatItem" ? [event.item.content] : []);
assert.deepEqual(finished({name:"remote",threadId:"root",loginId:"l",success:true}),["Signed in to remote. Codex can use its tools now."]);
assert.match(String(finished({name:"remote",threadId:"root",loginId:"l",success:false,error:"timed out"})[0]),/did not finish: timed out\. .*choose Sign in/);
assert.deepEqual(finished({name:"remote",threadId:"other",success:true}),[]);
console.log("runtime MCP: passed");

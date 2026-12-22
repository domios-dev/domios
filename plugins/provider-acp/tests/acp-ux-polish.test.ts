import assert from "node:assert/strict";
import type { JsonValue, Operation, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { configOptions, sessionSettings } from "../src/runtimeControls";
import { reduceStream, sanitizeSessionTitle, settleStream } from "../src/runtimeReduce";
import { runtimePlan, runtimeReduce, runtimeResponse, selectHostMcpServers, supportsHttpMcp } from "../src/runtime";

const baseCtx: RuntimeContext = {
  epoch: 1,
  cwd: "/work/project",
  hostVersion: "1.21.1",
  tabId: "acp-ux-polish",
  bindingNonce: "nonce-ux",
  settings: {},
  providerSettings: {},
  claimedSends: [],
  activeTurns: [],
  threadParents: [],
};

{
  const plan=runtimePlan(baseCtx,{kind:"initialize"});
  assert.equal(plan.action.kind,"request");
  if (plan.action.kind === "request") {
    const params=plan.action.call.params as {clientCapabilities:{session?:unknown}};
    assert.deepEqual(params.clientCapabilities.session,{compaction:{}});
  }
}

// 1. session_info_update.title sanitization, deduplication, and compaction coexistence.
{
  assert.equal(sanitizeSessionTitle("  Fix\u0007 login\nredirect\tbug  "), "Fix login redirect bug");
  assert.equal(sanitizeSessionTitle("   \u0000\u001f  "), undefined);
  assert.equal(sanitizeSessionTitle("a".repeat(100))?.length, 64);

  const ctx = { ...baseCtx, threadId: "session-title" };
  const titleFrame = (title: string, compaction?: Record<string, JsonValue>): RuntimeFrame => ({
    kind: "notification",
    method: "session/update",
    params: {
      sessionId: "session-title",
      update: {
        sessionUpdate: "session_info_update",
        title,
        ...(compaction ? { _meta: { "opencode/compaction": compaction } } : {}),
      },
    },
  });
  const first = reduceStream(ctx, null, [titleFrame("  Fix\tauth\u0007 flow  ", { messageId: "cmp-1", status: "completed" })], { prompt: 1, replay: 0, loading: false });
  assert.deepEqual(
    first.events.filter(event => event.kind === "sessionTitle" || event.kind === "contextCompacted"),
    [
      { kind: "sessionTitle", threadId: "session-title", title: "Fix auth flow" },
      { kind: "contextCompacted", threadId: "session-title", itemId: "cmp-1" },
    ],
  );
  const dup = reduceStream(ctx, first.state, [titleFrame("Fix auth flow")], { prompt: 1, replay: 0, loading: false });
  assert.equal(dup.events.some(event => event.kind === "sessionTitle"), false, "identical title does not re-emit");
  const updated = reduceStream(ctx, dup.state, [titleFrame("Auth flow verified")], { prompt: 1, replay: 0, loading: false });
  assert.deepEqual(
    updated.events.filter(event => event.kind === "sessionTitle"),
    [{ kind: "sessionTitle", threadId: "session-title", title: "Auth flow verified" }],
  );
}

{
  const ctx={...baseCtx,threadId:"native-lifecycle"};
  const cursor={prompt:1,replay:0,loading:false};
  const update=(fields:Record<string,JsonValue>):RuntimeFrame=>({kind:"notification",method:"session/update",params:{sessionId:ctx.threadId,update:fields}});
  const start=update({sessionUpdate:"compaction_update",compactionId:"native-id",status:"in_progress"});
  const chunk=update({sessionUpdate:"compaction_summary_chunk",compactionId:"native-id",content:{type:"text",text:"opaque native summary"}});
  const started=reduceStream(ctx,null,[start,start,chunk,chunk],cursor);
  assert.equal(started.events.filter(event=>event.kind === "contextCompacted").length,0);
  assert.equal(started.events.filter(event=>event.kind === "turnState" && event.detail === "compacting").length,1);
  const unknown=reduceStream(ctx,started.state,[update({sessionUpdate:"compaction_update",compactionId:"native-id",status:"unknown"})],cursor);
  assert.equal(unknown.events.some(event=>event.kind === "contextCompacted"),false);
  const completed=reduceStream(ctx,unknown.state,[update({sessionUpdate:"compaction_update",compactionId:"native-id",status:"completed"}),chunk,update({sessionUpdate:"compaction_update",compactionId:"native-id",status:"completed"})],cursor);
  assert.deepEqual(completed.events.filter(event=>event.kind === "contextCompacted"),[{kind:"contextCompacted",threadId:ctx.threadId,itemId:"native-id"}]);
  const replay=reduceStream(ctx,null,[update({sessionUpdate:"session_info_update",_meta:{"opencode/compaction":{messageId:"native-id",status:"completed"}}})],{...cursor,loading:true});
  assert.deepEqual(replay.events.filter(event=>event.kind === "contextCompacted"),completed.events.filter(event=>event.kind === "contextCompacted"));
  for(const status of ["failed","cancelled"] as const) {
    const failed=reduceStream(ctx,started.state,[update({sessionUpdate:"compaction_update",compactionId:"native-id",status}),update({sessionUpdate:"compaction_update",compactionId:"native-id",status})],cursor);
    assert.equal(failed.events.some(event=>event.kind === "contextCompacted"),false);
    assert.equal(failed.events.filter(event=>event.kind === "turnState" && event.detail === (status === "cancelled" ? "interrupted" : "failed")).length,1);
    const late=reduceStream(ctx,failed.state,[update({sessionUpdate:"compaction_update",compactionId:"native-id",status:"completed"})],cursor);
    assert.equal(late.events.some(event=>event.kind === "contextCompacted"),false);
  }
  let bounded:JsonValue=null;
  for(let index=0;index<40;index++) {
    bounded=reduceStream(ctx,bounded,[update({sessionUpdate:"compaction_update",compactionId:`${index}-${"x".repeat(4000)}`,status:"failed"})],cursor).state;
    assert.ok(Buffer.byteLength(JSON.stringify(bounded))<47000,"native compaction status identities retain the existing stream-state budget");
  }
}

// 2. configOptions: boolean toggles, grouped selects, and descriptions.
{
  const parsed = configOptions([
    {
      id: "web_search",
      name: "Web search",
      description: "Allow live web queries",
      type: "boolean",
      currentValue: true,
    },
    {
      id: "sandbox_profile",
      name: "Sandbox",
      description: "Execution boundary",
      type: "select",
      currentValue: "workspace",
      options: [
        {
          group: "local",
          name: "Local",
          options: [
            { value: "workspace", name: "Workspace only", description: "Confine writes to repo" },
            { value: "read_only", name: "Read only", description: "No file writes" },
          ],
        },
        {
          group: "elevated",
          name: "Elevated",
          options: [
            { value: "full", name: "Full access", description: "Unrestricted tools" },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(parsed, [
    {
      id: "web_search",
      name: "Web search",
      kind: "boolean",
      description: "Allow live web queries",
      currentValue: "true",
      options: [],
    },
    {
      id: "sandbox_profile",
      name: "Sandbox",
      description: "Execution boundary",
      currentValue: "workspace",
      options: [
        { value: "workspace", name: "Workspace only", description: "Confine writes to repo", group: "Local" },
        { value: "read_only", name: "Read only", description: "No file writes", group: "Local" },
        { value: "full", name: "Full access", description: "Unrestricted tools", group: "Elevated" },
      ],
    },
  ]);

  // End-to-end boolean toggle through runtimePlan -> session/set_config_option.
  const ctx = { ...baseCtx, tabId: "bool-control" };
  const initOp: Operation = { kind: "initialize" };
  const initPlan = runtimePlan(ctx, initOp);
  runtimeResponse(ctx, initOp, initPlan.state, { kind: "success", value: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  const openOp: Operation = { kind: "openThread", instructions: "", settings: {} };
  const openPlan = runtimePlan(ctx, openOp);
  const loaded = runtimeResponse(ctx, openOp, openPlan.state, {
    kind: "success",
    value: {
      sessionId: "sess-bool",
      configOptions: [{ id: "web_search", name: "Web search", type: "boolean", currentValue: false }],
    },
  });
  assert.equal(loaded.kind, "complete");
  const bound = { ...ctx, threadId: "sess-bool" };
  const toggleOp: Operation = { kind: "control", threadId: "sess-bool", action: "config", value: { id: "web_search", value: "true" } };
  const togglePlan = runtimePlan(bound, toggleOp);
  assert.deepEqual(togglePlan.action, {
    kind: "request",
    call: {
      method: "session/set_config_option",
      params: { sessionId: "sess-bool", configId: "web_search", type: "boolean", value: true },
    },
  });
  const invalidToggle = runtimePlan(bound, { kind: "control", threadId: "sess-bool", action: "config", value: { id: "web_search", value: "maybe" } });
  assert.equal(invalidToggle.action.kind, "refused");
  assert.deepEqual(
    sessionSettings({ configOptions: [{ id: "web_search", name: "Web search", type: "boolean", currentValue: true }] }).configOptions?.[0],
    { id: "web_search", name: "Web search", kind: "boolean", currentValue: "true", options: [] },
  );
}

// 3. Calm stopReason (max_tokens, max_turn_requests, refusal) vs normal end_turn.
{
  const cases = [
    ["max_tokens", "Stopped at output limit"],
    ["max_turn_requests", "Stopped at turn limit"],
    ["refusal", "Agent refused this request"],
  ] as const;
  for (const [reason, label] of cases) {
    const ctx = { ...baseCtx, threadId: `sess-${reason}` };
    const streamed = reduceStream(ctx, null, [{
      kind: "notification",
      method: "session/update",
      params: { sessionId: ctx.threadId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial" } } },
    }], { prompt: 1, replay: 0, loading: false });
    const settled = settleStream(ctx, streamed.state, reason);
    const stopItem = settled.events.find(event => event.kind === "chatItem" && event.item.systemSubtype === "turn_stop_reason");
    assert.ok(stopItem && stopItem.kind === "chatItem", `${reason} emits turn_stop_reason row`);
    assert.deepEqual(stopItem.item.toolInput, { stopReason: reason });
    assert.equal(stopItem.item.content, label);
    assert.deepEqual(
      settled.events.find(event => event.kind === "turnState"),
      { kind: "turnState", threadId: ctx.threadId, turnId: `${ctx.threadId}:turn:1`, state: "idle" },
    );
  }
  const normalCtx = { ...baseCtx, threadId: "sess-end-turn" };
  const normalStream = reduceStream(normalCtx, null, [], { prompt: 1, replay: 0, loading: false });
  const normalSettled = settleStream(normalCtx, normalStream.state, "end_turn");
  assert.equal(normalSettled.events.some(event => event.kind === "chatItem" && event.item.systemSubtype === "turn_stop_reason"), false);

  const errorWithReasonCtx = { ...baseCtx, threadId: "sess-error-reason" };
  const errorStream = reduceStream(errorWithReasonCtx, null, [], { prompt: 1, replay: 0, loading: false });
  const errorWithReason = settleStream(errorWithReasonCtx, errorStream.state, "error", undefined, undefined, "connect ECONNREFUSED 127.0.0.1:18084");
  const errorRow = errorWithReason.events.find(event => event.kind === "chatItem" && event.item.systemSubtype === "turn_stop_reason");
  assert.ok(errorRow && errorRow.kind === "chatItem");
  assert.equal(errorRow.item.content, "connect ECONNREFUSED 127.0.0.1:18084");
  assert.deepEqual(errorRow.item.toolInput, { stopReason: "error", reason: "connect ECONNREFUSED 127.0.0.1:18084" });

  const errorNoReasonCtx = { ...baseCtx, threadId: "sess-error-empty" };
  const emptyErrorStream = reduceStream(errorNoReasonCtx, null, [], { prompt: 1, replay: 0, loading: false });
  const errorNoReason = settleStream(errorNoReasonCtx, emptyErrorStream.state, "error");
  const emptyRow = errorNoReason.events.find(event => event.kind === "chatItem" && event.item.systemSubtype === "turn_stop_reason");
  assert.ok(emptyRow && emptyRow.kind === "chatItem");
  assert.equal(emptyRow.item.content, "");
  assert.deepEqual(emptyRow.item.toolInput, { stopReason: "error" });

  const unknownStopCtx = { ...baseCtx, threadId: "sess-unknown-stop" };
  const unknownStopStream = reduceStream(unknownStopCtx, null, [], { prompt: 1, replay: 0, loading: false });
  const unknownStop = settleStream(unknownStopCtx, unknownStopStream.state, "custom_vendor_noop");
  assert.equal(unknownStop.events.some(event => event.kind === "chatItem" && event.item.systemSubtype === "turn_stop_reason"), false);
}

// 4. Under-the-hood HTTP MCP selection and automatic stdio fallback.
{
  assert.equal(supportsHttpMcp({ mcpCapabilities: { http: true } }), true);
  assert.equal(supportsHttpMcp({ mcpCapabilities: { http: false } }), false);
  assert.equal(supportsHttpMcp({}), false);

  const stdioOnlyCtx: RuntimeContext = {
    ...baseCtx,
    tabId: "mcp-stdio",
    hostMcp: { name: "domios", command: "/bin/domios", args: ["mcp", "serve"], env: { B: "2", A: "1" } },
  };
  assert.deepEqual(selectHostMcpServers(stdioOnlyCtx, { mcpCapabilities: { http: true } }), {
    transport: "stdio",
    servers: [{ name: "domios", command: "/bin/domios", args: ["mcp", "serve"], env: [{ name: "A", value: "1" }, { name: "B", value: "2" }] }],
  });

  const httpCtx: RuntimeContext = {
    ...stdioOnlyCtx,
    tabId: "mcp-http",
    hostMcp: {
      ...stdioOnlyCtx.hostMcp!,
      http: { url: "http://127.0.0.1:7686/api/mcp", headers: { "X-Tab": "own", Authorization: "Bearer tok" } },
    },
  };
  assert.deepEqual(selectHostMcpServers(httpCtx, { mcpCapabilities: { http: true } }), {
    transport: "http",
    servers: [{
      type: "http",
      name: "domios",
      url: "http://127.0.0.1:7686/api/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok" }, { name: "X-Tab", value: "own" }],
    }],
  });
  assert.equal(selectHostMcpServers(httpCtx, { mcpCapabilities: { http: false } }).transport, "stdio");

  // Runtime falls back from HTTP MCP to stdio on session/new error before dropping MCP altogether.
  const initOp: Operation = { kind: "initialize" };
  const initPlan = runtimePlan(httpCtx, initOp);
  runtimeResponse(httpCtx, initOp, initPlan.state, {
    kind: "success",
    value: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] },
  });
  const openOp: Operation = { kind: "openThread", instructions: "", settings: {} };
  const openPlan = runtimePlan(httpCtx, openOp);
  assert.equal(openPlan.action.kind, "request");
  if (openPlan.action.kind === "request") {
    assert.deepEqual((openPlan.action.call.params as { mcpServers: JsonValue[] }).mcpServers[0], {
      type: "http",
      name: "domios",
      url: "http://127.0.0.1:7686/api/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok" }, { name: "X-Tab", value: "own" }],
    });
  }
  const fallbackToStdio = runtimeResponse(httpCtx, openOp, openPlan.state, { kind: "error", error: { code: -32603, message: "http mcp rejected" } });
  assert.equal(fallbackToStdio.kind, "continue");
  if (fallbackToStdio.kind === "continue" && fallbackToStdio.plan.action.kind === "request") {
    assert.deepEqual((fallbackToStdio.plan.action.call.params as { mcpServers: JsonValue[] }).mcpServers[0], {
      name: "domios",
      command: "/bin/domios",
      args: ["mcp", "serve"],
      env: [{ name: "A", value: "1" }, { name: "B", value: "2" }],
    });
  }
}

// 5. session/resume falls back to session/load when loadSession is advertised, and refuses if session/load also fails.
{
  const resumeCtx = { ...baseCtx, tabId: "resume-load-fallback", threadId: "opaque-thread-1" };
  const initOp: Operation = { kind: "initialize" };
  const initPlan = runtimePlan(resumeCtx, initOp);
  runtimeResponse(resumeCtx, initOp, initPlan.state, {
    kind: "success",
    value: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      authMethods: [],
    },
  });
  const resumeOp: Operation = { kind: "resumeThread", threadId: "opaque-thread-1", instructions: "", settings: {} };
  const resumePlan = runtimePlan(resumeCtx, resumeOp);
  assert.equal(resumePlan.action.kind, "request");
  if (resumePlan.action.kind === "request") {
    assert.equal(resumePlan.action.call.method, "session/resume");
  }
  const fallback = runtimeResponse(resumeCtx, resumeOp, resumePlan.state, {
    kind: "error",
    error: { code: -32603, message: "opaque transient resume failure" },
  });
  assert.equal(fallback.kind, "continue");
  if (fallback.kind === "continue") {
    assert.equal(fallback.plan.action.kind, "request");
    if (fallback.plan.action.kind === "request") {
      assert.equal(fallback.plan.action.call.method, "session/load");
      assert.equal((fallback.plan.action.call.params as { sessionId: string }).sessionId, "opaque-thread-1");
    }
    const refusedAfterLoad = runtimeResponse(resumeCtx, resumeOp, fallback.plan.state, {
      kind: "error",
      error: { code: -32603, message: "opaque load failure" },
    });
    assert.equal(refusedAfterLoad.kind, "refused");
    if (refusedAfterLoad.kind === "refused") {
      assert.equal(refusedAfterLoad.reason.code, "session_load_refused");
    }
  }
}

// 6. session/prompt RPC errors preserve real details from error.data and stay empty when none was given.
{
  const errCtx = { ...baseCtx, tabId: "prompt-error-reason" };
  const initOp: Operation = { kind: "initialize" };
  const initPlan = runtimePlan(errCtx, initOp);
  runtimeResponse(errCtx, initOp, initPlan.state, {
    kind: "success",
    value: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
  });
  const openOp: Operation = { kind: "openThread", instructions: "", settings: {} };
  const openPlan = runtimePlan(errCtx, openOp);
  runtimeResponse(errCtx, openOp, openPlan.state, { kind: "success", value: { sessionId: "sess-err" } });
  const bound = { ...errCtx, threadId: "sess-err" };

  const submit1: Operation = { kind: "submitTurn", threadId: "sess-err", sendId: "s-1", input: { text: "hi", attachments: [] }, settings: {} };
  const plan1 = runtimePlan(bound, submit1);
  const res1 = runtimeResponse(bound, submit1, plan1.state, {
    kind: "error",
    error: { code: -32603, message: "Internal error", data: { details: "connect ECONNREFUSED 127.0.0.1:18084" } },
  });
  assert.equal(res1.kind, "refused");
  if (res1.kind === "refused") {
    assert.equal(res1.reason.code, "provider_refused");
    assert.equal(res1.reason.message, "connect ECONNREFUSED 127.0.0.1:18084");
  }

  const submit2: Operation = { kind: "submitTurn", threadId: "sess-err", sendId: "s-2", input: { text: "again", attachments: [] }, settings: {} };
  const plan2 = runtimePlan(bound, submit2);
  const res2 = runtimeResponse(bound, submit2, plan2.state, {
    kind: "error",
    error: { code: -32603, message: "" },
  });
  assert.equal(res2.kind, "refused");
  if (res2.kind === "refused") {
    assert.equal(res2.reason.code, "provider_refused");
    assert.equal(res2.reason.message, "");
  }

  const submit3: Operation = { kind: "submitTurn", threadId: "sess-err", sendId: "s-3", input: { text: "bare-data", attachments: [] }, settings: {} };
  const plan3 = runtimePlan(bound, submit3);
  const res3 = runtimeResponse(bound, submit3, plan3.state, {
    kind: "error",
    error: { code: -32603, message: "Internal error", data: "raw stack trace line 1\nraw stack trace line 2" },
  });
  assert.equal(res3.kind, "refused");
  if (res3.kind === "refused") {
    assert.equal(res3.reason.message, "Internal error");
  }

  const submit4: Operation = { kind: "submitTurn", threadId: "sess-err", sendId: "s-4", input: { text: "multiline-long", attachments: [] }, settings: {} };
  const plan4 = runtimePlan(bound, submit4);
  const longLine = `first line ${"x".repeat(400)}\nsecond line secret`;
  const res4 = runtimeResponse(bound, submit4, plan4.state, {
    kind: "error",
    error: { code: -32603, message: "Internal error", data: { details: longLine } },
  });
  assert.equal(res4.kind, "refused");
  if (res4.kind === "refused") {
    assert.equal(res4.reason.message.includes("\n"), false);
    assert.equal(res4.reason.message.includes("second line"), false);
    assert.ok(res4.reason.message.length <= 300);
  }

  const submit5: Operation = { kind: "submitTurn", threadId: "sess-err", sendId: "s-5", input: { text: "auth", attachments: [] }, settings: {} };
  const plan5 = runtimePlan(bound, submit5);
  const res5 = runtimeResponse(bound, submit5, plan5.state, {
    kind: "error",
    error: { code: -32000, message: "Sign in required", data: { details: "https://login.example/device?code=SECRET-123" } },
  });
  assert.equal(res5.kind, "refused");
  if (res5.kind === "refused") {
    assert.equal(res5.reason.code, "authentication_required");
    assert.equal(res5.reason.message, "Sign in required");
  }
}

// 7. Turnless interrupt (session/cancel) is permitted while ACP native compaction is running and refused after it settles.
{
  const cmpCtx = { ...baseCtx, tabId: "acp-compact-stop" };
  const initOp: Operation = { kind: "initialize" };
  const initPlan = runtimePlan(cmpCtx, initOp);
  runtimeResponse(cmpCtx, initOp, initPlan.state, {
    kind: "success",
    value: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
  });
  const openOp: Operation = { kind: "openThread", instructions: "", settings: {} };
  const openPlan = runtimePlan(cmpCtx, openOp);
  runtimeResponse(cmpCtx, openOp, openPlan.state, { kind: "success", value: { sessionId: "sess-acp-cmp" } });
  const bound = { ...cmpCtx, threadId: "sess-acp-cmp" };
  runtimeReduce(bound, null, [{
    kind: "notification",
    method: "session/update",
    params: {
      sessionId: "sess-acp-cmp",
      update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] },
    },
  }]);

  assert.equal(runtimePlan(bound, { kind: "interrupt", threadId: "sess-acp-cmp" }).action.kind, "refused");
  const compactOp: Operation = { kind: "control", threadId: "sess-acp-cmp", action: "compact", value: { typed: false } };
  const compactPlan = runtimePlan(bound, compactOp);
  assert.equal(compactPlan.action.kind, "request");

  const cancelPlan = runtimePlan(bound, { kind: "interrupt", threadId: "sess-acp-cmp" });
  assert.equal(cancelPlan.action.kind, "notification");
  if (cancelPlan.action.kind === "notification") {
    assert.equal(cancelPlan.action.notification.method, "session/cancel");
  }

  runtimeResponse(bound, compactOp, compactPlan.state, {
    kind: "error",
    error: { code: -32603, message: "cancelled" },
  });
  assert.equal(runtimePlan(bound, { kind: "interrupt", threadId: "sess-acp-cmp" }).action.kind, "refused");
}

console.log("✓ ACP UX polish: auto-title, boolean/grouped configOptions, calm stopReason, HTTP MCP fallback, and resume->load fallback");

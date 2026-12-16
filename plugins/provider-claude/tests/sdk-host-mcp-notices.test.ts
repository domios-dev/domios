import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { DIRECT_LOCAL_OWNER_ORIGIN } from "../sdk-host/environment.mjs";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const padRoot = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-mcp-notices-"));
const makePad = (name: string) => {
  const dir = path.join(padRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

async function startWithPad(padDir: string, extraEnv: Record<string, string> = {}) {
  const base = await liveTurn();
  const baseEnv = (base.mgr as any).env;
  await base.mgr.close();
  return liveTurn({
    env: { ...baseEnv, CODETERM_PAD_DIR: padDir, ...extraEnv },
  });
}

const mcpNotices = (events: any[]) => events.filter((e) => e.method === "session/notice");

const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);

test("same failed set on repeated init emits once", async () => {
  const t = await startWithPad(makePad("same-set"));
  await t.acceptUser();
  const init = { model: "m", permissionMode: "default", mcp_servers: [{ name: "docs", status: "failed", source: "user" }] };
  t.live.emit({ type: "system", subtype: "init", ...init });
  t.live.emit({ type: "system", subtype: "init", ...init });
  await tick();
  assert.equal(mcpNotices(t.events).length, 1);
  await t.mgr.close();
});

test("flapping server (failed -> pending -> connected -> failed) is told at most once", async () => {
  const t = await startWithPad(makePad("flapping"));
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [{ name: "docs", status: "failed", source: "user" }] });
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [{ name: "docs", status: "pending", source: "user" }] });
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [{ name: "docs", status: "connected", source: "user" }] });
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [{ name: "docs", status: "failed", source: "user" }] });
  await tick();
  assert.equal(mcpNotices(t.events).length, 1, "flapping server must never be told a second time");
  await t.mgr.close();
});

test("changing failed set tells each server at most once without repeating prior servers", async () => {
  const t = await startWithPad(makePad("changing-set"));
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "github", status: "failed", source: "user" },
  ] });
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "github", status: "pending", source: "user" },
  ] });
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "github", status: "failed", source: "user" },
  ] });
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "github", status: "failed", source: "user" },
    { name: "jira", status: "failed", source: "user" },
  ] });
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "github", status: "failed", source: "user" },
    { name: "jira", status: "failed", source: "user" },
  ] });
  await tick();
  const shown = mcpNotices(t.events).map((e) => e.params.message as string);
  assert.equal(shown.length, 2, `expected 2 notices (docs+github, then jira only), got ${JSON.stringify(shown)}`);
  assert.match(shown[0], /docs, github/);
  assert.match(shown[1], /jira/);
  assert.doesNotMatch(shown[1], /docs|github/);
  await t.mgr.close();
});

test("host restart and resumeSession between messages never repeat previously told MCP servers", async () => {
  const padDir = makePad("restart-resume");
  const first = await startWithPad(padDir);
  await first.acceptUser();
  first.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "github", status: "failed", source: "user" },
  ] });
  await tick();
  assert.equal(mcpNotices(first.events).length, 1);
  first.ownResult();
  await first.turn;
  // Same host process, explicit session/resume on the same chat.
  await first.mgr.handle("session/resume", { threadId: SID, cwd: (first.mgr as any).session.cwd });
  const nextPrompt = first.nextUser();
  const secondTurn = first.mgr.handle("turn/start", {
    prompt: "after resume", turnId: "t2", sendId: "s2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const u2 = await nextPrompt;
  const live2 = first.queries.at(-1);
  live2.emit({ type: "user", isReplay: true, uuid: u2.uuid, parent_tool_use_id: null, message: u2.message });
  live2.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "github", status: "failed", source: "user" },
    { name: "docs", status: "failed", source: "user" },
  ] });
  live2.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: u2.uuid, user_message_uuids: [u2.uuid] });
  await secondTurn;
  assert.equal(mcpNotices(first.events).length, 1, "session/resume on same host must not repeat failed servers");
  await first.mgr.close();

  // Brand-new host process on the same tab padDir (full host / daemon restart).
  const restarted = await startWithPad(padDir);
  await restarted.acceptUser();
  restarted.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "github", status: "failed", source: "user" },
  ] });
  await tick();
  assert.equal(mcpNotices(restarted.events).length, 0, "restarted host must not repeat failed servers already told in this chat");
  restarted.ownResult();
  await restarted.turn;
  await restarted.mgr.close();
});

test("model switch and account switch between turns never repeat told servers", async () => {
  const padDir = makePad("model-account-switch");
  const t = await startWithPad(padDir);
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "init", model: "sonnet", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
  ] });
  await tick();
  t.ownResult();
  await t.turn;
  assert.equal(mcpNotices(t.events).length, 1);

  // Model switch forces a fresh query on turn 2; server flaps pending -> failed.
  await t.mgr.handle("session/setModel", { model: "opus" });
  const p2 = t.nextUser();
  const turn2 = t.mgr.handle("turn/start", {
    prompt: "after model switch", turnId: "t2", sendId: "s2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const u2 = await p2;
  const q2 = t.queries.at(-1);
  q2.emit({ type: "user", isReplay: true, uuid: u2.uuid, parent_tool_use_id: null, message: u2.message });
  q2.emit({ type: "system", subtype: "init", model: "opus", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "pending", source: "user" },
  ] });
  q2.emit({ type: "system", subtype: "init", model: "opus", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
  ] });
  q2.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: u2.uuid, user_message_uuids: [u2.uuid] });
  await turn2;
  assert.equal(mcpNotices(t.events).length, 1, "model switch + flapping init must not repeat docs");
  await t.mgr.close();

  // Account switch restarts host on the same padDir for the same session.
  const switched = await startWithPad(padDir, { DOMIOS_RUNTIME_ACCOUNT_ID: "acct-2" });
  await switched.acceptUser();
  switched.live.emit({ type: "system", subtype: "init", model: "opus", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
  ] });
  await tick();
  assert.equal(mcpNotices(switched.events).length, 0, "account switch restart must not repeat docs");
  switched.ownResult();
  await switched.turn;
  await switched.mgr.close();
});

test("claude.ai connectors and connecting/recovered servers make no chat noise while user servers do once", async () => {
  const t = await startWithPad(makePad("connectors"));
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "Notion", status: "failed", source: "claudeai" },
    { name: "Google Docs", status: "needs-auth", source: "claudeai" },
    { name: "claude.ai Google Drive", status: "failed" },
    { name: "RemoteProxy", status: "failed", config: { type: "claudeai-proxy" } },
    { name: "slow-local", status: "pending", source: "user" },
    { name: "ok-local", status: "connected", source: "user" },
    { name: "claude.ai custom-user-server", status: "failed", source: "user" },
  ] });
  await tick();
  const shown = mcpNotices(t.events).map((e) => e.params.message as string);
  assert.equal(shown.length, 1, `only user-configured failed server should be reported, got ${JSON.stringify(shown)}`);
  assert.match(shown[0], /claude\.ai custom-user-server/);
  assert.doesNotMatch(shown[0], /Notion|Google Docs|Google Drive|RemoteProxy|slow-local|ok-local/);
  await t.mgr.close();
});

test("other standing notices (sayOnce and full-access-disallowed) persist across restart and runtimeReduce never bumps keyed rows", async () => {
  const padDir = makePad("standing-notices");
  const first = await startWithPad(padDir);
  await first.acceptUser();
  (first.mgr as any).session.permissionMode = "bypassPermissions";
  first.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [] });
  first.live.emit({ type: "system", subtype: "informational", level: "warning", content: "Setting x is not valid" });
  first.live.emit({ type: "system", subtype: "notification", priority: "high", text: "Update needed" });
  await tick();
  assert.equal(mcpNotices(first.events).length, 3);
  first.ownResult();
  await first.turn;
  await first.mgr.close();

  const second = await startWithPad(padDir);
  await second.acceptUser();
  (second.mgr as any).session.permissionMode = "bypassPermissions";
  second.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [] });
  second.live.emit({ type: "system", subtype: "informational", level: "warning", content: "Setting x is not valid" });
  second.live.emit({ type: "system", subtype: "notification", priority: "high", text: "Update needed" });
  await tick();
  assert.equal(mcpNotices(second.events).length, 0, "standing sayOnce and full-access notices must not repeat after restart");
  second.ownResult();
  await second.turn;
  await second.mgr.close();

  // runtimeReduce suppresses duplicate keyed session/notice frames (no notice event, no chatItem bump).
  const ctx = { tabId: "tab", epoch: 1, bindingNonce: "n", threadId: SID, activeTurnId: "t1", claimedSends: [], threadParents: [], activeTurns: [] } as unknown as RuntimeContext;
  const f1 = { kind: "notification", method: "session/notice", params: { threadId: SID, key: "k1", message: "The MCP server docs did not start.", timestamp: "2026-01-01T00:00:01.000Z" } };
  const f2 = { kind: "notification", method: "session/notice", params: { threadId: SID, key: "k1", message: "The MCP server docs did not start.", timestamp: "2026-01-01T00:05:00.000Z" } };
  const r1 = runtimeReduce(ctx, null, [f1] as any);
  assert.equal(r1.events.filter((e: any) => e.kind === "chatItem").length, 1);
  assert.equal(r1.events.filter((e: any) => e.kind === "notice").length, 1);
  const r2 = runtimeReduce(ctx, r1.state, [f2] as any);
  assert.equal(r2.events.length, 0, "duplicate keyed notice in runtimeReduce must emit neither notice nor chatItem");
});

test("non-owner turn and new chat (/clear) follow per-chat isolation without repeating", async () => {
  const padDir = makePad("non-owner-and-clear");
  const t = await startWithPad(padDir);
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "Notion", status: "failed", source: "claudeai" },
  ] });
  await tick();
  assert.equal(mcpNotices(t.events).length, 1);
  t.ownResult();
  await t.turn;

  // Non-owner turn runs a one-shot query with claude.ai servers disabled, then owner turn runs again.
  const pAgent = t.nextUser();
  const nonOwner = t.mgr.handle("turn/start", {
    prompt: "agent ping", turnId: "t-agent", sendId: "send-agent", hostTurnOrigin: "agent",
  });
  const uAgent = await pAgent;
  const qAgent = t.queries.at(-1);
  qAgent.emit({ type: "user", isReplay: true, uuid: uAgent.uuid, parent_tool_use_id: null, message: uAgent.message });
  qAgent.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
  ] });
  qAgent.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: uAgent.uuid, user_message_uuids: [uAgent.uuid] });
  qAgent.end();
  await nonOwner;

  const pOwner2 = t.nextUser();
  const owner2 = t.mgr.handle("turn/start", {
    prompt: "owner again", turnId: "t-owner-2", sendId: "send-owner-2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const uOwner2 = await pOwner2;
  const qOwner2 = t.queries.at(-1);
  qOwner2.emit({ type: "user", isReplay: true, uuid: uOwner2.uuid, parent_tool_use_id: null, message: uOwner2.message });
  qOwner2.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
    { name: "Notion", status: "failed", source: "claudeai" },
  ] });
  qOwner2.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: uOwner2.uuid, user_message_uuids: [uOwner2.uuid] });
  await owner2;
  assert.equal(mcpNotices(t.events).length, 1, "non-owner turn + owner return must not repeat docs or claude.ai connectors");

  // Starting a brand-new chat (/clear) on the same pad gets its own sessionId and tells once.
  const started = await t.mgr.handle("session/start", { cwd: (t.mgr as any).session.cwd });
  const newSid = started.threadId;
  const pNew = t.nextUser();
  const newChatTurn = t.mgr.handle("turn/start", {
    prompt: "fresh chat", turnId: "t-new", sendId: "send-new-chat", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const uNew = await pNew;
  const qNew = t.queries.at(-1);
  qNew.emit({ session_id: newSid, type: "user", isReplay: true, uuid: uNew.uuid, parent_tool_use_id: null, message: uNew.message });
  qNew.emit({ session_id: newSid, type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
  ] });
  qNew.emit({ session_id: newSid, type: "system", subtype: "init", model: "m", permissionMode: "default", mcp_servers: [
    { name: "docs", status: "failed", source: "user" },
  ] });
  qNew.emit({ session_id: newSid, type: "result", subtype: "success", is_error: false, user_message_uuid: uNew.uuid, user_message_uuids: [uNew.uuid] });
  await newChatTurn;
  assert.equal(mcpNotices(t.events).filter((e) => e.params.threadId === newSid).length, 1, "new chat (/clear) reports failed server once");
  await t.mgr.close();
});

let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`PASS: ${name}`);
  } catch (error: any) {
    failed += 1;
    console.error(`FAIL: ${name}\n  ${String(error?.message ?? error).split("\n").slice(0, 6).join("\n  ")}`);
  }
}
fs.rmSync(padRoot, { recursive: true, force: true });
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log("mcp notices: ok");

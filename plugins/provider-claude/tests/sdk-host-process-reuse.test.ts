import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildQueryCompatibilityFingerprint,
  compareQueryFingerprints,
} from "../sdk-host/controls.mjs";
import {
  DIRECT_LOCAL_OWNER_ORIGIN,
  OWNER_ORIGIN,
} from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { cleanup, liveTurn, SID, tmpDir } from "./fixtures/live-turn";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function idleWithBackground({ promptSuggestions = false }: { promptSuggestions?: boolean } = {}) {
  const t = await liveTurn({ suggestionTailTimeoutMs: 50 });
  const env = (t.mgr as any).env;
  await t.acceptUser();
  t.live.emit({
    type: "system",
    subtype: "task_started",
    task_id: "render-1",
    tool_use_id: "toolu_render",
    task_type: "local_bash",
    description: "blender render",
  });
  t.live.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "render-1", task_type: "local_bash", description: "blender render", status: "running" }],
  });
  t.ownResult();
  await t.turn;
  t.events.length = 0;

  // If the first turn needed promptSuggestions=true, run a fresh turn before starting background work.
  if (promptSuggestions) {
    t.live.emit({ type: "system", subtype: "task_notification", task_id: "render-1", status: "completed", summary: "done" });
    await tick();
    await (t.mgr as any).reusableQuery?.close("cancelled");
    await tick();
    const u = t.nextUser();
    const p = t.mgr.handle("turn/start", {
      prompt: "desktop start",
      turnId: "t-desktop-0",
      sendId: "s-desktop-0",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    const user: any = await u;
    const active = t.queries.at(-1);
    active.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
    active.emit({
      type: "system",
      subtype: "task_started",
      task_id: "render-1",
      tool_use_id: "toolu_render",
      task_type: "local_bash",
      description: "blender render",
    });
    active.emit({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "render-1", task_type: "local_bash", description: "blender render", status: "running" }],
    });
    active.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
    await p;
    t.events.length = 0;
  }

  const runTurn = async (params: Record<string, unknown>) => {
    const received = t.nextUser();
    const turn = t.mgr.handle("turn/start", params);
    const user: any = await Promise.race([received, turn.then(() => null)]);
    const active = t.queries.at(-1);
    if (user) {
      active.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
      active.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
    }
    return { result: await turn, active };
  };

  return { ...t, env, runTurn, activeQuery: () => t.queries.at(-1) };
}

try {
  // 1. Desktop -> phone -> agent report -> desktop with background work alive:
  //    one process, task stays alive, no yellow notice, phone/agent get no suggestion.
  for (const withSuggestions of [true, false]) {
    const t = await idleWithBackground({ promptSuggestions: withSuggestions });
    const startQueries = t.queries.length;
    const processBefore = t.activeQuery();

    const phone = await t.runTurn({
      prompt: "status from phone",
      turnId: "t-phone",
      sendId: "s-phone",
      promptSuggestions: false,
      hostTurnOrigin: OWNER_ORIGIN,
    });
    assert.equal(t.queries.length, startQueries, `phone turn must reuse process (suggestions=${withSuggestions})`);
    assert.equal(phone.active, processBefore);
    assert.equal(processBefore.closed, false);
    // Even if Claude emits a suggestion on a phone turn, Domios must not forward it.
    processBefore.emit({ type: "prompt_suggestion", suggestion: "Should not appear on phone turn" });
    await tick();
    assert.equal(t.events.some((e) => e.method === "prompt/suggestion"), false);

    const agent = await t.runTurn({
      prompt: "<domios from=\"tab\">Worker done</domios>",
      turnId: "t-agent",
      sendId: "s-agent",
      hostTurnOrigin: OWNER_ORIGIN,
    });
    assert.equal(t.queries.length, startQueries, `agent report must reuse process (suggestions=${withSuggestions})`);
    assert.equal(agent.active, processBefore);

    const desktop = await t.runTurn({
      prompt: "back on desktop",
      turnId: "t-desktop",
      sendId: "s-desktop",
      promptSuggestions: withSuggestions,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(t.queries.length, startQueries, `desktop turn must reuse process (suggestions=${withSuggestions})`);
    assert.equal(desktop.active, processBefore);
    assert.equal(processBefore.closed, false);
    assert.deepEqual(
      t.events.filter((e) => e.method === "session/notice"),
      [],
      `no lost-work notice across owner origins (suggestions=${withSuggestions})`,
    );
    await t.mgr.close();
  }

  // 2. Late-arriving / refreshed account metadata and non-deciding env vars do not trigger restart.
  {
    const baseAuth = {
      billingMode: "subscription",
      entitlement: "not_required",
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      accountLabel: "",
      apiProvider: null,
      organization: "",
      credentialFingerprint: "oauth-token-1",
      targetInstallationId: "inst-1",
      targetAccountId: "default",
      confirmedBillingMethod: null,
    };
    const sharedSession = { sessionId: SID, cwd: tmpDir, model: "sonnet", effort: "", permissionMode: "default", allowDangerouslySkipPermissions: false, systemPrompt: "role", allowedTools: [], disallowedTools: [] };
    const fp = (overrides: Record<string, unknown> = {}) => buildQueryCompatibilityFingerprint({
      session: { ...sharedSession, ...(overrides.session as object) },
      executablePath: "/usr/bin/claude",
      auth: { ...baseAuth, ...(overrides.auth as object) },
      launchScope: { subscriptionScope: "owner", configDir: null, selectedBillingMethod: null, isolatedAccount: false, allowInheritedApiKey: false },
      scopedEnv: { PATH: "/usr/bin", ENABLE_CLAUDEAI_MCP_SERVERS: "true", ...(overrides.scopedEnv as object) },
    });
    const sameSession = (overrides: Record<string, unknown> = {}) => ({ ...fp(overrides), sessionRef: sharedSession });
    const live = sameSession();
    assert.equal(compareQueryFingerprints(live, sameSession({ auth: { accountLabel: "alice@example.test", organization: "Acme", entitlement: "verified" } })).ok, true);
    assert.equal(compareQueryFingerprints(live, sameSession({ auth: { credentialFingerprint: "oauth-token-2" } })).ok, true);
    assert.equal(compareQueryFingerprints(live, sameSession({ scopedEnv: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "true", CODETERM_TASK_ID: "task_2" } })).ok, true);

    // Real account change STILL fails reuse.
    const withEmail = sameSession({ auth: { accountLabel: "alice@example.test" } });
    assert.equal(compareQueryFingerprints(withEmail, sameSession({ auth: { accountLabel: "bob@example.test" } })).ok, false);
    assert.equal(compareQueryFingerprints(live, sameSession({ auth: { billingMode: "api" } })).ok, false);
    assert.equal(compareQueryFingerprints(live, sameSession({ scopedEnv: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } })).ok, false);
    assert.equal(compareQueryFingerprints(live, sameSession({ session: { disallowedTools: ["Bash"] } })).reason, "tools_restricted");
  }

  // 3. Non-urgent changes (systemPrompt, executablePath) defer while background work is alive,
  //    then restart cleanly once background work ends.
  {
    const t = await idleWithBackground();
    const secondBin = path.join(tmpDir, process.platform === "win32" ? "claude-next.exe" : "claude-next");
    fs.writeFileSync(secondBin, "#!/bin/sh\n");
    if (process.platform !== "win32") fs.chmodSync(secondBin, 0o755);

    (t.mgr as any).session.systemPrompt = "updated instructions";
    (t.mgr as any).executablePath = secondBin;
    await t.runTurn({ prompt: "still rendering", turnId: "t-defer", sendId: "s-defer", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 1, "non-urgent systemPrompt/executable change defers while background work runs");
    assert.equal(t.live.closed, false);
    assert.deepEqual(t.events.filter((e) => e.method === "session/notice"), []);

    t.live.emit({ type: "system", subtype: "task_notification", task_id: "render-1", status: "completed", summary: "done" });
    await tick();
    await t.runTurn({ prompt: "after render", turnId: "t-after", sendId: "s-after", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 2, "deferred restart happens once background work ends");
    assert.deepEqual(t.events.filter((e) => e.method === "session/notice"), [], "no lost-work notice once background work ended");
    await t.mgr.close();
  }

  // 4. Urgent account change restarts even while background work is alive and names the plain reason.
  {
    const t = await idleWithBackground();
    // Late-arriving email is latched without restarting...
    (t.mgr as any).authState = { ...(t.mgr as any).authState, accountLabel: "alice@example.test" };
    await t.runTurn({ prompt: "alice", turnId: "t-alice", sendId: "s-alice", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 1, "late-arriving accountLabel reuses process");
    // ...then switching to a different account restarts immediately even with background work alive.
    (t.mgr as any).authState = { ...(t.mgr as any).authState, accountLabel: "bob@example.test" };
    await t.runTurn({ prompt: "bob", turnId: "t-bob", sendId: "s-bob", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 2, "account change restarts immediately even with background work alive");
    const notice = t.events.find((e) => e.method === "session/notice");
    assert.ok(notice, "real restart emits yellow notice");
    assert.match(notice.params.message, /your Claude account changed/i, "notice names plain-English reason");
    await t.mgr.close();
  }
  // Withdrawn tool permission restarts immediately even while background work is alive.
  {
    const t = await idleWithBackground();
    (t.mgr as any).session.disallowedTools = ["Bash"];
    await t.runTurn({ prompt: "restricted", turnId: "t-deny", sendId: "s-deny", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 2, "withdrawn tool permission never defers");
    const notice = t.events.find((e) => e.method === "session/notice");
    assert.match(notice?.params.message || "", /tool permissions were tightened/i);
    await t.mgr.close();
  }

  // 5. Idle automatic compaction refuses while background work is alive; typed /compact uses the running process.
  {
    const t = await idleWithBackground();
    await assert.rejects(
      t.mgr.handle("session/compact", { hostControlOrigin: OWNER_ORIGIN }),
      (error: any) => error.rpcCode === RPC_ERROR.BACKPRESSURE,
      "automatic idle compaction must not run while background work is alive",
    );
    assert.equal(t.queries.length, 1);
    assert.equal(t.live.closed, false);

    // Typed /compact runs through the running process without killing background work.
    const compactReceived = t.nextUser();
    const compactPromise = t.mgr.handle("session/compact", { typed: true, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    const compactMsg: any = await compactReceived;
    assert.equal(compactMsg.message.content[0].text, "/compact");
    t.live.emit({ type: "system", subtype: "compact_boundary", uuid: "cmp-live-1", compact_metadata: { trigger: "manual", pre_tokens: 50000 } });
    t.live.emit({ type: "user", isCompactSummary: true, message: { role: "user", content: "Compact summary" } });
    t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: compactMsg.uuid, user_message_uuids: [compactMsg.uuid] });
    const compacted = await compactPromise;
    assert.equal(compacted.compacted, true);
    assert.equal(t.queries.length, 1, "typed /compact reuses running process");
    assert.equal(t.live.closed, false, "background work stays alive across typed /compact");
    assert.deepEqual(t.events.filter((e) => e.method === "session/notice"), []);
    await t.mgr.close();
  }

  console.log("sdk-host-process-reuse.test.ts: all assertions passed");
} finally {
  cleanup();
}

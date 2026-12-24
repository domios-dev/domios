import assert from "node:assert/strict";
import { mock } from "node:test";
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
import { QUERY_TEARDOWN_TIMEOUT_MS } from "../sdk-host/queryLifecycle.mjs";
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

  // 2. Auth, env, and tools reuse rules (M1, M2, M3).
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
    const withEmail = sameSession({ auth: { accountLabel: "alice@example.test" } });

    // Late-arriving metadata on same token, same verified subscription account token refresh, and prompt-suggestion env var reuse.
    assert.equal(compareQueryFingerprints(live, sameSession({ auth: { accountLabel: "alice@example.test", organization: "Acme", entitlement: "verified" } })).ok, true);
    assert.equal(compareQueryFingerprints(withEmail, sameSession({ auth: { accountLabel: "alice@example.test", organization: "Acme" } })).ok, true);
    assert.equal(compareQueryFingerprints(withEmail, sameSession({ auth: { accountLabel: "alice@example.test", credentialFingerprint: "oauth-token-2" } })).ok, true);
    assert.equal(compareQueryFingerprints(live, sameSession({ scopedEnv: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "true" } })).ok, true);

    // M1b: Same email switching Personal ("") <-> Team/Enterprise ("Acme") with a new credential fingerprint MUST restart.
    const withAcme = sameSession({ auth: { accountLabel: "alice@example.test", organization: "Acme" } });
    assert.equal(compareQueryFingerprints(withEmail, sameSession({ auth: { accountLabel: "alice@example.test", organization: "Acme", credentialFingerprint: "oauth-token-2" } })).reason, "auth");
    assert.equal(compareQueryFingerprints(withAcme, sameSession({ auth: { accountLabel: "alice@example.test", organization: "", credentialFingerprint: "oauth-token-2" } })).reason, "auth");
    assert.equal(compareQueryFingerprints(withAcme, sameSession({ auth: { accountLabel: "alice@example.test", organization: "Acme", credentialFingerprint: "oauth-token-2" } })).ok, true);

    // M1: Changed credentialFingerprint without a matching non-empty accountLabel or with unknown billingMode MUST restart.
    assert.equal(compareQueryFingerprints(live, sameSession({ auth: { credentialFingerprint: "oauth-token-2" } })).reason, "auth");
    const unknownBilling = sameSession({ auth: { billingMode: "unknown", accountLabel: "alice@example.test" } });
    assert.equal(compareQueryFingerprints(unknownBilling, sameSession({ auth: { billingMode: "subscription", accountLabel: "alice@example.test", credentialFingerprint: "oauth-token-2" } })).reason, "auth");
    assert.equal(compareQueryFingerprints(withEmail, sameSession({ auth: { accountLabel: "bob@example.test" } })).reason, "auth");
    assert.equal(compareQueryFingerprints(live, sameSession({ auth: { billingMode: "api" } })).reason, "auth");

    // M2: Whole scopedEnv is compared (token rotation, proxy, TLS, model, HOME all restart); only prompt suggestion flag is ignored.
    for (const envDelta of [
      { CLAUDE_CODE_OAUTH_TOKEN: "tok-2" },
      { HTTPS_PROXY: "http://proxy.internal:8080" },
      { NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem" },
      { CLAUDE_CODE_SUBAGENT_MODEL: "haiku" },
      { HOME: "/tmp/other-home" },
      { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    ]) {
      assert.equal(compareQueryFingerprints(live, sameSession({ scopedEnv: envDelta })).reason, "env");
    }

    // M3: Narrowing tools ([] -> [subset], [a, b] -> [a], adding disallowedTools) is tools_restricted; broadening is deferrable "tools".
    assert.equal(compareQueryFingerprints(live, sameSession({ session: { disallowedTools: ["Bash"] } })).reason, "tools_restricted");
    assert.equal(compareQueryFingerprints(live, sameSession({ session: { allowedTools: ["Read"] } })).reason, "tools_restricted");
    const twoTools = sameSession({ session: { allowedTools: ["Read", "Write"] } });
    assert.equal(compareQueryFingerprints(twoTools, sameSession({ session: { allowedTools: ["Read"] } })).reason, "tools_restricted");
    assert.equal(compareQueryFingerprints(sameSession({ session: { allowedTools: ["Read"] } }), twoTools).reason, "tools");
    assert.equal(compareQueryFingerprints(twoTools, live).reason, "tools");
  }

  // 3. Executable updates defer while background work is alive, then restart cleanly once background work ends.
  {
    const t = await idleWithBackground();
    const secondBin = path.join(tmpDir, process.platform === "win32" ? "claude-next.exe" : "claude-next");
    fs.writeFileSync(secondBin, "#!/bin/sh\n");
    if (process.platform !== "win32") fs.chmodSync(secondBin, 0o755);

    (t.mgr as any).executablePath = secondBin;
    await t.runTurn({ prompt: "still rendering", turnId: "t-defer", sendId: "s-defer", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 1, "executable update defers while background work runs");
    assert.equal(t.live.closed, false);
    assert.deepEqual(t.events.filter((e) => e.method === "session/notice"), []);

    t.live.emit({ type: "system", subtype: "task_notification", task_id: "render-1", status: "completed", summary: "done" });
    await tick();
    await t.runTurn({ prompt: "after render", turnId: "t-after", sendId: "s-after", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 2, "deferred restart happens once background work ends");
    assert.deepEqual(t.events.filter((e) => e.method === "session/notice"), [], "no lost-work notice once background work ended");
    await t.mgr.close();
  }

  // 3b. M3: systemPrompt changes and [] -> [subset] tool narrowing NEVER defer behind background work.
  {
    const t = await idleWithBackground();
    (t.mgr as any).session.systemPrompt = "updated instructions";
    await t.runTurn({ prompt: "new role", turnId: "t-sys", sendId: "s-sys", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 2, "system_prompt change never defers");
    const notice = t.events.find((e) => e.method === "session/notice");
    assert.match(notice?.params.message || "", /the session instructions changed/i);
    await t.mgr.close();
  }
  {
    const t = await idleWithBackground();
    (t.mgr as any).session.allowedTools = ["Read"];
    await t.runTurn({ prompt: "narrow tools", turnId: "t-narrow", sendId: "s-narrow", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(t.queries.length, 2, "allowedTools [] -> [Read] never defers");
    const notice = t.events.find((e) => e.method === "session/notice");
    assert.match(notice?.params.message || "", /tool permissions were tightened/i);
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

  // 5. M4: Both idle and typed /compact refuse while background work is alive (closing nothing);
  //    once background work ends, typed /compact runs as a standalone compaction query as before.
  {
    const t = await idleWithBackground();
    await assert.rejects(
      t.mgr.handle("session/compact", { hostControlOrigin: OWNER_ORIGIN }),
      (error: any) => error.rpcCode === RPC_ERROR.BACKPRESSURE,
      "automatic idle compaction must not run while background work is alive",
    );
    await assert.rejects(
      t.mgr.handle("session/compact", { typed: true, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (error: any) => error.rpcCode === RPC_ERROR.BACKPRESSURE
        && /Compacting now would stop Claude's background work/i.test(error.message),
      "typed /compact must refuse cleanly before closing anything while background work is alive",
    );
    assert.equal(t.queries.length, 1);
    assert.equal(t.live.closed, false, "refused /compact leaves running process and background work untouched");
    assert.deepEqual(t.events.filter((e) => e.method === "session/notice"), []);

    // After background work ends, typed /compact runs as before.
    t.live.emit({ type: "system", subtype: "task_notification", task_id: "render-1", status: "completed", summary: "done" });
    await tick();
    const compactPromise = t.mgr.handle("session/compact", { typed: true, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await tick();
    const compactQuery = t.queries.at(-1);
    assert.equal(t.queries.length, 2, "standalone compaction runs once background work has ended");
    compactQuery.emit({ type: "system", subtype: "compact_boundary", uuid: "cmp-idle-1", compact_metadata: { trigger: "manual", pre_tokens: 50000 } });
    const compacted = await compactPromise;
    assert.equal(compacted.compacted, true);
    assert.equal(compactQuery.closed, true);
    assert.ok(t.events.some((e) => e.method === "compaction/completed" && e.params.itemId === "cmp-idle-1"));

    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const stalled = t.mgr.handle("session/compact", { hostControlOrigin: OWNER_ORIGIN, hostCompactTimeoutMs: 1 });
      const rejected = assert.rejects(stalled, /timed out/);
      await tick();
      assert.equal(t.queries.length, 3);
      const stalledQuery = t.queries.at(-1);
      stalledQuery.query.close = () => new Promise(() => {});
      mock.timers.tick(1);
      await rejected;
      assert.equal(stalledQuery.options.abortController.signal.aborted, true);
      assert.ok((t.mgr as any).compaction);
      mock.timers.tick(QUERY_TEARDOWN_TIMEOUT_MS);
      await tick();
      assert.equal((t.mgr as any).compaction, null);
    } finally {
      mock.timers.reset();
    }

    const next = t.mgr.handle("session/compact", { hostControlOrigin: OWNER_ORIGIN });
    const rejected = assert.rejects(next, /session closed or changed/);
    await tick();
    assert.equal(t.queries.length, 4);
    const stalledQuery = t.queries.at(-1);
    assert.equal(stalledQuery.options.abortController.signal.aborted, false);
    await t.mgr.close();
    await rejected;
    assert.equal(stalledQuery.options.abortController.signal.aborted, true);
    assert.equal(stalledQuery.closed, true);
  }

  {
    const t = await liveTurn();
    await t.acceptUser();
    t.ownResult();
    await t.turn;
    const manager = t.mgr as any;
    manager.authState = null;
    let probing!: () => void;
    const probeStarted = new Promise<void>((resolve) => { probing = resolve; });
    let closing!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closing = resolve; });
    let probeSignal!: AbortSignal;
    manager.sdk.query = ({ options }: any) => {
      assert.equal(options.persistSession, false);
      probeSignal = options.abortController.signal;
      return {
        accountInfo() { probing(); return new Promise(() => {}); },
        close() { closing(); return new Promise(() => {}); },
      };
    };
    const initialEvents = t.events.length;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const request = t.mgr.handle("session/compact", { hostControlOrigin: OWNER_ORIGIN });
      const refused = assert.rejects(request, /session closed or changed/);
      await probeStarted;
      let stopped = false;
      const shutdown = t.mgr.close().then(() => { stopped = true; });
      await closeStarted;
      await refused;
      assert.equal(probeSignal.aborted, true);
      assert.equal(stopped, false);
      mock.timers.tick(QUERY_TEARDOWN_TIMEOUT_MS);
      await shutdown;
      assert.equal(manager.compaction, null);
      assert.equal(t.events.slice(initialEvents).some((event) => event.method === "account/updated"), false);
      assert.equal(manager.authState, null);
    } finally {
      mock.timers.reset();
    }
  }

  // 6. A turn sent right after Compact (while compaction query teardown is still finishing)
  //    or during Compact waits for compaction to settle and delivers exactly once.
  {
    const t = await liveTurn();
    await t.acceptUser();
    t.ownResult();
    await t.turn;
    t.events.length = 0;

    const compactPromise = t.mgr.handle("session/compact", { hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await tick();
    const compactQuery = t.queries.at(-1);
    let releaseClose!: () => void;
    compactQuery.query.close = () => new Promise<void>((resolve) => {
      compactQuery.closed = true;
      compactQuery.end();
      releaseClose = resolve;
    });
    compactQuery.emit({ type: "system", subtype: "compact_boundary", uuid: "cmp-teardown-1", compact_metadata: { trigger: "manual", pre_tokens: 53400, post_tokens: 7600 } });
    const compacted = await compactPromise;
    assert.equal(compacted.compacted, true);
    assert.ok((t.mgr as any).compaction, "compaction teardown is still settling right after boundary");

    const queriesBefore = t.queries.length;
    const received = t.nextUser();
    let settled = false;
    const afterCompact = t.mgr.handle("turn/start", {
      prompt: "reply with codeword",
      turnId: "t-after-compact",
      sendId: "s-after-compact",
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    }).finally(() => { settled = true; });
    await tick();
    assert.equal(settled, false, "turn right after compact must wait for teardown rather than failing");
    assert.equal(t.queries.length, queriesBefore, "turn waits until compaction teardown finishes");

    releaseClose();
    const user: any = await received;
    assert.equal(t.queries.length, queriesBefore + 1);
    const active = t.queries.at(-1);
    active.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
    active.emit({ type: "assistant", message: { id: "msg-after-compact", content: [{ type: "text", text: "LARCH" }] } });
    active.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
    const result = await afterCompact;
    assert.equal(result.status, "completed");
    assert.equal(result.sendId, "s-after-compact");
    assert.equal(t.events.filter((e) => e.method === "user/delivered" && e.params.sendId === "s-after-compact").length, 1);

    // A turn sent during an in-progress compaction is held until compaction finishes,
    // and Stop withdraws a turn waiting on compaction without waiting for compaction to end.
    const duringCompact = t.mgr.handle("session/compact", { hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await tick();
    const activeCompact = t.queries.at(-1);
    const queriesDuringCompact = t.queries.length;
    const writtenBeforeStop = t.written.length;
    const stoppedWaiter = t.mgr.handle("turn/start", {
      prompt: "withdraw during compact",
      turnId: "t-stop-during-compact",
      sendId: "s-stop-during-compact",
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await tick();
    const interrupted = await t.mgr.handle("turn/interrupt", { turnId: "t-stop-during-compact" });
    assert.equal(interrupted.interrupted, true);
    const stoppedResult = await stoppedWaiter;
    assert.equal(stoppedResult.status, "interrupted");
    assert.equal(t.queries.length, queriesDuringCompact, "stopped waiter never starts a query");
    assert.equal(t.written.length, writtenBeforeStop, "stopped waiter never writes its prompt");
    assert.ok(t.events.some((e) => e.method === "user/withdrawn" && e.params.sendId === "s-stop-during-compact"));

    const queuedReceived = t.nextUser();
    const queuedDuringCompact = t.mgr.handle("turn/start", {
      prompt: "deliver after in-flight compact",
      turnId: "t-during-compact",
      sendId: "s-during-compact",
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await tick();
    activeCompact.emit({ type: "system", subtype: "compact_boundary", uuid: "cmp-during-1", compact_metadata: { trigger: "manual", pre_tokens: 12000, post_tokens: 4000 } });
    assert.equal((await duringCompact).compacted, true);
    const queuedUser: any = await queuedReceived;
    const postCompactQuery = t.queries.at(-1);
    postCompactQuery.emit({ type: "user", isReplay: true, uuid: queuedUser.uuid, parent_tool_use_id: null, message: queuedUser.message });
    postCompactQuery.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: queuedUser.uuid, user_message_uuids: [queuedUser.uuid] });
    assert.equal((await queuedDuringCompact).status, "completed");
    assert.equal(t.events.filter((e) => e.method === "user/delivered" && e.params.sendId === "s-during-compact").length, 1);

    // Turnless turn/interrupt while compaction is running aborts the compaction cleanly with diagnostic "interrupted".
    const stoppableCompact = t.mgr.handle("session/compact", { hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    const stoppableCompactRejected = assert.rejects(
      stoppableCompact,
      (error: any) => error.message === "Compaction was stopped." && error.rpcData?.diagnostic === "interrupted",
    );
    await tick();
    const stopCompactReply = await t.mgr.handle("turn/interrupt", {});
    assert.equal(stopCompactReply.interrupted, true);
    await stoppableCompactRejected;
    assert.equal((t.mgr as any).compaction, null, "aborted compaction clears manager compaction handle");

    // If compaction fails without reaching a boundary (even with a stalled close),
    // a waiting message is still released once teardown finishes or times out, never stuck forever.
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const failedCompact = t.mgr.handle("session/compact", { hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
      const compactFailed = assert.rejects(failedCompact, /enough|compact/i);
      await tick();
      const failingQuery = t.queries.at(-1);
      failingQuery.query.close = () => new Promise(() => {});
      const afterFailedReceived = t.nextUser();
      const afterFailedTurn = t.mgr.handle("turn/start", {
        prompt: "deliver after failed compact",
        turnId: "t-after-failed-compact",
        sendId: "s-after-failed-compact",
        hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      });
      await tick();
      failingQuery.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Not enough messages to compact."] });
      failingQuery.end();
      await compactFailed;
      assert.ok((t.mgr as any).compaction, "stalled teardown still owns compaction until bounded timeout");
      mock.timers.tick(QUERY_TEARDOWN_TIMEOUT_MS);
      const afterFailedUser: any = await afterFailedReceived;
      const resumedQuery = t.queries.at(-1);
      resumedQuery.emit({ type: "user", isReplay: true, uuid: afterFailedUser.uuid, parent_tool_use_id: null, message: afterFailedUser.message });
      resumedQuery.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: afterFailedUser.uuid, user_message_uuids: [afterFailedUser.uuid] });
      assert.equal((await afterFailedTurn).status, "completed");
      assert.equal(t.events.filter((e) => e.method === "user/delivered" && e.params.sendId === "s-after-failed-compact").length, 1);
    } finally {
      mock.timers.reset();
    }

    // If the session changes while a turn waits on compaction, the waiting turn never delivers to the new session.
    const thirdCompact = t.mgr.handle("session/compact", { hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await tick();
    const sessionSwitchWaiter = assert.rejects(
      t.mgr.handle("turn/start", {
        prompt: "must not cross session",
        turnId: "t-cross-session",
        sendId: "s-cross-session",
        hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (error: any) => error.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE,
    );
    await tick();
    const compactAborted = assert.rejects(thirdCompact, /session closed or changed/);
    await t.mgr.handle("session/start", { cwd: tmpDir });
    await compactAborted;
    await sessionSwitchWaiter;
    await t.mgr.close();
  }

  console.log("sdk-host-process-reuse.test.ts: all assertions passed");
} finally {
  cleanup();
}

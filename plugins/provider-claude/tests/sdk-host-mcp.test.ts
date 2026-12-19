import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, OWNER_SUBSCRIPTION_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

function makeProbeQuery(accountInfo: any, gate?: Promise<void>, onEnter?: () => void) {
  const gen: any = (async function* () {})();
  gen.initializationResult = async () => ({ commands: [] });
  gen.accountInfo = async () => {
    onEnter?.();
    if (gate) await gate;
    return accountInfo;
  };
  gen.supportedCommands = async () => [];
  gen.close = async () => {};
  return gen;
}

function defer<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockServerState {
  name: string;
  status: string;
  scope?: string;
  config?: Record<string, unknown>;
  serverInfo?: { name: string; version?: string };
  tools?: Array<{ name: string }>;
  error?: string;
}

function createMcpHarness({
  sid,
  supportsToggle = true,
  accountInfo = { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" },
  probeGate,
  onProbeEnter,
  initialServers,
  onTurn,
  onReconnect,
}: {
  sid: string;
  supportsToggle?: boolean;
  accountInfo?: Record<string, unknown> | (() => Record<string, unknown> | null);
  probeGate?: () => Promise<void> | undefined;
  onProbeEnter?: () => void;
  initialServers: MockServerState[];
  onTurn: (turnIndex: number, userMsg: any, ctx: { emit: (m: any) => void; options: any; queryIndex: number }) => Promise<void>;
  onReconnect?: (serverName: string, servers: MockServerState[]) => Promise<void>;
}) {
  const queries: any[] = [];
  const servers = initialServers.map((s) => structuredClone(s));
  const reconnectCalls: string[] = [];
  const toggleCalls: Array<{ serverName: string; enabled: boolean }> = [];

  const sdkLoader = async () => ({
    version: PINNED_SDK_VERSION,
    module: {
      query: ({ prompt, options }: any) => {
        if (options.persistSession === false) {
          const resolvedInfo = typeof accountInfo === "function" ? accountInfo() : accountInfo;
          return makeProbeQuery(resolvedInfo, probeGate?.(), onProbeEnter);
        }
        const queryIndex = queries.length;
        const outQueue: any[] = [];
        let wake: (() => void) | null = null;
        let ended = false;
        const notify = () => { const fn = wake; wake = null; fn?.(); };
        const emitOut = (msg: any) => { if (!ended) { outQueue.push(msg); notify(); } };
        const endStream = () => { if (!ended) { ended = true; notify(); } };
        const handle: any = {
          options,
          closed: false,
          onClose: defer(),
          endStream,
        };
        queries.push(handle);

        void (async () => {
          let turnIdx = 0;
          try {
            for await (const userMsg of prompt) {
              turnIdx += 1;
              if (turnIdx === 1) {
                emitOut({ type: "system", subtype: "init", session_id: sid, model: "claude-haiku-4-5-20251001", permissionMode: "default" });
              }
              emitOut({ type: "user", isReplay: true, uuid: userMsg.uuid, session_id: sid, parent_tool_use_id: null, message: userMsg.message });
              await onTurn(turnIdx, userMsg, { emit: emitOut, options, queryIndex });
              if (handle.closed) break;
            }
          } finally {
            endStream();
          }
        })();

        const gen: any = (async function* () {
          while (true) {
            if (outQueue.length > 0) {
              yield outQueue.shift();
              continue;
            }
            if (ended) return;
            await new Promise<void>((resolve) => {
              if (outQueue.length > 0 || ended) { resolve(); return; }
              wake = resolve;
            });
          }
        })();
        gen.initializationResult = async () => ({ commands: [] });
        gen.close = async () => { handle.closed = true; endStream(); handle.onClose.resolve(); };
        gen.interrupt = async () => {};
        // This Claude cannot change its model while it runs, so a change replaces the process.
        gen.setPermissionMode = async () => {};
        gen.mcpServerStatus = async () => servers.map((s) => structuredClone(s));
        gen.reconnectMcpServer = async (name: string) => {
          reconnectCalls.push(name);
          if (onReconnect) {
            await onReconnect(name, servers);
            return;
          }
          const found = servers.find((s) => s.name === name);
          if (found) {
            found.status = "connected";
            delete found.error;
          }
        };
        if (supportsToggle) {
          gen.toggleMcpServer = async (name: string, enabled: boolean) => {
            toggleCalls.push({ serverName: name, enabled });
            const found = servers.find((s) => s.name === name);
            if (found) {
              found.status = enabled ? "connected" : "disabled";
            }
          };
        }
        return gen;
      },
    },
  });

  return { queries, servers, reconnectCalls, toggleCalls, sdkLoader };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-mcp-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);

try {
  const sid = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";

  // 1. Direct-owner handle proof, positive policy, unmodified IDs, duplicate/overlength rejection,
  //    static safe error summaries, same-thread handle replacement generation rotation.
  {
    const blockTurn = defer();
    const turnDelivered = defer();
    let throwSecretOnReconnect = false;
    const harness = createMcpHarness({
      sid,
      initialServers: [
        {
          name: "alpha",
          status: "failed",
          scope: "project",
          config: { type: "http", url: "https://user:pass@config-secret.example.test/mcp?token=topsecret", headers: { Authorization: "Bearer secret-tok-123456" }, env: { MY_KEY: "super-secret" } },
          serverInfo: { name: "Alpha Server", version: "1.2.0" },
          tools: [{ name: "ping" }, { name: "read" }],
          error: "Dial https://mcp.example.test:8443/mcp?email=a@example.test&sig=SECRET_12345 failed API_SECRET=xyz",
        },
        {
          name: "cmd-secret-fail",
          status: "failed",
          scope: "user",
          config: { type: "stdio" },
          error: "spawn node srv.js --key my-opaque-secret MY_KEY=super-secret Basic dXNlcjpwYXNz failed",
        },
        {
          name: "missing-bin",
          status: "failed",
          scope: "user",
          config: { type: "stdio" },
          error: "spawn /Users/alice/bin/my-mcp ENOENT --token secret123",
        },
        {
          name: "crashed-start",
          status: "failed",
          scope: "user",
          config: { type: "stdio" },
          error: "Process exited with code 127 at /Users/alice/secret.js MY_KEY=xyz",
        },
        {
          name: "timed-out",
          status: "failed",
          scope: "user",
          config: { type: "http" },
          error: "Request timed out after 30000ms dialing https://internal.corp/mcp?token=abc",
        },
        {
          name: "refused-conn",
          status: "failed",
          scope: "user",
          config: { type: "http" },
          error: "connect ECONNREFUSED 127.0.0.1:9222",
        },
        {
          name: "missing-host",
          status: "failed",
          scope: "user",
          config: { type: "http" },
          error: "getaddrinfo ENOTFOUND internal.secret.corp",
        },
        {
          name: "http-502",
          status: "failed",
          scope: "user",
          config: { type: "http" },
          error: "Server returned HTTP 502 Bad Gateway at https://api.secret.test/mcp?sig=xyz",
        },
        {
          name: "http-401",
          status: "failed",
          scope: "user",
          config: { type: "http" },
          error: "HTTP 401 Unauthorized: Bearer tok-secret",
        },
        {
          name: "silent-fail",
          status: "failed",
          scope: "user",
          config: { type: "stdio" },
        },
        {
          name: "auth-needed",
          status: "needs-auth",
          scope: "user",
          config: { type: "http" },
          error: "401 unauthorized token=should-stay-static",
        },
        {
          name: "beta",
          status: "connected",
          scope: "user",
          config: { type: "stdio", command: "/usr/local/bin/beta-mcp", args: ["--secret"], env: { BETA_TOKEN: "beta-secret" } },
          serverInfo: { name: "Beta Server", version: "2.0.0" },
          tools: [{ name: "inspect" }],
        },
        { name: "corp-managed", status: "connected", scope: "managed", config: { type: "sse", url: "https://corp.internal/sse" } },
        { name: "plugin-srv", status: "connected", scope: "plugin", config: { type: "http", url: "https://plugin.internal" } },
        { name: "missing-scope", status: "connected", config: { type: "stdio" } },
        { name: "missing-transport", status: "connected", scope: "project" },
        { name: "unknown-state", status: "weird-status", scope: "project", config: { type: "http" } },
        { name: "dup-srv", status: "connected", scope: "project", config: { type: "stdio" } },
        { name: "dup-srv", status: "failed", scope: "user", config: { type: "http" } },
        { name: " padded-srv", status: "connected", scope: "project", config: { type: "stdio" } },
        { name: "x".repeat(140), status: "connected", scope: "project", config: { type: "stdio" } },
      ],
      onTurn: async (turnIdx, _user, { emit }) => {
        if (turnIdx === 1) await blockTurn.promise;
        emit({ id: `a-${turnIdx}`, text: "done", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
      onReconnect: async (name, servers) => {
        if (throwSecretOnReconnect) {
          throwSecretOnReconnect = false;
          throw new Error("Upstream failed at /private/secret/key.pem Bearer sk-ant-secret999");
        }
        const found = servers.find((s) => s.name === name);
        if (found) {
          found.status = "connected";
          delete found.error;
        }
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      emit: (msg: any) => {
        if (msg.method === "user/delivered" && msg.params.sendId === "s-mcp-1") turnDelivered.resolve();
      },
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    const started = await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });

    // Pre-turn inactive session -> available=false, generation=0, zero spawns.
    const beforeTurn = await mgr.handle("session/mcpStatus", {
      threadId: started.threadId,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(beforeTurn.available, false);
    assert.equal(beforeTurn.generation, 0);
    assert.deepEqual(beforeTurn.servers, []);
    assert.equal(harness.queries.length, 0);

    // Direct-owner turn with promptSuggestions=false (disabled setting stays disabled).
    const pendingTurn = mgr.handle("turn/start", {
      prompt: "hello",
      sendId: "s-mcp-1",
      promptSuggestions: false,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await turnDelivered.promise;
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.queries[0].options.promptSuggestions, undefined);

    // During-turn status: mapped static safe reasons (zero raw provider text), positive policy, ambiguous/malformed non-actionable.
    const duringStatus = await mgr.handle("session/mcpStatus", {
      threadId: sid,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(duringStatus.available, true);
    assert.ok(duringStatus.generation > 0);
    const serialized = JSON.stringify(duringStatus);
    for (const leaked of [
      "topsecret",
      "config-secret.example.test",
      "mcp.example.test",
      "SECRET_12345",
      "a@example.test",
      "my-opaque-secret",
      "super-secret",
      "dXNlcjpwYXNz",
      "secret123",
      "internal.secret.corp",
      "api.secret.test",
      "tok-secret",
      "BETA_TOKEN",
    ]) {
      assert.ok(!serialized.includes(leaked), `must never leak provider text: ${leaked}`);
    }
    const byName = new Map(duringStatus.servers.map((s: any) => [s.name, s]));
    assert.equal(byName.get("alpha")?.error, "Connection failed");
    assert.equal(byName.get("cmd-secret-fail")?.error, "Connection failed");
    assert.equal(byName.get("missing-bin")?.error, "Program not found");
    assert.equal(byName.get("crashed-start")?.error, "Stopped right after start (exit code 127)");
    assert.equal(byName.get("timed-out")?.error, "No answer in time");
    assert.equal(byName.get("refused-conn")?.error, "Connection refused");
    assert.equal(byName.get("missing-host")?.error, "Address not found");
    assert.equal(byName.get("http-502")?.error, "Server answered HTTP 502");
    assert.equal(byName.get("http-401")?.error, "Sign-in needed");
    assert.equal(byName.get("silent-fail")?.error, "Connection failed");
    assert.equal(byName.get("auth-needed")?.error, "Authentication required");
    assert.equal(byName.get("dup-srv")?.error, "Ambiguous server entry");
    assert.equal(byName.get("alpha")?.canReconnect, true);
    assert.equal(byName.get("alpha")?.canToggle, true);
    assert.equal(byName.get("corp-managed")?.canReconnect, false);
    assert.equal(byName.get("corp-managed")?.canToggle, false);
    assert.equal(byName.get("plugin-srv")?.canReconnect, true);
    assert.equal(byName.get("plugin-srv")?.canToggle, false);
    assert.equal(byName.get("missing-scope")?.canReconnect, false);
    assert.equal(byName.get("missing-scope")?.canToggle, false);
    assert.equal(byName.get("missing-transport")?.canReconnect, false);
    assert.equal(byName.get("unknown-state")?.canReconnect, false);
    assert.equal(byName.get("dup-srv")?.canReconnect, false);
    assert.equal(byName.get("dup-srv")?.canToggle, false);
    assert.equal(byName.has("padded-srv"), false, "whitespace-padded raw names must never be trimmed into targets");
    assert.equal(byName.has("x".repeat(128)), false, "overlength raw names must never be truncated into targets");

    // Duplicate/ambiguous and absent-policy targets are refused before SDK call.
    for (const denied of ["dup-srv", "missing-scope", "missing-transport", "unknown-state", "corp-managed"]) {
      await assert.rejects(
        () => mgr.handle("session/mcpReconnect", {
          threadId: sid,
          serverName: denied,
          expectedGeneration: duringStatus.generation,
          hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
        }),
        (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
      );
    }
    await assert.rejects(
      () => mgr.handle("session/mcpToggle", {
        threadId: sid,
        serverName: "plugin-srv",
        enabled: false,
        expectedGeneration: duringStatus.generation,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.deepEqual(harness.reconnectCalls, []);

    // Finish turn -> reusable handle remains live with same generation between turns.
    blockTurn.resolve();
    await pendingTurn;
    const gen1 = duringStatus.generation;

    // Upstream SDK throw exposes only static safe summary (no secret path or token).
    throwSecretOnReconnect = true;
    await assert.rejects(
      () => mgr.handle("session/mcpReconnect", {
        threadId: sid,
        serverName: "alpha",
        expectedGeneration: gen1,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR && e.message === "MCP server reconnect failed",
    );

    // Successful reconnect updates alpha and leaves peer beta unchanged.
    const reconnected = await mgr.handle("session/mcpReconnect", {
      threadId: sid,
      serverName: "alpha",
      expectedGeneration: gen1,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(reconnected.servers.find((s: any) => s.name === "alpha")?.status, "connected");
    assert.equal(reconnected.servers.find((s: any) => s.name === "beta")?.status, "connected");

    // Same-thread handle replacement (settings change -> fresh query on SAME thread) rotates generation;
    // stale generation from handle 1 is refused.
    await mgr.handle("session/setSettings", { model: "sonnet" });
    await harness.queries[0].onClose.promise;
    await mgr.handle("turn/start", {
      prompt: "turn 2 on replaced handle",
      sendId: "s-mcp-2",
      promptSuggestions: false,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 2);
    const status2 = await mgr.handle("session/mcpStatus", {
      threadId: sid,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.ok(status2.generation > gen1, "same-thread handle replacement must rotate live handle generation");
    await assert.rejects(
      () => mgr.handle("session/mcpReconnect", {
        threadId: sid,
        serverName: "alpha",
        expectedGeneration: gen1,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );

    await mgr.close();
  }

  // 2. Non-direct-owner active turn handle is never accepted for MCP controls.
  {
    const blockTurn = defer();
    const delivered = defer();
    const harness = createMcpHarness({
      sid,
      initialServers: [{ name: "alpha", status: "connected", scope: "project", config: { type: "stdio" } }],
      onTurn: async (_turnIdx, _user, { emit }) => {
        await blockTurn.promise;
        emit({ id: "a-non-owner", text: "ok", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      emit: (msg: any) => {
        if (msg.method === "user/delivered" && msg.params.sendId === "s-non-owner") delivered.resolve();
      },
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    const pending = mgr.handle("turn/start", { prompt: "delegated", sendId: "s-non-owner" });
    await delivered.promise;

    const status = await mgr.handle("session/mcpStatus", {
      threadId: sid,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(status.available, false);
    assert.equal(status.generation, 0);
    await assert.rejects(
      () => mgr.handle("session/mcpReconnect", {
        threadId: sid,
        serverName: "alpha",
        expectedGeneration: 1,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE,
    );
    blockTurn.resolve();
    await pending;
    await mgr.close();
  }

  // 3. Handle swap during deferred authority read is refused, and failed authority check never tears down a foreign successor.
  {
    let deferredGate: ReturnType<typeof defer> | null = null;
    let probeEntered: ReturnType<typeof defer> | null = null;
    let probeShouldFail = false;
    const harness = createMcpHarness({
      sid,
      accountInfo: () => (probeShouldFail ? null : { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" }),
      probeGate: () => deferredGate?.promise,
      onProbeEnter: () => probeEntered?.resolve(),
      initialServers: [{ name: "alpha", status: "connected", scope: "project", config: { type: "http" } }],
      onTurn: async (_turnIdx, _user, { emit }) => {
        emit({ id: "a-swap", text: "ok", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    await mgr.handle("turn/start", { prompt: "first", sendId: "s-swap-1", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    const status1 = await mgr.handle("session/mcpStatus", { threadId: sid, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });

    // Defer authority read, then swap to a fresh successor handle while authority read is pending;
    // failing authority on old call must NOT close successor handle.
    deferredGate = defer();
    probeEntered = defer();
    probeShouldFail = true;
    mgr.authState = null;
    const staleInFlight = mgr.handle("session/mcpReconnect", {
      threadId: sid,
      serverName: "alpha",
      expectedGeneration: status1.generation,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await probeEntered.promise;

    // Rebind to a successor session with valid auth and live handle.
    mgr.authState = {
      billingMode: "api",
      confirmedBillingMethod: "api",
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      entitlement: "api_key_authorized",
      allowedForInference: true,
    };
    await mgr.handle("session/start", { cwd: tmpDir, model: "sonnet" });
    await mgr.handle("turn/start", { prompt: "successor", sendId: "s-swap-2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(harness.queries.length, 2);
    assert.equal(harness.queries[1].closed, false);

    deferredGate.resolve();
    await assert.rejects(() => staleInFlight);
    assert.equal(harness.queries[1].closed, false, "authority failure on superseded session must never tear down successor handle");
    assert.deepEqual(harness.reconnectCalls, []);
    await mgr.close();
  }

  // 4. Close mid-control rejects late reply cleanly with zero new query spawns.
  {
    const reconnectGate = defer();
    const reconnectEntered = defer();
    const harness = createMcpHarness({
      sid,
      initialServers: [{ name: "alpha", status: "connected", scope: "project", config: { type: "stdio" } }],
      onTurn: async (_turnIdx, _user, { emit }) => {
        emit({ id: "a-close", text: "ok", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
      onReconnect: async () => {
        reconnectEntered.resolve();
        await reconnectGate.promise;
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    await mgr.handle("turn/start", { prompt: "hi", sendId: "s-close", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    const status = await mgr.handle("session/mcpStatus", { threadId: sid, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });

    const inFlight = mgr.handle("session/mcpReconnect", {
      threadId: sid,
      serverName: "alpha",
      expectedGeneration: status.generation,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await reconnectEntered.promise;
    await mgr.close();
    reconnectGate.resolve();
    await assert.rejects(() => inFlight, (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH);
    assert.equal(harness.queries.length, 1);
  }

  // 5. Unsupported toggleMcpServer and subscription authority loss teardown.
  {
    const harness = createMcpHarness({
      sid,
      supportsToggle: false,
      accountInfo: { email: "sub@example.test", subscriptionType: "max", tokenSource: "oauth" },
      initialServers: [{ name: "alpha", status: "connected", scope: "project", config: { type: "http" } }],
      onTurn: async (_turnIdx, _user, { emit }) => {
        emit({ id: "a-auth", text: "ok", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        HOME: "/home/owner",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      nodeVersion: "v22.14.0",
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    await mgr.handle("turn/start", { prompt: "sub turn", sendId: "s-sub", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });

    const status = await mgr.handle("session/mcpStatus", { threadId: sid, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(status.servers[0].canToggle, false);
    await assert.rejects(
      () => mgr.handle("session/mcpToggle", {
        threadId: sid,
        serverName: "alpha",
        enabled: false,
        expectedGeneration: status.generation,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.METHOD_NOT_FOUND,
    );

    await assert.rejects(
      () => mgr.handle("session/mcpStatus", { threadId: sid }),
      (e: any) => e.rpcCode === RPC_ERROR.ENTITLEMENT_BLOCKED,
    );
    await harness.queries[0].onClose.promise;
    assert.equal(harness.queries[0].closed, true);
    await mgr.close();
  }

  console.log("sdk-host-mcp.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

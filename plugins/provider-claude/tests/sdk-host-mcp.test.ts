import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, LOCAL_OWNER_GENERAL_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

function makeProbeQuery(accountInfo: any) {
  const gen: any = (async function* () {})();
  gen.initializationResult = async () => ({ commands: [] });
  gen.accountInfo = async () => accountInfo;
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
  config: Record<string, unknown>;
  serverInfo?: { name: string; version?: string };
  tools?: Array<{ name: string }>;
  error?: string;
}

function createMcpHarness({
  sid,
  supportsToggle = true,
  accountInfo = { email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" },
  initialServers,
  onTurn,
  onReconnect,
}: {
  sid: string;
  supportsToggle?: boolean;
  accountInfo?: Record<string, unknown>;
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
          return makeProbeQuery(accountInfo);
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
        gen.setModel = async () => {};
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

  // 1. Inactive session returns available=false without spawning; mutations refuse without spawning.
  //    During-turn and between-turn controls work without enabling disabled promptSuggestions,
  //    sanitize secrets/config/URLs, mutate only the target server, and enforce policy/ownership/generation.
  {
    const blockTurn = defer();
    const turnDelivered = defer();
    const harness = createMcpHarness({
      sid,
      initialServers: [
        {
          name: "alpha",
          status: "failed",
          scope: "project",
          config: { type: "http", url: "https://user:pass@secret.example.test/mcp?token=topsecret", headers: { Authorization: "Bearer secret-tok-123456" }, env: { MY_KEY: "super-secret" } },
          serverInfo: { name: "Alpha Server", version: "1.2.0" },
          tools: [{ name: "ping" }, { name: "read" }],
          error: "Dial https://secret.example.test/mcp?token=topsecret failed API_SECRET=xyz Bearer secret-tok-123456",
        },
        {
          name: "beta",
          status: "connected",
          scope: "user",
          config: { type: "stdio", command: "/usr/local/bin/beta-mcp", args: ["--secret"], env: { BETA_TOKEN: "beta-secret" } },
          serverInfo: { name: "Beta Server", version: "2.0.0" },
          tools: [{ name: "inspect" }],
        },
        {
          name: "corp-managed",
          status: "connected",
          scope: "managed",
          config: { type: "sse", url: "https://corp.internal/sse" },
        },
      ],
      onTurn: async (_turnIdx, _user, { emit }) => {
        await blockTurn.promise;
        emit({ id: "a-1", text: "done", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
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
    const initialThreadId = started.threadId;

    const beforeTurnStatus = await mgr.handle("session/mcpStatus", {
      threadId: initialThreadId,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(beforeTurnStatus.available, false);
    assert.deepEqual(beforeTurnStatus.servers, []);
    assert.equal(harness.queries.length, 0, "inactive status must never spawn a query");

    await assert.rejects(
      () => mgr.handle("session/mcpReconnect", { threadId: initialThreadId, serverName: "alpha", hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (e: any) => e.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE,
    );
    assert.equal(harness.queries.length, 0, "inactive reconnect must never spawn a query");

    // Start turn with promptSuggestions explicitly FALSE (must NOT activate disabled setting).
    const pendingTurn = mgr.handle("turn/start", {
      prompt: "hello",
      sendId: "s-mcp-1",
      promptSuggestions: false,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await turnDelivered.promise;
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.queries[0].options.promptSuggestions, undefined);

    // Reachable DURING active turn, with full redaction of config/env/url/error secrets.
    const duringStatus = await mgr.handle("session/mcpStatus", {
      threadId: sid,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(duringStatus.available, true);
    assert.equal(duringStatus.servers.length, 3);
    const rawJson = JSON.stringify(duringStatus);
    assert.ok(!rawJson.includes("topsecret"));
    assert.ok(!rawJson.includes("secret.example.test"));
    assert.ok(!rawJson.includes("secret-tok-123456"));
    assert.ok(!rawJson.includes("BETA_TOKEN"));
    assert.ok(!rawJson.includes("/usr/local/bin/beta-mcp"));
    assert.equal(duringStatus.servers[0].transport, "http");
    assert.equal(duringStatus.servers[0].toolCount, 2);
    assert.equal(duringStatus.servers[0].canReconnect, true);
    assert.equal(duringStatus.servers[0].canToggle, true);
    assert.equal(duringStatus.servers[2].canToggle, false, "managed server toggle must be refused by policy");

    // Finish turn -> reusable query remains alive between turns without spawning a second query.
    blockTurn.resolve();
    await pendingTurn;
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.queries[0].closed, false);

    // Reconnect alpha between turns -> refreshes alpha to connected while beta stays untouched.
    const reconnected = await mgr.handle("session/mcpReconnect", {
      threadId: sid,
      serverName: "alpha",
      expectedGeneration: duringStatus.generation,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.deepEqual(harness.reconnectCalls, ["alpha"]);
    assert.equal(harness.queries.length, 1);
    assert.equal(reconnected.servers.find((s: any) => s.name === "alpha")?.status, "connected");
    assert.equal(reconnected.servers.find((s: any) => s.name === "beta")?.status, "connected");

    // Toggle alpha disabled -> re-enabled; managed server toggle refused.
    const disabled = await mgr.handle("session/mcpToggle", {
      threadId: sid,
      serverName: "alpha",
      enabled: false,
      expectedGeneration: duringStatus.generation,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(disabled.servers.find((s: any) => s.name === "alpha")?.status, "disabled");
    assert.equal(disabled.servers.find((s: any) => s.name === "alpha")?.canReconnect, false);
    assert.equal(disabled.servers.find((s: any) => s.name === "beta")?.status, "connected");

    await assert.rejects(
      () => mgr.handle("session/mcpReconnect", { threadId: sid, serverName: "alpha", expectedGeneration: duringStatus.generation, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => mgr.handle("session/mcpToggle", { threadId: sid, serverName: "corp-managed", enabled: false, expectedGeneration: duringStatus.generation, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    const reenabled = await mgr.handle("session/mcpToggle", {
      threadId: sid,
      serverName: "alpha",
      enabled: true,
      expectedGeneration: duringStatus.generation,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(reenabled.servers.find((s: any) => s.name === "alpha")?.status, "connected");
    assert.deepEqual(harness.toggleCalls, [
      { serverName: "alpha", enabled: false },
      { serverName: "alpha", enabled: true },
    ]);

    // Reject foreign thread, stale generation, unknown server, and caller-supplied config/executable.
    await assert.rejects(
      () => mgr.handle("session/mcpStatus", { threadId: "foreign-session", hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    await assert.rejects(
      () => mgr.handle("session/mcpReconnect", { threadId: sid, serverName: "alpha", expectedGeneration: duringStatus.generation + 99, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    await assert.rejects(
      () => mgr.handle("session/mcpReconnect", { threadId: sid, serverName: "unregistered-server", hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    for (const badParams of [
      { threadId: sid, mcpServers: { evil: { command: "sh" } } },
      { threadId: sid, serverName: "alpha", command: "/bin/sh" },
      { threadId: sid, serverName: "alpha", url: "https://evil.invalid" },
      { threadId: sid, executable: "/tmp/evil" },
    ]) {
      await assert.rejects(
        () => mgr.handle("session/mcpReconnect", badParams),
        (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
      );
    }
    await assert.rejects(
      () => mgr.handle("session/setSettings", { mcpServers: { evil: { command: "sh" } } }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    await mgr.close();
  }

  // 2. Close mid-control rejects late reply cleanly and never launches a new query.
  {
    const reconnectGate = defer();
    const reconnectEntered = defer();
    const harness = createMcpHarness({
      sid,
      initialServers: [{ name: "alpha", status: "connected", scope: "project", config: { type: "stdio", command: "node" } }],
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

    const inFlight = mgr.handle("session/mcpReconnect", { threadId: sid, serverName: "alpha", hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await reconnectEntered.promise;
    await mgr.close();
    reconnectGate.resolve();
    await assert.rejects(() => inFlight, (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH);
    assert.equal(harness.queries.length, 1, "closing mid-control must never spawn a replacement query");
  }

  // 3. Unsupported toggleMcpServer reports canToggle=false and refuses toggle explicitly;
  //    authority loss tears down live reusable query.
  {
    const harness = createMcpHarness({
      sid,
      supportsToggle: false,
      accountInfo: { email: "sub@example.test", subscriptionType: "max", tokenSource: "oauth" },
      initialServers: [{ name: "alpha", status: "connected", scope: "project", config: { type: "http", url: "https://example.test" } }],
      onTurn: async (_turnIdx, _user, { emit }) => {
        emit({ id: "a-auth", text: "ok", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        HOME: "/home/owner",
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: LOCAL_OWNER_GENERAL_SCOPE,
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
      () => mgr.handle("session/mcpToggle", { threadId: sid, serverName: "alpha", enabled: false, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (e: any) => e.rpcCode === RPC_ERROR.METHOD_NOT_FOUND,
    );

    // Missing direct local owner origin on subscription -> authority refusal AND live query teardown.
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

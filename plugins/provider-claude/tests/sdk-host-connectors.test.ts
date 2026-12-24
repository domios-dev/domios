import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, LIMITED_PEER_ORIGIN, OWNER_ORIGIN,PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

// Which queries may reach the owner's claude.ai connectors (mail, calendar, documents).
const root = fs.mkdtempSync(path.join(os.tmpdir(), "domios-connectors-"));
const cli = path.join(root, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(cli, "fixture", { mode: 0o755 });

async function connectorsSeen(ownerChat: string | undefined, origin: string | undefined) {
  const seen: Record<string, boolean[]> = { probe: [], turn: [], compact: [] };
  const manager = new ClaudeSdkSessionManager({
    nodeVersion: "v22.14.0",
    env: {
      HOME: root,
      DOMIOS_CLAUDE_EXECUTABLE: cli,
      DOMIOS_RUNTIME_INSTALLATION_ID: "inst-local",
      DOMIOS_RUNTIME_ACCOUNT_ID: "default",
      DOMIOS_RUNTIME_BILLING_METHOD: "api_key",
      ...(ownerChat === undefined ? {} : { DOMIOS_RUNTIME_OWNER_CHAT: ownerChat }),
    },
    emit: () => {},
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: ({ prompt, options }: any) => {
          const kind = options.persistSession === false ? "probe" : typeof prompt === "string" ? "compact" : "turn";
          seen[kind].push(options.env.ENABLE_CLAUDEAI_MCP_SERVERS !== "false");
          const handle: any = (async function* () {
            if (kind === "probe") return;
            let sessionId = options.resume;
            if (kind === "turn") {
              const { value } = await prompt[Symbol.asyncIterator]().next();
              sessionId = value.session_id;
              yield { type: "user", session_id: sessionId, uuid: value.uuid, message: { role: "user", content: "x" } };
            } else {
              yield {
                type: "system", subtype: "compact_boundary", session_id: sessionId,
                uuid: "fixture-compact", compact_metadata: { trigger: "manual", post_tokens: 100 },
              };
            }
            yield { type: "result", subtype: "success", session_id: sessionId, result: "done" };
          })();
          handle.close = async () => {};
          handle.accountInfo = async () => ({ apiKeySource: "ANTHROPIC_API_KEY" });
          return handle;
        },
      },
    }),
  } as any);
  await manager.initialize({ cwd: root });
  await manager.startSession({ cwd: root });
  await manager.startTurn({ prompt: "x", sendId: "s", hostTurnOrigin: origin });
  await manager.compactSession({ hostControlOrigin: origin });
  await manager.close();
  assert.ok(seen.probe.length > 0 && seen.turn.length === 1 && seen.compact.length === 1);
  assert.ok(seen.probe.every((on) => !on), "an account check never reaches the connectors");
  assert.equal(seen.turn[0], seen.compact[0], "compaction keeps the tools of the turn it follows");
  return seen.turn[0];
}

try {
  assert.equal(await connectorsSeen("1", DIRECT_LOCAL_OWNER_ORIGIN), true);
  assert.equal(await connectorsSeen("1", OWNER_ORIGIN), true, "a report from the owner's agents keeps the tools");
  assert.equal(await connectorsSeen("1", undefined), false, "a guest's message in the owner's chat");
  assert.equal(await connectorsSeen("1", LIMITED_PEER_ORIGIN), false, "a paired machine without full access");
  assert.equal(await connectorsSeen("0", OWNER_ORIGIN), false, "a Worker, schedule or helper");
  assert.equal(await connectorsSeen(undefined, OWNER_ORIGIN), false, "an older host that says nothing");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("sdk-host-connectors.test.ts: all assertions passed");

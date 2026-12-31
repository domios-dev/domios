import { TransportError, type HttpMethod } from "./transportClient";
import { peerTabRelayError } from "./remoteChatState";
import { describe, expect, it } from "vitest";
import { generalSessionRefusalDetail, spawnFreshGeneralSession } from "./generalSession";
import { createTabsTransport, type TabsTransportClient } from "./transport/tabs";
import type { AtomicSpawn } from "./types";

const result: AtomicSpawn = {
  tab_id: "fresh", workspace_id: "general",
  snapshot: { workspaces: [], tabs: {}, active_workspace_id: "general", focused_tab_id: "main" },
};

describe("fresh General HTTP transport", () => {
  it("sends one authoritative General intent through the domain adapter", async () => {
    const calls: unknown[] = [];
    const client: TabsTransportClient = {
      async json<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
        calls.push({ method, path, body });
        return result as T;
      },
    };
    const transport = createTabsTransport(client);
    const request = <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command !== "spawn_general_agent_session") throw new Error("Unexpected command");
      return transport.spawn_general_agent_session(args ?? {}) as Promise<T>;
    };
    expect(await spawnFreshGeneralSession("general", "configured-provider", request,
      { model: "chosen-model", reasoningEffort: "high", preset: "demo", accountId: "work" })).toEqual(result);
    expect(calls).toEqual([{
      method: "POST", path: "/api/agents/general/sessions",
      body: { workspaceId: "general", providerId: "configured-provider",
        role: "general_agent", intent: "fresh_general", model: "chosen-model", reasoningEffort: "high", preset: "demo", accountId: "work" },
    }]);
  });
});


it.each([
  new Error("second_general_refused: an existing General owns this machine"),
  new TransportError(409, "/api/agents/general/sessions", "second_general_refused: an existing General owns this machine"),
  peerTabRelayError({ status: 409, data: "second_general_refused: an existing General owns this machine" }, "/api/mesh/relay-to", "Peer refused General creation"),
])("preserves the daemon's General refusal without a client pre-read", async refusal => {
  const calls: unknown[] = [];
  const request = async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    throw refusal;
  };
  await expect(spawnFreshGeneralSession("local-general", "provider", request, {}, "peer")).rejects.toBe(refusal);
  expect(calls).toEqual([{ command: "spawn_general_agent_session", args: { peerId: "peer", params: { role: "general_agent", intent: "fresh_general" } } }]);
  expect(generalSessionRefusalDetail(refusal)).toBe("This computer already has a General agent.");
});

it("sends an explicit fresh General directly to its selected machine", async () => {
  const calls: unknown[] = [];
  const request = async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    return result as T;
  };
  await expect(spawnFreshGeneralSession("local-general", "provider", request, {}, "peer")).resolves.toEqual(result);
  expect(calls).toEqual([
    { command: "spawn_general_agent_session", args: { peerId: "peer", params: { role: "general_agent", intent: "fresh_general" } } },
  ]);
  expect(generalSessionRefusalDetail(new TransportError(409, "/api/agents/general/sessions", "another refusal"))).toBeNull();
});

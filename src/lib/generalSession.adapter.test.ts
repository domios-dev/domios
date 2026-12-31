import type { HttpMethod } from "./transportClient";
import { describe, expect, it } from "vitest";
import { spawnFreshGeneralSession } from "./generalSession";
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
        return (path === "/api/mux/state" ? result.snapshot : result) as T;
      },
    };
    const transport = createTabsTransport(client);
    const request = <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command === "mux_get_state") return transport.mux_get_state({}) as Promise<T>;
      if (command !== "spawn_general_agent_session") throw new Error("Unexpected command");
      return transport.spawn_general_agent_session(args ?? {}) as Promise<T>;
    };
    expect(await spawnFreshGeneralSession("general", "configured-provider", request,
      { model: "chosen-model", reasoningEffort: "high", preset: "demo", accountId: "work" })).toEqual(result);
    expect(calls).toEqual([{ method: "GET", path: "/api/mux/state", body: undefined }, {
      method: "POST", path: "/api/agents/general/sessions",
      body: { workspaceId: "general", providerId: "configured-provider",
        role: "general_agent", intent: "fresh_general", model: "chosen-model", reasoningEffort: "high", preset: "demo", accountId: "work" },
    }]);
  });
});


it("does not send a General start when the selected machine already has its General", async () => {
  const commands: string[] = [];
  const request = async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    commands.push(command);
    expect(args).toEqual({ peerId: "peer" });
    if (command !== "mesh_peer_tabs_list") throw new Error("No lifecycle write is allowed");
    return { peer_id: "peer", peer_name: "Peer", tabs: [{ id: "main", role: "Manager", role_profile: "general_agent", agent_session_id: "healthy" }] } as T;
  };
  await expect(spawnFreshGeneralSession("local-general", "provider", request, {}, "peer")).rejects.toThrow("already has a General");
  expect(commands).toEqual(["mesh_peer_tabs_list"]);
});

it("sends an explicit fresh General only to its selected machine when none exists", async () => {
  const calls: unknown[] = [];
  const request = async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    return (command === "mesh_peer_tabs_list" ? { tabs: [] } : result) as T;
  };
  await expect(spawnFreshGeneralSession("local-general", "provider", request, {}, "peer")).resolves.toEqual(result);
  expect(calls).toEqual([
    { command: "mesh_peer_tabs_list", args: { peerId: "peer" } },
    { command: "spawn_general_agent_session", args: { peerId: "peer", params: { role: "general_agent", intent: "fresh_general" } } },
  ]);
});

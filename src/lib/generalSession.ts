import { invoke } from "./bridge";
import { isGeneralAgent } from "./roleKind";
import type { RemotePeerTabs } from "./remoteTabPortal";
import { t } from "../i18n";
import type { MultiplexerState, AtomicSpawn } from "./types";

export type SessionLaunchIntent = "fresh_general";

export interface FreshGeneralSessionRequest {
  workspaceId?: string;
  providerId?: string;
  role: "general_agent";
  intent: SessionLaunchIntent;
  model?: string;
  reasoningEffort?: string;
  preset?: string;
  accountId?: string;
}

type FreshGeneralSelection = Pick<FreshGeneralSessionRequest, "model" | "reasoningEffort" | "preset" | "accountId">;

export function freshGeneralSessionRequest(
  workspaceId: string,
  providerId: string,
  selection: FreshGeneralSelection = {},
): FreshGeneralSessionRequest {
  return { ...selection, workspaceId, providerId, role: "general_agent", intent: "fresh_general" };
}

export function freshGeneralPeerSessionRequest() {
  return { role: "general_agent" as const, intent: "fresh_general" as const };
}

export async function spawnFreshGeneralSession(
  workspaceId: string,
  providerId: string,
  request: typeof invoke = invoke,
  selection: FreshGeneralSelection = {},
  peerId?: string,
): Promise<AtomicSpawn> {
  const tabs = peerId !== undefined
    ? (await request<RemotePeerTabs>("mesh_peer_tabs_list", { peerId })).tabs
    : Object.values((await request<MultiplexerState>("mux_get_state")).tabs);
  if (tabs.some(isGeneralAgent)) throw new Error(t("This computer already has a General agent."));
  if (peerId !== undefined) return request<AtomicSpawn>("spawn_general_agent_session", { peerId, params: freshGeneralPeerSessionRequest() });
  return request<AtomicSpawn>("spawn_general_agent_session", {
    params: freshGeneralSessionRequest(workspaceId, providerId, selection),
  });
}

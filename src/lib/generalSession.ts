import { invoke } from "./bridge";
import { reportedErrorReason } from "./describeError";
import { t } from "../i18n";
import type { AtomicSpawn } from "./types";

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

export function spawnFreshGeneralSession(
  workspaceId: string,
  providerId: string,
  request: typeof invoke = invoke,
  selection: FreshGeneralSelection = {},
  peerId?: string,
): Promise<AtomicSpawn> {
  if (peerId !== undefined) return request<AtomicSpawn>("spawn_general_agent_session", { peerId, params: freshGeneralPeerSessionRequest() });
  return request<AtomicSpawn>("spawn_general_agent_session", {
    params: freshGeneralSessionRequest(workspaceId, providerId, selection),
  });
}

export function generalSessionRefusalDetail(error: unknown): string | null {
  const failure = error && typeof error === "object" ? error as { code?: unknown; body?: unknown } : null;
  const reason = reportedErrorReason(typeof failure?.body === "string" ? failure.body : error);
  return failure?.code === "second_general_refused" || reason?.startsWith("second_general_refused:")
    ? t("This computer already has a General agent.") : null;
}

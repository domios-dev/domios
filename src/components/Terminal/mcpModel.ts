import type { ProviderDescriptor, Tab } from "../../lib/types";

export type McpServerStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled" | "unknown";
export type McpTransport = "stdio" | "sse" | "http" | "sdk" | "claudeai-proxy";
export type McpControlAction = "status" | "reconnect" | "toggle";

export interface McpServerInfo {
  name: string;
  version?: string;
}

export interface McpServerEntry {
  name: string;
  status: McpServerStatus;
  transport?: McpTransport;
  scope?: string;
  serverInfo?: McpServerInfo;
  toolCount?: number;
  error?: string;
  canReconnect: boolean;
  canToggle: boolean;
}

export interface McpBinding {
  tabId: string;
  threadId: string;
  bindingNonce: string;
  epoch: number;
  accountId: string;
  generation: number;
}

export interface McpServersSnapshot {
  supported: boolean;
  available: boolean;
  reason?: string;
  binding?: McpBinding;
  servers: readonly McpServerEntry[];
}

export interface McpRequest {
  action: McpControlAction;
  binding?: McpBinding;
  serverName?: string;
  enabled?: boolean;
}

type SdkRuntimeMcpView = {
  liveMcpControls?: boolean;
};

export function liveMcpVisible(
  runtime: ProviderDescriptor["agent_runtime"] | undefined,
  tab: Pick<Tab, "remote_peer_id"> | null | undefined,
): boolean {
  if (tab?.remote_peer_id) return false;
  const sdk = runtime?.sdkRuntime as SdkRuntimeMcpView | undefined;
  return sdk?.liveMcpControls === true;
}

export function mcpStatusLabel(status: McpServerStatus): string {
  switch (status) {
    case "connected":
      return "Connected";
    case "failed":
      return "Failed";
    case "needs-auth":
      return "Needs auth";
    case "pending":
      return "Pending";
    case "disabled":
      return "Disabled";
    default:
      return "Unknown";
  }
}

export function mcpToolCountLabel(count: number | undefined): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
  return `${count} ${count === 1 ? "tool" : "tools"}`;
}

export function buildMcpMutationRequest(
  snapshot: McpServersSnapshot | null,
  action: "reconnect" | "toggle",
  serverName: string,
  enabled?: boolean,
): McpRequest | null {
  if (!snapshot?.supported || !snapshot.available || !snapshot.binding) return null;
  const trimmed = serverName.trim();
  if (!trimmed || trimmed !== serverName) return null;
  if (action === "toggle") {
    if (typeof enabled !== "boolean") return null;
    return { action, binding: snapshot.binding, serverName, enabled };
  }
  return { action, binding: snapshot.binding, serverName };
}

export function sanitizeMcpUiMessage(raw: unknown, fallback: string): string {
  const text = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  const cleaned = text
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, "<redacted-url>")
    .replace(/\b[A-Z][A-Z0-9_]{2,}=[^\s,;]+/g, "<redacted-env>")
    .replace(/(?:sk-[A-Za-z0-9_-]{8,}|(?:Bearer|Basic)\s+[^\s"']+)/gi, "<redacted>")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return cleaned || fallback;
}

export function describeMcpOutcome(
  action: "refresh" | "reconnect" | "toggle",
  snapshot: McpServersSnapshot,
  serverName?: string,
  enabled?: boolean,
): string {
  if (action === "refresh") {
    if (!snapshot.available) return snapshot.reason ?? "MCP servers unavailable.";
    const count = snapshot.servers.length;
    return count === 0
      ? "Refreshed: no MCP servers configured."
      : `Refreshed ${count} MCP ${count === 1 ? "server" : "servers"}.`;
  }
  const target = snapshot.servers.find((server) => server.name === serverName);
  if (!target) {
    return `${serverName ?? "MCP server"} status updated.`;
  }
  const label = mcpStatusLabel(target.status);
  if (action === "reconnect") {
    return `Reconnected ${target.name}: ${label}.`;
  }
  return `${enabled ? "Enabled" : "Disabled"} ${target.name}: ${label}.`;
}

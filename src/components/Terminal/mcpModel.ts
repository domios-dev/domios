import type { ProviderDescriptor, Tab } from "../../lib/types";

export type McpServerStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled" | "unknown";
export type McpTransport = import("../../../gen/RuntimeMcpTransport").RuntimeMcpTransport;
export type McpControlAction = "status" | "reconnect" | "toggle";
export type McpOutcomeStatus = "verified" | "pending" | "failed";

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

export interface McpMutationOutcome {
  action: McpControlAction;
  serverName: string;
  status: McpOutcomeStatus;
  observedState: McpServerStatus;
  message: string;
}

export interface McpServersSnapshot {
  supported: boolean;
  available: boolean;
  reason?: string;
  binding?: McpBinding;
  outcome?: McpMutationOutcome;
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
  tab: Pick<Tab, "remote_peer_id"> | { remote_peer_id?: string | null } | null | undefined,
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

export function mcpServerMeta(
  server: Pick<McpServerEntry, "scope" | "transport" | "toolCount">,
): string | null {
  const parts = [server.scope, server.transport, mcpToolCountLabel(server.toolCount)].filter(
    (part): part is string => Boolean(part),
  );
  return parts.length > 0 ? parts.join(", ") : null;
}

export function mcpUnavailableMessage(snapshot: McpServersSnapshot): string {
  if (!snapshot.supported) {
    return "MCP server controls are unavailable for this session.";
  }
  const reason = snapshot.reason?.toLowerCase() ?? "";
  if (reason.includes("unavailable on this runtime") || reason.includes("unsupported")) {
    return "MCP server inspection is unavailable for this runtime.";
  }
  if (
    reason.includes("not active")
    || reason.includes("inactive")
    || reason.includes("not bound")
    || reason.includes("no live session")
  ) {
    return "No active connection. Send a message to establish a session.";
  }
  return "MCP server controls are currently unavailable.";
}

export function buildMcpMutationRequest(
  snapshot: McpServersSnapshot | null,
  action: "reconnect" | "toggle",
  serverName: string,
  enabled?: boolean,
): McpRequest | null {
  if (!snapshot?.supported || !snapshot.available || !snapshot.binding) return null;
  if (!Number.isSafeInteger(snapshot.binding.generation) || snapshot.binding.generation <= 0) return null;
  const trimmed = serverName.trim();
  if (!trimmed || trimmed !== serverName) return null;
  if (action === "toggle") {
    if (typeof enabled !== "boolean") return null;
    return { action, binding: snapshot.binding, serverName, enabled };
  }
  return { action, binding: snapshot.binding, serverName };
}

export function staticMcpUiError(kind: "load" | "refresh" | "reconnect" | "toggle"): string {
  switch (kind) {
    case "load":
    case "refresh":
      return "Could not load MCP server status. Refresh to check again.";
    case "reconnect":
      return "Could not reconnect MCP server. Refresh to check current status.";
    case "toggle":
      return "Could not update MCP server. Refresh to check current status.";
  }
}

export function evaluateMcpOutcome(
  action: "refresh" | "reconnect" | "toggle",
  snapshot: McpServersSnapshot,
  serverName?: string,
  enabled?: boolean,
): { kind: McpOutcomeStatus; text: string } | null {
  if (action === "refresh") {
    if (!snapshot.supported || !snapshot.available) {
      return null;
    }
    const count = snapshot.servers.length;
    return {
      kind: "verified",
      text: count === 0
        ? "Refreshed: no MCP servers configured."
        : `Refreshed ${count} MCP ${count === 1 ? "server" : "servers"}.`,
    };
  }

  if (!snapshot.supported || !snapshot.available || !serverName) {
    return { kind: "failed", text: "No active connection. Refresh to check session status." };
  }
  const matches = snapshot.servers.filter((server) => server.name === serverName);
  if (matches.length !== 1) {
    return { kind: "failed", text: `Refreshed status did not confirm ${serverName}.` };
  }
  const target = matches[0];
  const serviceOutcome = snapshot.outcome && snapshot.outcome.serverName === serverName
    ? snapshot.outcome
    : null;

  if (action === "reconnect") {
    if (target.status === "connected" && serviceOutcome?.status !== "failed" && serviceOutcome?.status !== "pending") {
      return { kind: "verified", text: `Reconnected ${target.name}: Connected.` };
    }
    if (target.status === "pending" || serviceOutcome?.status === "pending") {
      return { kind: "pending", text: `Reconnect for ${target.name} is still pending.` };
    }
    if (target.status === "needs-auth") {
      return { kind: "failed", text: `Reconnect for ${target.name} requires authentication.` };
    }
    return { kind: "failed", text: `Reconnect for ${target.name} failed (${mcpStatusLabel(target.status)}).` };
  }

  if (enabled === false) {
    if (target.status === "disabled" && serviceOutcome?.status !== "failed" && serviceOutcome?.status !== "pending") {
      return { kind: "verified", text: `Disabled ${target.name}.` };
    }
    if (target.status === "pending" || serviceOutcome?.status === "pending") {
      return { kind: "pending", text: `Disabling ${target.name} is still pending.` };
    }
    return { kind: "failed", text: `Disabling ${target.name} was not confirmed (${mcpStatusLabel(target.status)}).` };
  }

  if (target.status === "connected" && serviceOutcome?.status !== "failed" && serviceOutcome?.status !== "pending") {
    return { kind: "verified", text: `Enabled ${target.name}: Connected.` };
  }
  if (target.status === "pending" || serviceOutcome?.status === "pending") {
    return { kind: "pending", text: `Enabling ${target.name} is still pending.` };
  }
  if (target.status === "needs-auth") {
    return { kind: "failed", text: `Enabled ${target.name}, but authentication is required.` };
  }
  return { kind: "failed", text: `Enabling ${target.name} failed (${mcpStatusLabel(target.status)}).` };
}

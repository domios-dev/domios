import type { ProviderDescriptor, Tab } from "../../lib/types";

export type McpServerStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled" | "unknown";
export type McpTransport = import("../../../gen/RuntimeMcpTransport").RuntimeMcpTransport;
export type McpControlAction = "status" | "reconnect" | "toggle" | "reload" | "signIn";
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
  canSignIn?: boolean;
  signInUrl?: string;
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
  canReload?: boolean;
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

type McpTab = Pick<Tab, "remote_peer_id"> | { remote_peer_id?: string | null } | null | undefined;

/** The harness reads and edits its own MCP server settings. */
export function mcpConfigurable(runtime: ProviderDescriptor["agent_runtime"] | undefined, tab: McpTab): boolean {
  return !tab?.remote_peer_id && (runtime as { mcpConfig?: boolean } | undefined)?.mcpConfig === true;
}

/** Whether the tab has anything to show about MCP servers: live controls or its settings. */
export function mcpVisible(runtime: ProviderDescriptor["agent_runtime"] | undefined, tab: McpTab): boolean {
  if (tab?.remote_peer_id) return false;
  if (mcpConfigurable(runtime, tab)) return true;
  const sdk = runtime?.sdkRuntime as SdkRuntimeMcpView | undefined;
  if (sdk) return sdk.liveMcpControls === true;
  const methods = runtime?.requestMethods as Record<string, readonly string[]> | undefined;
  return methods?.control?.includes("mcpServerStatus/list") === true;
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

/** The host of a sign-in page, or nothing unless it is https or on this computer. */
export function mcpSignInHost(url: string | undefined): string | null {
  const link = url && URL.canParse(url) ? new URL(url) : null;
  if (!link || link.username || link.password) return null;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(link.hostname);
  return link.protocol === "https:" || (link.protocol === "http:" && local) ? link.host : null;
}

export function buildMcpMutationRequest(
  snapshot: McpServersSnapshot | null,
  action: "reconnect" | "toggle" | "reload" | "signIn",
  serverName = "",
  enabled?: boolean,
): McpRequest | null {
  if (!snapshot?.supported || !snapshot.available || !snapshot.binding) return null;
  if (!Number.isSafeInteger(snapshot.binding.generation) || snapshot.binding.generation <= 0) return null;
  if (action === "reload") return { action, binding: snapshot.binding };
  const trimmed = serverName.trim();
  if (!trimmed || trimmed !== serverName) return null;
  if (action === "toggle") {
    if (typeof enabled !== "boolean") return null;
    return { action, binding: snapshot.binding, serverName, enabled };
  }
  return { action, binding: snapshot.binding, serverName };
}

export function staticMcpUiError(kind: "load" | "refresh" | "reconnect" | "toggle" | "reload" | "signIn"): string {
  switch (kind) {
    case "reload":
      return "Could not reload MCP servers. Check the agent's settings file, then refresh.";
    case "signIn":
      return "Could not start the sign-in. Refresh the list, then try again.";
    case "load":
    case "refresh":
      return "Could not load MCP server status. Refresh to check again.";
    case "reconnect":
      return "Could not reconnect MCP server. Refresh to check current status.";
    case "toggle":
      return "Could not update MCP server. Refresh to check current status.";
  }
}

/** The host's answers after which the last known list still holds. */
export function mcpWaitMessage(kind: Parameters<typeof staticMcpUiError>[0], error: unknown): string | null {
  const said = error instanceof Error ? error.message : String(error);
  if (kind === "reload" && said.includes("The agent is working.")) return "The agent is working. Reload the MCP servers when it has finished.";
  if (!said.includes("MCP control timed out.")) return null;
  return kind === "signIn"
    ? "The server is slow to answer. Try the sign-in again in a moment."
    : "Still loading: a server is slow to answer. Refresh to check again.";
}

export function evaluateMcpOutcome(
  action: "refresh" | "reconnect" | "toggle" | "reload" | "signIn",
  snapshot: McpServersSnapshot,
  serverName?: string,
  enabled?: boolean,
): { kind: McpOutcomeStatus; text: string } | null {
  if (action === "signIn") {
    const offered = snapshot.servers.find((server) => server.name === serverName);
    // The link dock itself says what to do next.
    return mcpSignInHost(offered?.signInUrl) ? null : { kind: "failed", text: `${serverName} did not offer a sign-in page.` };
  }
  if (action === "refresh" || action === "reload") {
    if (!snapshot.supported || !snapshot.available) {
      return null;
    }
    const count = snapshot.servers.length;
    const done = action === "reload" ? "Reloaded" : "Refreshed";
    return {
      kind: "verified",
      text: count === 0
        ? `${done}: no MCP servers configured.`
        : `${done} ${count} MCP ${count === 1 ? "server" : "servers"}.`,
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

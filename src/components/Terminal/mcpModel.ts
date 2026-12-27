import type { ProviderDescriptor, Tab } from "../../lib/types";
import { t, tp } from "../../i18n";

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
      return t("Connected");
    case "failed":
      return t("Failed");
    case "needs-auth":
      return t("Needs auth");
    case "pending":
      return t("Pending");
    case "disabled":
      return t("Disabled");
    default:
      return t("Unknown");
  }
}

export function mcpToolCountLabel(count: number | undefined): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
  return tp("{count} tool", "{count} tools", count);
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
    return t("MCP server controls are unavailable for this session.");
  }
  const reason = snapshot.reason?.toLowerCase() ?? "";
  if (reason.includes("unavailable on this runtime") || reason.includes("unsupported")) {
    return t("MCP server inspection is unavailable for this runtime.");
  }
  if (
    reason.includes("not active")
    || reason.includes("inactive")
    || reason.includes("not bound")
    || reason.includes("no live session")
  ) {
    return t("No active connection. Send a message to establish a session.");
  }
  return t("MCP server controls are currently unavailable.");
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
      return t("Could not reload MCP servers. Check the agent's settings file, then refresh.");
    case "signIn":
      return t("Could not start the sign-in. Refresh the list, then try again.");
    case "load":
    case "refresh":
      return t("Could not load MCP server status. Refresh to check again.");
    case "reconnect":
      return t("Could not reconnect MCP server. Refresh to check current status.");
    case "toggle":
      return t("Could not update MCP server. Refresh to check current status.");
  }
}

/** The host's answers after which the last known list still holds. */
export function mcpWaitMessage(kind: Parameters<typeof staticMcpUiError>[0], error: unknown): string | null {
  const said = error instanceof Error ? error.message : String(error);
  if (kind === "reload" && said.includes("The agent is working.")) return t("The agent is working. Reload the MCP servers when it has finished.");
  if (!said.includes("MCP control timed out.")) return null;
  return kind === "signIn"
    ? t("The server is slow to answer. Try the sign-in again in a moment.")
    : t("Still loading: a server is slow to answer. Refresh to check again.");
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
    return mcpSignInHost(offered?.signInUrl) ? null : { kind: "failed", text: t("{name} did not offer a sign-in page.", { name: serverName ?? "" }) };
  }
  if (action === "refresh" || action === "reload") {
    if (!snapshot.supported || !snapshot.available) {
      return null;
    }
    const count = snapshot.servers.length;
    if (action === "reload") {
      return {
        kind: "verified",
        text: count === 0
          ? t("Reloaded: no MCP servers configured.")
          : tp("Reloaded {count} MCP server.", "Reloaded {count} MCP servers.", count),
      };
    }
    return {
      kind: "verified",
      text: count === 0
        ? t("Refreshed: no MCP servers configured.")
        : tp("Refreshed {count} MCP server.", "Refreshed {count} MCP servers.", count),
    };
  }

  if (!snapshot.supported || !snapshot.available || !serverName) {
    return { kind: "failed", text: t("No active connection. Refresh to check session status.") };
  }
  const matches = snapshot.servers.filter((server) => server.name === serverName);
  if (matches.length !== 1) {
    return { kind: "failed", text: t("Refreshed status did not confirm {name}.", { name: serverName }) };
  }
  const target = matches[0];
  const serviceOutcome = snapshot.outcome && snapshot.outcome.serverName === serverName
    ? snapshot.outcome
    : null;

  if (action === "reconnect") {
    if (target.status === "connected" && serviceOutcome?.status !== "failed" && serviceOutcome?.status !== "pending") {
      return { kind: "verified", text: t("Reconnected {name}: Connected.", { name: target.name }) };
    }
    if (target.status === "pending" || serviceOutcome?.status === "pending") {
      return { kind: "pending", text: t("Reconnect for {name} is still pending.", { name: target.name }) };
    }
    if (target.status === "needs-auth") {
      return { kind: "failed", text: t("Reconnect for {name} requires authentication.", { name: target.name }) };
    }
    return { kind: "failed", text: t("Reconnect for {name} failed ({status}).", { name: target.name, status: mcpStatusLabel(target.status) }) };
  }

  if (enabled === false) {
    if (target.status === "disabled" && serviceOutcome?.status !== "failed" && serviceOutcome?.status !== "pending") {
      return { kind: "verified", text: t("Disabled {name}.", { name: target.name }) };
    }
    if (target.status === "pending" || serviceOutcome?.status === "pending") {
      return { kind: "pending", text: t("Disabling {name} is still pending.", { name: target.name }) };
    }
    return { kind: "failed", text: t("Disabling {name} was not confirmed ({status}).", { name: target.name, status: mcpStatusLabel(target.status) }) };
  }

  if (target.status === "connected" && serviceOutcome?.status !== "failed" && serviceOutcome?.status !== "pending") {
    return { kind: "verified", text: t("Enabled {name}: Connected.", { name: target.name }) };
  }
  if (target.status === "pending" || serviceOutcome?.status === "pending") {
    return { kind: "pending", text: t("Enabling {name} is still pending.", { name: target.name }) };
  }
  if (target.status === "needs-auth") {
    return { kind: "failed", text: t("Enabled {name}, but authentication is required.", { name: target.name }) };
  }
  return { kind: "failed", text: t("Enabling {name} failed ({status}).", { name: target.name, status: mcpStatusLabel(target.status) }) };
}

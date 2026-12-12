import { mcpStatusLabel, mcpToolCountLabel } from "./mcpModel";
import { useSessionMcp } from "./useSessionMcp";

function pendingAnnouncement(pending: ReturnType<typeof useSessionMcp>["pending"]): string | null {
  if (!pending) return null;
  if (pending.kind === "load") return "Checking MCP servers...";
  if (pending.kind === "refresh") return "Refreshing MCP servers...";
  if (pending.kind === "reconnect") return `Reconnecting ${pending.serverName}...`;
  return `${pending.enabled ? "Enabling" : "Disabling"} ${pending.serverName}...`;
}

export function SessionMcpDetails({ tabId }: { tabId: string }) {
  const mcp = useSessionMcp(tabId, true);
  const statusText = pendingAnnouncement(mcp.pending) ?? mcp.notice;
  const unavailable = mcp.snapshot !== null && (!mcp.snapshot.supported || !mcp.snapshot.available);
  const canMutate = !mcp.busy && Boolean(mcp.snapshot?.binding && mcp.snapshot.binding.generation > 0);

  return (
    <div className="min-w-0 w-full space-y-2 text-xs text-[var(--ct-fg)]" data-testid="session-mcp-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">MCP servers</span>
        <button
          type="button"
          className="rounded border border-[var(--ct-border)] px-2 py-0.5 text-[11px] disabled:opacity-50"
          disabled={mcp.busy}
          aria-label="Refresh MCP servers"
          onClick={mcp.refresh}
        >
          {mcp.pending?.kind === "refresh" ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {statusText && (
        <p role="status" aria-live="polite" className="text-[11px] text-[var(--ct-fg-muted)]">
          {statusText}
        </p>
      )}

      {mcp.error && (
        <p role="alert" className="text-[11px] text-[var(--ct-danger,currentColor)]">
          {mcp.error}
        </p>
      )}

      {unavailable && (
        <p data-testid="session-mcp-unavailable" className="text-[11px] text-[var(--ct-fg-muted)]">
          {mcp.snapshot?.reason ?? "MCP server controls are unavailable for this session."}
        </p>
      )}

      {mcp.snapshot?.supported && mcp.snapshot.available && mcp.snapshot.servers.length === 0 && (
        <p data-testid="session-mcp-empty" className="text-[11px] text-[var(--ct-fg-muted)]">
          No MCP servers configured for this session.
        </p>
      )}

      {mcp.snapshot?.supported && mcp.snapshot.available && mcp.snapshot.servers.length > 0 && (
        <ul role="list" aria-label="MCP servers" className="space-y-1.5">
          {mcp.snapshot.servers.map((server) => {
            const isDisabled = server.status === "disabled";
            const tools = mcpToolCountLabel(server.toolCount);
            const isReconnecting = mcp.pending?.kind === "reconnect" && mcp.pending.serverName === server.name;
            const isToggling = mcp.pending?.kind === "toggle" && mcp.pending.serverName === server.name;
            return (
              <li
                key={server.name}
                data-testid={`mcp-server-${server.name}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--ct-border)] px-2 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium break-all">{server.name}</span>
                    <span data-testid={`mcp-status-${server.name}`} className="text-[11px] text-[var(--ct-fg-muted)]">
                      {mcpStatusLabel(server.status)}
                    </span>
                    {server.scope && <span className="text-[10px] text-[var(--ct-fg-muted)]">· {server.scope}</span>}
                    {server.transport && <span className="text-[10px] text-[var(--ct-fg-muted)]">· {server.transport}</span>}
                    {tools && <span className="text-[10px] text-[var(--ct-fg-muted)]">· {tools}</span>}
                  </div>
                  {server.serverInfo && (
                    <p className="text-[10px] text-[var(--ct-fg-muted)]">
                      {server.serverInfo.name}{server.serverInfo.version ? ` ${server.serverInfo.version}` : ""}
                    </p>
                  )}
                  {server.error && (
                    <p className="text-[11px] text-[var(--ct-danger,currentColor)] break-words">
                      {server.error}
                    </p>
                  )}
                </div>
                <div role="group" aria-label={`Controls for ${server.name}`} className="flex items-center gap-1.5">
                  {server.canReconnect && (
                    <button
                      type="button"
                      className="rounded border border-[var(--ct-border)] px-2 py-0.5 text-[11px] disabled:opacity-50"
                      disabled={!canMutate}
                      aria-label={`Reconnect ${server.name}`}
                      onClick={() => mcp.reconnect(server.name)}
                    >
                      {isReconnecting ? "Reconnecting..." : "Reconnect"}
                    </button>
                  )}
                  {server.canToggle && (
                    <button
                      type="button"
                      className="rounded border border-[var(--ct-border)] px-2 py-0.5 text-[11px] disabled:opacity-50"
                      disabled={!canMutate}
                      aria-pressed={!isDisabled}
                      aria-label={`${isDisabled ? "Enable" : "Disable"} ${server.name}`}
                      onClick={() => mcp.toggle(server.name, isDisabled)}
                    >
                      {isToggling ? "Updating..." : isDisabled ? "Enable" : "Disable"}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

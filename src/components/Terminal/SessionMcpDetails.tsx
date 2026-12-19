import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { listen, type UnlistenFn } from "../../lib/bridge";
import { Button } from "../shared/Button";
import { UrlElicitationDock } from "./ComposerApprovalDock";
import {
  mcpServerMeta,
  mcpSignInHost,
  mcpStatusLabel,
  mcpUnavailableMessage,
  type McpServerStatus,
} from "./mcpModel";
import { useSessionMcp } from "./useSessionMcp";

function pendingAnnouncement(pending: ReturnType<typeof useSessionMcp>["pending"]): string | null {
  if (!pending) return null;
  if (pending.kind === "load") return "Checking MCP servers...";
  if (pending.kind === "refresh") return "Refreshing MCP servers...";
  if (pending.kind === "reload") return "Reloading MCP servers...";
  if (pending.kind === "signIn") return `Asking ${pending.serverName} for its sign-in page...`;
  if (pending.kind === "reconnect") return `Reconnecting ${pending.serverName}...`;
  return `${pending.enabled ? "Enabling" : "Disabling"} ${pending.serverName}...`;
}

function statusToneClass(status: McpServerStatus): string {
  if (status === "failed") return "text-[var(--ct-err)] font-medium";
  if (status === "needs-auth") return "text-[var(--ct-warn)] font-medium";
  return "text-[var(--ct-muted-fg)]";
}

export function SessionMcpDetails({
  tabId,
  titleId,
  headerActions,
}: {
  tabId: string;
  titleId?: string;
  headerActions?: ReactNode;
}) {
  const mcp = useSessionMcp(tabId, true);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const offered = mcp.snapshot?.servers.find((server) => mcpSignInHost(server.signInUrl) && server.name !== signingIn);
  const statusText = pendingAnnouncement(mcp.pending)
    ?? (signingIn ? `Finish signing in to ${signingIn} in the browser. The list refreshes when you come back.` : mcp.notice);
  const [stale, setStale] = useState(false);
  const refresh = useEffectEvent(() => {
    setStale(false);
    setSigningIn(null);
    mcp.refresh();
  });
  useEffect(() => {
    if (stale && !mcp.busy) refresh();
  }, [stale, mcp.busy]);
  useEffect(() => {
    if (!signingIn) return;
    const returned = () => setStale(true);
    window.addEventListener("focus", returned);
    return () => window.removeEventListener("focus", returned);
  }, [signingIn]);
  useEffect(() => {
    let closed = false;
    let stop: UnlistenFn | undefined;
    // Codex tells in the chat that a sign-in ended, which can be after the person came back.
    void listen<{ messages: { id?: string }[] }>(`tab-chat-msg-${tabId}`, ({ payload }) => {
      if (payload.messages.some((message) => message.id?.startsWith("mcp-sign-in:"))) setStale(true);
    }).then((unlisten) => { if (closed) unlisten(); else stop = unlisten; }, () => undefined);
    return () => { closed = true; stop?.(); };
  }, [tabId]);
  const unavailable = mcp.snapshot !== null && (!mcp.snapshot.supported || !mcp.snapshot.available);
  const canMutate = !mcp.busy && Boolean(mcp.snapshot?.binding && mcp.snapshot.binding.generation > 0);

  return (
    <div className="flex min-h-0 min-w-0 w-full flex-col gap-2 text-xs text-[var(--ct-fg)]" data-testid="session-mcp-panel">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <span id={titleId} className="font-medium">MCP servers</span>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="compact"
            disabled={mcp.busy}
            aria-label="Refresh MCP servers"
            onClick={mcp.refresh}
          >
            {mcp.pending?.kind === "refresh" ? "Refreshing..." : "Refresh"}
          </Button>
          {mcp.snapshot?.canReload && (
            <Button
              variant="ghost"
              size="compact"
              disabled={!canMutate}
              aria-label="Reload MCP servers from settings"
              title="Read the settings file again and restart its servers"
              onClick={mcp.reload}
            >
              {mcp.pending?.kind === "reload" ? "Reloading..." : "Reload"}
            </Button>
          )}
          {headerActions}
        </div>
      </div>

      {offered?.signInUrl && (
        <UrlElicitationDock
          key={offered.name}
          tabId={tabId}
          busy={mcp.busy}
          elicitation={{
            mode: "url",
            message: `Sign in to ${offered.name} to use its tools.`,
            url: offered.signInUrl,
            host: mcpSignInHost(offered.signInUrl) ?? "",
          }}
          onAnswer={async (answer) => {
            if (answer === "accept") setSigningIn(offered.name);
            else mcp.refresh();
          }}
        />
      )}

      {statusText && (
        <p role="status" aria-live="polite" className="text-[11px] text-[var(--ct-muted-fg)] break-words">
          {statusText}
        </p>
      )}

      {mcp.error && (
        <p role="alert" className="text-[11px] text-[var(--ct-err)] break-words">
          {mcp.error}
        </p>
      )}

      {unavailable && !mcp.error && mcp.snapshot && (
        <p data-testid="session-mcp-unavailable" className="text-[11px] text-[var(--ct-muted-fg)] break-words">
          {mcpUnavailableMessage(mcp.snapshot)}
        </p>
      )}

      {mcp.snapshot?.supported && mcp.snapshot.available && mcp.snapshot.servers.length === 0 && (
        <p data-testid="session-mcp-empty" className="text-[11px] text-[var(--ct-muted-fg)] break-words">
          No MCP servers configured for this session.
        </p>
      )}

      {mcp.snapshot?.supported && mcp.snapshot.available && mcp.snapshot.servers.length > 0 && (
        <ul role="list" aria-label="MCP servers" className="min-h-0 space-y-1.5 overflow-y-auto overscroll-contain">
          {mcp.snapshot.servers.map((server) => {
            const isDisabled = server.status === "disabled";
            const meta = mcpServerMeta(server);
            const isReconnecting = mcp.pending?.kind === "reconnect" && mcp.pending.serverName === server.name;
            const isToggling = mcp.pending?.kind === "toggle" && mcp.pending.serverName === server.name;
            const isSigningIn = mcp.pending?.kind === "signIn" && mcp.pending.serverName === server.name;
            const hasControls = server.canReconnect || server.canToggle || server.canSignIn;
            return (
              <li
                key={server.name}
                data-testid={`mcp-server-${server.name}`}
                className="flex flex-wrap items-start justify-between gap-2 rounded border border-[var(--ct-border)] px-2 py-1.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="font-medium break-words [overflow-wrap:anywhere]">{server.name}</span>
                    <span
                      data-testid={`mcp-status-${server.name}`}
                      className={`text-[11px] ${statusToneClass(server.status)}`}
                    >
                      {mcpStatusLabel(server.status)}
                    </span>
                  </div>
                  {meta && (
                    <p
                      data-testid={`mcp-meta-${server.name}`}
                      className="text-[10px] text-[var(--ct-muted-fg)] break-words"
                    >
                      {meta}
                    </p>
                  )}
                  {server.serverInfo && (
                    <p className="text-[10px] text-[var(--ct-muted-fg)] break-words [overflow-wrap:anywhere]">
                      {server.serverInfo.name}{server.serverInfo.version ? ` ${server.serverInfo.version}` : ""}
                    </p>
                  )}
                  {server.error && (
                    <p className="text-[11px] text-[var(--ct-err)] break-words [overflow-wrap:anywhere]">
                      {server.error}
                    </p>
                  )}
                </div>
                {hasControls && (
                  <div role="group" aria-label={`Controls for ${server.name}`} className="flex shrink-0 items-center gap-1">
                    {server.canSignIn && (
                      <Button
                        variant="ghost"
                        size="compact"
                        disabled={!canMutate}
                        aria-label={`Sign in to ${server.name}`}
                        onClick={() => {
                          setSigningIn(null);
                          mcp.signIn(server.name);
                        }}
                      >
                        {isSigningIn ? "Opening..." : "Sign in"}
                      </Button>
                    )}
                    {server.canReconnect && (
                      <Button
                        variant="ghost"
                        size="compact"
                        disabled={!canMutate}
                        aria-label={`Reconnect ${server.name}`}
                        onClick={() => mcp.reconnect(server.name)}
                      >
                        {isReconnecting ? "Reconnecting..." : "Reconnect"}
                      </Button>
                    )}
                    {server.canToggle && (
                      <Button
                        variant="ghost"
                        size="compact"
                        disabled={!canMutate}
                        aria-label={`${isDisabled ? "Enable" : "Disable"} ${server.name}`}
                        onClick={() => mcp.toggle(server.name, isDisabled)}
                      >
                        {isToggling ? "Updating..." : isDisabled ? "Enable" : "Disable"}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

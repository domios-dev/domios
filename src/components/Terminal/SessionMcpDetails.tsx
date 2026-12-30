import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import type { HostTranscriptChange } from "@codeterm/chat-core";
import { listen, type UnlistenFn } from "../../lib/bridge";
import { Button } from "../shared/Button";
import { UrlElicitationDock } from "./ComposerApprovalDock";
import { mcpEditForm, mcpNewForm, mcpRows, type McpForm } from "./mcpConfigModel";
import { mcpSignInHost, mcpUnavailableMessage } from "./mcpModel";
import { McpChangeReview, McpServerEditor } from "./McpServerEditor";
import { McpServerRow } from "./McpServerRow";
import { useMcpConfig } from "./useMcpConfig";
import { useRestartTab } from "./useRestartTab";
import { useSessionMcp } from "./useSessionMcp";
import { t } from "../../i18n";

function pendingAnnouncement(pending: ReturnType<typeof useSessionMcp>["pending"]): string | null {
  if (!pending) return null;
  if (pending.kind === "load") return t("Checking MCP servers...");
  if (pending.kind === "refresh") return t("Refreshing MCP servers...");
  if (pending.kind === "reload") return t("Reloading MCP servers...");
  if (pending.kind === "signIn") return t("Asking {name} for its sign-in page...", { name: pending.serverName });
  if (pending.kind === "reconnect") return t("Reconnecting {name}...", { name: pending.serverName });
  return pending.enabled
    ? t("Enabling {name}...", { name: pending.serverName })
    : t("Disabling {name}...", { name: pending.serverName });
}

export function SessionMcpDetails({
  tabId,
  titleId,
  headerActions,
  configurable = false,
}: {
  tabId: string;
  titleId?: string;
  headerActions?: ReactNode;
  /** The harness can read and change its own MCP settings. */
  configurable?: boolean;
}) {
  const mcp = useSessionMcp(tabId, true);
  const config = useMcpConfig(tabId, configurable);
  const agent = useRestartTab(tabId);
  const [form, setForm] = useState<McpForm | null>(null);
  const [restartNeeded, setRestartNeeded] = useState(false);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const offered = mcp.snapshot?.servers.find((server) => mcpSignInHost(server.signInUrl) && server.name !== signingIn);
  const statusText = pendingAnnouncement(mcp.pending)
    ?? (signingIn ? t("Finish signing in to {name} in the browser. The list refreshes when you come back.", { name: signingIn }) : mcp.notice);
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
    void listen<{ tab_id?: string; transcript_change?: HostTranscriptChange }>(`tab-chat-msg-${tabId}`, ({ payload }) => {
      if (payload.transcript_change?.upserts.some((message) => message.id.startsWith("mcp-sign-in:"))) setStale(true);
    }).then((unlisten) => { if (closed) unlisten(); else stop = unlisten; }, () => undefined);
    return () => { closed = true; stop?.(); };
  }, [tabId]);
  const live = Boolean(mcp.snapshot?.supported && mcp.snapshot.available);
  // A harness without live controls says nothing about them when its settings are manageable.
  const unavailable = mcp.snapshot !== null && !live && (mcp.snapshot.supported || !configurable);
  const canMutate = !mcp.busy && Boolean(mcp.snapshot?.binding && mcp.snapshot.binding.generation > 0);
  const rows = mcpRows(live ? mcp.snapshot?.servers ?? [] : [], config.list?.servers ?? []);
  const scopes = config.list?.files.filter((file) => !file.error).map((file) => file.scope) ?? [];
  const editing = form !== null || config.review !== null;
  const saved = () => {
    setForm(null);
    // Reading the settings again applies the change without restarting the agent.
    if (mcp.snapshot?.canReload) mcp.reload();
    else setRestartNeeded(true);
  };

  return (
    <div className="flex min-h-0 min-w-0 w-full flex-col gap-2 text-xs text-[var(--ct-fg)]" data-testid="session-mcp-panel">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <span id={titleId} className="font-medium">MCP servers</span>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="compact"
            disabled={mcp.busy}
            aria-label={t("Refresh MCP servers")}
            onClick={() => { mcp.refresh(); config.refresh(); }}
          >
            {mcp.pending?.kind === "refresh" ? t("Refreshing...") : t("Refresh")}
          </Button>
          {mcp.snapshot?.canReload && (
            <Button
              variant="ghost"
              size="compact"
              disabled={!canMutate}
              aria-label={t("Reload MCP servers from settings")}
              title={t("Read the settings file again and restart its servers")}
              onClick={mcp.reload}
            >
              {mcp.pending?.kind === "reload" ? t("Reloading...") : t("Reload")}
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
            message: t("Sign in to {name} to use its tools.", { name: offered.name }),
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

      {[mcp.error, config.error, agent.error].map((message) => message && (
        <p key={message} role="alert" className="text-[11px] text-[var(--ct-err)] break-words">
          {message}
        </p>
      ))}

      {config.list?.toggleNote && (
        <p className="text-[var(--ct-muted-fg)]">{config.list.toggleNote}</p>
      )}
      {config.list?.files.filter((file) => file.error).map((file) => (
        <p key={`${file.scope}:${file.path}`} role="alert" className="text-[11px] text-[var(--ct-err)] break-words [overflow-wrap:anywhere]">
          {file.path}: {file.error}
        </p>
      ))}

      {restartNeeded && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2">
          <span>Saved. It takes effect when the agent restarts.</span>
          <Button
            variant="ghost"
            size="compact"
            disabled={agent.restarting}
            onClick={() => void agent.restart().then((done) => { if (done) setRestartNeeded(false); })}
          >
            {agent.restarting ? t("Restarting...") : t("Restart agent")}
          </Button>
        </div>
      )}

      {unavailable && !mcp.error && mcp.snapshot && (
        <p data-testid="session-mcp-unavailable" className="text-[11px] text-[var(--ct-muted-fg)] break-words">
          {mcpUnavailableMessage(mcp.snapshot)}
        </p>
      )}

      {/* The form stays mounted behind the review, so Back returns to what was typed. */}
      {form && (
        <div hidden={config.review !== null} className="min-h-0 overflow-y-auto">
          <McpServerEditor initial={form} scopes={scopes} config={config} onCancel={() => { setForm(null); config.back(); }} />
        </div>
      )}
      {config.review && <McpChangeReview config={config} onSaved={saved} />}

      {!editing && rows.length === 0 && (live || config.list) && (
        <p data-testid="session-mcp-empty" className="text-[11px] text-[var(--ct-muted-fg)] break-words">
          No MCP servers configured for this session.
        </p>
      )}

      {/* Rows stay mounted behind a form so their opened details and results survive a cancel. */}
      {rows.length > 0 && (
        <ul role="list" aria-label="MCP servers" hidden={editing} className="min-h-0 space-y-1.5 overflow-y-auto overscroll-contain">
          {rows.map((row) => (
            <McpServerRow
              key={row.name}
              row={row}
              mcp={mcp}
              config={config}
              canMutate={canMutate}
              canToggleFile={Boolean(config.list?.toggle)}
              onSignIn={(name) => { setSigningIn(null); mcp.signIn(name); }}
              onEdit={() => { if (row.entry) setForm(mcpEditForm(row.entry)); }}
            />
          ))}
        </ul>
      )}

      {!editing && scopes.length > 0 && (
        <Button variant="ghost" size="compact" className="self-start" onClick={() => setForm(mcpNewForm(scopes[0]))}>
          Add server
        </Button>
      )}
    </div>
  );
}

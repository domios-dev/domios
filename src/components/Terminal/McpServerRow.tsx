import { useState } from "react";
import { Button } from "../shared/Button";
import { mcpScopeLabel, type McpRow } from "./mcpConfigModel";
import { mcpServerMeta, mcpStatusLabel, type McpServerStatus } from "./mcpModel";
import { McpServerSettings } from "./McpServerSettings";
import type { McpConfigState } from "./useMcpConfig";
import type { useSessionMcp } from "./useSessionMcp";
import { t } from "../../i18n";

function statusToneClass(status: McpServerStatus | undefined): string {
  if (status === "failed") return "text-[var(--ct-err)] font-medium";
  if (status === "needs-auth") return "text-[var(--ct-warn)] font-medium";
  return "text-[var(--ct-muted-fg)]";
}

export function McpServerRow({
  row,
  mcp,
  config,
  canMutate,
  canToggleFile,
  onSignIn,
  onEdit,
}: {
  row: McpRow;
  mcp: ReturnType<typeof useSessionMcp>;
  config: McpConfigState;
  canMutate: boolean;
  /** The settings file can turn a server off, for harnesses the live session cannot. */
  canToggleFile: boolean;
  onSignIn: (name: string) => void;
  onEdit: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { live, entry, name } = row;
  const status: McpServerStatus | undefined = live?.status ?? (entry && !entry.enabled ? "disabled" : undefined);
  const statusLabel = status
    ? mcpStatusLabel(status)
    : mcp.snapshot?.available ? t("Not loaded") : null;
  const liveDisabled = live?.status === "disabled";
  const fileDisabled = entry?.enabled === false;
  const meta = live ? mcpServerMeta(live) : entry ? `${mcpScopeLabel(entry.scope)}, ${entry.transport}` : null;
  const pending = mcp.pending && "serverName" in mcp.pending && mcp.pending.serverName === name ? mcp.pending.kind : null;
  // A harness that cannot restart one server can still read its settings again and restart them all.
  const retry = live?.status === "failed" && !live.canReconnect && Boolean(mcp.snapshot?.canReload);
  const fileToggle = !live?.canToggle && canToggleFile && entry && !entry.readOnly ? entry : null;

  return (
    <li
      data-testid={`mcp-server-${name}`}
      className="flex flex-wrap items-start justify-between gap-2 rounded border border-[var(--ct-border)] px-2 py-1.5"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="font-medium break-words [overflow-wrap:anywhere]">{name}</span>
          {statusLabel && (
            <span data-testid={`mcp-status-${name}`} className={`text-[11px] ${statusToneClass(status)}`}>
              {statusLabel}
            </span>
          )}
        </div>
        {meta && (
          <p data-testid={`mcp-meta-${name}`} className="text-[10px] text-[var(--ct-muted-fg)] break-words">
            {meta}
          </p>
        )}
        {live?.serverInfo && (
          <p className="text-[10px] text-[var(--ct-muted-fg)] break-words [overflow-wrap:anywhere]">
            {live.serverInfo.name}{live.serverInfo.version ? ` ${live.serverInfo.version}` : ""}
          </p>
        )}
        {live?.error && (
          <p className="text-[11px] text-[var(--ct-err)] break-words [overflow-wrap:anywhere]">{live.error}</p>
        )}
      </div>
      <div role="group" aria-label={t("Controls for {name}", { name })} className="flex shrink-0 items-center gap-1">
        {live?.canSignIn && (
          <Button variant="ghost" size="compact" disabled={!canMutate} aria-label={t("Sign in to {name}", { name })} onClick={() => onSignIn(name)}>
            {pending === "signIn" ? t("Opening...") : t("Sign in")}
          </Button>
        )}
        {live?.canReconnect && (
          <Button variant="ghost" size="compact" disabled={!canMutate} aria-label={t("Reconnect {name}", { name })} onClick={() => mcp.reconnect(name)}>
            {pending === "reconnect" ? t("Reconnecting...") : t("Reconnect")}
          </Button>
        )}
        {retry && (
          <Button variant="ghost" size="compact" disabled={!canMutate} aria-label={t("Retry {name}", { name })} title={t("Restarts the MCP servers")} onClick={mcp.reload}>
            Retry
          </Button>
        )}
        {live?.canToggle && (
          <Button variant="ghost" size="compact" disabled={!canMutate} aria-label={liveDisabled ? t("Enable {name}", { name }) : t("Disable {name}", { name })} onClick={() => mcp.toggle(name, liveDisabled)}>
            {pending === "toggle" ? t("Updating...") : liveDisabled ? t("Enable") : t("Disable")}
          </Button>
        )}
        {fileToggle && (
          <Button
            variant="ghost"
            size="compact"
            disabled={config.busy}
            aria-label={fileDisabled ? t("Enable {name}", { name }) : t("Disable {name}", { name })}
            onClick={() => void config.preview({ kind: "enable", scope: fileToggle.scope, name, enabled: fileDisabled })}
          >
            {fileDisabled ? t("Enable") : t("Disable")}
          </Button>
        )}
        {entry && (
          <Button variant="ghost" size="compact" aria-expanded={open} aria-label={t("Details of {name}", { name })} onClick={() => setOpen((value) => !value)}>
            Details
          </Button>
        )}
      </div>
      {open && entry && <McpServerSettings entry={entry} config={config} onEdit={onEdit} />}
    </li>
  );
}

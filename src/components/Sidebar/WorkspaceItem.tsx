import { memo, useCallback, useMemo, useState } from "react";
import { invoke, webCapability } from "../../lib/bridge";
import { X, TerminalSquare, FolderOpen, Sparkles, SquarePlus, AlertTriangle, Pencil, Map as MapIcon, Workflow, RotateCcw } from "lucide-react";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";
import { isMac } from "../../lib/keybindings";
import { useAgentProviders } from "../../hooks/useAgentProviders";
import { useWorkspaceAccounts } from "../../hooks/useAccountSelectors";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { workspaceAccountMenu } from "./workspaceAccountMenu";
import { describeError } from "../../lib/describeError";
import { publishNotice } from "../../lib/notices";
import { useShellProfiles } from "../../hooks/useShellProfiles";
import { useConfig } from "../../hooks/useConfig";
import { DropdownMenu, type DropdownMenuEntry, type DropdownMenuItem } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { FolderIcon, ShieldCheckIcon } from "../Icons";
import { AgentIcon } from "../AgentIcon";
import { SidebarDisclosure } from "./SidebarDisclosure";
import { LockBadge } from "../billing/LockBadge";
import { openLockedPlans } from "../billing/freeLimitGate";
import { lockedDimClass, lockedView } from "../billing/freeLimitModel";
import type { TabStatus, Workspace } from "../../lib/types";
import type { GeneralAvailability } from "../../store/multiplexer/pairedWorkspaceProjection";
import { pickUiFontScaleValue } from "../../lib/uiFontScale";
import { remoteWorkspaceMenuActions } from "./remoteSidebarActionsModel";
import { t } from "../../i18n";

interface WorkspaceItemProps {
  workspace: Workspace;
  physicalTabCount?: number;
  isActive: boolean;
  isExpanded: boolean;
  onClick: () => void;
  onToggleExpand: () => void;
  onClose: () => void;
  onRename: (name: string) => void;
  onNewTerminal: (shell?: string) => void;
  onNewSession: () => void;
  onOpenMap?: () => void;
  onOpenAutomation?: () => void;
  newSessionDisabled?: boolean;
  onNewAgent: (agentId: string) => void;
  canClose: boolean;
  allowReadOnlyClose?: boolean;
  readOnlyCloseDisabledReason?: string | null;
  observedPeerId?: string | null;
  observedAvailability?: GeneralAvailability;
  readOnly?: boolean;
  status: TabStatus | null;
  showDisclosure?: boolean;
  detailHeader?: boolean;
  touchMode?: boolean;
  countActiveJobs?: boolean;
  uiFontScale?: number;
}

function WorkspaceItemInner({
  workspace,
  physicalTabCount,
  isActive,
  isExpanded,
  onClick,
  onToggleExpand,
  onClose,
  onRename,
  onNewTerminal,
  onNewSession,
  onOpenMap,
  onOpenAutomation,
  newSessionDisabled = false,
  onNewAgent,
  canClose,
  allowReadOnlyClose = false,
  readOnlyCloseDisabledReason = null,
  observedPeerId = null,
  observedAvailability,
  readOnly = false,
  status: _status,
  showDisclosure = true,
  detailHeader = false,
  touchMode = false,
  countActiveJobs: _countActiveJobs = false,
  uiFontScale,
}: WorkspaceItemProps) {
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(workspace.name);
  const lock = lockedView("workspaces", workspace);
  const activate = () => {
    if (!openLockedPlans(lock)) onClick();
  };

  const handleDoubleClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setEditName(workspace.name);
    setEditing(true);
  }, [workspace.name]);

  const commitRename = useCallback(() => {
    const trimmed = editName.trim();
    if (trimmed && trimmed !== workspace.name) {
      onRename(trimmed);
    }
    setEditing(false);
  }, [editName, workspace.name, onRename]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); commitRename(); }
    if (e.key === "Escape") { setEditing(false); }
  }, [commitRename]);

  const { profiles, refresh: refreshShells, loading: shellsLoading, error: shellsError } = useShellProfiles(observedPeerId ?? undefined);
  const { config } = useConfig();
  const agentsConfig = config.agents ?? {};
  // plugins with a `src/index.ts` FE module, which left drop-in `~/.domios/plugins/<id>/plugin.js` plugins invisible in the workspace menu.
  const { providers } = useAgentProviders();
  const accounts = useWorkspaceAccounts(workspace.id);
  const workspaceText = pickUiFontScaleValue(uiFontScale, ["text-[11px]", "text-xs", "text-sm", "text-base"]);
  const workspaceTouchText = pickUiFontScaleValue(uiFontScale, ["text-[13px]", "text-[14px]", "text-[15px]", "text-base"]);
  const workspaceCountText = pickUiFontScaleValue(uiFontScale, ["text-[9px]", "text-[10px]", "text-[11px]", "text-xs"]);
  const canCloseObservedWorkspace = readOnly && allowReadOnlyClose && canClose && !workspace.protected;
  const canRenameObservedWorkspace = Boolean(readOnly && observedPeerId && !workspace.protected && observedAvailability === "online");

  const menuItems: DropdownMenuEntry[] = useMemo(() => {
    if (readOnly) {
      if (observedPeerId) {
        const remote = remoteWorkspaceMenuActions({
          workspaceProtected: workspace.protected === true,
          cwdMissing: workspace.cwd_missing === true,
          availability: observedAvailability,
        });
        const items: DropdownMenuItem[] = [];
        if (remote.newSession.visible) {
          items.push(remote.newSession.disabled ? {
            label: t("New session"),
            icon: <SquarePlus size={11} strokeWidth={1.6} />,
            unavailable: true,
            description: remote.newSession.reason ?? undefined,
            title: remote.newSession.reason ?? undefined,
            "data-testid": "workspace-new-session",
          } : {
            label: t("New session"),
            icon: <SquarePlus size={11} strokeWidth={1.6} />,
            disabled: newSessionDisabled,
            title: newSessionDisabled ? t("Finish Get started before creating another session") : undefined,
            onClick: newSessionDisabled ? undefined : onNewSession,
            "data-testid": "workspace-new-session",
          });
        }
        if (remote.newTerminal.visible) {
          items.push(remote.newTerminal.disabled ? {
            label: t("New Terminal"),
            icon: <TerminalSquare size={11} strokeWidth={1.5} />,
            unavailable: true,
            description: remote.newTerminal.reason ?? undefined,
            title: remote.newTerminal.reason ?? undefined,
            "data-testid": "workspace-new-terminal",
          } : {
            label: t("New Terminal"),
            icon: <TerminalSquare size={11} strokeWidth={1.5} />,
            "data-testid": "workspace-new-terminal",
            submenu: {
              label: t("New Terminal"),
              items: [
                { label: t("Default shell"), onClick: () => onNewTerminal() },
                ...profiles.map((profile) => ({ label: profile.name, onClick: () => onNewTerminal(profile.id) })),
                { label: shellsError ? t("Retry shell detection") : t("Refresh shells"), disabled: shellsLoading, onClick: () => void refreshShells() },
              ],
            },
          });
        }
        if (remote.renameWorkspace.visible) {
          items.push(remote.renameWorkspace.disabled ? {
            label: t("Rename"),
            icon: <Pencil size={11} strokeWidth={1.6} />,
            unavailable: true,
            description: remote.renameWorkspace.reason ?? undefined,
            title: remote.renameWorkspace.reason ?? undefined,
            "data-testid": "workspace-rename",
          } : {
            label: t("Rename"),
            icon: <Pencil size={11} strokeWidth={1.6} />,
            onClick: () => {
              setEditName(workspace.name);
              setEditing(true);
            },
            "data-testid": "workspace-rename",
          });
        }
        if (remote.closeWorkspace.visible) {
          items.push(remote.closeWorkspace.disabled ? {
            label: t("Close Workspace"),
            icon: <X size={11} strokeWidth={2} />,
            unavailable: true,
            description: remote.closeWorkspace.reason ?? undefined,
            title: remote.closeWorkspace.reason ?? undefined,
            danger: true,
            "data-testid": "workspace-close",
          } : {
            label: t("Close Workspace"),
            icon: <X size={11} strokeWidth={2} />,
            onClick: onClose,
            danger: true,
            "data-testid": "workspace-close",
          });
        }
        return items;
      }
      if (workspace.protected) return [];
      if (canCloseObservedWorkspace) {
        return [{
          label: t("Close Workspace"),
          icon: <X size={11} strokeWidth={2} />,
          onClick: onClose,
          danger: true,
        }];
      }
      if (readOnlyCloseDisabledReason) {
        return [{
          label: t("Close Workspace"),
          icon: <X size={11} strokeWidth={2} />,
          unavailable: true,
          description: readOnlyCloseDisabledReason,
          title: readOnlyCloseDisabledReason,
          danger: true,
        }];
      }
      return [];
    }
    const quickProviders = [
      // i18n-ignore: proper agent harness product names
      { id: "codex", label: "Codex" },
      // i18n-ignore: proper agent harness product names
      { id: "claude", label: "Claude Code" },
      // i18n-ignore: proper agent harness product names
      { id: "opencode", label: "OpenCode" },
      // i18n-ignore: proper agent harness product names
      { id: "cursor", label: "Cursor" },
    ].map(({ id, label }) => {
      const provider = providers.find((candidate) => candidate.id === id);
      const visible = agentsConfig[id]?.visible_in_menu !== false;
      const available = Boolean(provider && visible && !newSessionDisabled);
      return {
        label,
        icon: <AgentIcon providerId={id} className="text-[12px]" />,
        disabled: !available,
        title: newSessionDisabled
          ? t("Finish Get started before creating another session")
          : !provider || !visible
            ? t("{label} is unavailable", { label })
            : undefined,
        onClick: available ? () => onNewAgent(id) : undefined,
        "data-testid": `workspace-quick-spawn-${id}`,
      } satisfies DropdownMenuItem;
    });
    const items: DropdownMenuEntry[] = [
      {
        label: t("New session"),
        icon: <SquarePlus size={11} strokeWidth={1.6} />,
        disabled: newSessionDisabled,
        title: newSessionDisabled ? t("Finish Get started before creating another session") : undefined,
        onClick: newSessionDisabled ? undefined : onNewSession,
        "data-testid": "workspace-new-session",
      },
      {
        label: t("Quick spawn"),
        icon: <Sparkles size={11} strokeWidth={1.6} />,
        disabled: newSessionDisabled,
        title: newSessionDisabled ? t("Finish Get started before creating another session") : undefined,
        submenu: {
          label: t("Quick spawn"),
          description: t("Spawns a default Worker"),
          items: quickProviders,
        },
        "data-testid": "workspace-quick-spawn",
      },
      {
        label: t("New terminal"),
        icon: <TerminalSquare size={11} strokeWidth={1.5} />,
        submenu: {
          label: t("New terminal"),
          items: [
            { label: t("Default shell"), onClick: () => onNewTerminal() },
            ...profiles.map((profile) => ({ label: profile.name, onClick: () => onNewTerminal(profile.id) })),
            { label: shellsError ? t("Retry shell detection") : t("Refresh shells"), disabled: shellsLoading, onClick: () => void refreshShells() },
          ],
        },
        "data-testid": "workspace-new-terminal",
      },
    ];
    if (onOpenMap || onOpenAutomation) {
      items.push({ separator: true, key: "workspace-nav-sep" });
    }
    if (onOpenMap) {
      items.push({
        label: t("Map"),
        icon: <MapIcon size={11} strokeWidth={1.6} />,
        onClick: onOpenMap,
        "data-testid": "workspace-menu-map",
      });
    }
    if (onOpenAutomation) {
      items.push({
        label: t("Jobs"),
        icon: <Workflow size={11} strokeWidth={1.6} />,
        onClick: onOpenAutomation,
        "data-testid": "workspace-menu-jobs",
      });
    }
    items.push({
      label: t("Reset layout"),
      icon: <RotateCcw size={11} strokeWidth={1.6} />,
      title: t("Return split, docked and floating apps to the default placement. Nothing is stopped."),
      onClick: () => workspaceAppWindowStore.resetLayout(workspace.id),
      "data-testid": "workspace-menu-reset-layout",
    });
    const accountMenu = workspaceAccountMenu(workspace.id,
      accounts.providers.filter(accountProvider => Boolean(providers.find(provider => provider.id === accountProvider.providerId)?.accounts)),
      (providerId, accountId) => { void accounts.choose(providerId, accountId).catch(error => {
        const description = describeError(error, { operation: "choosing a workspace account" });
        publishNotice({ kind: "toast", title: description.title, detail: description.cause, severity: "Warning", workspaceId: workspace.id });
      }); });
    if (accountMenu || workspace.cwd) {
      items.push({ separator: true, key: "workspace-folder-sep" });
    }
    if (accountMenu) items.push(accountMenu);
    if (workspace.cwd) {
      const reveal = webCapability("open_folder");
      items.push({
        label: isMac ? t("Show in Finder") : t("Show in Explorer"),
        icon: <FolderOpen size={11} strokeWidth={1.5} />,
        unavailable: !reveal.supported,
        description: reveal.supported ? undefined : t("Available only in the desktop app"),
        onClick: () => {
          invoke("open_folder", { path: workspace.cwd }).catch(() => {});
        },
      });
    }
    if (canClose && !workspace.protected) {
      items.push({ separator: true, key: "workspace-danger-sep" });
      items.push({
        label: t("Close workspace"),
        icon: <X size={11} strokeWidth={2} />,
        onClick: onClose,
        danger: true,
      });
    }
    const launchTestIds = new Set(["workspace-new-session", "workspace-quick-spawn", "workspace-new-terminal"]);
    return workspace.cwd_missing ? items.filter((item) => "separator" in item || !launchTestIds.has(item["data-testid"] ?? "")) : items;
  }, [readOnly, observedPeerId, observedAvailability, canCloseObservedWorkspace, readOnlyCloseDisabledReason, canClose, onNewTerminal, onNewSession, newSessionDisabled, onNewAgent, onOpenMap, onOpenAutomation, onClose, workspace.id, workspace.name, workspace.protected, workspace.cwd, workspace.cwd_missing, agentsConfig, providers, profiles, refreshShells, shellsLoading, shellsError, accounts.providers, accounts.choose]);

  return <>
    <div
      data-testid="workspace-item"
      data-workspace-id={workspace.id}
      data-workspace-name={workspace.name}
      data-variant={detailHeader ? "detail-header" : "tree-row"}
      className={`
        ${detailHeader ? "sidebar-workspace-detail-header" : "sidebar-workspace-row"} group relative flex items-center justify-between cursor-pointer transition-colors
        ${touchMode ? "min-h-11 px-2 py-2" : "px-1 py-2"}
        ${detailHeader ? "text-[var(--ct-fg)]" : isActive ? "bg-[var(--ct-active)] text-[var(--ct-fg)]" : "text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"}
      `}
    >
      <div className={`flex ${detailHeader ? "items-baseline" : "items-center"} min-w-0 ${touchMode ? "gap-2" : "gap-1"}`}>
        {showDisclosure && (
          <SidebarDisclosure
            expanded={isExpanded}
            touchMode={touchMode}
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand();
            }}
            className="shrink-0"
            title={isExpanded ? t("Collapse") : t("Expand")}
          />
        )}
        {/* Tree rows activate; detail headers identify the selected workspace. */}
        {editing ? (
          <div className={`flex items-center min-w-0 ${touchMode ? "gap-2.5" : "gap-2"}`}>
            {!detailHeader && (workspace.protected ? (
              <span className="relative shrink-0 flex items-center justify-center w-[14px] h-[14px]">
                <ShieldCheckIcon style={{ stroke: "var(--ct-muted-fg)" }} className={`shrink-0 ${lockedDimClass(lock)}`} />
              </span>
            ) : (
              <FolderIcon open={isExpanded} className={`shrink-0 ${lockedDimClass(lock)}`} />
            ))}
            <input
              autoFocus
              aria-label={t("Rename workspace {name}", { name: workspace.name })}
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onBlur={commitRename}
              onKeyDown={handleKeyDown}
              onClick={(e) => e.stopPropagation()}
              className={`${touchMode ? `${workspaceTouchText} py-1` : `${workspaceText} py-0`} bg-[var(--ct-bg)] text-[var(--ct-fg)] border border-[var(--ct-border)] rounded px-1 w-full outline-none`}
            />
          </div>
        ) : detailHeader ? (
          <div
            className={`flex items-center min-w-0 ${touchMode ? "gap-2.5" : "gap-2"}`}
            onClick={activate}
          >
            <span
              className={`${touchMode ? workspaceTouchText : workspaceText} font-medium truncate`}
              onDoubleClick={!readOnly || canRenameObservedWorkspace ? handleDoubleClick : undefined}
              title={workspace.cwd || undefined}
              role="heading"
              aria-level={3}
            >
              {workspace.name}
            </span>
          </div>
        ) : (
          <button
            type="button"
            aria-label={t("Open workspace {name}", { name: workspace.name })}
            className={`flex items-center min-w-0 bg-transparent border-0 p-0 text-inherit font-inherit cursor-pointer ${touchMode ? "gap-2.5" : "gap-2"}`}
            onClick={activate}
          >
            {workspace.protected ? (
              <span className="relative shrink-0 flex items-center justify-center w-[14px] h-[14px]">
                <ShieldCheckIcon style={{ stroke: "var(--ct-muted-fg)" }} className={`shrink-0 ${lockedDimClass(lock)}`} />
              </span>
            ) : (
              <FolderIcon open={isExpanded} className={`shrink-0 ${lockedDimClass(lock)}`} />
            )}
            <span className={`${touchMode ? workspaceTouchText : workspaceText} font-medium truncate ${lockedDimClass(lock)}`} onDoubleClick={handleDoubleClick} title={workspace.cwd || undefined}>
              {workspace.name}
            </span>
          </button>
        )}
        <LockBadge view={lock} />
        {workspace.cwd_missing && <span role="img" aria-label={t("Folder missing for {name}", { name: workspace.name })} title={t("Folder not found: {cwd}", { cwd: workspace.cwd ?? "" })} className="shrink-0 text-[var(--ct-red)]"><AlertTriangle size={13} aria-hidden /></span>}
        <span className={`${workspaceCountText} text-[var(--ct-muted)]`}>
          {physicalTabCount ?? workspace.tabs.length}
        </span>
      </div>
      {/* Hover Map + 3-dot menu */}
      {(menuItems.length > 0 || (detailHeader && onOpenMap)) && <div className="flex shrink-0 items-center gap-0.5">
        {detailHeader && onOpenMap && (
          <button
            type="button"
            data-testid="workspace-header-map"
            aria-label="Map"
            title="Map"
            onClick={(e) => {
              e.stopPropagation();
              onOpenMap();
            }}
            className={
              touchMode
                ? "shrink-0 flex h-11 w-11 items-center justify-center rounded text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"
                : "shrink-0 inline-flex h-6 w-6 items-center justify-center rounded text-[var(--ct-muted-fg)] opacity-0 group-hover:opacity-60 hover:!opacity-100 focus-visible:opacity-100 hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)] transition-opacity"
            }
          >
            <MapIcon size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
        )}
        {menuItems.length > 0 && <DropdownMenu
          items={menuItems}
          header={accounts.error ? <InlineErrorNotice error={accounts.error} operation="choosing a workspace account" /> : undefined}
          className={
            touchMode
              ? "shrink-0 flex h-11 w-11 items-center justify-center"
              : "shrink-0 opacity-0 group-hover:opacity-60 hover:!opacity-100 transition-opacity"
          }
          trigger={<RowMenuButton label={t("Actions for {name}", { name: workspace.name })} title="Workspace actions" touchMode={touchMode} />}
        />}
      </div>}
    </div>
  </>;
}

function workspacePropsEqual(prev: WorkspaceItemProps, next: WorkspaceItemProps): boolean {
  return (
    prev.isActive === next.isActive &&
    prev.isExpanded === next.isExpanded &&
    prev.status === next.status &&
    prev.physicalTabCount === next.physicalTabCount &&
    prev.canClose === next.canClose &&
    prev.allowReadOnlyClose === next.allowReadOnlyClose &&
    prev.readOnlyCloseDisabledReason === next.readOnlyCloseDisabledReason &&
    prev.observedPeerId === next.observedPeerId &&
    prev.observedAvailability === next.observedAvailability &&
    prev.readOnly === next.readOnly &&
    prev.showDisclosure === next.showDisclosure &&
    prev.detailHeader === next.detailHeader &&
    prev.onOpenMap === next.onOpenMap &&
    prev.onOpenAutomation === next.onOpenAutomation &&
    prev.touchMode === next.touchMode &&
    prev.countActiveJobs === next.countActiveJobs &&
    prev.uiFontScale === next.uiFontScale &&
    prev.workspace.id === next.workspace.id &&
    prev.workspace.name === next.workspace.name &&
    prev.workspace.cwd === next.workspace.cwd &&
    prev.workspace.locked === next.workspace.locked &&
    prev.workspace.tabs.length === next.workspace.tabs.length
  );
}

export const WorkspaceItem = memo(WorkspaceItemInner, workspacePropsEqual);

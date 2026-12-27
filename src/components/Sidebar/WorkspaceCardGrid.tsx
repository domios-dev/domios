import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronUp, Pencil, Plus } from "lucide-react";
import { ActivityDots } from "../shared/ActivityDots";
import { LockBadge } from "../billing/LockBadge";
import { lockedDimClass, lockedView } from "../billing/freeLimitModel";
import type { TabStatus, Workspace } from "../../lib/types";
import { cleanMachineName } from "../../lib/machineIdentity";
import { localInstanceLabel } from "../../lib/localInstanceName";
import { useMeshMachineIdentity } from "../../lib/useMeshMachineIdentities";
import { MachinePickerRow, machineRowLabel } from "../shared/MachineRow";
import { SidebarDisclosure } from "./SidebarDisclosure";
import { useSidebarVisible } from "./SidebarDrawer";
import { SortableContext, SortableRow, WS_PREFIX, rectSortingStrategy } from "./sortable";
import {
  defaultWorkspaceInitials,
  workspaceDisplayInitials,
  loadWorkspaceInitials,
  normalizeWorkspaceInitials,
  persistWorkspaceInitials,
} from "./workspaceCardMetadata";
import { t } from "../../i18n";

interface WorkspaceCardGridProps {
  displayInitials?: ReadonlyMap<string, string>;
  onInitialsChange?: (key: string, value: string) => void;
  workspaces: Workspace[];
  selectedWorkspaceId: string | null;
  statuses: Record<string, TabStatus | null>;
  workingByWorkspace: Record<string, boolean>;
  sortIds: string[];
  fullWorkspaceOrder?: string[];
  localWorkspaceIds?: ReadonlyMap<string, string>;
  machinePeerId?: string | null;
  machineName?: string;
  machineStatus?: string;
  showMachineHeader?: boolean;
  groupExpanded?: boolean;
  onGroupToggle?: () => void;
  touchMode?: boolean;
  showCreate?: boolean;
  createDisabled?: boolean;
  createDisabledReason?: string | null;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onSelect: (workspaceId: string) => void;
  onCreate: () => void;
}

const CARD_WIDTH = 42;
const CARD_GAP = 4;
const EDITOR_WIDTH = 190;
const EDITOR_HEIGHT = 82;

const COLLAPSED_ROWS = 2;

/**
 * Collapsed, two rows reserve a trailing cell for create or "+N" when needed;
 * selected workspaces always stay visible. Expanded shows all.
 */
export function visibleWorkspaceIds(
  ids: readonly string[],
  selectedId: string | null,
  columns: number,
  expanded: boolean,
  showCreate = true,
): { visible: string[]; hidden: number } {
  const rowCapacity = Math.max(1, columns * COLLAPSED_ROWS);
  if (expanded || ids.length <= rowCapacity - Number(showCreate)) return { visible: [...ids], hidden: 0 };
  const capacity = Math.max(1, rowCapacity - 1);
  const visible = ids.slice(0, capacity);
  if (selectedId && ids.includes(selectedId) && !visible.includes(selectedId)) visible[capacity - 1] = selectedId;
  return { visible, hidden: ids.length - visible.length };
}

/** Puts a reordered visible subset back into the full order; hidden ids keep their slots. */
export function mergeVisibleOrder(all: readonly string[], visibleOrdered: readonly string[]): string[] {
  const visibleSet = new Set(visibleOrdered);
  let next = 0;
  return all.map((id) => (visibleSet.has(id) ? visibleOrdered[next++] : id));
}

export function WorkspaceCardGrid({ displayInitials, onInitialsChange, workspaces, selectedWorkspaceId, statuses, workingByWorkspace, sortIds, fullWorkspaceOrder, localWorkspaceIds,
  machinePeerId = null, machineName, machineStatus = "offline", showMachineHeader = false, groupExpanded = true,
  onGroupToggle, touchMode = false, showCreate = true,
  createDisabled = false, createDisabledReason = null, expanded: expandedProp,
  onExpandedChange, onSelect, onCreate }: WorkspaceCardGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(3);
  const [customInitials, setCustomInitials] = useState(loadWorkspaceInitials);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editorPosition, setEditorPosition] = useState({ left: 0, top: 0 });
  const [draft, setDraft] = useState("");
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = expandedProp ?? internalExpanded;
  const setExpanded = onExpandedChange ?? setInternalExpanded;
  const machineIdentity = useMeshMachineIdentity(machinePeerId, showMachineHeader);
  const resolvedMachineName = machinePeerId
    ? cleanMachineName(machineName, machinePeerId) ?? t("Machine")
    : cleanMachineName(machineName) ?? localInstanceLabel();
  const status = machinePeerId ? machineStatus : "online";
  const initials = displayInitials ?? workspaceDisplayInitials(workspaces, Object.fromEntries(workspaces.flatMap(workspace => {
    const value = customInitials[localWorkspaceIds?.get(workspace.id) ?? workspace.id];
    return value ? [[workspace.id, value]] : [];
  })));
  const allIds = workspaces.map((workspace) => workspace.id);
  const { visible, hidden } = visibleWorkspaceIds(allIds, selectedWorkspaceId, columns, expanded, showCreate);
  const visibleSet = new Set(visible);
  const shown = visible.map((id) => workspaces.find((workspace) => workspace.id === id)).filter((workspace): workspace is Workspace => workspace != null);
  const visibleSortIds = sortIds.filter((sortId) => visibleSet.has(sortId.slice(WS_PREFIX.length)));
  const overflow = expanded || hidden > 0;
  const fullOrder = (ordered: string[]) => mergeVisibleOrder(fullWorkspaceOrder ?? allIds, ordered);

  const beginEditing = useCallback((workspace: Workspace, anchor: HTMLElement) => {
    const rect = anchor.closest<HTMLElement>('[data-testid="workspace-card"]')?.getBoundingClientRect()
      ?? anchor.getBoundingClientRect();
    const right = rect.right + 6;
    const left = right + EDITOR_WIDTH <= window.innerWidth - 8
      ? right
      : Math.max(8, rect.left - EDITOR_WIDTH - 6);
    const top = Math.max(8, Math.min(rect.top, window.innerHeight - EDITOR_HEIGHT - 8));
    setDraft(displayInitials?.get(workspace.id) ?? customInitials[localWorkspaceIds?.get(workspace.id) ?? workspace.id] ?? defaultWorkspaceInitials(workspace.name));
    setEditorPosition({ left, top });
    setEditingId(workspace.id);
  }, [customInitials, localWorkspaceIds, displayInitials]);

  const closeEditor = useCallback((save: boolean) => {
    if (save && editingId) {
      const initials = normalizeWorkspaceInitials(draft);
      if (initials && onInitialsChange) onInitialsChange(editingId, initials);
      else if (initials) {
        setCustomInitials((current) => {
          const next = { ...current, [localWorkspaceIds?.get(editingId) ?? editingId]: initials };
          persistWorkspaceInitials(next);
          return next;
        });
      }
    }
    setEditingId(null);
  }, [draft, editingId, localWorkspaceIds, onInitialsChange]);

  useEffect(() => {
    if (!editingId) return;
    const closeOutside = (event: PointerEvent) => {
      if (!editorRef.current?.contains(event.target as Node)) closeEditor(true);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeEditor(false);
    };
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [closeEditor, editingId]);

  const isGroupExpanded = !showMachineHeader || groupExpanded;
  const sidebarVisible = useSidebarVisible();
  const machineAriaLabel = showMachineHeader
    ? machineRowLabel({ name: resolvedMachineName, identity: machineIdentity, status: status ?? "online", local: !machinePeerId })
    : undefined;

  useLayoutEffect(() => {
    if (!isGroupExpanded || !sidebarVisible) return;
    const host = scrollRef.current;
    if (!host) return;
    const updateWidth = (width: number) => {
      if (width > 0) setColumns(Math.max(1, Math.floor((width - 16 + CARD_GAP) / (CARD_WIDTH + CARD_GAP))));
    };
    updateWidth(host.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width ?? host.clientWidth;
      updateWidth(width);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [isGroupExpanded, sidebarVisible]);

  const editingWorkspace = workspaces.find((workspace) => workspace.id === editingId) ?? null;

  const grid = <div ref={scrollRef} className="sidebar-workspace-card-scroll" data-testid="workspace-card-scroll" role="region" aria-label="Workspace cards">
      <SortableContext items={visibleSortIds} strategy={rectSortingStrategy}>
        <div
          className="sidebar-workspace-card-grid"
          data-testid="workspace-card-grid"
          data-expanded={expanded || undefined}
          role="list"
          aria-label="Workspaces"
          style={{ gridTemplateColumns: `repeat(${columns}, 42px)` }}
        >
          {shown.map((workspace) => {
            const selected = workspace.id === selectedWorkspaceId;
            const status = statuses[workspace.id];
            const lock = lockedView("workspaces", workspace);
            return (
              <SortableRow
                key={workspace.id}
                id={`${WS_PREFIX}${workspace.id}`}
                disabled={!sortIds.includes(`${WS_PREFIX}${workspace.id}`)}
                data={{ group: "workspace", groupKey: "workspaces", fullOrder }}
              >
                <div
                  className="sidebar-workspace-card"
                  data-testid="workspace-card"
                  data-workspace-id={workspace.id}
                  data-selected={selected ? "true" : "false"}
                  data-status={status?.toLowerCase() ?? "none"}
                  role="listitem"
                >
                  <button
                    type="button"
                    className="sidebar-workspace-card-select"
                    aria-label={t("Select workspace {name}", { name: workspace.name })}
                    aria-pressed={selected}
                    aria-current={selected ? "true" : undefined}
                    title={workspace.name}
                    onClick={() => onSelect(workspace.id)}
                    onDoubleClick={(event) => beginEditing(workspace, event.currentTarget)}
                  >
                    <span className={`sidebar-workspace-card-initials ${lockedDimClass(lock)}`.trim()}>
                      {initials.get(workspace.id)}
                    </span>
                  </button>
                  {lock.locked && <LockBadge view={lock} className="sidebar-workspace-card-lock" />}
                  {selected && (
                    <button
                      type="button"
                      className="sidebar-workspace-card-edit"
                      aria-label={t("Edit initials for {name}", { name: workspace.name })}
                      title="Edit initials"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => beginEditing(workspace, event.currentTarget)}
                    >
                      <Pencil size={9} />
                    </button>
                  )}
                  {workingByWorkspace[workspace.id] && (
                    <span className="sidebar-workspace-card-working" role="status" aria-label={t("{name} has working tabs", { name: workspace.name })}>
                      <ActivityDots size="micro" tone="on-accent" variant="workspace-badge" active />
                    </span>
                  )}
                </div>
              </SortableRow>
            );
          })}
          {hidden > 0 ? (
            <button
              type="button"
              data-testid="workspace-card-more"
              className="sidebar-workspace-card-create sidebar-workspace-card-more"
              aria-label={t("Show all workspaces, {count} more", { count: hidden })}
              aria-expanded={false}
              title="Show all workspaces"
              onClick={() => setExpanded(true)}
            >
              +{hidden}
            </button>
          ) : showCreate ? (
            <button
              type="button"
              data-testid="workspace-card-create"
              className="sidebar-workspace-card-create"
              disabled={createDisabled}
              aria-label={createDisabled && createDisabledReason ? t("Create workspace ({reason})", { reason: createDisabledReason }) : t("Create workspace")}
              title={createDisabled && createDisabledReason ? t("Create workspace unavailable: {reason}", { reason: createDisabledReason }) : t("New workspace")}
              onClick={createDisabled ? undefined : onCreate}
            >
              <Plus size={17} strokeWidth={1.5} />
            </button>
          ) : null}
          {expanded && overflow && (
            <button
              type="button"
              data-testid="workspace-card-less"
              className="sidebar-workspace-card-create sidebar-workspace-card-more"
              aria-label="Show fewer workspaces"
              aria-expanded={true}
              title="Show fewer"
              onClick={() => setExpanded(false)}
            >
              <ChevronUp size={16} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </SortableContext>
    </div>;

  return <>
    <div
      className={showMachineHeader ? "sidebar-workspace-machine-section" : undefined}
      data-testid={showMachineHeader ? "workspace-machine-section" : undefined}
      data-peer-id={showMachineHeader ? (machinePeerId ?? undefined) : undefined}
      data-collapsed={showMachineHeader && !isGroupExpanded ? "true" : undefined}
      role={showMachineHeader ? "region" : undefined}
      aria-label={machineAriaLabel}
    >
      {showMachineHeader && (
        <h3 className="sidebar-workspace-machine-heading">
          {onGroupToggle ? (
            <SidebarDisclosure
              expanded={isGroupExpanded}
              touchMode={touchMode}
              onClick={onGroupToggle}
              aria-label={machineAriaLabel}
              data-testid="workspace-machine-toggle"
              className="sidebar-workspace-machine-toggle"
            >
              <MachinePickerRow name={resolvedMachineName} identity={machineIdentity} status={status ?? "online"} local={!machinePeerId} />
            </SidebarDisclosure>
          ) : (
            <MachinePickerRow name={resolvedMachineName} identity={machineIdentity} status={status ?? "online"} local={!machinePeerId} />
          )}
        </h3>
      )}
      {!showMachineHeader && machinePeerId && status === "reconnecting" && (
        <div
          role="status"
          data-testid="workspace-machine-reconnecting"
          className="flex items-center gap-1.5 px-2 pb-1 text-xs text-[var(--ct-muted-fg)]"
        >
          <ActivityDots size="micro" active />
          <span className="truncate">{t("Reconnecting to {machine}…", { machine: resolvedMachineName })}</span>
        </div>
      )}
      {isGroupExpanded && grid}
    </div>
    {editingWorkspace && createPortal(
      <div
        ref={editorRef}
        role="dialog"
        aria-label={t("Edit {name} workspace card", { name: editingWorkspace.name })}
        className="sidebar-workspace-card-popover ct-float"
        style={{ left: editorPosition.left, top: editorPosition.top }}
      >
        <label className="sidebar-workspace-card-popover-label">
          <span>Initials</span>
          <input
            autoFocus
            aria-label={t("Initials for {name}", { name: editingWorkspace.name })}
            className="sidebar-workspace-card-popover-input"
            value={draft}
            maxLength={2}
            onChange={(event) => setDraft(normalizeWorkspaceInitials(event.target.value))}
            onKeyDown={(event) => {
              if (event.key === "Enter") closeEditor(true);
            }}
          />
        </label>
        <button type="button" className="sidebar-workspace-card-popover-done" onClick={() => closeEditor(true)}>Done</button>
      </div>,
      document.body,
    )}
  </>;
}

import type { PlanView as Plan } from "../Canvas/planProjection";
export type { TeamTaskBucket } from "./teamTaskStatus";
import {
  EMPTY_BUCKETS,
  resolveTeamPlanStatus,
  type TeamPlanCountMeta,
  type TeamTaskBucket,
} from "./teamTaskStatus";
import { createNoticePublisher } from "../../lib/notices";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { describeError } from "../../lib/describeError";
import { MultiplexerActionsContext } from "../../store/multiplexer/context";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type AnimationEvent as ReactAnimationEvent, type ReactNode, type RefObject } from "react";
import { ChevronLeft, ChevronRight, ClipboardList, Clock3, LogOut, Moon, PackagePlus, Pencil, SquareTerminal, UserPlus } from "lucide-react";
import { SaveTemplateDialog } from "../TeamTemplates/SaveTemplateDialog";
import { TemplateExportDialog } from "../TeamTemplates/TemplateExportDialog";
import { templateTitle, type TemplateSummary } from "../../lib/teamTemplates/startModel";
import type { ModelInfo, Tab, ProviderDescriptor, Team } from "../../lib/types";
import type { TeamCloseInventory, TeamMemberRole } from "../../lib/teamActions";
import { ProviderGlyph } from "../ProviderGlyph";
import { groupOptionsByLabel } from "../../lib/optionGroups";

import { SidebarDisclosure } from "./SidebarDisclosure";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { mergeGroupAttention, type GroupAttention } from "./tabAttention";
import { t, tp } from "../../i18n";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { WorkingIndicator } from "../shared/WorkingIndicator";
import { KebabGlyph } from "../shared/RowMenuButton";
import { SegmentedDonut } from "../shared/SegmentedDonut";
import { TeamStatusTally, TeamStatusTooltip, teamStagePhrase, teamStageSummary } from "./TeamStatusTally";
import { LockBadge } from "../billing/LockBadge";
import { openLockedPlans } from "../billing/freeLimitGate";
import { lockedDimClass, lockedView } from "../billing/freeLimitModel";
import { loadTeamDisclosureState, persistTeamDisclosureState } from "./teamDisclosureState";
import { refusalText } from "../../lib/refusalText";
import { useProviderModelUsage } from "../../hooks/useProviderModelUsage";
import { formatModelUsage, hasModelUsage, usageForModel } from "../../lib/modelGroups";
import { remoteTeamName } from "./remoteOwnership";
import { useAppScopeDrop } from "../Apps/useAppScopeDrop";
import type { AppScope } from "../../lib/workspaceApps";
import { TeamMachinePill, useTeamMachine } from "./RemoteTabPresentation";

export interface SidebarTeamActions {
  /// `managerTabId` is null when the Team holds no member that can spawn. The
  /// daemon accepts that for an anchoring role and refuses it for any other, so
  /// a stalled Team can still receive the manager it is told to route through.
  onRenameTeam?: (teamId: string, name: string, managerTabId: string | null) => void | Promise<void>;
  onAddTeamMember?: (
    teamId: string,
    role: TeamMemberRole,
    providerId: string,
    managerTabId: string | null,
    model?: string,
  ) => void | Promise<void>;
  onCloseTeam?: (teamId: string) => Promise<TeamCloseInventory>;
}

export function useTeamPlanMotion(buckets: TeamTaskBucket[], trackMotion = true) {
  const signature = buckets.map((bucket) => bucket.count).join(":");
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  const complete = total > 0 && buckets.find((bucket) => bucket.key === "done")?.count === total;
  const previous = useRef({ signature, complete, total, tracked: trackMotion });
  const [revision, setRevision] = useState(0);
  const [reacting, setReacting] = useState(false);
  const [completionSweep, setCompletionSweep] = useState(false);

  useEffect(() => {
    if (!trackMotion) {
      previous.current = { signature, complete, total, tracked: false };
      return;
    }
    if (!previous.current.tracked) {
      previous.current = { signature, complete, total, tracked: true };
      return;
    }
    if (signature === previous.current.signature) return;
    const shouldSweep = previous.current.total > 0 && !previous.current.complete && complete;
    previous.current = { signature, complete, total, tracked: true };
    setRevision((current) => current + 1);
    setReacting(true);
    setCompletionSweep(shouldSweep);
  }, [complete, signature, total, trackMotion]);

  const onAnimationEnd = useCallback((event: ReactAnimationEvent<HTMLElement>) => {
    if (
      event.animationName === "ct-segmented-donut-grow"
      || event.animationName === "sidebar-plan-entry-count-pop"
    ) {
      setReacting(false);
    }
    if (event.animationName === "sidebar-plan-entry-completion-sweep") setCompletionSweep(false);
  }, []);

  return { revision, reacting, completionSweep, onAnimationEnd };
}

interface TeamMenuProps {
  teamId: string;
  providers: ProviderDescriptor[];
  providersLoading?: boolean;
  contextMenuTargetRef: RefObject<HTMLElement | null>;
  onOpenPlan?: () => void;
  onRename?: () => void;
  renameDisabledReason?: string | null;
  addableRoles?: readonly TeamMemberRole[];
  onAddMember?: (role: TeamMemberRole, providerId: string, model?: string) => void | Promise<void>;
  onCloseTeam?: () => void;
  closeTeamDisabledReason?: string | null;
  canSaveTemplate?: boolean;
  teamName?: string;
}

function TeamMenu({
  teamId,
  providers,
  providersLoading = false,
  contextMenuTargetRef,
  onOpenPlan,
  onRename,
  renameDisabledReason = null,
  addableRoles,
  onAddMember,
  onCloseTeam,
  closeTeamDisabledReason = null,
  canSaveTemplate = true,
  teamName,
}: TeamMenuProps) {
  const [open, setOpen] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [exportingTemplate, setExportingTemplate] = useState<TemplateSummary | null>(null);
  const [providerRole, setProviderRole] = useState<TeamMemberRole | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  // Derive from `providers` (not a captured object) so a catalog refresh — e.g.
  // a newly connected provider's models — flows into the open picker live.
  const selectedProvider = useMemo(
    () => providers.find((provider) => provider.id === selectedProviderId) ?? null,
    [providers, selectedProviderId],
  );
  const actions = useContext(MultiplexerActionsContext);
  const [addingMember, setAddingMember] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [contextPoint, setContextPoint] = useState<{ x: number; y: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const providerStepRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingProviderFocus = useRef<string | null>(null);
  const addingMemberRef = useRef(false);
  const spawnProviders = providers.filter(
    (provider) => provider.transport === "pty" || provider.transport === "chat_backend",
  );
  const modelUsage = useProviderModelUsage(selectedProvider?.id ?? null);
  const openAt = useCallback((point: { x: number; y: number } | null) => {
    setContextPoint(point);
    setProviderRole(null);
    setSelectedProviderId(null);
    setOpen(true);
  }, []);

  useEffect(() => {
    const target = contextMenuTargetRef.current;
    if (!target) return;
    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      openAt({ x: event.clientX, y: event.clientY });
    };
    target.addEventListener("contextmenu", handleContextMenu);
    return () => target.removeEventListener("contextmenu", handleContextMenu);
  }, [contextMenuTargetRef, openAt]);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setProviderRole(null);
    setSelectedProviderId(null);
  }, []);

  useEffect(() => {
    const providerId = pendingProviderFocus.current;
    if (selectedProvider || !providerId) return;
    pendingProviderFocus.current = null;
    providerStepRefs.current.get(providerId)?.focus();
  }, [selectedProvider]);

  const run = (action: () => void) => {
    setOpen(false);
    setProviderRole(null);
    setSelectedProviderId(null);
    action();
  };

  const addMember = async (role: TeamMemberRole, providerId: string, model?: string) => {
    if (!onAddMember || addingMemberRef.current) return;
    addingMemberRef.current = true;
    setAddingMember(true);
    // The spawn can outlast the menu by a long way; a failure still reaches the user as a toast.
    setOpen(false);
    setProviderRole(null);
    setSelectedProviderId(null);
    try {
      await onAddMember(role, providerId, model);
    } catch (error) {
      const description = describeError(error, { operation: "adding a Team member" });
      actions && createNoticePublisher(actions)({ kind: "toast", id: `team-member-add-failure-${teamId}`,
        title: description.title,
        detail: description.cause,
        severity: "Warning",
        tabId: null,
        workspaceId: null,
        actions: [
          ...(description.raw ? [{ label: t("Copy details"), run: async () => {
                try {
                  await navigator.clipboard.writeText(description.raw);
                }
                catch {
                  return;
                }
              } }] : []),
          { label: t("Retry"), run: () => addMember(role, providerId, model) },
        ] });
    } finally {
      addingMemberRef.current = false;
      setAddingMember(false);
    }
  };

  return (
    <div className="sidebar-team-menu-root">
      <button
        ref={triggerRef}
        type="button"
        data-testid="team-menu-trigger"
        aria-label="Team actions"
        aria-haspopup="menu"
        aria-expanded={open}
        className="ct-row-kebab sidebar-team-kebab"
        onClick={(event) => {
          event.stopPropagation();
          if (open) {
            setOpen(false);
            return;
          }
          openAt(null);
        }}
      >
        <KebabGlyph />
      </button>
      <AnchoredPopover open={open} anchor={contextPoint ?? triggerRef} placement={contextPoint ? "bottom-start" : "bottom-end"} gap={contextPoint ? 0 : 2} onClose={closeMenu}>
        <div
          ref={menuRef}
          data-testid="team-menu"
          role="menu"
          aria-label="Team actions"
          className="ct-menu sidebar-team-menu"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              closeMenu();
              triggerRef.current?.focus({ preventScroll: true });
              return;
            }
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
            const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next = (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
            event.preventDefault();
            buttons[next]?.focus();
          }}
        >
          {providerRole && selectedProvider ? (
            <>
              <button type="button" role="menuitem" className="ct-menu-row ct-menu-back" onClick={() => {
                pendingProviderFocus.current = selectedProvider.id;
                setSelectedProviderId(null);
              }}>
                <span className="ct-menu-row__icon"><ChevronLeft size={14} /></span> <span>Back</span>
              </button>
              <div className="ct-menu-caption">Choose model</div>
              {selectedProvider.available_models?.length ? (() => {
                const sections = groupOptionsByLabel(selectedProvider.available_models);
                const modelButton = (model: ModelInfo) => {
                  const usage = usageForModel(modelUsage, selectedProvider.model_groups, model.id);
                  return (
                    <button
                      className="ct-menu-row"
                      type="button"
                      key={model.id}
                      data-testid={`team-picker-model-${model.id}`}
                      role="menuitemradio"
                      aria-checked={model.id === selectedProvider.default_model}
                      disabled={addingMember || model.available === false}
                      onClick={() => void addMember(providerRole, selectedProvider.id, model.id)}
                    >
                      <span className="sidebar-team-picker-model-label">{model.display_name}</span>
                      {model.badge && (
                        <span
                          data-testid={`team-picker-model-${model.id}-badge`}
                          className="shrink-0 rounded px-1 py-px text-[9px] font-medium uppercase tracking-wide text-[var(--ct-accent)]"
                          style={{ background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 18%, transparent)" }}
                        >
                          {model.badge}
                        </span>
                      )}
                      {hasModelUsage(usage) && (
                        <span
                          data-testid={`team-picker-model-${model.id}-usage`}
                          className="ml-auto shrink-0 text-[9px] tabular-nums text-[var(--ct-muted-fg)]"
                          title={tp("{count} message", "{count} messages", usage.messages)}
                        >
                          {formatModelUsage(usage)}
                        </span>
                      )}
                    </button>
                  );
                };
                if (!sections) return selectedProvider.available_models!.map(modelButton);
                return sections.map((section) => {
                  const collapsed = collapsedGroups.has(section.label);
                  return (
                    <div key={section.label || "__ungrouped"} role="group" aria-label={section.label || undefined}>
                      {section.label && (
                        <button
                          type="button"
                          role="menuitem"
                          aria-expanded={!collapsed}
                          data-testid={`team-picker-group-${section.label}`}
                          className="ct-menu-group-label"
                          onClick={(event) => {
                            event.stopPropagation();
                            setCollapsedGroups((current) => {
                              const next = new Set(current);
                              if (next.has(section.label)) next.delete(section.label);
                              else next.add(section.label);
                              return next;
                            });
                          }}
                        >
                          <ChevronRight size={12} className={collapsed ? "" : "rotate-90"} />
                          <span className="sidebar-team-picker-model-label">{section.label}</span>
                        </button>
                      )}
                      {!collapsed && section.options.map(modelButton)}
                    </div>
                  );
                });
              })() : (
                <div data-testid="team-picker-no-models" role="status">This harness requires a model, but none are available.</div>
              )}
            </>
          ) : providerRole ? (
            <>
              <button type="button" role="menuitem" className="ct-menu-row ct-menu-back" onClick={() => setProviderRole(null)}>
                <span className="ct-menu-row__icon"><ChevronLeft size={14} /></span> <span>Back</span>
              </button>
              <div className="ct-menu-caption">Choose agent</div>
              {providersLoading ? <div data-testid="team-picker-loading" role="status">Loading available harnesses…</div> : null}
              {!providersLoading && spawnProviders.length === 0 ? <div data-testid="team-picker-empty" role="status">No harnesses are available to add.</div> : null}
              {onAddMember && !providersLoading && spawnProviders.map((provider) => (
                <button
                  className="ct-menu-row"
                  type="button"
                  key={provider.id}
                  ref={(element) => {
                    if (element) providerStepRefs.current.set(provider.id, element);
                  }}
                  disabled={addingMember}
                  role="menuitem"
                  onClick={() => {
                    if ((provider.behavior_config?.model ?? "none") === "none") {
                      void addMember(providerRole, provider.id);
                      return;
                    }
                    setSelectedProviderId(provider.id);
                  }}
                >
                  <span className="ct-menu-row__icon" aria-hidden="true"><ProviderGlyph iconSvg={provider.icon_svg} iconColor={provider.icon_color} iconHint={provider.icon_hint} title={provider.display_name} /></span>
                  {provider.display_name}
                </button>
              ))}
            </>
          ) : (
            <>
              {onOpenPlan && <button className="ct-menu-row" type="button" role="menuitem" onClick={() => run(onOpenPlan)}><span className="ct-menu-row__icon"><ClipboardList size={14} /></span> <span>Open Plan</span></button>}
              {(onRename || renameDisabledReason) && (
                <button
                  className="ct-menu-row"
                  type="button"
                  role="menuitem"
                  data-testid="team-menu-rename"
                  aria-disabled={onRename ? undefined : "true"}
                  title={onRename ? undefined : renameDisabledReason ?? undefined}
                  onClick={onRename ? () => run(onRename) : undefined}
                >
                  <span className="ct-menu-row__icon"><Pencil size={14} /></span>
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate">Rename</span>
                    {!onRename && renameDisabledReason && (
                      <span className="ct-menu-row__description">{renameDisabledReason}</span>
                    )}
                  </span>
                </button>
              )}
              {canSaveTemplate && teamName && <button className="ct-menu-row" type="button" role="menuitem" onClick={() => run(() => setSavingTemplate(true))}><span className="ct-menu-row__icon"><PackagePlus size={14} /></span> <span>Save as template…</span></button>}
              {onAddMember && (addableRoles ?? (["orchestrator", "planner", "worker"] as const)).map((role) => (
                <button className="ct-menu-row" type="button" role="menuitem" aria-haspopup="menu" key={role} onClick={() => setProviderRole(role)}>
                  <span className="ct-menu-row__icon"><UserPlus size={14} /></span>{" "}
                  <span>{role === "orchestrator" ? t("Add orchestrator") : role === "planner" ? t("Add planner") : role === "cartographer" ? t("Add cartographer") : t("Add worker")}</span>{" "}
                  <ChevronRight size={14} className="ct-menu-row__chevron ml-auto" />
                </button>
              ))}
              {(onCloseTeam || closeTeamDisabledReason) && <>
                <div role="separator" className="ct-menu-separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="ct-menu-row"
                  data-testid="team-menu-close"
                  data-danger="true"
                  aria-disabled={onCloseTeam ? undefined : "true"}
                  title={onCloseTeam ? undefined : closeTeamDisabledReason ?? undefined}
                  onClick={onCloseTeam ? () => run(onCloseTeam) : undefined}
                >
                  <span className="ct-menu-row__icon"><LogOut size={14} /></span>
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate">Close Team</span>
                    {!onCloseTeam && closeTeamDisabledReason && (
                      <span className="ct-menu-row__description">{closeTeamDisabledReason}</span>
                    )}
                  </span>
                </button>
              </>}
            </>
          )}
        </div>
      </AnchoredPopover>
      {canSaveTemplate && savingTemplate && teamName && <SaveTemplateDialog teamId={teamId} teamName={teamName} onClose={() => setSavingTemplate(false)}
        onSaved={(saved) => actions && createNoticePublisher(actions)({ kind: "toast", id: `team-template-saved-${teamId}`,
          title: t("Saved {templateTitle} to My templates", { templateTitle: templateTitle(saved) }), severity: "Info", tabId: null, workspaceId: null,
          actions: [{ label: t("Export…"), run: () => setExportingTemplate(saved) }] })} />}
      {exportingTemplate && <TemplateExportDialog summary={exportingTemplate} onClose={() => setExportingTemplate(null)} />}
    </div>
  );
}

export interface TeamUnitProps {
  team: Team;
  plan: Plan | null;
  planCountMeta?: TeamPlanCountMeta;
  workspaceName?: string;
  tabs: Record<string, Tab>;
  appsSection?: ReactNode;
  appDropScope?: AppScope;
  appDropPeerId?: string | null;
  managers: ReactNode;
  managerCount: number;
  workers: ReactNode;
  workerCount: number;
  sleepingWorkers?: ReactNode;
  sleepingWorkerCount?: number;
  workingWorkerCount: number;
  workingManagerCount?: number;
  workingAgentCount?: number;
  workingTerminalCount?: number;
  workingCronCount?: number;
  agents?: ReactNode;
  agentCount?: number;
  terminals?: ReactNode;
  terminalCount?: number;
  crons?: ReactNode;
  cronCount?: number;
  jobsUnavailable?: boolean;
  providers: ProviderDescriptor[];
  providersLoading?: boolean;
  onRenameTeam?: (teamId: string, name: string) => void | Promise<void>;
  renameTeamDisabledReason?: string | null;
  onOpenEffort?: (target: TeamEffortTarget) => void;
  addableRoles?: readonly TeamMemberRole[];
  onAddMember?: (role: TeamMemberRole, providerId: string, model?: string) => void | Promise<void>;
  onCloseTeam?: (teamId: string) => void;
  closeTeamDisabledReason?: string | null;
  closing?: boolean;
  /** Member attention per section, surfaced on a header while its list is collapsed. */
  attention?: Partial<Record<TeamMemberSection, GroupAttention | null>>;
}

export type TeamMemberSection = "managers" | "workers" | "sleepingWorkers" | "agents" | "utilities";

export interface TeamEffortTarget {
  teamId: string;
  managerTabId: string | null;
  planId?: string;
  jump?: { view: "board" };
}

export function TeamUnit({
  team,
  plan,
  planCountMeta,
  workspaceName,
  tabs,
  appsSection,
  appDropScope,
  appDropPeerId,
  managers,
  managerCount,
  workers,
  workerCount,
  sleepingWorkers,
  sleepingWorkerCount = 0,
  workingWorkerCount,
  workingManagerCount = 0,
  workingAgentCount = 0,
  workingTerminalCount = 0,
  workingCronCount = 0,
  agents,
  agentCount = 0,
  terminals,
  terminalCount = 0,
  crons,
  cronCount = 0,
  jobsUnavailable = false,
  providers,
  providersLoading,
  onRenameTeam,
  renameTeamDisabledReason = null,
  addableRoles,
  onOpenEffort: openEffort,
  onAddMember,
  onCloseTeam,
  closeTeamDisabledReason = null,
  closing = false,
  attention = {},
}: TeamUnitProps) {
  const lock = lockedView("teams", team);
  const onOpenEffort = (target: TeamEffortTarget) => {
    if (!openLockedPlans(lock)) openEffort?.(target);
  };
  const initialDisclosure = useMemo(() => loadTeamDisclosureState(team.id), [team.id]);
  const [expanded, setExpanded] = useState(initialDisclosure.expanded);
  const [managersExpanded, setManagersExpanded] = useState(initialDisclosure.managersExpanded);
  const [agentsExpanded, setAgentsExpanded] = useState(initialDisclosure.agentsExpanded);
  const [workersExpanded, setWorkersExpanded] = useState(initialDisclosure.workersExpanded);
  const [sleepingWorkersExpanded, setSleepingWorkersExpanded] = useState(initialDisclosure.sleepingWorkersExpanded);
  const [terminalsExpanded, setTerminalsExpanded] = useState(initialDisclosure.terminalsExpanded);
  const [cronsExpanded, setCronsExpanded] = useState(initialDisclosure.cronsExpanded);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [editing, setEditing] = useState(false);
  const defaultTeamTitle = t("Team");
  const [name, setName] = useState(team.name?.trim() || defaultTeamTitle);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const teamTabCount = managerCount + workerCount + agentCount + terminalCount;
  const teamAttention = expanded ? null
    : mergeGroupAttention([attention.managers, attention.workers, attention.agents, attention.utilities]);
  const hiddenSleepingAttention = sleepingWorkersExpanded ? null : attention.sleepingWorkers ?? null;
  const displayTitle = team.remote_peer_id
    ? remoteTeamName(team.id, team.name, plan?.title, workspaceName) ?? t("Remote workspace")
    : plan?.title.trim() || team.name?.trim() || defaultTeamTitle;
  const machine = useTeamMachine(team.remote_peer_id, team.remote_peer_name);
  const machineId = useId();
  const planStatus = useMemo(
    () => resolveTeamPlanStatus(plan, tabs, planCountMeta),
    [plan, tabs, planCountMeta],
  );
  const buckets = planStatus.state === "unavailable" ? EMPTY_BUCKETS : planStatus.buckets;
  const planMotion = useTeamPlanMotion(buckets, planStatus.state === "verified");
  const statusSummary = planStatus.state === "unavailable" ? t("Plan counts unavailable")
    : planStatus.state === "absent" ? t("No tasks yet") : `${planStatus.stale ? `${t("Last known")}\n` : ""}${teamStageSummary(planStatus.counts)}`;

  useEffect(() => setName(team.name?.trim() || defaultTeamTitle), [team.name, defaultTeamTitle]);

  const headerRef = useRef<HTMLDivElement>(null);
  const appDrop = useAppScopeDrop(
    appDropScope ?? { kind: "team", team_id: team.id },
    team.workspace_id,
    Boolean(team.locked || (team.remote_peer_id && !appDropPeerId)),
    () => {
      setExpanded(true);
      persistTeamDisclosureState(team.id, { expanded: true });
    },
    appDropPeerId,
  );

  const toggleExpanded = () => {
    setExpanded((current) => {
      const next = !current;
      persistTeamDisclosureState(team.id, { expanded: next });
      return next;
    });
  };

  const toggleWorkersExpanded = () => {
    setWorkersExpanded((current) => {
      const next = !current;
      persistTeamDisclosureState(team.id, { workersExpanded: next });
      return next;
    });
  };

  const toggleSleepingWorkersExpanded = () => {
    setSleepingWorkersExpanded((current) => {
      const next = !current;
      persistTeamDisclosureState(team.id, { sleepingWorkersExpanded: next });
      return next;
    });
  };

  const toggleTerminalsExpanded = () => {
    setTerminalsExpanded((current) => {
      const next = !current;
      persistTeamDisclosureState(team.id, { terminalsExpanded: next });
      return next;
    });
  };

  const toggleCronsExpanded = () => {
    setCronsExpanded((current) => {
      const next = !current;
      persistTeamDisclosureState(team.id, { cronsExpanded: next });
      return next;
    });
  };

  useEffect(() => {
    const isInsideHeader = (target: EventTarget | null) => target instanceof Node && headerRef.current?.contains(target);
    const dismissMenu = (event: PointerEvent) => {
      if (!isInsideHeader(event.target)) setMenuDismissed(true);
    };
    const restoreKeyboardReveal = (event: FocusEvent) => {
      if (isInsideHeader(event.target)) setMenuDismissed(false);
    };
    document.addEventListener("pointerdown", dismissMenu, true);
    document.addEventListener("focusin", restoreKeyboardReveal, true);
    return () => {
      document.removeEventListener("pointerdown", dismissMenu, true);
      document.removeEventListener("focusin", restoreKeyboardReveal, true);
    };
  }, []);

  const commitRename = async () => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === displayTitle || (!team.name?.trim() && trimmed === defaultTeamTitle) || !onRenameTeam) {
      setName(team.name?.trim() || defaultTeamTitle);
      setEditing(false);
      return;
    }
    setRenaming(true);
    setRenameError(null);
    try {
      await onRenameTeam(team.id, trimmed);
      setEditing(false);
    } catch (error) {
      setRenameError(refusalText(error, t("Could not rename team.")));
    } finally {
      setRenaming(false);
    }
  };

  const cardContents = <>
    <div className="sidebar-team-title-block">
      {editing ? (
        <input
          autoFocus
          data-testid="team-name-input"
          aria-label="Team name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={renaming}
          onBlur={() => { void commitRename(); }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
            if (event.key === "Escape") {
              setName(team.name?.trim() || defaultTeamTitle);
              setEditing(false);
            }
          }}
        />
      ) : (
        <span className="sidebar-team-title-row">
          <span data-testid="team-name" className={`sidebar-team-name ${lockedDimClass(lock)}`.trim()}>{displayTitle}</span>
          {planStatus.state === "verified" && planStatus.counts.paused > 0 && <TeamStatusTooltip label={teamStagePhrase("paused", planStatus.counts.paused)} className="ct-team-paused"><span aria-hidden>Ⅱ {planStatus.counts.paused}</span></TeamStatusTooltip>}
          {machine.identity && <TeamMachinePill id={machineId} {...machine} />}
          <LockBadge view={lock} />
          {closing && <span role="status" aria-label={t("Closing {displayTitle}", { displayTitle })} aria-busy="true">Closing…</span>}
          <WorkingIndicator
            active={workingWorkerCount > 0}
            role="status"
            label={t("{displayTitle} has working members", { displayTitle })}
            testId="team-working-indicator"
            className="sidebar-team-working-indicator"
          />
        </span>
      )}
      {planStatus.state === "unavailable" ? (
        <span
          data-testid="team-status-unavailable"
          data-team-card-region="status-tally"
          data-team-card-hit-target="team-card-activation"
          data-status-state={planStatus.loading ? "loading" : "unavailable"}
          role="status"
          className="sidebar-team-readout sidebar-team-readout-unavailable"
        >
          {planStatus.totalTasks !== null && planStatus.totalTasks > 0
            ? (planStatus.loading
              ? tp("{count} task · loading counts…", "{count} tasks · loading counts…", planStatus.totalTasks)
              : tp("{count} task · counts unavailable", "{count} tasks · counts unavailable", planStatus.totalTasks))
            : planStatus.loading
              ? t("Loading plan…")
              : t("Plan counts unavailable")}
        </span>
      ) : (
        <TeamStatusTally
          key={`tally-${planMotion.revision}`}
          data-testid="team-status-tally"
          data-team-card-region="status-tally"
          data-team-card-hit-target="team-card-activation"
          data-status-state={planStatus.state === "verified" ? (planStatus.stale ? "stale" : "verified") : "absent"}
          data-status-freshness={planStatus.state === "verified" && planStatus.stale ? "stale" : undefined}
          className={`sidebar-team-readout${planMotion.completionSweep ? " sidebar-plan-entry-count-completion" : ""}`}
          counts={planStatus.counts}
          tone="muted"
          itemTestIdPrefix="team-status"
        />
      )}
      {renameError && <div data-testid="team-rename-error"><InlineErrorNotice error={renameError} operation="updating this Team" blocking /></div>}
    </div>
  </>;

  const sleepingSection = (
                    <div
                      role="group"
                      aria-label={t("{displayTitle} sleeping workers", { displayTitle })}
                      data-testid="sleeping-workers-section"
                      className="sidebar-team-sleeping-workers"
                    >
                      <SidebarDisclosure
                        data-testid="sleeping-workers-collapse-toggle"
                        expanded={sleepingWorkersExpanded}
                        aria-label={hiddenSleepingAttention
                          ? t("Sleeping ({count}), {attention} needs attention", { count: sleepingWorkerCount, attention: hiddenSleepingAttention.count })
                          : t("Sleeping ({count})", { count: sleepingWorkerCount })}
                        className="sidebar-team-workers-toggle sidebar-team-sleeping-toggle"
                        onClick={toggleSleepingWorkersExpanded}
                      >
                        <Moon size={11} strokeWidth={1.7} aria-hidden="true" className="shrink-0 opacity-75" />
                        <span>{t("Sleeping ({count})", { count: sleepingWorkerCount })}</span>
                        {hiddenSleepingAttention && (
                          <span
                            data-testid="sleeping-workers-attention-mark"
                            className="tab-attention-mark sidebar-section-attention-mark"
                            data-kind={hiddenSleepingAttention.level}
                            aria-hidden
                          />
                        )}
                      </SidebarDisclosure>
                      {sleepingWorkersExpanded && (
                        <div data-testid="sleeping-workers-list" className="sidebar-team-member-list">
                          {sleepingWorkers}
                        </div>
                      )}
                    </div>
  );
  return (
    <section
      aria-label={machine.identity ? `${displayTitle}, ${machine.name}` : displayTitle}
      data-testid="team-unit"
      data-team-id={team.id}
      data-expanded={expanded ? "true" : "false"}
      className={`sidebar-team-unit${plan && !editing ? " sidebar-team-unit-activatable" : ""}`}
      onAnimationEnd={planMotion.onAnimationEnd}
    >
      {plan && !editing && (
        <button
          type="button"
          data-testid="team-card-activation"
          data-team-card-hit-target="team-card-activation"
          className="sidebar-team-card-activation"
          aria-label={t("Open {displayTitle}", { displayTitle })}
          aria-describedby={machine.identity ? machineId : undefined}
          onClick={() => onOpenEffort({ teamId: team.id, managerTabId: null, planId: plan.id })}
        />
      )}
      <div
        {...appDrop}
        ref={node => { headerRef.current = node; appDrop.ref(node); }}
        className={`sidebar-team-header${plan && !editing ? " sidebar-team-header-active" : ""}${planMotion.completionSweep ? " sidebar-plan-entry-completion" : ""}`}
        data-menu-dismissed={menuDismissed ? "true" : undefined}
        onClick={(event) => {
          if (openEffort && !editing && event.target instanceof Element && event.target.closest(".sidebar-team-title-block")) {
            onOpenEffort({ teamId: team.id, managerTabId: null, planId: plan?.id });
          }
        }}
      >
        {!editing ? (
          <div
            data-testid="team-card-title-area"
            data-team-card-region="title"
            data-team-card-hit-target="team-card-activation"
            className="sidebar-team-card-visual"
          >
            <TeamStatusTooltip label={statusSummary} className="ct-team-ring-target" focusable={false}><button
              type="button"
              className="sidebar-team-status-trigger"
              aria-disabled={!openEffort || undefined}
              aria-label={`${t("Open task status for {displayTitle}", { displayTitle })}, ${statusSummary}`}
              onClick={() => { if (openEffort) onOpenEffort({ teamId: team.id, managerTabId: null, planId: plan?.id }); }}
            >
              <SegmentedDonut
                data-testid="team-donut"
                className="sidebar-team-status-donut"
                segments={planStatus.state === "verified" && planStatus.stale ? buckets.map(bucket => ({ ...bucket, color: "var(--ct-muted-fg)" })) : buckets}
                size={28}
                aria-hidden="true"
              />
            </button></TeamStatusTooltip>
            {cardContents}
          </div>
        ) : (
          <div className="sidebar-team-card-static">{cardContents}</div>
        )}
        <span
          data-testid="team-progress-slot"
          className="sidebar-team-progress-slot"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
            {openEffort && <button
              type="button"
              data-testid="team-board-action"
              className="sidebar-team-board-action"
              aria-label={t("Open the board for {title}", { title: displayTitle })}
              title="Open board"
              onClick={() => onOpenEffort({ teamId: team.id, managerTabId: null, planId: plan?.id, jump: { view: "board" } })}
            >
              <ClipboardList size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>}
            {(onCloseTeam || closeTeamDisabledReason || onRenameTeam || renameTeamDisabledReason || (openEffort && (plan || !team.remote_peer_id || onAddMember))) && <TeamMenu
              teamId={team.id}
              providers={providers}
              providersLoading={providersLoading}
              contextMenuTargetRef={headerRef}
              onOpenPlan={openEffort && plan ? () => onOpenEffort({ teamId: team.id, managerTabId: null, planId: plan.id }) : undefined}
              onRename={onRenameTeam ? () => {
                setRenameError(null);
                setName(displayTitle);
                setEditing(true);
              } : undefined}
              renameDisabledReason={renameTeamDisabledReason}
              addableRoles={addableRoles}
              onAddMember={onAddMember}
              onCloseTeam={onCloseTeam ? () => onCloseTeam(team.id) : undefined}
              closeTeamDisabledReason={closeTeamDisabledReason}
              canSaveTemplate={!team.remote_peer_id}
              teamName={displayTitle}
            />}
        </span>
      </div>
      {expanded && (
        <div
          className="sidebar-team-body"
          data-team-card-region="lower-card"
          data-team-card-hit-target="team-card-activation"
        >
          {appsSection}
          {managerCount > 0 && (
            <div
              role="group"
              aria-label={t("{displayTitle} managers", { displayTitle })}
              data-testid="managers-section"
              className="sidebar-team-section"
            >
              <SidebarSectionHeader kind="managers" count={managerCount} working={workingManagerCount} expanded={managersExpanded} attention={attention.managers} onClick={() => { const next = !managersExpanded; setManagersExpanded(next); persistTeamDisclosureState(team.id, { managersExpanded: next }); }} />
              {managersExpanded && <div className="sidebar-team-member-list">{managers}</div>}
            </div>
          )}
          {/* Only sleeping workers: no WORKERS header around them, just the quiet Sleeping row. */}
          {workerCount > 0 && workerCount <= sleepingWorkerCount && (
            <div role="group" aria-label={t("{displayTitle} workers", { displayTitle })} data-testid="workers-section" className="sidebar-team-section sidebar-team-section--sleeping-only">
              {sleepingSection}
            </div>
          )}
          {workerCount > sleepingWorkerCount && (
            <div
              role="group"
              aria-label={t("{displayTitle} workers", { displayTitle })}
              data-testid="workers-section"
              className="sidebar-team-section"
            >
              <SidebarSectionHeader kind="workers" count={workerCount} working={workingWorkerCount} expanded={workersExpanded} attention={attention.workers} data-testid="workers-collapse-toggle" onClick={toggleWorkersExpanded} />
              {workersExpanded ? (
                <div className="sidebar-team-member-list">
                  {workers}
                  {sleepingWorkerCount > 0 && sleepingSection}
                </div>
              ) : closing ? (
                <div data-testid="workers-collapse-summary" className="sidebar-team-workers-summary">
                  {closing && <span role="status" aria-label={t("Closing {displayTitle}", { displayTitle })} aria-busy="true">Closing…</span>}
                </div>
              ) : null}
            </div>
          )}
          {agentCount > 0 && (
            <div role="group" aria-label={t("{displayTitle} agents", { displayTitle })} className="sidebar-team-section">
              <SidebarSectionHeader kind="agents" count={agentCount} working={workingAgentCount} expanded={agentsExpanded} attention={attention.agents} onClick={() => { const next = !agentsExpanded; setAgentsExpanded(next); persistTeamDisclosureState(team.id, { agentsExpanded: next }); }} />
              {agentsExpanded && <div className="sidebar-team-member-list">{agents}</div>}
            </div>
          )}
          {/* A team's utilities and jobs fold into the same row of small icon tiles as the General agent's; each
              opens its rows in place. */}
          {(terminalCount > 0 || cronCount > 0 || jobsUnavailable) && (
            <div className="sidebar-general-tiles sidebar-team-tiles" role="group" aria-label={t("{displayTitle} utilities and jobs", { displayTitle })}>
              {terminalCount > 0 && (
                <button type="button" data-testid="terminals-collapse-toggle" className="sidebar-general-tile"
                  aria-expanded={terminalsExpanded} data-working={workingTerminalCount > 0 || undefined}
                  title={t("Utilities: {terminalCount}", { terminalCount })} aria-label={t("Utilities, {count}", { count: terminalCount })} onClick={toggleTerminalsExpanded}>
                  <SquareTerminal size={12} aria-hidden="true" /><span className="sidebar-general-tile__count">{terminalCount}</span>
                  {attention.utilities && <span className="tab-attention-mark" data-kind={attention.utilities.level} aria-hidden />}
                </button>
              )}
              {(cronCount > 0 || jobsUnavailable) && (
                <button type="button" data-testid="crons-collapse-toggle" className="sidebar-general-tile"
                  aria-expanded={cronsExpanded} data-working={workingCronCount > 0 || undefined}
                  title={t("Jobs: {cronCount}", { cronCount })} aria-label={t("Jobs, {count}", { count: cronCount })} onClick={toggleCronsExpanded}>
                  <Clock3 size={12} aria-hidden="true" /><span className="sidebar-general-tile__count">{cronCount}</span>
                </button>
              )}
            </div>
          )}
          {terminalCount > 0 && (
            <div role="group" aria-label={t("{displayTitle} utility shells", { displayTitle })} data-testid="terminals-section" className="sidebar-team-section" hidden={!terminalsExpanded}>
              {terminalsExpanded && <div className="sidebar-team-member-list">{terminals}</div>}
            </div>
          )}
          {(cronCount > 0 || jobsUnavailable) && (
            <div role="group" aria-label={t("{title} jobs", { title: displayTitle })} data-testid="crons-section" className="sidebar-team-section" hidden={!cronsExpanded}>
              {cronsExpanded && <div className="sidebar-team-member-list">{crons}</div>}
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        data-testid="team-collapse-toggle"
        className="sidebar-team-disclosure-bar"
        aria-label={expanded
          ? t("Hide Team tabs")
          : teamAttention
            ? tp(
              "Show Team tabs, {count} tab, {attention} needs attention",
              "Show Team tabs, {count} tabs, {attention} needs attention",
              teamTabCount,
              { count: teamTabCount, attention: teamAttention.count },
            )
            : tp("Show Team tabs, {count} tab", "Show Team tabs, {count} tabs", teamTabCount, { count: teamTabCount })}
        aria-expanded={expanded}
        onClick={toggleExpanded}
      >
        {teamAttention && <span className="tab-attention-mark" data-kind={teamAttention.level} aria-hidden />}
        <svg className="sidebar-team-disclosure-glyph" viewBox="0 0 26 8" aria-hidden="true">
          <path d="M1 4 L13 4 L25 4" />
        </svg>
        <span className="sidebar-team-disclosure-label" aria-hidden="true">
          {expanded ? t("Hide") : t("Show")}
        </span>
      </button>
    </section>
  );
}

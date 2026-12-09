import type { PlanView as Plan } from "./planProjection";
import type { ApiConfig, Notification, Tab, Team, Workspace } from "../../lib/types";
import type { CanvasWorkspaceTarget } from "./canvasFocusStore";
import type { PlanTarget } from "./teamViewNavigation";
import type { PlanIndexEntry } from "./plansApi";
import type { ReactNode } from "react";
import type { PlanTaskDetail } from "./types";

/** Shared read-only context for Spec | Plan | Board and parked plan surfaces. */
export interface PlanViewSurfaceProps {
  mode: "workspace" | "focus";
  plans: Plan[];
  planIndex?: PlanIndexEntry[];
  loading?: boolean;
  reconnecting?: boolean;
  error?: string | null;
  onRetry?: () => void;
  planId?: string;
  teamId?: string;
  orchestratorTabId?: string;
  focusTabId?: string | null;
  tabs?: Record<string, Tab>;
  workspaces?: Workspace[];
  /** Current workspace; workspace mode scopes plans to those bound here. */
  workspaceId?: string;
  teams?: Team[];
  projectPath?: string | null;
  workspaceTarget?: CanvasWorkspaceTarget | null;
  onClose?: () => void;
  onOpenTab?: (tabId: string) => void;
  notifications?: Notification[];
  onSelectTab?: (workspaceId: string, tabId: string) => void | Promise<void>;
  /** Removes notifications the Board shows as needing the owner. */
  onClearNotifications?: (ids: string[]) => void;
  api?: ApiConfig;
  /** Host header element where a surface without its own switcher places its actions. */
  headerActionsSlot?: HTMLElement | null;
  /** Switches the host to one of the plan views. */
  onOpenView?: (mode: "spec" | "plan" | "tasks") => void;
  /** The single plan and task jump; it lands in the owning team view. */
  onOpenPlanTarget?: (target: PlanTarget) => void;
  /** Switches the Team board to another live Team (for example, from a closed-Team notice). */
  onOpenLiveTeam?: (team: Team) => void;
  renderTaskActions?: (detail: PlanTaskDetail) => ReactNode;
}
